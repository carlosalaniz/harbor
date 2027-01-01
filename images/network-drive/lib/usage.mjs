// How much a folder holds, and what follows from it. PURE.

// A folder this far over its limit takes no more data at all (until then computers only hear "no space left", and
// some programs write without asking).
export const margin = (limit) => Math.min(Math.max(limit * 0.02, 50e6), 5e9);

// Between two counts, the most a folder can hold now: what it held, plus what the disk lost since (also to others).
export const atMost = (u, diskFree) => u.used + Math.max(0, u.freeThen - diskFree);

// free and total for Samba's `dfree command`, in blocks of 1024
export function dfree(limit, used, diskFree) {
  const left = Math.max(0, Math.min(limit - used, diskFree));
  return `${Math.floor(limit / 1024)} ${Math.floor(left / 1024)}\n`;
}

// blocked now? It starts a margin over the limit and ends under the limit, so it does not flip with every file.
export const blockedNow = (before, limit, used) => limit !== null && (before ? used >= limit : used >= limit + margin(limit));

// Count again? A count reads the whole folder, so a folder that takes long is counted less often.
export function countAgain(u, { now, limit, diskFree, busy }) {
  if (!u) return true;
  const rest = now - u.at;
  if (rest < Math.max(3000, u.took * 5)) return false;
  if (limit !== null && u.used < limit && atMost(u, diskFree) >= limit) return true;
  // full, and the disk got room since: somebody may have made it here
  if (limit !== null && u.used >= limit && diskFree > u.freeThen) return true;
  return rest > (busy ? Math.max(15_000, u.took * 20) : Math.max(300_000, u.took * 50));
}
