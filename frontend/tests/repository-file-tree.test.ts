import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRepositoryFileTree,
  flattenRepositoryFileTree,
} from '../src/repository-file-tree.ts';

const build = (paths: string[]) =>
  buildRepositoryFileTree(paths, (path) => path);
const rowsAt = (
  tree: ReturnType<typeof build>,
  open: string[] = [],
  expandAll = false,
) =>
  flattenRepositoryFileTree(tree, new Set(open), { expandAll }).map(
    ({ node, depth }) => [node.kind, node.path, depth],
  );

test('repository folders collapse independently and retain complete leaf paths', () => {
  const input = [
    'README.md',
    'decoders/dong/config.json',
    'decoders/dong/model.safetensors',
    'decoders/emerald/config.json',
    'tokenizer/config.json',
  ];
  const tree = build(input);
  assert.deepEqual(rowsAt(tree), [
    ['file', 'README.md', 0],
    ['folder', 'decoders', 0],
    ['folder', 'tokenizer', 0],
  ]);
  assert.deepEqual(rowsAt(tree, ['decoders', 'decoders/dong']), [
    ['file', 'README.md', 0],
    ['folder', 'decoders', 0],
    ['folder', 'decoders/dong', 1],
    ['file', 'decoders/dong/config.json', 2],
    ['file', 'decoders/dong/model.safetensors', 2],
    ['folder', 'decoders/emerald', 1],
    ['folder', 'tokenizer', 0],
  ]);
  assert.equal(
    flattenRepositoryFileTree(tree, new Set(), { expandAll: true })[3].node
      .name,
    'config.json',
  );
});

test('filtered tree exposes ancestors and groups already-sorted rows deterministically', () => {
  const tree = build(['b/z.txt', 'root.txt', 'a/q.txt', 'b/y.txt']);
  assert.deepEqual(rowsAt(tree, [], true), [
    ['folder', 'b', 0],
    ['file', 'b/z.txt', 1],
    ['file', 'b/y.txt', 1],
    ['file', 'root.txt', 0],
    ['folder', 'a', 0],
    ['file', 'a/q.txt', 1],
  ]);
  assert.deepEqual(rowsAt(build(['b/y.txt']), [], true), [
    ['folder', 'b', 0],
    ['file', 'b/y.txt', 1],
  ]);
  assert.deepEqual(rowsAt(build([]), [], true), []);
});

test('bundles stay atomic and keys distinguish a folder from a same-name leaf', () => {
  const bundle = {
    id: 'snapshot',
    name: 'nested',
    members: ['nested/one', 'nested/two'],
  };
  const child = { id: 'config', name: 'nested/config', members: [] };
  const tree = buildRepositoryFileTree(
    [bundle, child],
    (row) => row.name,
    (row) => row.id,
  );
  assert.deepEqual(
    flattenRepositoryFileTree(tree, new Set(), { expandAll: true }).map(
      ({ node }) => node.key,
    ),
    ['file:snapshot', 'folder:nested', 'file:config'],
  );
  const first = tree[0];
  assert.equal(first.kind, 'file');
  assert.equal(first.row, bundle);
});

test('malformed input stays an exact literal leaf, not a path traversal', () => {
  const paths = ['', '/b', 'a//c', 'a/../b', './x', 'trail/', 'a\\b'];
  const tree = build(paths);
  assert.deepEqual(
    tree.map((row) => [row.kind, row.path, row.name]),
    paths.map((path) => ['file', path, path]),
  );
});

test('branch guides continue across expanded children and end at the last sibling', () => {
  const guidesFor = (paths: string[]) =>
    flattenRepositoryFileTree(build(paths), new Set(), { expandAll: true }).map(
      ({ node, guides }) => [node.path, guides],
    );
  assert.deepEqual(
    guidesFor([
      'decoders/dong/config.json',
      'decoders/dong/model.gguf',
      'decoders/other/config.json',
      'README.md',
    ]),
    [
      ['decoders', []],
      ['decoders/dong', [true]],
      ['decoders/dong/config.json', [true, true]],
      ['decoders/dong/model.gguf', [true, false]],
      ['decoders/other', [false]],
      ['decoders/other/config.json', [false, false]],
      ['README.md', []],
    ],
  );
  assert.deepEqual(guidesFor(['decoders/dong/config.json']), [
    ['decoders', []],
    ['decoders/dong', [false]],
    ['decoders/dong/config.json', [false, false]],
  ]);
});
