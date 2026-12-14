import { useEffect, useState } from 'react';
import type { HostSnapshot } from '@/types';
import { variantBudget } from '@/variant-fit';

type FitSnapshot = {
  scope: string;
  host: HostSnapshot;
  checkedAt: number;
  measuredAt: number;
};

/** Display estimates only. Downloads and deployments must validate live state. */
export function useFileFitSnapshot(
  scope: string | null,
  host: HostSnapshot | undefined,
  gpuHeadroomMiB?: number,
  sampleSeconds?: number,
) {
  const [snapshot, setSnapshot] = useState<FitSnapshot>();
  useEffect(() => {
    if (scope === null) {
      setSnapshot(undefined);
      return;
    }
    const checkedAt = Date.now();
    const measuredAt = host?.ts;
    if (
      !host ||
      measuredAt === undefined ||
      !variantBudget(host, gpuHeadroomMiB, sampleSeconds, checkedAt)
    )
      return;
    setSnapshot((previous) =>
      previous?.scope === scope && previous.measuredAt >= measuredAt
        ? previous
        : { scope, host, checkedAt, measuredAt },
    );
  }, [scope, host, gpuHeadroomMiB, sampleSeconds]);
  return snapshot?.scope === scope ? snapshot : undefined;
}
