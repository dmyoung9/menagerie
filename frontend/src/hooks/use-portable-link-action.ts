import { useState } from 'react';
import { copyLink } from '@/lib/copy-link';

export function usePortableLinkAction(link?: string) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');
  const [shareFailed, setShareFailed] = useState(false);
  // Web Share does not accept a custom protocol in the URL field.
  const data = { text: link };
  const canShare =
    !!link &&
    !shareFailed &&
    window.isSecureContext &&
    typeof navigator.share === 'function' &&
    (typeof navigator.canShare !== 'function' || navigator.canShare(data));

  async function shareOrCopy() {
    if (!link) return;
    setStatus('ready');
    if (canShare) {
      try {
        await navigator.share(data);
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError')
          return;
        setShareFailed(true);
      }
    }
    try {
      await copyLink(link);
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }

  return { canShare, shareOrCopy, status };
}
