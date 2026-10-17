// Bundles the server (and the set-token CLI) into self-contained files so plugin installs need no
// `npm install`. dist/ is committed; rebuild with `npm run build` after any change under src/.
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'));

await build({
  entryPoints: { index: 'src/index.ts', 'set-token': 'src/set-token.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  minify: true,
  legalComments: 'none',
  define: { __OV_VERSION__: JSON.stringify(version) },
  // Some bundled CJS dependencies call require(); give the ESM bundle one.
  banner: {
    js: "import { createRequire as __ovCreateRequire } from 'node:module'; const require = __ovCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});
