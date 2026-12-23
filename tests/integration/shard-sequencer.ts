// CI splits the integration suite over 4 machines (vitest --shard, decision 229). Vitest's own split takes an equal
// NUMBER of files per shard, and the heaviest files (exposure ~130 s, storage ~70 s, queue ~40 s) landed together: one
// shard took 290 s, the others 70–100 s. This one splits by measured time instead (shard-weights.json): heaviest file
// first, each to the shard with the least time so far. Deterministic: every machine computes the same split.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const DEFAULT_SECONDS = 5;
const weights = (JSON.parse(readFileSync(path.join(import.meta.dirname, 'shard-weights.json'), 'utf8')) as { seconds: Record<string, number> }).seconds;

// files → one list per shard (exported for the unit test)
export function splitByWeight<T>(files: T[], name: (f: T) => string, count: number): T[][] {
  const bins = Array.from({ length: count }, () => ({ total: 0, files: [] as T[] }));
  const sorted = [...files].sort((a, b) => (weights[name(b)] ?? DEFAULT_SECONDS) - (weights[name(a)] ?? DEFAULT_SECONDS) || name(a).localeCompare(name(b)));
  for (const f of sorted) {
    const bin = bins.reduce((min, b) => (b.total < min.total ? b : min), bins[0]!);
    bin.total += weights[name(f)] ?? DEFAULT_SECONDS;
    bin.files.push(f);
  }
  return bins.map((b) => b.files);
}

export default class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    return splitByWeight(files, (f) => path.basename(f.moduleId), count)[index - 1] ?? [];
  }
}
