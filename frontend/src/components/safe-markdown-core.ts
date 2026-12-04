/** Resolve sanitized model-card links and images against their source. */
export type MarkdownKind = 'link' | 'image';

const SAFE_SCHEMES = new Set(['http:', 'https:']);

const isScheme = (u: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(u.trim());

/**
 * Sanitize a link/image URL. Returns the resolved, scheme-safe URL, or `null`
 * when the URL is unsafe (javascript:, data:, file:, etc.) or unresolvable.
 * In-page anchors (`#...`) are returned as-is so the renderer's anchor
 * handler can intercept them without changing the route. Relative paths are
 * pinned to the repository raw base (`https://huggingface.co/<repo>/raw/<rev>/`).
 */
export function resolveSafeUrl(
  url: string,
  kind: MarkdownKind,
  rawBase: string,
): string | null {
  if (typeof url !== 'string') return null;
  const value = url.trim();
  if (!value) return null;
  if (value.startsWith('#')) return kind === 'link' ? value : null;
  if (isScheme(value)) {
    const lower = value.toLowerCase();
    if (
      lower.startsWith('javascript:') ||
      lower.startsWith('data:') ||
      lower.startsWith('file:')
    ) {
      return null;
    }
    if (lower.startsWith('http://') || lower.startsWith('https://'))
      return value;
    if (lower.startsWith('mailto:')) return kind === 'link' ? value : null;
    return null;
  }
  // Relative path: pin to the repository raw base. A leading slash is a
  // repository-root-relative path, not an origin reset, so strip it.
  const path = value.startsWith('/') ? value.slice(1) : value;
  if (!path) return null;
  try {
    const resolved = new URL(`${rawBase}${path}`, 'https://huggingface.co');
    return SAFE_SCHEMES.has(resolved.protocol) ? resolved.href : null;
  } catch {
    return null;
  }
}

/** The repository raw base used to pin relative links/images. */
export function repoRawBaseFor(repo: string, revision: string): string {
  const safeRepo = repo.replace(/([^/]+)/g, (segment) =>
    encodeURIComponent(segment),
  );
  return `https://huggingface.co/${safeRepo}/raw/${encodeURIComponent(revision)}/`;
}
