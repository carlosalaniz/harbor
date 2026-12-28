#!/usr/bin/env node
// The small program for people who write an app on a computer without Harbor (issue #75): `harbor packages init`, `validate` and
// `try` under a name of its own. scripts/author-package.mjs bundles it into an npm package without dependencies.
import { Command } from 'commander';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../../src/errors.js';
import { AUTHOR_TOOL } from '../../src/naming.js';
import { zipPackageFolder } from '../../src/packages/validate-folder.js';
import { registerAuthorCommands } from '../../src/cli/author-commands.js';
import { exitAfterFlush } from '../../src/cli/exit.js';
import { shellWord } from '../../src/cli/packages-init.js';
import { reportError, wantsJson } from '../../src/cli/report.js';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

async function main(args: string[]): Promise<number> {
  const json = wantsJson(args);
  const program = new Command();
  program.exitOverride();
  if (json) program.configureOutput({ writeErr: () => undefined });
  program.name(AUTHOR_TOOL).description('Write an app for Harbor: start one, check it, try it on this computer').version(version).option('--json', 'print JSON, also for errors', false).showHelpAfterError();
  const out = (value: unknown, human: () => string) => void process.stdout.write((json ? JSON.stringify(value, null, 2) : human()) + '\n');
  registerAuthorCommands(program, {
    out,
    version,
    command: AUTHOR_TOOL,
    add: (folder, r) => (path.basename(r.dir) === 'harbor' ? 'push it and add the address of the repository in Harbor: App Store, + Your own app' : `${AUTHOR_TOOL} zip ${shellWord(folder)} and add the zip in Harbor: App Store, + Your own app`),
  });
  program
    .command('zip <dir>')
    .description('write <id>.zip into the current folder, to add in Harbor (App Store, + Your own app)')
    .action((dir: string) => {
      const { id, bytes } = zipPackageFolder(dir);
      const file = path.resolve(`${id}.zip`);
      writeFileSync(file, bytes);
      out({ id, file }, () => `${file} is ready. Add it in Harbor: App Store, + Your own app.`);
    });
  try {
    await program.parseAsync(args, { from: 'user' });
    return Number(process.exitCode ?? 0);
  } catch (e) {
    const known = e instanceof HarborError || String((e as { code?: unknown }).code).startsWith('commander.');
    return reportError(known ? e : new HarborError('INTERNAL', e instanceof Error ? e.message : String(e), { nextAction: 'Run it again. If it keeps failing, report it: https://github.com/carlosalaniz/harbor/issues' }), program, args, json);
  }
}

exitAfterFlush(await main(process.argv.slice(2)));
