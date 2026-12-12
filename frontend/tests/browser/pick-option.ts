import type { Locator } from '@playwright/test';

export async function openPicker(trigger: Locator) {
  await trigger.click();
  return trigger
    .page()
    .locator('[data-slot="drawer-popup"]')
    .last()
    .locator('[data-slot="option-picker-choice"]');
}

export async function pickOption(
  trigger: Locator,
  choice: string | { label: string },
) {
  const options = await openPicker(trigger);
  const option =
    typeof choice === 'string'
      ? options
          .and(
            trigger
              .page()
              .locator(`[data-option-value=${JSON.stringify(choice)}]`),
          )
          .first()
      : options
          .and(
            trigger
              .page()
              .getByRole('button', { name: choice.label, exact: true }),
          )
          .first();
  await option.click();
  await options.first().waitFor({ state: 'hidden' });
}
