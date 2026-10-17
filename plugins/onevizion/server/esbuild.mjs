// Bundles the server into one self-contained file so plugin installs need no `npm install`.
// dist/ is committed; rebuild with `npm run build` after any change under src/.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  minify: true,
  legalComments: 'none',
  // Some bundled CJS dependencies call require(); give the ESM bundle one.
  banner: {
    js: "import { createRequire as __ovCreateRequire } from 'node:module'; const require = __ovCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});
