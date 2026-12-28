import type { Command } from 'commander';
import { ApiClient, readCliState } from './client.js';
import { promptHidden, promptVisible } from './prompt.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { createFlow } from './flow.js';
import { tokenFromEnv } from './tokens.js';

export interface Globals {
  url: string;
  json: boolean;
  acceptPermissions: boolean;
}

/** What every command file gets: the global options, the client, one way to print, and the plan and operation steps. */
export type CliBase = ReturnType<typeof createBase>;
export type CliDeps = CliBase & ReturnType<typeof createFlow>;

export function createDeps(program: Command): CliDeps {
  const base = createBase(program);
  return { ...base, ...createFlow(base) };
}

function createBase(program: Command) {
  function globals(): Globals {
    return program.opts<Globals>();
  }

  function client(requireToken = true): ApiClient {
    const g = globals();
    const state = readCliState();
    const token = tokenFromEnv() ?? (state && state.url === g.url ? (state.token ?? null) : null);
    if (requireToken && !token) throw new HarborError('UNAUTHENTICATED', 'not logged in', { nextAction: `Run \`${PRODUCT.cliName} login\`.` });
    return new ApiClient(g.url, token, process.stdin.isTTY ? askPasswordAgain : undefined);
  }

  // Harbor wants the password again before the actions that can change the whole machine.
  async function askPasswordAgain(needsCode: boolean): Promise<{ password: string; code?: string }> {
    const password = await promptHidden('Your Harbor password: ');
    return needsCode ? { password, code: (await promptVisible('Two-factor code: ')).trim() } : { password };
  }

  function out(value: unknown, human: () => string): void {
    if (globals().json) process.stdout.write(JSON.stringify(value, null, 2) + '\n');
    else process.stdout.write(human() + '\n');
  }

  return { globals, client, out };
}
