// What a command that stopped says, and its exit code (operator guide, section 4 "Exit codes").
import type { Command, CommanderError } from 'commander';
import { HarborError } from '../errors.js';

/** Known before the options are parsed, because the parser itself can be what fails. */
export function wantsJson(args: string[]): boolean {
  const end = args.indexOf('--');
  return (end < 0 ? args : args.slice(0, end)).includes('--json');
}

export function reportError(e: unknown, program: Command, args: string[], json: boolean): number {
  if (isUsage(e)) {
    if (e.exitCode === 0) return 0; // --help, --version
    if (json) print(usageError(e, commandAt(program, args)), true); // without --json the parser already wrote it, with the help
    return 2;
  }
  const err = e instanceof HarborError ? e : new HarborError('INTERNAL', e instanceof Error ? e.message : String(e), { nextAction: 'Run it again. If it keeps failing, report it with the output of: harbor diagnostics' });
  print(err, json);
  return err.exitCode;
}

function print(e: HarborError, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(e.toBody(), null, 2) + '\n');
    return;
  }
  process.stderr.write(`error ${e.code}: ${e.message}\n`);
  for (const d of e.details.filter((x) => !e.message.endsWith(x)).slice(0, 5)) process.stderr.write(`  - ${d}\n`);
  if (e.nextAction) process.stderr.write(`next: ${e.nextAction}\n`);
  if (e.operationId) process.stderr.write(`operation: ${e.operationId}\n`);
}

const isUsage = (e: unknown): e is CommanderError => e instanceof Error && String((e as { code?: unknown }).code).startsWith('commander.');

function usageError(e: CommanderError, command: Command): HarborError {
  const full = path(command);
  const subcommands = command.createHelp().visibleCommands(command).map((c) => c.name()).filter((n) => n !== 'help');
  const message = e.code === 'commander.help' ? `${full} needs a command after it: ${subcommands.join(', ')}` : e.message.replace(/^error: /, '').replace(/\s*\n\s*/g, ' ');
  return new HarborError('INVALID_REQUEST', message, { nextAction: `See: ${full} --help` });
}

const path = (c: Command): string => (c.parent ? `${path(c.parent)} ${c.name()}` : c.name());

// The command the words name, as far as they name one.
function commandAt(program: Command, args: string[]): Command {
  let at = program;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '--url') i++;
    if (word.startsWith('-')) continue;
    const next = at.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!next) break;
    at = next;
  }
  return at;
}
