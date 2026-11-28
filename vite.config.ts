/// <reference types="vitest/config" />
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { headersFile, META_CSP, SECURITY_HEADERS } from './security-headers.ts';

const root = import.meta.dirname;

/** Adds the CSP <meta> fallback to every built HTML page (not in dev: Vite dev needs inline styles). */
function cspMeta(): Plugin {
  return {
    name: 'lemma-csp-meta',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: () => [
        { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: META_CSP }, injectTo: 'head-prepend' },
      ],
    },
  };
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Writes dist/_headers and dist/sw.js (with a precache list of the exact build output). */
function deployFiles(): Plugin {
  let outDir = '';
  return {
    name: 'lemma-deploy-files',
    apply: 'build',
    configResolved(c) {
      outDir = resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      writeFileSync(join(outDir, '_headers'), headersFile());
      const files = walk(outDir)
        .map((f) => '/' + relative(outDir, f).split('\\').join('/'))
        .filter((f) => !['/_headers', '/sw.js', '/robots.txt'].includes(f) && !f.startsWith('/auth/') && !/\.(map|ttf|woff)$/.test(f))
        .sort();
      const hash = createHash('sha256');
      for (const f of files) hash.update(f).update(readFileSync(join(outDir, f)));
      const version = hash.digest('hex').slice(0, 16);
      const precache = files.map((f) => (f === '/index.html' ? '/' : f));
      const template = readFileSync(join(root, 'scripts/sw-template.js'), 'utf8');
      writeFileSync(
        join(outDir, 'sw.js'),
        template.replace('__VERSION__', JSON.stringify(version)).replace('__PRECACHE__', JSON.stringify(precache, null, 0)),
      );
    },
  };
}

export default defineConfig({
  plugins: [cspMeta(), deployFiles()],
  build: {
    target: 'es2022',
    sourcemap: false,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0, // no data: URLs for scripts/fonts; keeps CSP simple
    rolldownOptions: {
      input: {
        main: resolve(root, 'index.html'),
        callback: resolve(root, 'auth/callback/index.html'),
      },
    },
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true, headers: SECURITY_HEADERS },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
