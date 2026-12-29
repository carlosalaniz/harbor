import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Production build is served by the Harbor daemon from web/dist under a strict CSP
// (no inline scripts/styles). The dev server proxies the API to a running daemon and
// rewrites Origin/Host so the daemon's same-origin checks accept it.
const daemon = process.env['HARBOR_DEV_URL'] ?? 'http://localhost:18000';

// The npm packages whose code went into the console, for THIRD_PARTY_NOTICES (scripts/package.mjs reads the file and
// does not ship it). The whole module graph: a package whose code was dropped by the minifier is listed too.
function bundledPackages(): Plugin {
  return {
    name: 'harbor-bundled-packages',
    apply: 'build',
    generateBundle() {
      const dirs = new Set<string>();
      for (const id of this.getModuleIds()) {
        const dir = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id.replace(/^\0/, ''))?.[1];
        if (dir) dirs.add(path.relative(path.resolve(import.meta.dirname, '..'), dir));
      }
      this.emitFile({ type: 'asset', fileName: 'bundled-packages.json', source: JSON.stringify([...dirs].sort(), null, 2) });
    },
  };
}

// The operator guide as /guide.txt (#62): Settings → Help offers it when there is no internet. It is built with the
// console, so it is always the guide of this version, and the daemon serves it like any other file: plain text, no HTML.
function guideText(): Plugin {
  const read = () => readFileSync(path.resolve(import.meta.dirname, '../docs/OPERATOR_GUIDE.md'), 'utf8');
  return {
    name: 'harbor-guide-text',
    configureServer(server) {
      server.middlewares.use('/guide.txt', (_req, res) => void res.setHeader('content-type', 'text/plain; charset=utf-8').end(read()));
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'guide.txt', source: read() });
    },
  };
}

export default defineConfig(({ command }) => ({
  root: path.resolve(import.meta.dirname),
  plugins: [react(), bundledPackages(), guideText()],
  // Design mode (`pnpm dev:ui`) only exists on the dev server.
  resolve: { alias: command === 'build' ? [{ find: /^.*\/mock\/api$/, replacement: path.resolve(import.meta.dirname, 'src/mock/off.ts') }] : [] },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022', chunkSizeWarningLimit: 800 },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/v1': { target: daemon, changeOrigin: true, headers: { origin: daemon } },
      '/healthz': { target: daemon, changeOrigin: true },
    },
  },
}));
