import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Cpu, CpuAi, KeyRound, Server } from 'lucide-react';
import { CardAdvanced } from '@/components/card-advanced';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { OptionPicker } from '@/components/option-picker';
import {
  InstalledCapabilityEvidence,
  InstalledModelCard,
} from '@/components/installed-model-card';
import {
  RepositoryFitBadge,
  RepositoryFitLegend,
} from '@/components/repository-fit-badge';
import { SafeMarkdownArticle } from '@/components/safe-markdown';
import { SettingsSection } from '@/components/settings-section';
import { SignInRequiredBadge } from '@/components/sign-in-required-badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from '@/components/ui/sidebar';
import { UsageBreakdown } from '@/components/usage-breakdown';
import { CopyButton, Empty, Field, Status, Tabs } from '@/components/workspace';

const meta = { title: 'Menagerie/Shared patterns' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function ResponsivePickers() {
  const [engine, setEngine] = useState('llama');
  const [quant, setQuant] = useState('q4');
  const [largeValues, setLargeValues] = useState('build-1');
  return (
    <section className="max-w-lg space-y-4">
      <h1>Responsive pickers</h1>
      <p className="text-muted-foreground">
        Choices explain why they’re disabled. A long list adds search.
      </p>
      <Field label="Engine">
        <ChoicePicker
          label="Choose engine"
          value={engine}
          onValueChange={setEngine}
        >
          <PickerOption value="llama">llama.cpp</PickerOption>
          <PickerOption value="prism">Prism</PickerOption>
          <PickerOption
            value="missing"
            disabled
            reason="Install this build first."
          >
            Experimental build
          </PickerOption>
        </ChoicePicker>
      </Field>
      <Field label="Model files">
        <OptionPicker
          label="Choose model files"
          value={quant}
          onChange={setQuant}
          fullWidth
          options={[
            ['q4', 'Q4_K_M (4.1 GiB)'],
            ['q8', 'Q8_0 (7.8 GiB)'],
            ['missing', 'F16 (14.4 GiB)', true, 'Not downloaded'],
          ]}
        />
      </Field>
      <Field label="Release">
        <OptionPicker
          label="Choose release"
          value={largeValues}
          onChange={setLargeValues}
          fullWidth
          options={Array.from(
            { length: 15 },
            (_, index) =>
              [`build-${index + 1}`, `Example build ${index + 1}`] as const,
          )}
        />
      </Field>
    </section>
  );
}
export const Pickers: Story = { render: () => <ResponsivePickers /> };

function TabsExample() {
  const [value, setValue] = useState('Installed');
  return (
    <section className="space-y-3">
      <h1>Models</h1>
      <Tabs
        items={['Installed', 'Discover']}
        value={value}
        onChange={setValue}
        label="Model views"
      />
      <Empty
        title={
          value === 'Installed' ? 'No installed models' : 'No matching models'
        }
      >
        <Button variant="outline" onClick={() => setValue('Discover')}>
          Browse models
        </Button>
      </Empty>
    </section>
  );
}
export const ViewsAndEmptyStates: Story = { render: () => <TabsExample /> };

export const StatusAndFit: Story = {
  render: () => (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {[
          'Ready',
          'Loaded',
          'Stopped',
          'Queued',
          'Loading',
          'Unloading',
          'Failed',
        ].map((value) => (
          <Status value={value} key={value} />
        ))}
        <SignInRequiredBadge />
      </div>
      <div className="flex flex-wrap gap-2">
        <RepositoryFitBadge quant="Q4_K_M" estimate="fits" />
        <RepositoryFitBadge quant="Q8_0" estimate="offload" />
        <RepositoryFitBadge quant="F16" estimate="exceeds" />
        <RepositoryFitBadge quant="Unknown" showUnavailable />
      </div>
      <RepositoryFitLegend />
    </div>
  ),
};

export const Configuration: Story = {
  render: () => (
    <div className="max-w-lg space-y-4">
      <SettingsSection
        name="generation"
        title="Generation"
        description="Model-specific defaults"
      >
        <Field label="Temperature">
          <Input type="number" defaultValue="0.7" step="0.1" />
        </Field>
        <CardAdvanced
          overrides={['top-p']}
          hint="Only override settings you need to change."
        >
          <Field label="Top-p">
            <Input type="number" defaultValue="0.9" step="0.05" />
          </Field>
        </CardAdvanced>
      </SettingsSection>
      <SettingsSection
        name="credentials"
        title="Connection details"
        summary={<KeyRound className="size-4" />}
        collapsible
        defaultOpen={false}
      >
        <CopyButton value="example-api-model" />
      </SettingsSection>
    </div>
  ),
};

const GiB = 1024 ** 3;
export const StorageBreakdown: Story = {
  render: () => (
    <div className="max-w-xl">
      <h1>Disk usage</h1>
      <UsageBreakdown
        label="Example drive usage"
        total={128 * GiB}
        rows={[
          { id: 'models', label: 'Models', bytes: 22 * GiB },
          { id: 'engines', label: 'Engines', bytes: 5 * GiB },
          { id: 'cache', label: 'Cache', bytes: 2 * GiB },
          { id: 'other', label: 'Other or reserved', bytes: 35 * GiB },
          { id: 'free', label: 'Free', bytes: 64 * GiB },
        ]}
      />
    </div>
  ),
};

export const ModelDocumentation: Story = {
  render: () => (
    <div className="max-w-2xl space-y-4">
      <InstalledModelCard />
      <InstalledCapabilityEvidence />
      <SafeMarkdownArticle
        repo="example/model"
        revision={'a'.repeat(40)}
        markdown={
          '## Publisher notes\n\nThis example is **fictional**.\n\n| Variant | Format |\n| --- | --- |\n| Q4 | GGUF |\n\n```json\n{"model": "sample"}\n```'
        }
      />
    </div>
  ),
};

export const NavigationSidebar: Story = {
  render: () => (
    <SidebarProvider defaultOpen className="rounded-lg border">
      <Sidebar collapsible="offcanvas">
        <SidebarHeader>Menagerie</SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>Run</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {[
                  [CpuAi, 'Models'],
                  [Cpu, 'Engines'],
                  [Server, 'Deployments'],
                ].map(([Icon, display]) => {
                  const TextIcon = Icon as typeof Cpu;
                  const label = String(display);
                  return (
                    <SidebarMenuItem key={label}>
                      <SidebarMenuButton isActive={label === 'Models'}>
                        <TextIcon aria-hidden="true" />
                        <span>{label}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter>Example navigation</SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <div className="p-4">
          <SidebarTrigger />
          <h1>Models</h1>
          <p className="text-muted-foreground">Navigation layout only.</p>
        </div>
      </SidebarInset>
    </SidebarProvider>
  ),
};
