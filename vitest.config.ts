import { defineConfig } from 'vitest/config';
import WeightedShardSequencer from './tests/integration/shard-sequencer.js';

export default defineConfig({
  test: {
    // --shard splits by measured time, not file count (decision 229; CI's integration job)
    sequence: { sequencer: WeightedShardSequencer },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
          globalSetup: './tests/test-tmp.setup.ts', // one temporary folder per run, removed at its end
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: './tests/test-tmp.setup.ts', // one temporary folder per run, removed at its end
          testTimeout: 120_000,
          hookTimeout: 120_000,
          fileParallelism: false,
          // the terminal tests run a plain shell, never the developer's own login shell and its dotfiles
          env: { HARBOR_DEV_SHELL: '/bin/sh' },
        },
      },
    ],
  },
});
