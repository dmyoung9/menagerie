export const go = (path: string) => {
  window.location.hash = '/' + path;
};
/** Hash URL for the addressable repository page, with optional revision and
 * return-to (used so "Back" lands where the user came from). */
export function repoPath(
  repo: string,
  opts?: { revision?: string; returnTo?: string; view?: 'about' },
): string {
  let path = 'models/repo/' + repo;
  const parts: string[] = [];
  if (opts?.revision)
    parts.push('revision=' + encodeURIComponent(opts.revision));
  if (opts?.view) parts.push('view=' + opts.view);
  if (opts?.returnTo)
    parts.push('returnTo=' + encodeURIComponent(opts.returnTo));
  if (parts.length) path += '?' + parts.join('&');
  return path;
}
/** Canonical Events URL. Older Activity paths are accepted by the app router. */
export function eventsPath({
  type,
  outcome,
  request,
  event,
  origin,
}: {
  type?: string;
  outcome?: string;
  request?: string;
  event?: number;
  origin?: number;
} = {}) {
  const query = new URLSearchParams();
  if (type) query.set('type', type);
  if (outcome) query.set('outcome', outcome);
  if (request) query.set('request', request);
  if (event != null) query.set('event', String(event));
  if (origin != null) query.set('origin', String(origin));
  return 'events' + (query.size ? '?' + query : '');
}

const navigationGuards: (() => Promise<boolean>)[] = [];
export function setNavigationGuard(guard: () => Promise<boolean>) {
  navigationGuards.push(guard);
  return () => {
    const index = navigationGuards.indexOf(guard);
    if (index !== -1) navigationGuards.splice(index, 1);
  };
}
export async function canNavigate() {
  for (const guard of [...navigationGuards].reverse()) {
    if (!(await guard())) return false;
  }
  return true;
}
