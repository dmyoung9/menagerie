import { parsePortableLink } from './share-links';

function render() {
  // Some messaging apps append tracking parameters before the fragment.
  const link = location.origin + location.pathname + location.hash;
  const share = parsePortableLink(link);
  const open = document.querySelector<HTMLAnchorElement>('#open')!;
  const copy = document.querySelector('button')!;
  const field = document.querySelector('input')!;
  const summary = document.querySelector('#summary')!;
  const title = document.querySelector('h1')!;
  const kind = document.querySelector('#kind')!;
  document.querySelector<HTMLElement>('#actions')!.hidden = !share;
  open.removeAttribute('href');
  copy.textContent = 'Copy link';
  field.hidden = true;
  field.value = '';
  if (!share) {
    kind.textContent = '';
    title.textContent = location.hash
      ? 'Invalid share link'
      : 'Menagerie shares';
    summary.textContent = location.hash
      ? 'This link is incomplete or unsupported. Ask the sender for a new link.'
      : 'Open a full model or deployment link from Menagerie to preview it here.';
    return;
  }
  const deployment = share.deployment;
  kind.textContent = deployment ? 'Shared deployment' : 'Shared model';
  title.textContent = deployment?.name ?? share.repo;
  summary.textContent = [
    deployment && share.repo,
    deployment?.model.variant,
    deployment?.runtime.engine,
    deployment?.runtime.version,
    share.revision
      ? 'Revision ' + share.revision.slice(0, 12)
      : 'Latest revision',
  ]
    .filter(Boolean)
    .join(' · ');
  open.href = share.uri;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(link);
      if (location.hash === new URL(link).hash)
        copy.textContent = 'Link copied';
    } catch {
      if (location.hash !== new URL(link).hash) return;
      field.value = link;
      field.hidden = false;
      field.select();
    }
  };
}

window.addEventListener('hashchange', render);
render();
