/* global location */
// Every call of the pages goes through here. An answer that is not ok throws the sentence the server gives.
export async function api(method, path, body) {
  const res = await fetch(`api${path}`, {
    method,
    headers: { 'X-Network-Drive': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `The app answered with an error (${res.status}). Try again.`);
  return data;
}
// The name people type on their computers: the one this page was opened with.
export const host = location.hostname;
