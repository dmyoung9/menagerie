import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const source = new URL('../../src/', import.meta.url);
const names = new Set();
for (const entry of await readdir(source, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
  const path = `${entry.parentPath}/${entry.name}`;
  const text = await readFile(path, 'utf8');
  if (!text.includes('lucide-react')) continue;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  for (const node of file.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      node.moduleSpecifier.text !== 'lucide-react' ||
      node.importClause?.isTypeOnly
    )
      continue;
    const imports = node.importClause?.namedBindings;
    if (!imports || !ts.isNamedImports(imports)) continue;
    for (const item of imports.elements) {
      if (!item.isTypeOnly) names.add((item.propertyName ?? item.name).text);
    }
  }
}
const keys = [...names].sort();
await writeFile(
  fileURLToPath(
    new URL('../stories/icon-registry.generated.ts', import.meta.url),
  ),
  '// Generated from the Lucide imports in the dashboard.\n' +
    `import { ${keys.join(', ')} } from 'lucide-react';\n` +
    `export const appIcons = { ${keys.join(', ')} } as const;\n`,
);
