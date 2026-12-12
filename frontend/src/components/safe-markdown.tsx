import { memo, useRef } from 'react';
import Markdown, { type Options } from 'react-markdown';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import rehypeSlug from 'rehype-slug';
import { CodeBlock } from '@/components/ui/code-block';
import './safe-markdown.css';
import { repoRawBaseFor, resolveSafeUrl } from './safe-markdown-core';

// Parse the mixed document, then sanitize the resultant tree before React
// ever sees it. Keep ordinary model-card markup, never author CSS, scripts,
// embedded browsing contexts, custom elements or form controls (except the
// sanitizer's disabled Markdown task-list checkbox).
const schema = {
  ...defaultSchema,
  clobberPrefix: 'hf-',
  tagNames: [
    'a',
    'b',
    'blockquote',
    'br',
    'code',
    'del',
    'details',
    'div',
    'dl',
    'dt',
    'dd',
    'em',
    'figure',
    'figcaption',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'i',
    'img',
    'input',
    'kbd',
    'li',
    'ol',
    'p',
    'pre',
    's',
    'section',
    'small',
    'span',
    'strong',
    'sub',
    'summary',
    'sup',
    'table',
    'tbody',
    'td',
    'th',
    'thead',
    'tr',
    'ul',
  ],
  strip: [
    ...(defaultSchema.strip ?? []),
    'style',
    'iframe',
    'object',
    'embed',
    'form',
    'svg',
    'math',
    'video',
    'audio',
  ],
};

const remarkPlugins: Options['remarkPlugins'] = [remarkFrontmatter, remarkGfm];
const rehypePlugins: Options['rehypePlugins'] = [
  [rehypeRaw, { tagfilter: true }],
  rehypeSlug,
  [rehypeSanitize, schema],
];

export const SafeMarkdownArticle = memo(function SafeMarkdownArticle({
  markdown,
  repo,
  revision,
  testId,
}: {
  markdown: string;
  repo: string;
  revision: string;
  testId?: string;
}) {
  const article = useRef<HTMLElement>(null);
  const base = repoRawBaseFor(repo, revision);
  return (
    <article
      ref={article}
      className="safe-markdown"
      data-testid={testId}
      aria-label={`Model README for ${repo}`}
    >
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={(url, key) =>
          resolveSafeUrl(url, key === 'src' ? 'image' : 'link', base) ??
          undefined
        }
        components={{
          a({ href, title, children, id }) {
            if (!href) return <span>{children}</span>;
            if (href.startsWith('#')) {
              return (
                <a
                  id={id}
                  href={href}
                  title={title}
                  className="safe-md-link"
                  onClick={(event) => {
                    event.preventDefault();
                    let target = href.slice(1);
                    try {
                      target = decodeURIComponent(target);
                    } catch {
                      return;
                    }
                    const root = article.current;
                    const destination =
                      root?.querySelector(
                        `[id="${CSS.escape('hf-' + target)}"]`,
                      ) ?? root?.querySelector(`[id="${CSS.escape(target)}"]`);
                    destination?.scrollIntoView({ block: 'start' });
                  }}
                >
                  {children}
                </a>
              );
            }
            return (
              <a
                href={href}
                title={title}
                target="_blank"
                rel="noreferrer noopener"
                className="safe-md-link"
              >
                {children}
              </a>
            );
          },
          img({ src, alt, title, width }) {
            if (!src)
              return alt ? <span className="safe-md-alt">{alt}</span> : null;
            const pixels = /^\d{1,4}$/.test(String(width))
              ? Number(width)
              : undefined;
            return (
              <img
                src={src}
                alt={alt ?? ''}
                title={title}
                width={pixels}
                loading="lazy"
                referrerPolicy="no-referrer"
                className="safe-md-image"
              />
            );
          },
          pre({ children, node }) {
            const code = node?.children[0];
            if (
              node?.children.length !== 1 ||
              code?.type !== 'element' ||
              code.tagName !== 'code' ||
              !code.children.every((child) => child.type === 'text')
            ) {
              return <pre>{children}</pre>;
            }
            const classes = code.properties.className;
            const tag = Array.isArray(classes)
              ? classes.find(
                  (value): value is string =>
                    typeof value === 'string' &&
                    /^language-[\w+-]{1,32}$/.test(value),
                )
              : undefined;
            const text = code.children.map((child) => child.value).join('');
            return (
              <CodeBlock
                className="safe-md-code-block"
                text={text}
                language={tag?.slice('language-'.length)}
                lineNumbers={Boolean(tag && text.trimEnd().includes('\n'))}
              />
            );
          },
          table({ children }) {
            return (
              <div className="safe-md-table">
                <table>{children}</table>
              </div>
            );
          },
        }}
      >
        {markdown}
      </Markdown>
    </article>
  );
});
