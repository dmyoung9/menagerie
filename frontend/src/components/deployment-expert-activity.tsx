import { ChoicePicker, PickerOption } from './choice-picker';
import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardTitle,
} from '@/components/ui/card';
import { isRecord } from '../ui';
import type { Deployment, JsonValue } from '../types';

type Layer = {
  layer: number;
  counts: [number, number][];
};
type ExpertSnapshot = {
  layers: Layer[];
  steps: number;
  experts: number;
  capturedAt: number;
};

const bounded = (value: unknown, lo: number, hi: number): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  lo <= value &&
  value <= hi;

function observation(value: JsonValue | undefined): ExpertSnapshot | undefined {
  if (!isRecord(value)) return;
  const {
    layers,
    sampled_steps: steps,
    experts_per_layer: experts,
    top_k: top,
    captured_at: capturedAt,
  } = value;
  if (
    !bounded(steps, 1, 128) ||
    !bounded(experts, 2, 512) ||
    !bounded(top, 1, Math.min(32, experts)) ||
    typeof capturedAt !== 'number' ||
    !Number.isFinite(capturedAt) ||
    capturedAt <= 0 ||
    capturedAt >= 4e9 ||
    !Array.isArray(layers) ||
    !bounded(layers.length, 1, 128)
  )
    return;
  const picked: Layer[] = [];
  const seen = new Set<number>();
  for (const item of layers) {
    if (!isRecord(item)) return;
    const { layer, counts } = item;
    if (
      !bounded(layer, 0, 255) ||
      seen.has(layer) ||
      !Array.isArray(counts) ||
      !bounded(counts.length, top, experts)
    )
      return;
    const expertIds = new Set<number>();
    const checked: [number, number][] = [];
    for (const pair of counts) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        !bounded(pair[0], 0, experts - 1) ||
        !bounded(pair[1], 1, steps) ||
        expertIds.has(pair[0])
      )
        return;
      checked.push([pair[0], pair[1]]);
      expertIds.add(pair[0]);
    }
    if (checked.reduce((sum, [, count]) => sum + count, 0) !== steps * top)
      return;
    seen.add(layer);
    picked.push({ layer, counts: checked });
  }
  return {
    layers: picked.sort((a, b) => a.layer - b.layer),
    steps,
    experts,
    capturedAt,
  };
}

function RoutingMap({
  value,
  layer,
  onSelect,
}: {
  value: ExpertSnapshot;
  layer: number;
  onSelect: (value: number) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    const ctx = element?.getContext('2d');
    if (!element || !ctx) return;
    const style = getComputedStyle(element);
    const empty = style.getPropertyValue('--muted') || '#222';
    const high = style.getPropertyValue('--sidebar-primary') || '#34d399';
    const outline = style.getPropertyValue('--foreground') || '#fff';
    const w = element.width / value.experts;
    const h = element.height / value.layers.length;
    ctx.clearRect(0, 0, element.width, element.height);
    ctx.fillStyle = empty;
    ctx.fillRect(0, 0, element.width, element.height);
    value.layers.forEach((row, i) => {
      for (const [expert, count] of row.counts) {
        ctx.fillStyle = high;
        ctx.globalAlpha = 0.15 + 0.85 * Math.sqrt(count / value.steps);
        ctx.fillRect(
          expert * w,
          i * h,
          Math.max(w - 0.4, 1),
          Math.max(h - 0.7, 1),
        );
      }
      if (row.layer === layer) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = outline;
        ctx.strokeRect(0.5, i * h + 0.5, element.width - 1, h - 1);
      }
    });
  }, [value, layer]);
  return (
    <div>
      <canvas
        ref={canvas}
        role="img"
        aria-label="Expert selection frequency. Rows are layers; columns are expert IDs. Use the Layer selection below for exact counts."
        width={1024}
        height={256}
        className="h-32 w-full cursor-crosshair rounded-md border bg-background"
        onPointerDown={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const index = Math.min(
            value.layers.length - 1,
            Math.max(
              0,
              Math.floor(
                ((event.clientY - rect.top) / rect.height) *
                  value.layers.length,
              ),
            ),
          );
          onSelect(value.layers[index].layer);
        }}
      />
      <p className="mt-1 flex justify-between gap-2 text-[10px] text-muted-foreground">
        <span>Expert 0</span>
        <span>Darker: fewer selections</span>
        <span>Expert {value.experts - 1}</span>
      </p>
    </div>
  );
}

export function DeploymentExpertActivity({
  deployment,
  delayed,
  liveAllowed = true,
}: {
  deployment: Deployment;
  delayed: boolean;
  liveAllowed?: boolean;
}) {
  const [layer, selectLayer] = useState<number>();
  const report = deployment.runtime_observation;
  const sample = observation(report?.expert_activity);
  const enabled =
    deployment.expert_activity_enabled ??
    deployment.profile_snapshot?.config['menagerie-expert-activity'] === true;
  if (!sample && !enabled) return null;
  const age = sample ? Date.now() / 1000 - sample.capturedAt : Infinity;
  const current =
    liveAllowed &&
    !delayed &&
    (deployment.inflight ?? 0) > 0 &&
    report?.residency === 'resident' &&
    age >= -2 &&
    age < 5;
  const selected =
    sample?.layers.find((row) => row.layer === layer) ?? sample?.layers[0];
  const top = selected
    ? [...selected.counts].sort(([a, x], [b, y]) => y - x || a - b).slice(0, 8)
    : [];
  return (
    <section aria-label="Expert activity" className="mb-5">
      <Card className="gap-0 p-4 sm:p-5">
        <CardContent className="space-y-4 p-0">
          <div className="flex flex-wrap justify-between gap-2">
            <div>
              <CardTitle>Expert activity</CardTitle>
              <CardDescription className="mt-1">
                Which experts the model selected during inference
              </CardDescription>
            </div>
            <Badge variant={current ? 'secondary' : 'outline'}>
              {current
                ? 'Live samples'
                : sample
                  ? 'Last recorded sample'
                  : 'No samples yet'}
            </Badge>
          </div>
          {sample && selected ? (
            <>
              <p className="text-xs text-muted-foreground">
                {sample.layers.length} routed layers observed · {sample.experts}{' '}
                experts per layer · {sample.steps} sampled steps
                {sample.layers[0].layer > 0 &&
                  ` · ${sample.layers[0].layer} leading dense layers omitted`}
              </p>
              <RoutingMap
                value={sample}
                layer={selected.layer}
                onSelect={selectLayer}
              />
              <div className="space-y-3 border-t pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-heading font-semibold">
                    Most selected in layer {selected.layer}
                  </h3>
                  <ChoicePicker
                    className="max-w-full rounded border bg-background px-2 py-1 text-xs"
                    aria-label="Layer"
                    value={selected.layer}
                    onValueChange={(value) => selectLayer(Number(value))}
                  >
                    {sample.layers.map(({ layer }) => (
                      <PickerOption value={layer} key={layer}>
                        Layer {layer}
                      </PickerOption>
                    ))}
                  </ChoicePicker>
                </div>
                <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8">
                  {top.map(([expert, count]) => (
                    <li
                      className="min-w-0 rounded-md border p-2 text-xs"
                      key={expert}
                    >
                      <strong className="block text-emerald-300">
                        Expert {expert}
                      </strong>
                      <span className="text-muted-foreground">
                        {count} of {sample.steps} steps
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <p className="text-xs text-muted-foreground">
                These are sampled routing choices, not CPU or GPU placement.
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              Waiting for this runtime to report sampled expert selections.
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
