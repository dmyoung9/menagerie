import { Children, isValidElement } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { OptionPicker } from './option-picker';

type ChoiceProps = {
  value?: string | number;
  disabled?: boolean;
  reason?: string;
  children: ReactNode;
};

export function PickerOption(_props: ChoiceProps) {
  return null;
}

type ChoicePickerProps = Pick<
  ComponentProps<'button'>,
  | 'className'
  | 'id'
  | 'disabled'
  | 'aria-label'
  | 'aria-describedby'
  | 'aria-invalid'
> & {
  label?: string;
  size?: 'sm' | 'default';
  value: string | number | undefined;
  onValueChange: (value: string) => void;
  children: ReactNode;
};

function plainText(nodes: ReactNode): string {
  return Children.toArray(nodes)
    .map((node) =>
      typeof node === 'string' || typeof node === 'number' ? String(node) : '',
    )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

export function ChoicePicker({
  children,
  label,
  value,
  onValueChange,
  'aria-label': accessibleLabel,
  ...trigger
}: ChoicePickerProps) {
  const options = Children.toArray(children).flatMap((node) => {
    if (!isValidElement<ChoiceProps>(node) || node.type !== PickerOption)
      return [];
    const text = plainText(node.props.children);
    const key = String(node.props.value ?? text);
    return [[key, text, node.props.disabled, node.props.reason] as const];
  });
  return (
    <OptionPicker
      {...trigger}
      label={accessibleLabel ?? label ?? 'Choose an option'}
      value={value == null ? (options[0]?.[0] ?? '') : String(value)}
      options={options}
      onChange={onValueChange}
      fullWidth
    />
  );
}
