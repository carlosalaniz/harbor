import type { Command } from 'commander';
import { writeFileSync } from 'node:fs';
import { TOKEN_SCOPES, type ApiTokenDto, type NewApiTokenDto, type PlanDto, type TokenScope } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { PRODUCT } from '../../naming.js';
import type { CliDeps } from '../context.js';
import { refuseExistingFile } from '../one-time.js';
import { table } from '../text.js';
import { stopForPerson } from '../tokens.js';

const day = (iso: string): string => iso.slice(0, 10);

export function registerTokenCommands(program: Command, { client, out, approveAndApply }: CliDeps): void {
  const tokens = program.command('tokens').description('tokens that let a script or an AI agent use Harbor without your password (set HARBOR_TOKEN or HARBOR_TOKEN_FILE to use one)');
  tokens
    .command('create <name>')
    .description('make a token; it is shown once')
    .requiredOption('--can <rights>', 'what it may do, separated by commas: read (see everything but secrets), plan (suggest changes that wait for you), operate (make changes on its own; give it together with plan)')
    .option('--days <n>', 'after how many days it ends (1 to 365)', '90')
    .option('--file <path>', 'write the token to this new file (only you can read it) instead of showing it')
    .action(async (name: string, opts: { can: string; days: string; file?: string }) => {
      const scopes = opts.can.split(',').map((s) => s.trim()).filter(Boolean);
      const unknown = scopes.filter((s) => !(TOKEN_SCOPES as readonly string[]).includes(s));
      if (unknown.length) throw new HarborError('INVALID_REQUEST', `--can does not know ${unknown.join(', ')}`, { nextAction: `It takes: ${TOKEN_SCOPES.join(', ')}.` });
      refuseExistingFile(opts.file);
      const api = client();
      const made = await api.post<NewApiTokenDto>('/v1/tokens', { name, scopes: [...new Set(scopes)] as TokenScope[], days: Number(opts.days) });
      const { token, ...shown } = made;
      if (opts.file) {
        const file = opts.file;
        try {
          writeFileSync(file, `${token}\n`, { mode: 0o600, flag: 'wx' });
        } catch (e) {
          await api.delete(`/v1/tokens/${made.id}`); // nobody has seen it
          throw new HarborError('INVALID_REQUEST', `cannot write ${file}: ${(e as NodeJS.ErrnoException).code ?? 'error'}. No token was made`);
        }
        return out({ ...shown, tokenFile: file }, () => `Token ${made.name} is in ${file}. It ends on ${day(made.expiresAt)}. To use it: HARBOR_TOKEN_FILE=${file} ${PRODUCT.cliName} list`);
      }
      out(made, () => `${token}\n\nCopy the token now: Harbor cannot show it again. It ends on ${day(made.expiresAt)}.\nTo use it, put it in the environment variable HARBOR_TOKEN.`);
    });
  tokens
    .command('list')
    .description('your tokens: what each may do, when it was last used and when it ends')
    .action(async () => {
      const { items } = await client().get<{ items: ApiTokenDto[] }>('/v1/tokens');
      out({ items }, () => (items.length ? table([['NAME', 'CAN', 'MADE', 'LAST USED', 'ENDS'], ...items.map((t) => [t.name, t.scopes.join(', '), day(t.createdAt), t.lastUsedAt ? day(t.lastUsedAt) : 'never', t.expired ? `ended ${day(t.expiresAt)}` : day(t.expiresAt)])]) : 'No tokens.'));
    });
  tokens
    .command('revoke <token>')
    .description('end a token now, by its name; what it left waiting is dropped')
    .action(async (ref: string) => {
      const api = client();
      const { items } = await api.get<{ items: ApiTokenDto[] }>('/v1/tokens');
      const t = items.find((x) => x.id === ref) ?? items.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!t) throw new HarborError('NOT_FOUND', `no token named ${ref}`, { nextAction: `See them: ${PRODUCT.cliName} tokens list.` });
      await api.delete(`/v1/tokens/${t.id}`);
      out({ revoked: t.id }, () => `Token ${t.name} does not work any more.`);
    });
  tokens
    .command('waiting')
    .description('changes that a token asked for and that wait for you')
    .action(async () => {
      const { items } = await client().get<{ items: PlanDto[] }>('/v1/plans');
      out({ items }, () => (items.length ? `${table([['PLAN', 'FROM', 'WANTS TO', 'ENDS'], ...items.map((p) => [p.id, p.approval!.tokenName, p.approval!.what, `${p.expiresAt.slice(0, 16).replace('T', ' ')} UTC`])])}\n\nLook at one and decide: ${PRODUCT.cliName} tokens approve <plan>, or ${PRODUCT.cliName} tokens decline <plan>.` : 'Nothing waits for you.'));
    });
  tokens
    .command('approve <plan>')
    .description('review a change a token asked for, and make it if you say yes')
    .option('--yes', 'do not ask', false)
    .option('--no-wait', 'do not wait for it to finish')
    .option('--no-backup', 'update without backing the app up first')
    .option('--credentials-file <path>', 'write one-time values (a password, recovery words) to this new file instead of showing them')
    .action(async (id: string, opts: { yes: boolean; wait: boolean; backup: boolean; credentialsFile?: string }) => {
      const api = client();
      const plan = await api.get<PlanDto>(`/v1/plans/${encodeURIComponent(id)}`);
      if (plan.approval?.state !== 'waiting') throw new HarborError('INVALID_STATE', 'this plan does not wait for you', { nextAction: `See what does: ${PRODUCT.cliName} tokens waiting.` });
      stopForPerson(api, plan);
      const { backup, ...rest } = opts;
      await approveAndApply(api, plan, plan.kind === 'update' ? { ...rest, backup } : rest);
    });
  tokens
    .command('decline <plan>')
    .description('say no to a change a token asked for')
    .action(async (id: string) => {
      await client().delete(`/v1/plans/${encodeURIComponent(id)}`);
      out({ declined: id }, () => 'Declined. Nothing was changed.');
    });
}
