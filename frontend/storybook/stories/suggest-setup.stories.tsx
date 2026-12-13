import { SetupPrimaryButton as SuggestButton } from '@/components/setup-suggest';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { Box, Check, Download, Save, Sparkles } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { InfoChip } from '@/components/label-patterns';
import { FileTypeChip } from '@/components/file-inventory';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import './suggest-setup.css';

type Treatment = 'Tint and outline' | 'Accent rail';

const meta = {
  title: 'Menagerie/Suggest setup',
  argTypes: {
    treatment: {
      control: 'inline-radio',
      options: ['Tint and outline', 'Accent rail'],
    },
  },
  args: { treatment: 'Tint and outline' },
} satisfies Meta<{ treatment: Treatment }>;
export default meta;
type Story = StoryObj<{ treatment?: Treatment }>;

const card = 'Orchid 8B model card';
const hardware = 'Sample host · 8 GB available VRAM';
const notice = 'Storybook demo · no inference, downloads, or saved deployments';

type Evidence = {
  title: string;
  value: string;
  source: string;
  reason: string;
  kept?: string;
};

function Why({
  details,
  onUse,
  short = false,
}: {
  details: Evidence;
  onUse?: () => void;
  short?: boolean;
}) {
  return (
    <Drawer>
      <DrawerTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="suggest-evidence"
          />
        }
        aria-label={`Why this suggestion for ${details.title}`}
      >
        <Sparkles aria-hidden="true" />
        {short
          ? 'Suggested'
          : details.kept !== undefined
            ? `Suggested: ${details.value}`
            : 'Why this?'}
      </DrawerTrigger>
      <DrawerContent
        className="suggest-sheet mx-auto w-full sm:max-w-2xl"
        role="dialog"
      >
        <DrawerHeader>
          <DrawerTitle>Why this suggestion?</DrawerTitle>
          <DrawerDescription>
            {details.title} · {details.value}
          </DrawerDescription>
        </DrawerHeader>
        <div className="space-y-3 overflow-y-auto p-5 text-sm">
          <p className="font-medium">{details.source}</p>
          <p className="text-muted-foreground">{details.reason}</p>
          <div className="rounded-md border bg-muted/35 p-3">
            {details.kept !== undefined ? (
              <>
                Your value <strong>{details.kept || '(empty)'}</strong> was
                kept. This suggestion won’t replace it unless you choose to use
                it.
              </>
            ) : (
              'Suggested, not confirmed. You can change it before downloading or saving.'
            )}
          </div>
        </div>
        <DrawerFooter>
          <DrawerClose render={<Button variant="outline">Close</Button>} />
          {onUse && (
            <DrawerClose
              render={<Button onClick={onUse}>Use suggestion</Button>}
            />
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

function Shell({
  name,
  eyebrow,
  suggest,
  decisions,
  decisionStatus,
  children,
  status,
}: {
  name: string;
  eyebrow: string;
  suggest: ReactNode;
  decisions: ReactNode;
  decisionStatus: string;
  children: ReactNode;
  status: string;
}) {
  return (
    <article className="suggest-lab mx-auto grid max-w-5xl gap-4 p-3 sm:p-6">
      <p className="text-xs text-muted-foreground">{notice}</p>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm text-muted-foreground">{eyebrow}</p>
          <h1 className="font-heading text-2xl font-semibold">{name}</h1>
        </div>
        {suggest}
      </header>
      <p className="min-h-6 text-sm text-muted-foreground" role="status">
        {status}
      </p>
      {children}
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
        <p className="min-w-0 text-sm text-muted-foreground" role="status">
          {decisionStatus}
        </p>
        <div
          className="ms-auto flex flex-wrap justify-end gap-2"
          role="group"
          aria-label="Final actions"
        >
          {decisions}
        </div>
      </footer>
    </article>
  );
}

const files = [
  { id: 'q4', name: 'orchid-8b-Q4_K_M.gguf', quant: 'Q4_K_M', size: '4.9 GB' },
  { id: 'q5', name: 'orchid-8b-Q5_K_M.gguf', quant: 'Q5_K_M', size: '5.8 GB' },
  { id: 'q8', name: 'orchid-8b-Q8_0.gguf', quant: 'Q8_0', size: '8.6 GB' },
] as const;
const quantEvidence: Evidence = {
  title: 'Quantization',
  value: 'Q4_K_M',
  source: card + ' and sample hardware',
  reason:
    'The card recommends Q5_K_M for quality and Q4_K_M for tighter memory. This sample host has 8 GB available VRAM. Q4_K_M leaves more room for the context cache. Actual fit depends on your runtime settings.',
};

function FilesDemo({ treatment }: { treatment: Treatment }) {
  const [checked, setChecked] = useState<string[]>([]);
  const [owner, setOwner] = useState<'none' | 'ai' | 'user'>('none');
  const [suggested, setSuggested] = useState(false);
  const [decisionStatus, setDecisionStatus] = useState('');
  const [status, setStatus] = useState(
    'Try Suggest, or check a file yourself first.',
  );
  const useQ4 = () => {
    setDecisionStatus('');
    setChecked(['q4']);
    setOwner('ai');
    setSuggested(true);
    setStatus('Q4_K_M selected. No download has started.');
  };
  const suggest = () => {
    if (owner !== 'user') return useQ4();
    setSuggested(true);
    setStatus(
      'Your file selection was kept. Q4_K_M is shown as an alternative.',
    );
  };
  const toggle = (id: string) => {
    setDecisionStatus('');
    setChecked((current) =>
      current.includes(id)
        ? current.filter((key) => key !== id)
        : [...current, id],
    );
    setOwner('user');
    setSuggested(false);
    setStatus('Selection edited. Suggest won’t replace it.');
  };
  return (
    <div data-suggest-treatment={treatment}>
      <Shell
        name="Orchid 8B"
        eyebrow="Models / Discover / Orchid Labs"
        status={status}
        suggest={<SuggestButton onClick={suggest} />}
        decisionStatus={decisionStatus}
        decisions={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={!checked.length}
              onClick={() => {
                setChecked([]);
                setOwner('none');
                setSuggested(false);
                setStatus('Try Suggest, or check a file yourself first.');
                setDecisionStatus('Selection cleared.');
              }}
            >
              Clear selection
            </Button>
            <Button
              type="button"
              disabled={!checked.length}
              onClick={() =>
                setDecisionStatus(
                  `Demo only: ${checked.length} file(s) selected for download.`,
                )
              }
            >
              <Download aria-hidden="true" /> Download selected
            </Button>
          </>
        }
      >
        <section
          className="grid gap-3 rounded-xl border bg-card p-3 sm:p-4"
          aria-label="Repository files"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-heading text-lg font-semibold">Files</h2>
            <InfoChip>
              <Box aria-hidden="true" /> GGUF
            </InfoChip>
          </div>
          <Table aria-label="Model files" className="suggest-files">
            <TableHeader>
              <TableRow>
                <TableHead className="w-9">
                  <span className="sr-only">Select</span>
                </TableHead>
                <TableHead>File</TableHead>
                <TableHead className="text-right">Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {files.map((f) => {
                const active = suggested && f.id === 'q4';
                const applied = active && owner === 'ai';
                const kept =
                  checked
                    .map((id) => files.find((file) => file.id === id)?.quant)
                    .join(', ') || 'no files selected';
                return (
                  <TableRow
                    key={f.id}
                    data-suggest-state={applied ? 'applied' : undefined}
                  >
                    <TableCell>
                      <Checkbox
                        aria-label={`Select ${f.quant}`}
                        checked={checked.includes(f.id)}
                        onCheckedChange={() => toggle(f.id)}
                      />
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <p className="break-all font-medium">{f.name}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <FileTypeChip role="Model weights" />
                        {active && !applied ? (
                          <Why
                            details={{ ...quantEvidence, kept }}
                            onUse={useQ4}
                          />
                        ) : applied ? (
                          <Why details={quantEvidence} short />
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground">
                      {f.size}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </section>
      </Shell>
    </div>
  );
}

const spec = [
  {
    id: 'engine',
    title: 'Engine',
    value: 'llama.cpp',
    source: card,
    reason:
      'This card documents llama.cpp for the GGUF variant. The sample host has a compatible build installed.',
    options: ['llama.cpp', 'Prism'],
  },
  {
    id: 'context',
    title: 'Context size',
    value: '8192',
    source: hardware,
    reason:
      'The card lists a higher maximum. 8,192 tokens is a starting point based on this sample host and quant, not a measured limit.',
  },
  {
    id: 'temperature',
    title: 'Temperature',
    value: '0.60',
    source: card,
    reason:
      'The card recommends 0.60 for its general-purpose recipe. Use your own value if it works better for the deployment.',
  },
  {
    id: 'reasoning',
    title: 'Reasoning mode',
    value: 'Auto',
    source: card,
    reason:
      'The card lists Auto as a supported mode for this build. This example does not infer support for modes the card doesn’t identify.',
    options: ['Auto', 'On', 'Off'],
  },
  { id: 'top-p', title: 'Top P', value: '', source: '', reason: '' },
] satisfies (Evidence & { id: string; options?: string[] })[];
type FieldValue = { value: string; ownership: 'empty' | 'ai' | 'user' };
const initial = (): Record<string, FieldValue> =>
  Object.fromEntries(
    spec.map(({ id }) => [
      id,
      id === 'temperature'
        ? { value: '0.80', ownership: 'user' }
        : { value: '', ownership: 'empty' },
    ]),
  );

function DeploymentDemo({ treatment }: { treatment: Treatment }) {
  const [values, setValues] = useState(initial);
  const [savedValues, setSavedValues] = useState(initial);
  const [decisionStatus, setDecisionStatus] = useState('');
  const [checked, setChecked] = useState(false);
  const [saved, setSaved] = useState(false);
  const [status, setStatus] = useState(
    'Temperature is already set to 0.80. Try Suggest.',
  );
  function edit(
    id: string,
    value: string,
    ownership: FieldValue['ownership'] = 'user',
  ) {
    setDecisionStatus('');
    setSaved(false);
    setValues((now) => ({ ...now, [id]: { value, ownership } }));
  }
  function suggest() {
    let eligible = 0;
    const next = { ...values };
    for (const f of spec) {
      if (f.value && next[f.id].ownership !== 'user') {
        if (next[f.id].ownership === 'empty') eligible++;
        next[f.id] = { value: f.value, ownership: 'ai' };
      }
    }
    setValues(next);
    setChecked(true);
    setSaved(false);
    setStatus(
      eligible
        ? `Filled ${eligible} empty fields. Your values were kept.`
        : 'Your edited and saved values were kept.',
    );
  }
  function save() {
    const next: Record<string, FieldValue> = Object.fromEntries(
      Object.entries(values).map(([id, f]) => [
        id,
        { ...f, ownership: f.ownership === 'ai' ? 'user' : f.ownership },
      ]),
    );
    setValues(next);
    setSavedValues(next);
    setChecked(false);
    setSaved(true);
    setStatus('Use Suggest to look for settings that haven’t been filled.');
    setDecisionStatus('Saved in the demo. Nothing was applied to Menagerie.');
  }
  function discard() {
    setValues(savedValues);
    setChecked(false);
    setSaved(false);
    setDecisionStatus('Unsaved changes discarded.');
    setStatus('Try Suggest to see what it would fill.');
  }
  const dirty = spec.some(
    ({ id }) =>
      values[id].value !== savedValues[id].value ||
      values[id].ownership !== savedValues[id].ownership,
  );
  return (
    <div data-suggest-treatment={treatment}>
      <Shell
        name="Configure deployment"
        eyebrow="Deployments / Orchid 8B"
        status={status}
        suggest={
          <SuggestButton
            onClick={() => {
              setDecisionStatus('');
              suggest();
            }}
          />
        }
        decisionStatus={decisionStatus}
        decisions={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={!dirty}
              onClick={discard}
            >
              Discard changes
            </Button>
            <Button form="suggest-deployment" type="submit">
              {saved ? (
                <Check aria-hidden="true" />
              ) : (
                <Save aria-hidden="true" />
              )}
              Save deployment
            </Button>
          </>
        }
      >
        <form
          id="suggest-deployment"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
          className="grid items-start gap-3 md:grid-cols-2"
        >
          {(
            [
              ['Model & runtime', ['engine', 'context']],
              ['Generation', ['temperature', 'reasoning', 'top-p']],
            ] as const
          ).map(([title, ids]) => (
            <section
              className="grid gap-4 rounded-xl border bg-card p-3 sm:p-4"
              key={title}
              aria-label={title}
            >
              <h2 className="font-heading text-lg font-semibold">{title}</h2>
              {spec
                .filter((field) =>
                  (ids as readonly string[]).includes(field.id),
                )
                .map((field) => {
                  const current = values[field.id];
                  const highlighted = current.ownership === 'ai';
                  const alt =
                    checked &&
                    field.value &&
                    current.ownership === 'user' &&
                    NumberOrText(current.value) !== NumberOrText(field.value);
                  const details = {
                    ...field,
                    kept: alt ? current.value : undefined,
                  };
                  const id = `suggest-${field.id}`;
                  return (
                    <div className="grid min-w-0 gap-1.5" key={field.id}>
                      <label htmlFor={id} className="text-sm font-medium">
                        {field.title}
                      </label>
                      <div
                        className="suggest-input"
                        data-suggest-state={highlighted ? 'applied' : undefined}
                      >
                        {field.options ? (
                          <ChoicePicker
                            id={id}
                            aria-label={field.title}
                            value={current.value || 'default'}
                            onValueChange={(value) =>
                              edit(field.id, value === 'default' ? '' : value)
                            }
                            className="w-full"
                          >
                            <PickerOption value="default">
                              Engine default
                            </PickerOption>
                            {field.options.map((option) => (
                              <PickerOption key={option} value={option}>
                                {option}
                              </PickerOption>
                            ))}
                          </ChoicePicker>
                        ) : (
                          <Input
                            id={id}
                            inputMode="decimal"
                            value={current.value}
                            placeholder="Engine default"
                            onChange={(event) =>
                              edit(field.id, event.target.value)
                            }
                          />
                        )}
                      </div>
                      {highlighted ? (
                        <div className="flex flex-wrap items-center">
                          <Why details={details} short />
                        </div>
                      ) : alt ? (
                        <div className="flex flex-wrap items-center gap-x-1.5">
                          <span className="text-xs text-muted-foreground">
                            Your value kept.
                          </span>
                          <Why
                            details={details}
                            onUse={() => edit(field.id, field.value, 'ai')}
                          />
                        </div>
                      ) : checked && !field.value ? (
                        <p className="text-xs text-muted-foreground">
                          No recommendation in the model card.
                        </p>
                      ) : null}
                    </div>
                  );
                })}
            </section>
          ))}
        </form>
      </Shell>
    </div>
  );
}

function NumberOrText(value: string) {
  return value.trim() && Number.isFinite(Number(value)) ? Number(value) : value;
}

function FieldTreatments() {
  return (
    <article className="mx-auto grid max-w-4xl gap-5 p-3 sm:p-6">
      <header className="space-y-1">
        <p className="text-xs text-muted-foreground">{notice}</p>
        <h1 className="text-2xl font-semibold">Suggestion treatments</h1>
        <p className="text-sm text-muted-foreground">
          Compare an AI-filled field with the normal, protected and validation
          states. Change the theme from the Storybook toolbar.
        </p>
      </header>
      <div className="grid gap-3 sm:grid-cols-2">
        {(['Tint and outline', 'Accent rail'] as const).map((treatment) => (
          <section
            key={treatment}
            data-suggest-treatment={treatment}
            className="grid gap-3 rounded-xl border bg-card p-4"
          >
            <h2 className="font-heading text-lg font-semibold">{treatment}</h2>
            <div className="grid gap-1.5">
              <label htmlFor={treatment.split(' ')[0] + '-context'}>
                AI-filled context size
              </label>
              <div className="suggest-input" data-suggest-state="applied">
                <Input
                  id={treatment.split(' ')[0] + '-context'}
                  value="8192"
                  readOnly
                />
              </div>
              <div>
                <Why details={spec[1]} short />
              </div>
            </div>
            <div className="grid gap-1.5">
              <label htmlFor={treatment.split(' ')[0] + '-temperature'}>
                Protected temperature
              </label>
              <Input
                id={treatment.split(' ')[0] + '-temperature'}
                value="0.80"
                readOnly
              />
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-xs text-muted-foreground">
                  Your value kept.
                </span>
                <Why details={{ ...spec[2], kept: '0.80' }} />
              </div>
            </div>
            <div className="grid gap-1.5">
              <label htmlFor={treatment.split(' ')[0] + '-top-p'}>
                Invalid Top P
              </label>
              <Input
                id={treatment.split(' ')[0] + '-top-p'}
                aria-invalid
                value="1.5"
                readOnly
              />
              <p className="text-xs text-destructive">
                Use a value from 0 to 1.
              </p>
            </div>
          </section>
        ))}
      </div>
    </article>
  );
}

export const ModelFiles: Story = {
  render: (args) => (
    <FilesDemo treatment={args.treatment ?? 'Tint and outline'} />
  ),
};
export const DeploymentSettings: Story = {
  render: (args) => (
    <DeploymentDemo treatment={args.treatment ?? 'Tint and outline'} />
  ),
};
export const Treatments: Story = { render: () => <FieldTreatments /> };
