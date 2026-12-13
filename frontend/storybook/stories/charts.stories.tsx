import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { AllocationTreemap } from '@/components/charts/allocation-treemap';
import { CapacityBar } from '@/components/charts/capacity-bar';
import { CapacitySummary } from '@/components/charts/capacity-summary';
import { ChartEmptyState } from '@/components/charts/chart-empty-state';
import { RunPeaks } from '@/components/charts/run-peaks';
import { TimeWindow } from '@/components/charts/telemetry-series';
import { TrendChart } from '@/components/charts/trend-chart';
import type { ResourceHistoryGroup } from '@/types';

const meta = { title: 'Menagerie/Telemetry' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function AllocationExample({ over }: { over: boolean }) {
  const [selection, setSelection] = useState<string>();
  const budget = over ? 4096 : 8192;
  return (
    <article className="max-w-3xl space-y-3">
      <h1>Memory allocation</h1>
      <CapacitySummary
        demand={5632}
        budget={budget}
        physical={10240}
        remaining={budget - 5632}
      />
      <CapacityBar
        budget={budget}
        physical={10240}
        selection={selection}
        onSelect={setSelection}
        components={rows}
      />
      <AllocationTreemap
        budget={budget}
        selection={selection}
        onSelect={setSelection}
        components={rows}
        title="Memory placement"
      />
    </article>
  );
}
const rows = [
  {
    id: 'weights',
    label: 'Example model · weights',
    mib: 4096,
    group: 'model',
  },
  { id: 'kv', label: 'Example model · KV cache', mib: 1024, group: 'model' },
  { id: 'other', label: 'Other processes', mib: 512, kind: 'external' },
];
export const Capacity: Story = {
  render: () => <AllocationExample over={false} />,
};
export const OverBudget: Story = { render: () => <AllocationExample over /> };

const ts = 1_720_000_000;
const trend = [27, 33, 50, 56, 51, 61, 63, null, 52, 47].map((temp, i) => ({
  ts: ts + i * 2,
  temp,
}));
const lines = [
  { key: 'temp', label: 'GPU temperature', color: 'var(--chart-2)' },
];

function TrendsExample() {
  const [minutes, setMinutes] = useState(15);
  return (
    <section className="max-w-3xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1>Recent samples</h1>
        <TimeWindow minutes={minutes} change={setMinutes} />
      </div>
      <TrendChart
        label="GPU temperature"
        points={trend.slice(minutes === 5 ? -6 : 0)}
        lines={lines}
        format={(value) =>
          typeof value === 'number' ? `${value} °C` : 'Not reported'
        }
        maximum={100}
        limit={75}
      />
    </section>
  );
}
export const Trend: Story = { render: () => <TrendsExample /> };

const history: ResourceHistoryGroup = {
  artifact_id: 'fixture-model',
  model_name: 'Example model',
  profile_hash: 'fixture',
  run_count: 2,
  first_run_at: ts,
  last_run_at: ts + 100,
  gpu: { sample_count: 2, max_peak_mib: 8200, mean_peak_mib: 7690 },
  ram: { sample_count: 0, max_peak_mib: null, mean_peak_mib: null },
  runs: [
    {
      id: 'second',
      started_at: ts + 100,
      ended_at: ts + 150,
      outcome: 'stopped',
      peak_gpu_mib: 8200,
      peak_ram_mib: null,
    },
    {
      id: 'first',
      started_at: ts,
      ended_at: ts + 50,
      outcome: 'stopped',
      peak_gpu_mib: 7180,
      peak_ram_mib: null,
    },
  ],
};
export const History: Story = {
  render: () => (
    <div className="grid gap-4 md:grid-cols-2">
      <RunPeaks group={history} pool="gpu" />
      <RunPeaks group={history} pool="ram" />
    </div>
  ),
};
export const NoData: Story = {
  render: () => <ChartEmptyState label="No measurements yet" />,
};
