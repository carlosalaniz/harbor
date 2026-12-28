import type { ApiTokenDto, NewApiTokenDto, PlanDto, TokenScope } from '../../../src/contracts/api';

// `pnpm dev:ui`: tokens for scripts and AI agents, and one change that waits on Home (issue #71).
const at = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();
let tokens: ApiTokenDto[] = [
  { id: 'token-mock-1', name: 'Claude on my laptop', scopes: ['read', 'plan'], createdAt: at(-12), expiresAt: at(78), lastUsedAt: at(-0.1), expired: false },
  { id: 'token-mock-2', name: 'Backup script', scopes: ['read'], createdAt: at(-91), expiresAt: at(-1), lastUsedAt: null, expired: true },
];
let asks: PlanDto[] | null = null;

export const mockTokens = (update: () => PlanDto) => {
  const waiting = (): PlanDto[] => (asks ??= [{ ...update(), id: 'plan-mock-ask', approval: { tokenName: 'Claude on my laptop', what: 'Update Immich', why: 'This token may make plans, not approve them.', state: 'waiting', operationId: null, replacedBy: null } }]);
  return {
    tokens: async () => tokens,
    createToken: async (name: string, scopes: TokenScope[], days: number): Promise<NewApiTokenDto> => {
      const made: ApiTokenDto = { id: `token-mock-${Date.now()}`, name: name.trim(), scopes, createdAt: at(0), expiresAt: at(days), lastUsedAt: null, expired: false };
      tokens = [made, ...tokens];
      return { ...made, token: 'harbor_pat_MOCK-FIXTURE-not-a-real-token' };
    },
    revokeToken: async (id: string): Promise<void> => void (tokens = tokens.filter((t) => t.id !== id)),
    waitingPlans: async () => waiting(),
    getPlan: async (id: string): Promise<PlanDto> => waiting().find((p) => p.id === id) ?? update(),
    declinePlan: async (id: string): Promise<void> => void (asks = waiting().filter((p) => p.id !== id)),
  };
};
