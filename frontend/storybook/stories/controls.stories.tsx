import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Check, LayoutGrid, List } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Toggle } from '@/components/ui/toggle';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

const meta = { title: 'Components/Form controls' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const TextInputs: Story = {
  render: () => (
    <FieldGroup className="max-w-lg">
      <Field>
        <FieldLabel htmlFor="alias">API identifier</FieldLabel>
        <Input id="alias" defaultValue="example-model" />
        <FieldDescription>Used by API clients.</FieldDescription>
      </Field>
      <Field data-invalid>
        <FieldLabel htmlFor="invalid-alias">Alias with an error</FieldLabel>
        <Input
          id="invalid-alias"
          aria-invalid
          aria-describedby="alias-error"
          defaultValue="already-taken"
        />
        <FieldError id="alias-error">
          This identifier is already in use.
        </FieldError>
      </Field>
      <Field>
        <FieldLabel htmlFor="fixed">Fixed runtime</FieldLabel>
        <Input id="fixed" value="Example engine" disabled />
      </Field>
      <Field>
        <FieldLabel htmlFor="notes">Notes</FieldLabel>
        <Textarea id="notes" placeholder="Add a note…" />
      </Field>
    </FieldGroup>
  ),
};

export const Selection: Story = {
  render: () => (
    <FieldGroup className="max-w-lg">
      <div className="flex items-center gap-2">
        <Checkbox id="enabled" defaultChecked />
        <Label htmlFor="enabled">Enable deployment</Label>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="mixed" indeterminate />
        <Label htmlFor="mixed">Select all models</Label>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="locked" disabled />
        <Label htmlFor="locked">Managed setting</Label>
      </div>
      <div className="flex items-center gap-2">
        <Switch id="updates" defaultChecked />
        <Label htmlFor="updates">Check for updates</Label>
      </div>
      <FieldSet>
        <FieldLegend>Loading policy</FieldLegend>
        <RadioGroup defaultValue="on-demand">
          <div className="flex items-center gap-2">
            <RadioGroupItem id="on-demand" value="on-demand" />
            <Label htmlFor="on-demand">On demand</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="always" value="always" />
            <Label htmlFor="always">Keep loaded</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="never" value="never" disabled />
            <Label htmlFor="never">Unavailable policy</Label>
          </div>
        </RadioGroup>
      </FieldSet>
      <Field>
        <FieldLabel htmlFor="engine">Engine</FieldLabel>
        <Select defaultValue="llama">
          <SelectTrigger id="engine">
            <SelectValue placeholder="Choose an engine" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value="llama">llama.cpp</SelectItem>
              <SelectItem value="prism">Prism</SelectItem>
              <SelectItem value="unavailable" disabled>
                Not installed
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>
    </FieldGroup>
  ),
};

function RangeExample() {
  const [value, setValue] = useState([25, 75]);
  return (
    <div className="max-w-lg space-y-4">
      <p>Offload range: {value.join('–')}%</p>
      <Slider
        value={value}
        onValueChange={(next) =>
          setValue(typeof next === 'number' ? [next] : [...next])
        }
        thumbLabels={['Minimum offload', 'Maximum offload']}
      />
      <Slider
        defaultValue={[30, 60]}
        disabled
        thumbLabels={['Unavailable minimum', 'Unavailable maximum']}
      />
    </div>
  );
}
export const Range: Story = { render: () => <RangeExample /> };

export const Toggles: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-4">
      <Toggle variant="outline" aria-label="Show installed only">
        <Check /> Installed only
      </Toggle>
      <ToggleGroup defaultValue={['cards']} aria-label="Layout">
        <ToggleGroupItem value="cards" aria-label="Cards">
          <LayoutGrid />
        </ToggleGroupItem>
        <ToggleGroupItem value="list" aria-label="List">
          <List />
        </ToggleGroupItem>
      </ToggleGroup>
    </div>
  ),
};
