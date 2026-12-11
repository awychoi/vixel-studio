/* Build the vendored CodeMirror 6 bundle.
 *
 * The studio ships plain ES modules and no runtime package manager, so the
 * editor is built once into web/vendor/codemirror.js and committed. Rebuild it
 * only when upgrading CodeMirror:
 *
 *   npm install --prefix tools/editor
 *   npm run --prefix tools/editor build
 */
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const outfile = fileURLToPath(new URL('../../web/vendor/codemirror.js', import.meta.url));

const banner = `/*! CodeMirror 6 (MIT) — vendored for Vixel Studio.
 * Source: @codemirror/view@6.44.3, state@6.7.6, language@6.13.1,
 * commands@6.11.2, lang-xml@6.1.0, @lezer/highlight@1.2.5.
 * Rebuild: npm install --prefix tools/editor && npm run --prefix tools/editor build
 */`;

await build({
  stdin: {
    contents: `
      export * from '@codemirror/view';
      export * from '@codemirror/state';
      export * from '@codemirror/language';
      export * from '@codemirror/commands';
      export * from '@codemirror/lang-xml';
      export * from '@lezer/highlight';
    `,
    resolveDir: here,
    sourcefile: 'vendor-entry.js',
  },
  bundle: true,
  format: 'esm',
  minify: true,
  legalComments: 'none',
  banner: { js: banner },
  outfile,
});

console.log(`wrote ${outfile}`);
