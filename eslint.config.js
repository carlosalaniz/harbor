import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Issue #22: I/O a pure module (src/planner, src/packages) must not import.
const IO_MODULES = [...['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'http2', 'dgram', 'dns', 'tls', 'worker_threads'].flatMap((m) => [m, `node:${m}`]), 'better-sqlite3', 'dockerode']
  .map((name) => ({ name, allowTypeImports: true, message: 'Pure module: no file, process, network or database I/O (AGENTS.md §2).' }));
const LAYERS_WITH_IO = ['**/docker/*', '**/state/*', '**/lifecycle/*', '**/system/*', '**/bootstrap/*'];
// The packages files that do I/O on purpose (named, so a new one is a decision): store.ts writes the uploaded and
// downloaded packages, git.ts clones (execFile git), registry.ts asks image registries (fetch), catalog.ts and
// validate-folder.ts read a catalog or package folder from disk.
const PACKAGES_IO = ['src/packages/store.ts', 'src/packages/git.ts', 'src/packages/registry.ts', 'src/packages/catalog.ts', 'src/packages/validate-folder.ts'];

export default tseslint.config(
  { ignores: ['dist/**', 'web/dist/**', 'release/**', 'node_modules/**', 'coverage/**', 'test-results/**', 'playwright-report/**', '.harbor-dev/**', 'tmp/**', 'docs/evidence/**', 'local/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'off',
    },
  },
  // Issue #13: a switch over a union lists every member (end it with assertNever, src/assert-never.ts); a catch-all
  // default does not count, so a new member is a lint error wherever it is not handled. Needs type information.
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: false, allowDefaultCaseForExhaustiveSwitch: true }],
    },
  },
  // Issue #22: the module boundaries of AGENTS.md §2. Direct imports only (what an allowed module imports in turn is
  // its own business); type-only imports are allowed, they vanish at build time.
  {
    files: ['src/planner/**/*.ts', 'src/packages/**/*.ts'],
    ignores: PACKAGES_IO,
    rules: {
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-restricted-imports': ['error', { paths: IO_MODULES, patterns: [{ group: LAYERS_WITH_IO, allowTypeImports: true, message: 'Pure module: no Docker, database, lifecycle or host I/O (AGENTS.md §2).' }] }],
      'no-restricted-globals': ['error', { name: 'fetch', message: 'Pure module: no network (AGENTS.md §2).' }],
    },
  },
  {
    files: ['src/api/**/*.ts'],
    rules: {
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-restricted-imports': ['error', { patterns: [{ group: ['**/docker/*', 'dockerode'], allowTypeImports: true, message: 'Routes never touch Docker: plan → operation through the runner (AGENTS.md §2).' }] }],
    },
  },
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', fetch: 'readonly', URL: 'readonly', setTimeout: 'readonly', Buffer: 'readonly' } },
  },
);
