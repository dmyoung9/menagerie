import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { CodeLanguage, CodeToken } from './code-block-highlight';
import './code-block.css';

const aliases = new Map<string, CodeLanguage>([
  ['bash', 'bash'],
  ['sh', 'bash'],
  ['shell', 'bash'],
  ['zsh', 'bash'],
  ['json', 'json'],
  ['python', 'python'],
  ['py', 'python'],
  ['javascript', 'javascript'],
  ['js', 'javascript'],
  ['typescript', 'typescript'],
  ['ts', 'typescript'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['html', 'xml'],
  ['xml', 'xml'],
  ['powershell', 'powershell'],
  ['ps1', 'powershell'],
  ['diff', 'diff'],
]);
const MAX_HIGHLIGHT_LENGTH = 24_000;
const MAX_NUMBERED_LINES = 600;

function tokensByLine(tokens: CodeToken[]) {
  const lines: CodeToken[][] = [[]];
  for (const token of tokens) {
    token.text.split('\n').forEach((part, index) => {
      if (index) lines.push([]);
      if (part) lines.at(-1)?.push({ text: part, classes: token.classes });
    });
  }
  return lines;
}

function renderTokens(tokens: CodeToken[]) {
  return tokens.map(({ text, classes }, index) =>
    classes ? (
      <span key={index} className={classes}>
        {text}
      </span>
    ) : (
      text
    ),
  );
}

async function copySource(text: string) {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // HTTP on a local network may not expose the Clipboard API.
  const input = document.createElement('textarea');
  const focused = document.activeElement;
  input.value = text;
  input.readOnly = true;
  input.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  document.body.append(input);
  try {
    input.select();
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally {
    input.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function CodeBlock({
  text,
  title,
  language,
  copyLabel = 'Copy code',
  defaultWrap = false,
  followTail = false,
  lineNumbers = false,
  placeholder,
  className = '',
}: {
  text: string;
  title?: string;
  language?: string;
  copyLabel?: string;
  defaultWrap?: boolean;
  followTail?: boolean;
  lineNumbers?: boolean;
  placeholder?: string;
  className?: string;
}) {
  const contentId = useId();
  const content = useRef<HTMLPreElement>(null);
  const atTail = useRef(true);
  const [wrap, setWrap] = useState(defaultWrap);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();
  const [highlight, setHighlight] = useState<{
    lang: CodeLanguage;
    source: string;
    tokens: CodeToken[];
  }>();
  const lang = language && aliases.get(language.toLowerCase());
  // Follow within the viewer only, and only until the reader scrolls away.
  useLayoutEffect(() => {
    if (followTail && atTail.current && content.current) {
      content.current.scrollTop = content.current.scrollHeight;
    }
  }, [followTail, text, wrap]);

  useEffect(() => {
    if (!lang || !text || text.length > MAX_HIGHLIGHT_LENGTH) return;
    let current = true;
    void import('./code-block-highlight')
      .then(({ highlightCode }) => highlightCode(text, lang))
      .then((tokens) => {
        if (current && tokens.map((token) => token.text).join('') === text) {
          setHighlight({ lang, source: text, tokens });
        }
      })
      .catch(() => {
        // An unavailable grammar or chunk must not hide the plain source.
      });
    return () => {
      current = false;
    };
  }, [lang, text]);

  useEffect(() => {
    if (!copyStatus) return;
    const timeout = setTimeout(() => setCopyStatus(undefined), 2200);
    return () => clearTimeout(timeout);
  }, [copyStatus]);

  const tokens =
    highlight?.lang === lang && highlight?.source === text
      ? highlight.tokens
      : undefined;
  const numbered =
    lineNumbers && text.length <= MAX_HIGHLIGHT_LENGTH
      ? tokensByLine(tokens ?? [{ text }])
      : undefined;
  const lines =
    numbered && numbered.length <= MAX_NUMBERED_LINES ? numbered : undefined;

  return (
    <div className={`shared-code-block ${className}`} data-slot="code-block">
      <div className="shared-code-header">
        <span className="shared-code-title">{title || language || 'Code'}</span>
        <div className="shared-code-actions">
          <Button
            type="button"
            variant="ghost"
            size="icon-lg"
            title="Wrap lines"
            aria-label="Wrap lines"
            aria-controls={contentId}
            aria-pressed={wrap}
            onClick={() => setWrap((value) => !value)}
          >
            <WrapText aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="lg"
            title={copyLabel}
            aria-label={copyLabel}
            disabled={!text}
            onClick={async () => {
              try {
                await copySource(text);
                setCopyStatus('copied');
              } catch {
                setCopyStatus('failed');
              }
            }}
          >
            {copyStatus === 'copied' ? (
              <Check aria-hidden />
            ) : (
              <Copy aria-hidden />
            )}
            {copyStatus === 'copied' ? 'Copied' : 'Copy'}
          </Button>
          <span className="sr-only" role="status">
            {copyStatus === 'copied'
              ? 'Copied'
              : copyStatus === 'failed'
                ? 'Copy failed. Select the text to copy it.'
                : ''}
          </span>
        </div>
      </div>
      <pre
        ref={followTail ? content : undefined}
        onScroll={
          followTail
            ? ({ currentTarget }) => {
                const { scrollHeight, scrollTop, clientHeight } = currentTarget;
                atTail.current = scrollHeight - scrollTop - clientHeight <= 4;
              }
            : undefined
        }
        id={contentId}
        className="shared-code-content"
        role="region"
        tabIndex={0}
        aria-label={title || (language ? `${language} code` : 'Code')}
        dir="ltr"
        data-wrap={wrap}
        data-numbered={Boolean(lines)}
      >
        <code>
          {lines
            ? lines.map((line, index) => (
                <span
                  className="shared-code-line"
                  data-line={index + 1}
                  key={index}
                >
                  {renderTokens(line)}
                  {index < lines.length - 1 ? '\n' : ''}
                </span>
              ))
            : tokens
              ? renderTokens(tokens)
              : text || placeholder}
        </code>
      </pre>
      {copyStatus === 'failed' && (
        <p className="shared-code-copy-error">
          Copy failed. Select the text to copy it.
        </p>
      )}
    </div>
  );
}
