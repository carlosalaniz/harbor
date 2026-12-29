import { ApiError } from '../../../api';

export const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.nextAction ? ` ${e.nextAction}` : ''}` : e instanceof Error ? e.message : String(e));

export function runTone(state: string): 'ok' | 'warn' | 'bad' | 'muted' | 'busy' {
  return state === 'succeeded' ? 'ok' : state === 'partial' || state === 'skipped' ? 'warn' : state === 'failed' ? 'bad' : state === 'running' ? 'busy' : 'muted';
}

export const relayNote = (name: string) => `Backups land in ${name} on this machine first, and are off this machine once ${name} has sent them on.`;
