import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { go } from '@/navigation';

export function ModelDetailHeader({
  title,
  eyebrow,
  detail,
  status,
  returnTo,
  backLabel,
  actions,
}: {
  title: string;
  eyebrow: string;
  detail?: ReactNode;
  status?: ReactNode;
  returnTo: string;
  backLabel: string;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-6 space-y-4">
      <a
        className="back-link"
        href={'#/' + returnTo}
        onClick={(event) => {
          if (
            event.button ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          go(returnTo);
        }}
      >
        <ArrowLeft size={16} /> {backLabel}
      </a>
      <div className="flex flex-wrap items-end justify-between gap-4 rounded-xl border bg-card px-5 py-5 sm:px-7">
        <div className="min-w-0 grow">
          <p className="text-xs font-medium text-muted-foreground">{eyebrow}</p>
          <h1 className="my-1 break-words">{title}</h1>
          {status && <div className="mt-1 mb-2">{status}</div>}
          {detail && (
            <div className="text-sm text-muted-foreground">{detail}</div>
          )}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </header>
  );
}
