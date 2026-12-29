// What went wrong, in one plain sentence, for the failures people really meet (UX-6). Docker and Compose answer in their
// own words; those words stay available under "Technical steps", never as the first thing a person reads. PURE: text in,
// text out. A text nothing here knows is not dressed up: null, and the caller shows the original.
import { ComposeError } from '../docker/adapter.js';

export interface PlainError {
  message: string;
  // what to do about it, without naming a button (the caller knows which one there is)
  fix: string;
}

const DISK_FULL: { when: RegExp; say: PlainError } = {
  when: /no space left on device|ENOSPC|disk quota exceeded/i,
  say: { message: 'The disk is full.', fix: 'Free some space (Settings → Storage shows what uses it).' },
};
const RULES: { when: RegExp; say: PlainError }[] = [
  DISK_FULL,
  {
    when: /toomanyrequests|too many requests|pull rate limit/i,
    say: { message: 'The download limit was reached: the site that hosts this app only allows a number of downloads per hour.', fix: 'Wait an hour or two.' },
  },
  {
    when: /no matching manifest for|exec format error|does not match the (detected|specified) (host )?platform/i,
    say: { message: 'This app does not run on this kind of processor.', fix: 'Nothing on this machine fixes that; uninstall it, or look for another version of the app.' },
  },
  {
    when: /manifest unknown|manifest for .* not found|repository does not exist|pull access denied|requested access to the resource is denied|error from registry: (denied|unauthorized)|name unknown/i,
    say: { message: "A part of this app could not be found where it is published. It may have been removed or made private.", fix: 'Look for a newer version of the app in the App Store.' },
  },
  {
    when: /no such host|temporary failure in name resolution|server misbehaving|network is unreachable|no route to host|EAI_AGAIN|ENOTFOUND|ENETUNREACH|TLS handshake timeout|(dial tcp|lookup|registry|https?:\/\/)[^\n]*(i\/o timeout|connection refused|connection reset|context deadline exceeded|Client\.Timeout)/i,
    say: { message: 'Harbor could not reach the internet to download this app.', fix: "Check this machine's internet connection." },
  },
  {
    when: /failed to bind host port|port is already allocated|address already in use|EADDRINUSE/i,
    say: { message: 'Another program on this machine already uses the port this app needs.', fix: 'Stop that program.' },
  },
];

function plainError(raw: string): PlainError | null {
  return RULES.find((r) => r.when.test(raw))?.say ?? null;
}

// A Compose step that failed for a reason nothing above knows, or that ran out of time.
function composeFailure(command: string, timedOut: boolean, raw: string): PlainError | null {
  const known = plainError(raw);
  if (known) return known;
  if (command === 'pull') {
    return timedOut
      ? { message: 'The download took too long, so Harbor stopped waiting.', fix: 'The internet connection may be slow. What was downloaded so far is kept.' }
      : null;
  }
  if (command !== 'up' && command !== 'start') return null;
  if (timedOut) return { message: 'The app took too long to start, so Harbor stopped waiting.', fix: 'The first start can be slow.' };
  if (/dependency failed to start|is unhealthy/i.test(raw)) return { message: 'A part of the app started but does not answer properly.', fix: 'The first start can be slow.' };
  if (/exited \(\d+\)|exited with code/i.test(raw)) return { message: 'A part of the app stopped right after it started.', fix: 'Its log says why (app page → Logs).' };
  return null;
}

const COMPOSE_STEPS = ['pull', 'up', 'start', 'build', 'stop', 'down', 'config'];

// What a failure means, for any error a step can throw. Null = nothing better than its own text. Only a Docker command
// that downloads or starts the app is about the internet or its port; everything else can only be a full disk.
export function explain(e: unknown): PlainError | null {
  const raw = e instanceof Error ? e.message : String(e);
  if (e instanceof ComposeError) return composeFailure(e.detail.command.find((c) => COMPOSE_STEPS.includes(c)) ?? '', e.detail.timedOut, `${raw}\n${e.detail.stderrTail}`);
  return DISK_FULL.when.test(raw) ? DISK_FULL.say : null;
}

// The same as a reason inside another sentence ("the update failed (…)"): the plain sentence, or the error's own text.
export function reasonOf(e: unknown): string {
  return explain(e)?.message.replace(/\.$/, '') ?? (e instanceof Error ? e.message : String(e));
}

// What a health check that never passed says (SDK-18): what came back, and what the package expects.
export function notReady(name: string, health: { path: string; expectedStatus: number[]; deadlineSeconds: number }, last: { status: number | null; error: string | null }): string {
  const got = last.status !== null ? `got ${last.status}` : last.error === 'timeout' ? 'no answer in time' : `no answer (${last.error ?? 'unknown'})`;
  return `${name} started, but did not answer as expected within ${health.deadlineSeconds} s: ${got}, expected status ${health.expectedStatus.join(' or ')} at ${health.path}`;
}
