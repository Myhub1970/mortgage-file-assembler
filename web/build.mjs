// Bundle the app into ../app so GitHub Pages can serve it as static files.
// Every library is bundled or copied here, so the page loads nothing from other sites.
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '../app');
const pdfjs = path.join(here, 'node_modules/pdfjs-dist');
const watch = process.argv.includes('--watch');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const copyStatic = () => {
  cpSync(path.join(here, 'src/index.html'), path.join(out, 'index.html'));
  cpSync(path.join(here, 'src/styles.css'), path.join(out, 'styles.css'));
};
copyStatic();
cpSync(path.join(pdfjs, 'build/pdf.worker.min.mjs'), path.join(out, 'pdf.worker.min.mjs'));
cpSync(path.join(pdfjs, 'cmaps'), path.join(out, 'cmaps'), { recursive: true });
cpSync(path.join(pdfjs, 'standard_fonts'), path.join(out, 'standard_fonts'), { recursive: true });
cpSync(path.join(pdfjs, 'wasm'), path.join(out, 'wasm'), { recursive: true });
// Tell GitHub Pages not to run Jekyll on this folder.
writeFileSync(path.join(out, '.nojekyll'), '');

const options = {
  entryPoints: [path.join(here, 'src/main.js')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  legalComments: 'linked',
  outfile: path.join(out, 'app.js'),
  logLevel: 'info',
};

if (watch) {
  const ctx = await esbuild.context({ ...options, plugins: [{ name: 'static', setup: (b) => b.onEnd(copyStatic) }] });
  await ctx.watch();
} else {
  await esbuild.build(options);
}
