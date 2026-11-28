/// <reference types="vitest/config" />
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { cspFor, headersFile, metaCspFor, SECURITY_HEADERS } from './security-headers.ts';

const root = import.meta.dirname;
/** '/' by default; '/lemma/' when built for GitHub Pages (BASE_PATH env). */
const base = process.env.BASE_PATH ?? '/';
if (!/^\/([A-Za-z0-9._-]+\/)*$/.test(base)) throw new Error(`Bad BASE_PATH: ${base}`);

/** Adds the CSP <meta> fallback to every built HTML page (not in dev: Vite dev needs inline styles). */
function cspMeta(): Plugin {
  return {
    name: 'lemma-csp-meta',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (_html, ctx) => [
        { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: metaCspFor(ctx.path.replace(/index\.html$/, '')) }, injectTo: 'head-prepend' },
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

/** `vite preview` serves the same headers as production, including the per-path CSP. */
function previewHeaders(): Plugin {
  return {
    name: 'lemma-preview-headers',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        let path = (req.url ?? '/').split(/[?#]/)[0]!;
        if (path.startsWith(base)) path = '/' + path.slice(base.length);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
        res.setHeader('Content-Security-Policy', cspFor(path));
        next();
      });
    },
  };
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
      // Each file's SHA-256 goes into sw.js; the service worker refuses cached files that do not match.
      const sha = (f: string) => createHash('sha256').update(readFileSync(join(outDir, f))).digest('base64');
      const precache = files.map((f) => ({ url: base + (f === '/index.html' ? '' : f.slice(1)), sha256: sha(f) }));
      const version = createHash('sha256').update(JSON.stringify(precache)).digest('hex').slice(0, 16);
      const template = readFileSync(join(root, 'scripts/sw-template.js'), 'utf8');
      writeFileSync(
        join(outDir, 'sw.js'),
        template
          .replace('__VERSION__', JSON.stringify(version))
          .replace('__BASE__', JSON.stringify(base))
          .replace('__PRECACHE__', JSON.stringify(precache)),
      );
    },
  };
}

export default defineConfig({
  base,
  plugins: [cspMeta(), deployFiles(), previewHeaders()],
  build: {
    target: 'es2022',
    sourcemap: false,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0, // no data: URLs for scripts/fonts; keeps CSP simple
    rolldownOptions: {
      input: {
        main: resolve(root, 'index.html'),
        signin: resolve(root, 'auth/google/index.html'),
      },
    },
  },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
