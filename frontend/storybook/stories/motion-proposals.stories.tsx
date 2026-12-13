import type { Meta, StoryObj } from '@storybook/react-vite';
import { ArrowDownUp, Eye, Plus, RotateCcw } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ActivityEventMark } from '@/components/activity-appearance';
import { SegmentedPill, StatusBadge } from '@/components/label-patterns';
import { Button } from '@/components/ui/button';
import { ModelCard } from '@/ModelCard';

const meta = { title: 'Foundations/Motion proposals' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
type Mode = 'quiet' | 'spatial' | 'off';
type Surface = 'grid' | 'timeline';
type Sample = { before: Map<string, DOMRect>; replay: boolean; mode: Mode };

const ease = 'cubic-bezier(0.2, 0.75, 0.3, 1)';

function useMotionPreview(surface: Surface, reduce: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const running = useRef<Animation[]>([]);
  const [sample, setSample] = useState<Sample>();

  useLayoutEffect(() => {
    if (!sample || !root.current) return;
    running.current.forEach((animation) => animation.cancel());
    if (
      sample.mode === 'off' ||
      reduce ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      running.current = [];
      return;
    }
    const elements =
      root.current.querySelectorAll<HTMLElement>('[data-motion-item]');
    const animations = Array.from(elements).flatMap((element, index) => {
      const key = element.dataset.motionItem!;
      const before = sample.replay ? undefined : sample.before.get(key);
      const current = element.getBoundingClientRect();
      if (sample.mode === 'spatial' && before) {
        const x = before.left - current.left;
        const y = before.top - current.top;
        if (Math.abs(x) + Math.abs(y) < 1) return [];
        return [
          element.animate(
            [
              { transform: `translate(${x}px, ${y}px)` },
              { transform: 'translate(0, 0)' },
            ],
            { duration: surface === 'grid' ? 250 : 205, easing: ease },
          ),
        ];
      }
      if (surface === 'timeline' && before) return [];
      if (surface === 'timeline' && sample.replay && index > 0) return [];
      const lift =
        sample.mode === 'spatial'
          ? surface === 'grid'
            ? 7
            : -7
          : surface === 'grid'
            ? 3
            : 0;
      return [
        element.animate(
          [
            { opacity: 0, transform: `translateY(${lift}px)` },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          {
            duration: sample.mode === 'quiet' ? 135 : 180,
            delay:
              surface === 'grid' && sample.mode === 'quiet'
                ? Math.min(index, 4) * 22
                : surface === 'grid' &&
                    sample.mode === 'spatial' &&
                    !sample.replay
                  ? 65
                  : 0,
            easing: ease,
            fill: 'backwards',
          },
        ),
      ];
    });
    running.current = animations;
    return () => animations.forEach((animation) => animation.cancel());
  }, [sample, reduce, surface]);

  function run(mode: Mode, action: () => void, replay = false) {
    const before = new Map<string, DOMRect>();
    root.current
      ?.querySelectorAll<HTMLElement>('[data-motion-item]')
      .forEach((element) => {
        before.set(
          element.dataset.motionItem!,
          element.getBoundingClientRect(),
        );
      });
    action();
    setSample({ before, replay, mode });
  }
  return { root, run, stop: () => setSample(undefined) };
}

function MotionOptions({
  surface,
  mode,
  onChange,
  reduce,
  onReduce,
}: {
  surface: Surface;
  mode: Mode;
  onChange: (mode: Mode) => void;
  reduce: boolean;
  onReduce: () => void;
}) {
  const choices =
    surface === 'grid'
      ? { quiet: 'Cascade', spatial: 'Make room', off: 'Instant' }
      : { quiet: 'Fade in', spatial: 'Make room', off: 'Instant' };
  const notes =
    surface === 'grid'
      ? {
          quiet:
            'The new grid settles in with a light, short stagger. The layout changes immediately.',
          spatial:
            'Existing cards slide to their new slots. The new card fades in once they start to move.',
          off: 'Cards update immediately. Use this as the baseline.',
        }
      : {
          quiet:
            'New rows fade in. Existing rows get to their new positions immediately.',
          spatial:
            'The newest row enters from just above its slot. Existing rows slide into their new positions without fading.',
          off: 'Rows update immediately. Use this as the baseline.',
        };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedPill
          mode="single"
          label="Transition"
          value={mode}
          options={[
            { id: 'quiet', label: choices.quiet },
            { id: 'spatial', label: choices.spatial },
            { id: 'off', label: choices.off },
          ]}
          onChange={onChange}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-pressed={reduce}
          onClick={onReduce}
        >
          Reduce motion
        </Button>
      </div>
      <p className="mb-0 text-sm text-muted-foreground">{notes[mode]}</p>
    </div>
  );
}

const models = [
  {
    id: 'aurora',
    name: 'Aurora 8B',
    source: 'Northstar',
    modality: 'text',
    size: '4.9 GB',
  },
  {
    id: 'prism',
    name: 'Prism Vision 4B',
    source: 'Looking Glass',
    modality: 'image',
    size: '3.1 GB',
  },
  {
    id: 'lumen',
    name: 'Lumen Vision 2B',
    source: 'Daybreak',
    modality: 'image',
    size: '1.6 GB',
  },
  {
    id: 'echo',
    name: 'Echo Audio 3B',
    source: 'Soundbank',
    modality: 'audio',
    size: '2.5 GB',
  },
  {
    id: 'folio',
    name: 'Folio 12B',
    source: 'Northstar',
    modality: 'text',
    size: '7.1 GB',
  },
  {
    id: 'iris',
    name: 'Iris Vision 7B',
    source: 'Daybreak',
    modality: 'image',
    size: '5.4 GB',
  },
] as const;

const newModel = {
  id: 'nova',
  name: 'Nova Vision 6B',
  source: 'Looking Glass',
  modality: 'image',
  size: '4.2 GB',
} as const;

function GridPreview() {
  const [mode, setMode] = useState<Mode>('spatial');
  const [reduce, setReduce] = useState(false);
  const [reverse, setReverse] = useState(false);
  const [vision, setVision] = useState(false);
  const [added, setAdded] = useState(false);
  const motion = useMotionPreview('grid', reduce);
  const sorted = reverse ? [...models].reverse() : models;
  const rows = (added ? [newModel, ...sorted] : sorted).filter(
    (model) => !vision || model.modality === 'image',
  );

  return (
    <article className="space-y-4">
      <header className="space-y-1">
        <h1>Model card motion</h1>
        <p className="mb-0 text-sm text-muted-foreground">
          Simulate adding a model to the first slot, then reset and replay. Use
          the same action in each mode to compare.
        </p>
      </header>
      <MotionOptions
        surface="grid"
        mode={mode}
        onChange={setMode}
        reduce={reduce}
        onReduce={() => {
          motion.stop();
          setReduce(!reduce);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          onClick={() => motion.run(mode, () => setAdded(!added))}
        >
          {added ? (
            <RotateCcw aria-hidden="true" />
          ) : (
            <Plus aria-hidden="true" />
          )}
          {added ? 'Reset new model' : 'Simulate new model'}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => motion.run(mode, () => setReverse(!reverse))}
        >
          <ArrowDownUp aria-hidden="true" /> Reverse order
        </Button>
        <Button
          type="button"
          variant="outline"
          aria-pressed={vision}
          onClick={() => motion.run(mode, () => setVision(!vision))}
        >
          <Eye aria-hidden="true" /> Vision only
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => motion.run(mode, () => {}, true)}
        >
          <RotateCcw aria-hidden="true" /> Replay entrance
        </Button>
      </div>
      <p role="status" className="mb-0 text-xs text-muted-foreground">
        {rows.length} sample models
      </p>
      <div
        ref={motion.root}
        aria-label="Sample model grid"
        className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-3"
      >
        {rows.map((model) => (
          <div key={model.id} data-motion-item={model.id} className="min-w-0">
            <ModelCard
              name={model.name}
              source={model.source}
              facts={[
                { label: 'Format', value: 'GGUF' },
                { label: 'Size', value: model.size },
              ]}
              hints={[{ input: [model.modality] }]}
              actions={
                <Button size="sm" variant="outline" disabled>
                  Details
                </Button>
              }
            />
          </div>
        ))}
      </div>
    </article>
  );
}

const timeline = [
  {
    id: 'r18',
    type: 'request',
    title: 'Inference request',
    detail: 'Aurora 8B · 512 tokens',
    time: '10:42 AM',
    badge: 'success',
  },
  {
    id: 'd17',
    type: 'download',
    title: 'Model download',
    detail: 'Prism Vision 4B · 3.1 GB',
    time: '10:36 AM',
    badge: 'success',
  },
  {
    id: 'e16',
    type: 'deployment',
    title: 'Deployment started',
    detail: 'Aurora 8B · llama.cpp',
    time: '10:21 AM',
    badge: 'success',
  },
  {
    id: 'r15',
    type: 'request',
    title: 'Inference request',
    detail: 'Folio 12B · client closed the request',
    time: '10:14 AM',
    badge: 'cancelled',
  },
] as const;

function TimelinePreview() {
  const [mode, setMode] = useState<Mode>('quiet');
  const [reduce, setReduce] = useState(false);
  const [added, setAdded] = useState(false);
  const [requests, setRequests] = useState(false);
  const motion = useMotionPreview('timeline', reduce);
  const rows = (
    added
      ? [
          {
            id: 'r19',
            type: 'request',
            title: 'Inference request',
            detail: 'Aurora 8B · 768 tokens',
            time: '10:43 AM',
            badge: 'success',
          } as const,
          ...timeline,
        ]
      : timeline
  ).filter((row) => !requests || row.type === 'request');

  return (
    <article className="space-y-4">
      <header className="space-y-1">
        <h1>Timeline row motion</h1>
        <p className="mb-0 text-sm text-muted-foreground">
          Simulate a new event at the top or filter the list. No automatic
          updates; nothing in your real timeline changes.
        </p>
      </header>
      <MotionOptions
        surface="timeline"
        mode={mode}
        onChange={setMode}
        reduce={reduce}
        onReduce={() => {
          motion.stop();
          setReduce(!reduce);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => motion.run(mode, () => setAdded(!added))}
        >
          {added ? (
            <RotateCcw aria-hidden="true" />
          ) : (
            <Plus aria-hidden="true" />
          )}{' '}
          {added ? 'Reset event' : 'Simulate new event'}
        </Button>
        <Button
          type="button"
          variant="outline"
          aria-pressed={requests}
          onClick={() => motion.run(mode, () => setRequests(!requests))}
        >
          Requests only
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => motion.run(mode, () => {}, true)}
        >
          <RotateCcw aria-hidden="true" /> Replay newest row
        </Button>
      </div>
      <p role="status" className="mb-0 text-xs text-muted-foreground">
        {rows.length} sample events
      </p>
      <div ref={motion.root} className="relative max-w-2xl">
        <div
          aria-hidden="true"
          className="absolute top-3 bottom-3 left-3.5 w-px bg-border"
        />
        <ol className="space-y-2" aria-label="Sample timeline">
          {rows.map((row) => (
            <li
              key={row.id}
              data-motion-item={row.id}
              className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-2"
            >
              <ActivityEventMark type={row.type} />
              <div className="min-w-0 rounded-lg border bg-card p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h2 className="min-w-0 text-sm">{row.title}</h2>
                  <div className="flex items-center gap-2">
                    <StatusBadge tone={row.badge}>
                      {row.badge === 'success' ? 'Done' : 'Cancelled'}
                    </StatusBadge>
                    <time className="whitespace-nowrap text-xs text-muted-foreground">
                      {row.time}
                    </time>
                  </div>
                </div>
                <p className="mb-0 text-xs text-muted-foreground">
                  {row.detail}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </article>
  );
}

export const ModelGrid: Story = { render: () => <GridPreview /> };
export const EventTimeline: Story = { render: () => <TimelinePreview /> };
