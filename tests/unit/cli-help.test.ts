// What `harbor --help` lists (PATH-22) and the names of options (PATH-21).
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/main.js';
import { renameOldOptions } from '../../src/cli/old-options.js';

afterEach(() => vi.restoreAllMocks());

async function program(): Promise<Command> {
  const parse = vi.spyOn(Command.prototype, 'parseAsync').mockResolvedValue(new Command());
  await runCli(['node', 'harbor']);
  return parse.mock.contexts[0] as Command;
}
const below = (c: Command): Command[] => c.commands.flatMap((x) => [x, ...below(x)]);
const visible = (c: Command) => c.createHelp().visibleCommands(c).filter((x) => x.name() !== 'help');

it('every command a person runs has a place and a short line in the help; the steps systemd runs are not listed', async () => {
  const p = await program();
  for (const c of visible(p)) {
    expect(c.helpGroup(), c.name()).not.toBe('');
    expect(c.summary().length, c.name()).toBeGreaterThan(0);
    expect(c.summary().length, c.name()).toBeLessThan(70);
  }
  const listed = new Set(visible(p).map((c) => c.name()));
  const hidden = p.commands.map((c) => c.name()).filter((n) => !listed.has(n));
  expect(hidden).toContain('egress-step');
  for (const c of p.commands) expect(c.description().startsWith('ROOT'), c.name()).toBe(!listed.has(c.name()));
});

it('every command and option says what it does, without decision numbers', async () => {
  for (const c of below(await program())) {
    for (const [what, text] of [[c.name(), c.description()], ...c.options.map((o) => [`${c.name()} ${o.flags}`, o.description])]) {
      expect(text, what).not.toBe('');
      expect(text, what).not.toMatch(/decision/i);
    }
  }
});

it('no command has an option with the name of a global one: the program would take it (PATH-21)', async () => {
  const p = await program();
  const global = p.options.map((o) => o.long);
  for (const c of below(p)) for (const o of c.options) expect(global, `${c.name()} ${o.long}`).not.toContain(o.long);
});

it('tools bind --url becomes --address with a hint; every other --url stays the address of Harbor', () => {
  const hints: string[] = [];
  const rename = (args: string[]) => renameOldOptions(args, (t) => hints.push(t));
  expect(rename(['tools', 'bind', 'cockpit', '--url', 'https://localhost:9090/'])).toEqual(['tools', 'bind', 'cockpit', '--address', 'https://localhost:9090/']);
  expect(rename(['tools', 'bind', 'cockpit', '--url=https://localhost:9090/'])).toEqual(['tools', 'bind', 'cockpit', '--address=https://localhost:9090/']);
  expect(hints).toHaveLength(2);
  for (const args of [
    ['--url', 'http://localhost:1', 'tools', 'bind', 'cockpit', '--address', 'https://localhost:9090/'],
    ['tools', 'bind', 'cockpit', '--address', 'https://localhost:9090/', '--url', 'http://localhost:1'],
    ['list', '--url', 'http://localhost:1'],
  ])
    expect(rename(args)).toEqual(args);
  expect(hints).toHaveLength(2);
});
