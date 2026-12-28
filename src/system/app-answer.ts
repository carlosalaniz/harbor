// Reading a small answer from an app. The app decides what it sends, so Harbor stops reading at a limit (instead of
// checking the size once everything is in memory) and never follows a redirect to another address.
export const APP_ANSWER_MAX = 64 * 1024;

type Answer = { body?: ReadableStream<Uint8Array> | null; text(): Promise<string> };

/** The body as text, or null when it is larger than `max` bytes (the rest is not read). */
export async function readCapped(res: Answer, max = APP_ANSWER_MAX): Promise<string | null> {
  if (!res.body) {
    const text = await res.text();
    return text.length > max ? null : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

/** One widget read (decision 81): the text the app answered, or null when it refused, moved or sent too much. */
export async function widgetAnswer(hostPort: number, path: string, headers: Record<string, string> = {}): Promise<string | null> {
  const res = await fetch(`http://127.0.0.1:${hostPort}${path}`, { signal: AbortSignal.timeout(2000), redirect: 'error', headers: { accept: 'application/json', connection: 'close', ...headers } }).catch(() => null);
  return res?.ok ? readCapped(res) : null;
}
