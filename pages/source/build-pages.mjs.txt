import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { build } from 'vite';

const outDir = resolve('../build/pages');
await build({
  root: 'landing',
  configFile: false,
  envFile: false,
  base: './',
  publicDir: false,
  build: { outDir, emptyOutDir: true },
});
await writeFile(`${outDir}/.nojekyll`, '');
await copyFile('../LICENSE', `${outDir}/LICENSE.txt`);
await copyFile('node_modules/zod/LICENSE', `${outDir}/zod-license.txt`);
// Offer the exact corresponding source independently of the dashboard release.
const sources = [
  'build-pages.mjs',
  'package.json',
  'package-lock.json',
  'landing/index.html',
  'landing/style.css',
  'public/favicon.svg',
  'src/landing.ts',
  'src/share-links.ts',
];
for (const file of sources) {
  const target = `${outDir}/source/${file}.txt`;
  await mkdir(dirname(target), { recursive: true });
  await copyFile(file, target);
}
await writeFile(
  `${outDir}/source/index.txt`,
  `Menagerie share page (AGPL-3.0, see ../LICENSE.txt; Zod: ../zod-license.txt).
Save the files below without the final .txt in a frontend directory.
Save ../LICENSE.txt as ../LICENSE. Run npm ci and npm run build:pages from frontend.

${sources.map((file) => file + '.txt').join('\n')}
`,
);
