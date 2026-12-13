import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

const appUi = new URL('../../src/components/ui/', import.meta.url);
const stories = new URL('../stories/', import.meta.url);
const wrappers = new URL('../.storybook/', import.meta.url);
const modules = (await readdir(appUi)).filter((name) => name.endsWith('.tsx'));
const code = (
  await Promise.all([
    ...(await readdir(stories))
      .filter((name) => name.endsWith('.stories.tsx'))
      .map((name) => readFile(new URL(name, stories), 'utf8')),
    readFile(new URL('preview.tsx', wrappers), 'utf8'),
  ])
).join('\n');
const missing = modules.filter(
  (name) => !code.includes(`'@/components/ui/${name.slice(0, -4)}'`),
);
assert.deepEqual(
  missing,
  [],
  'Add a Storybook example for each shared UI primitive.',
);
console.log(
  `Catalog references every shared UI primitive (${modules.length} modules).`,
);
