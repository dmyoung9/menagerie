import { useState } from 'react';
import { copyLink } from '@/lib/copy-link';

export function usePortableLinkAction(link?: string) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');
  const [shareFailed, setShareFailed] = useState(false);
  const data = { url: link };
  const canShare =
    !!link &&
    !shareFailed &&
    window.isSecureContext &&
    typeof navigator.share === 'function' &&
    (typeof navigator.canShare !== 'function' || navigator.canShare(data));

  async function copy() {
    if (!link) return;
    setStatus('ready');
    try {
      await copyLink(link);
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }

  async function share() {
    if (!canShare) return;
    try {
      await navigator.share(data);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setShareFailed(true);
      await copy();
    }
  }

  return { canShare, share, copy, status };
}
