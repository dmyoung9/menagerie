import { createLowlight } from 'lowlight';
import type { LanguageFn } from 'highlight.js';

const grammars = {
  bash: () => import('highlight.js/lib/languages/bash'),
  json: () => import('highlight.js/lib/languages/json'),
  python: () => import('highlight.js/lib/languages/python'),
  javascript: () => import('highlight.js/lib/languages/javascript'),
  typescript: () => import('highlight.js/lib/languages/typescript'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
  xml: () => import('highlight.js/lib/languages/xml'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  diff: () => import('highlight.js/lib/languages/diff'),
} satisfies Record<string, () => Promise<{ default: LanguageFn }>>;

export type CodeLanguage = keyof typeof grammars;
export type CodeToken = { text: string; classes?: string };
const highlighter = createLowlight();
const pending = new Map<CodeLanguage, Promise<void>>();

export async function highlightCode(
  source: string,
  language: CodeLanguage,
): Promise<CodeToken[]> {
  if (!highlighter.registered(language)) {
    let request = pending.get(language);
    if (!request) {
      request = grammars[language]()
        .then(({ default: grammar }) => highlighter.register(language, grammar))
        .finally(() => pending.delete(language));
      pending.set(language, request);
    }
    await request;
  }

  // Convert grammar output into React text nodes and fixed token classes.
  // Never inject HTML, even when the source is a publisher's code example.
  const tokens: CodeToken[] = [];
  const root = highlighter.highlight(language, source);
  function collect(nodes: typeof root.children, classes?: string) {
    for (const node of nodes) {
      if (node.type === 'text') {
        tokens.push(
          classes ? { text: node.value, classes } : { text: node.value },
        );
      }
      if (node.type === 'element') {
        const kinds = node.properties.className;
        const next = Array.isArray(kinds)
          ? kinds.filter(
              (c): c is string =>
                typeof c === 'string' && /^hljs-[a-z_-]+$/.test(c),
            )
          : [];
        collect(node.children, next.length > 0 ? next.join(' ') : classes);
      }
    }
  }
  collect(root.children);
  return tokens;
}
