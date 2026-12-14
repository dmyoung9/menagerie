import type { ReactNode } from 'react';
import { Check, CircleHelp, TriangleAlert, X } from 'lucide-react';
import { hasFileFitBadge } from '@/variant-fit';

const estimates = {
  fits: {
    label: 'Likely GPU fit',
    Icon: Check,
    color: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200',
  },
  offload: {
    label: 'Likely partial offload',
    Icon: TriangleAlert,
    color: 'border-amber-500/40 bg-amber-500/10 text-amber-200',
  },
  exceeds: {
    label: 'Unlikely to fit',
    Icon: X,
    color: 'border-red-500/40 bg-red-500/10 text-red-200',
  },
};

export function RepositoryFitBadge({
  quant,
  estimate,
  reason,
  showUnavailable = false,
}: {
  quant: string;
  estimate?: import('@/variant-fit').RepositoryWeightFit['kind'];
  reason?: string;
  showUnavailable?: boolean;
}) {
  const text = quant === 'Unknown' ? '—' : quant;
  const fit = hasFileFitBadge(estimate)
    ? estimates[estimate]
    : showUnavailable
      ? {
          label: 'Fit estimate unavailable',
          Icon: CircleHelp,
          color: 'border-border bg-muted text-muted-foreground',
        }
      : null;
  if (!fit) return text;
  return (
    <FitBadge fit={fit} reason={reason}>
      {text}
      <span className="sr-only"> · {fit.label}</span>
    </FitBadge>
  );
}

function FitBadge({
  fit: { label, Icon, color },
  reason,
  children,
}: {
  fit: (typeof estimates)[keyof typeof estimates];
  reason?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={
        'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-sans text-xs font-medium ' +
        color
      }
      title={reason ? label + ' · ' + reason : label}
    >
      <Icon className="size-3 shrink-0" aria-hidden="true" />
      {children}
    </span>
  );
}

export function RepositoryFitLegend() {
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
      aria-label="Model fit estimates"
    >
      <span className="font-medium text-foreground">Estimated fit</span>
      {Object.values(estimates).map((fit) => (
        <FitBadge key={fit.label} fit={fit}>
          {fit.label}
        </FitBadge>
      ))}
      <span>
        Uses one GPU, last measured free memory and a safety cushion, including
        a projector allowance if listed. Actual context and runtime can change
        fit.
      </span>
    </div>
  );
}
