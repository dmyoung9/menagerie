export interface RepositoryFolderNode<T> {
  kind: 'folder';
  key: string;
  path: string;
  name: string;
  children: RepositoryFileNode<T>[];
}

export type RepositoryFileNode<T> =
  | RepositoryFolderNode<T>
  | { kind: 'file'; key: string; path: string; name: string; row: T };

/**
 * Group already sorted/filtered rows by repository path without modifying
 * their identity. Siblings are ordered by their first appearance in the input.
 * A bundle is a single leaf; its members never become independent actions.
 */
export function buildRepositoryFileTree<T>(
  rows: readonly T[],
  pathOf: (row: T) => string,
  keyOf: (row: T) => string = pathOf,
): RepositoryFileNode<T>[] {
  const root: RepositoryFileNode<T>[] = [];
  const folders = new Map<string, RepositoryFolderNode<T>>();

  for (const row of rows) {
    const path = pathOf(row);
    const parts = path.split('/');
    let target = root;
    let name = path;

    // Keep malformed display paths as literal leaves. Never normalize a path,
    // interpret traversal segments, or use a display path to rewrite a row.
    if (parts.every((part) => part && part !== '.' && part !== '..')) {
      let folderPath = '';
      for (const part of parts.slice(0, -1)) {
        folderPath = folderPath ? folderPath + '/' + part : part;
        let folder = folders.get(folderPath);
        if (!folder) {
          folder = {
            kind: 'folder',
            key: 'folder:' + folderPath,
            path: folderPath,
            name: part,
            children: [],
          };
          folders.set(folderPath, folder);
          target.push(folder);
        }
        target = folder.children;
      }
      name = parts.at(-1) ?? path;
    }
    target.push({ kind: 'file', key: 'file:' + keyOf(row), path, name, row });
  }

  return root;
}

/** Flatten only visible nodes, with zero-based indentation and branch continuation. */
export function flattenRepositoryFileTree<T>(
  tree: readonly RepositoryFileNode<T>[],
  expandedPaths: ReadonlySet<string>,
  { expandAll = false }: { expandAll?: boolean } = {},
): { node: RepositoryFileNode<T>; depth: number; guides: boolean[] }[] {
  const result: {
    node: RepositoryFileNode<T>;
    depth: number;
    guides: boolean[];
  }[] = [];
  const stack = [{ nodes: tree, index: 0, guides: [] as boolean[] }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.nodes.length) {
      stack.pop();
      continue;
    }
    const node = frame.nodes[frame.index++];
    const guides =
      stack.length === 1
        ? frame.guides
        : [...frame.guides, frame.index < frame.nodes.length];
    result.push({ node, depth: stack.length - 1, guides });
    if (node.kind === 'folder' && (expandAll || expandedPaths.has(node.path))) {
      stack.push({ nodes: node.children, index: 0, guides });
    }
  }
  return result;
}
