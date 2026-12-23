// Decision 229: the integration suite's shards are split by measured time (tests/integration/shard-sequencer.ts).
import { describe, expect, it } from 'vitest';
import { splitByWeight } from '../integration/shard-sequencer.js';

describe('integration shards by weight', () => {
  const files = ['exposure.test.ts', 'storage.test.ts', 'queue.test.ts', 'app-homes.test.ts', 'auth.test.ts', 'not-measured-yet.test.ts', 'widgets.test.ts'];
  it('every file lands in exactly one shard, and the heavy ones apart', () => {
    const shards = splitByWeight(files, (f) => f, 4);
    expect(shards.flat().sort()).toEqual([...files].sort());
    const heavy = ['exposure.test.ts', 'storage.test.ts', 'queue.test.ts', 'app-homes.test.ts'];
    for (const s of shards) expect(s.filter((f) => heavy.includes(f)).length).toBeLessThanOrEqual(1);
  });
  it('the same input gives the same split on every machine, whatever order the files come in', () => {
    expect(splitByWeight([...files].reverse(), (f) => f, 4)).toEqual(splitByWeight(files, (f) => f, 4));
  });
});
