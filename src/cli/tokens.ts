import { readFileSync } from 'node:fs';
import { TOKEN_PREFIX, type PlanDto } from '../contracts/api.js';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import type { ApiClient } from './client.js';

// Issue #71: tokens for scripts and AI agents, and the plans they made that wait for a person.

/** The API token this command runs with, from the environment: never an argument, which `ps` and the shell history show. */
export function tokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = env['HARBOR_TOKEN_FILE'];
  let token = env['HARBOR_TOKEN']?.trim();
  if (!token && file) {
    try {
      token = readFileSync(file, 'utf8').trim();
    } catch (e) {
      throw new HarborError('INVALID_REQUEST', `cannot read HARBOR_TOKEN_FILE (${file}): ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  }
  if (!token) return null;
  if (!token.startsWith(TOKEN_PREFIX)) throw new HarborError('INVALID_REQUEST', `HARBOR_TOKEN${env['HARBOR_TOKEN'] ? '' : '_FILE'} does not hold a Harbor token (it starts with ${TOKEN_PREFIX})`, { nextAction: `Make one: ${PRODUCT.cliName} tokens create.` });
  return token;
}

/** A token's plan that only a person may approve ends the command here: nothing was changed. */
export function stopForPerson(api: ApiClient, plan: PlanDto): void {
  if (plan.approval?.state !== 'waiting' || !api.token?.startsWith(TOKEN_PREFIX)) return;
  throw new HarborError('REVIEW_NEEDED', `a person has to approve this. ${plan.approval.why} The plan waits for them on Harbor's Home (plan ${plan.id})`, { planId: plan.id, nextAction: `They can also run: ${PRODUCT.cliName} tokens approve ${plan.id}. Nothing was changed yet.` });
}
