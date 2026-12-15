import { Sparkles } from 'lucide-react';
import {
  contextBudget,
  contextTarget,
  setupAdvice,
  type DraftPlan,
} from '@/setup-plan';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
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
import { readApi, api, message } from '@/ui';
import {
  safeSource,
  setupHelper,
  setupLabels,
  setupResult,
  setupSourceKey,
  type PublishedSetupProfile,
  type PublisherGuide,
  type SetupHint,
  type SetupKey,
  type SetupSource,
} from '@/setup-suggestions';
import './setup-suggest.css';

export type SetupEvidence = {
  label: string;
  suggestion: string;
  hint?: SetupHint;
  reason?: string;
  kept?: string;
  method?: 'rules' | 'local-model';
};

export function SetupWhy({
  item,
  applied,
  use,
}: {
  item: SetupEvidence;
  applied?: boolean;
  use?: () => void;
}) {
  const link = item.hint && safeSource(item.hint.source_url);
  return (
    <Drawer>
      <DrawerTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="setup-why"
          />
        }
        aria-label={`Why this suggestion for ${item.label}`}
      >
        <Sparkles aria-hidden="true" />
        {applied ? 'Suggested' : `Suggested: ${item.suggestion}`}
      </DrawerTrigger>
      <DrawerContent className="mx-auto w-full sm:max-w-2xl">
        <DrawerHeader>
          <DrawerTitle>Why this suggestion?</DrawerTitle>
          <DrawerDescription>
            {item.label} · {item.suggestion}
          </DrawerDescription>
        </DrawerHeader>
        <div className="space-y-3 overflow-y-auto p-5 text-sm">
          {item.hint && (
            <div className="space-y-1">
              <p className="font-medium">Publisher says</p>
              <blockquote className="break-words border-s-2 ps-3 text-muted-foreground">
                {item.hint.quote}
              </blockquote>
              {link && (
                <a
                  href={link}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2"
                >
                  Open pinned model card
                </a>
              )}
            </div>
          )}
          {item.reason && (
            <p className="text-muted-foreground">{item.reason}</p>
          )}
          <p className="rounded-md border bg-muted/35 p-3">
            {item.kept !== undefined ? (
              <>
                Your value <strong>{item.kept || '(empty)'}</strong> was kept.
              </>
            ) : (
              'This is a suggestion, not a verified setting. Review or change it before downloading or saving.'
            )}
          </p>
        </div>
        <DrawerFooter>
          <DrawerClose
            render={
              <Button type="button" variant="outline">
                Close
              </Button>
            }
          />
          {use && (
            <DrawerClose
              render={
                <Button type="button" onClick={use}>
                  Use suggestion
                </Button>
              }
            />
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

export function SetupPrimaryButton({
  onClick,
  disabled,
  busy,
}: {
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <Button
      className="setup-primary"
      type="button"
      disabled={disabled || busy}
      onClick={onClick}
      aria-busy={busy}
    >
      <Sparkles aria-hidden="true" /> Suggest
    </Button>
  );
}

function PlanReview({
  plan,
  guidance,
}: {
  plan: DraftPlan;
  guidance: PublisherGuide[];
}) {
  const field = plan.schema['ctx-size'] ? 'ctx-size' : 'max-model-len';
  const context = plan.config[field];
  const advice = setupAdvice(plan);
  const budget = contextBudget(plan);
  const ceiling = guidance.find((g) => g.key === 'ceiling')?.value;
  const suggested =
    budget?.target &&
    Math.min(budget.target, typeof ceiling === 'number' ? ceiling : Infinity);
  return (
    <section
      aria-label="Deployment suggestions"
      className="grid min-w-0 basis-full gap-2 rounded-md border p-3 text-sm"
    >
      {guidance.map(({ key, value, quote, source_url }) => {
        const link = safeSource(source_url);
        const target =
          key === 'ceiling' && typeof value === 'number'
            ? contextTarget(plan, value)
            : undefined;
        const efforts = key === 'efforts' ? String(value).split(',') : [];
        const output =
          key === 'output' &&
          typeof value === 'number' &&
          Number.isSafeInteger(value) &&
          value > 0 &&
          value <= 1048576
            ? value
            : undefined;
        const summary = {
          approx_context: `Published context: ${value} tokens. Check the exact limit in model metadata.`,
          temperature_bound: `Publisher guidance: temperature below ${value}. Review when this applies.`,
          effort_options: `Publisher reasoning options: ${value}. Check the template before enabling variants.`,
          vision:
            'The publisher describes image input. Check model and engine support before enabling it.',
          ceiling: `Publisher context limit: ${value} tokens. This may exceed available memory.`,
          output: `Suggested client output limit: ${value} tokens. Leave room for the prompt.`,
          efforts: `Reasoning: model default (${efforts[0]})${efforts.length > 1 ? ` and ${efforts.slice(1).join(', ')}` : ''}.`,
          mode: `Publisher default: ${value}. Choose its sampling recipe under Publisher presets.`,
          tools:
            'Publisher describes tool calling. Review Tools in Client declarations.',
          image:
            'For image input, attach a vision projector under Images. Check the client declaration separately.',
        }[key];
        return (
          <div key={key} className="flex min-w-0 flex-wrap items-center gap-2">
            <details className="min-w-0">
              <summary>{summary}</summary>
              <blockquote className="break-words text-muted-foreground">
                {quote}
              </blockquote>
              {link && (
                <a
                  className="underline"
                  href={link}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open pinned model card
                </a>
              )}
            </details>
            {target && context === undefined && plan.setContext && (
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => plan.setContext?.(target)}
              >
                Try {target} per request
              </Button>
            )}
            {output &&
              plan.output === undefined &&
              plan.setOutput &&
              (context === undefined ||
                (typeof context === 'number' &&
                  context / plan.slots > output)) && (
                <Button
                  variant="outline"
                  type="button"
                  size="sm"
                  onClick={() => plan.setOutput?.(output)}
                >
                  Use output limit
                </Button>
              )}
            {efforts.length > 0 &&
              plan.setEfforts &&
              efforts.every((id) =>
                ['low', 'medium', 'high', 'xhigh', 'max'].includes(id),
              ) && (
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => plan.setEfforts?.(efforts.slice(1))}
                >
                  Use publisher variants
                </Button>
              )}
          </div>
        );
      })}
      {budget && (
        <div className="grid gap-2">
          <p>
            Estimated KV cost: {Math.ceil(budget.rate / 1024)} KiB per token.{' '}
            {suggested
              ? `About ${suggested.toLocaleString()} tokens per request within the ${budget.cpu ? 'RAM' : 'single GPU'} budget after headroom and a runtime allowance.`
              : 'No context estimate fits this budget and output limit.'}{' '}
            Actual allocations can differ.
          </p>
          {suggested &&
            (context === undefined ||
              (plan.suggestedContext &&
                typeof context === 'number' &&
                suggested * plan.slots < context)) &&
            plan.setContext &&
            suggested !== ceiling && (
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => plan.setContext?.(suggested)}
              >
                Try estimated context
              </Button>
            )}
        </div>
      )}
      <details>
        <summary>Memory and performance advice</summary>
        <ul className="list-disc ps-5">
          {advice.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </details>
    </section>
  );
}

export function SuggestAction({
  source,
  requestScope = '',
  disabled,
  onHints,
  showProfiles = true,
  publisher,
  profileUnavailable,
  plan,
}: {
  source?: SetupSource;
  requestScope?: string;
  disabled?: boolean;
  onHints: (result: ReturnType<typeof setupResult>) => string;
  showProfiles?: boolean;
  publisher?: {
    apply: (profile: PublishedSetupProfile) => string;
    supports: (profile: PublishedSetupProfile) => SetupKey[];
    selected?: string;
  };
  profileUnavailable?: string;
  plan?: DraftPlan;
}) {
  const [helperId, setHelperId] = useState(() => {
    try {
      const saved = localStorage.getItem('menagerie.setup-helper');
      if (saved && ['rules', 'qwen', 'nuextract'].includes(saved)) return saved;
    } catch {
      /* Session-only choice. */
    }
    return 'smol';
  });
  const sourceKey = setupSourceKey(source);
  const key = sourceKey && `${sourceKey}&helper=${helperId}`;
  const scope = key + '|' + requestScope;
  const latest = useRef({ scope, onHints, disabled });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [profiles, setProfiles] = useState<PublishedSetupProfile[]>([]);
  const [review, setReview] = useState<{
    scope: string;
    guidance: PublisherGuide[];
  }>();
  const [helper, setHelper] = useState<ReturnType<typeof setupHelper>>();
  const selectHelper = (id: string) => {
    setHelperId(id);
    try {
      localStorage.setItem('menagerie.setup-helper', id);
    } catch {
      /* Storage disabled. */
    }
  };
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    latest.current = { scope, onHints, disabled };
  }, [scope, onHints, disabled]);
  useEffect(() => {
    setStatus('');
    setReview(undefined);
    setProfiles([]);
    setBusy(false);
    return () => controller.current?.abort();
  }, [scope]);
  const suggest = async () => {
    if (!key || busy) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setReview(undefined);
    setProfiles([]);
    setStatus('Reading the pinned model card…');
    try {
      const result = await readApi(
        '/api/setup-suggestions/card?' + key,
        setupResult,
        {},
        (path, body) => api(path, body, abort.signal),
      );
      if (
        abort.signal.aborted ||
        latest.current.scope !== scope ||
        latest.current.disabled
      )
        return;
      setHelper({
        status: result.helper,
        download_bytes: result.download_bytes,
        choices: result.choices,
      });
      if (showProfiles) setProfiles(result.profiles ?? []);
      if (showProfiles) setReview({ scope, guidance: result.guidance ?? [] });
      const explanation =
        result.interpretation === 'unavailable'
          ? ' The local helper could not finish. Showing rules only.'
          : result.interpretation === 'abstained'
            ? ' The local helper found no clear preference.'
            : result.method === 'local-model'
              ? ' Includes local helper suggestions.'
              : '';
      setStatus(latest.current.onHints(result) + explanation);
    } catch (error) {
      if (!abort.signal.aborted) setStatus(message(error));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  const provision = async (id: string) => {
    if (busy) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setStatus('Downloading the verified local helper…');
    try {
      const result = await readApi(
        '/api/setup-suggestions/helper?helper=' + encodeURIComponent(id),
        setupHelper,
        {},
        (path, body) => api(path, body, abort.signal),
      );
      if (!abort.signal.aborted) {
        setHelper(result);
        selectHelper(id);
        setStatus('Local helper ready. Choose Suggest to use it.');
      }
    } catch (error) {
      if (!abort.signal.aborted) setStatus(message(error));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  if (!key) return null;
  return (
    <div className="setup-action flex flex-wrap items-center gap-x-3 gap-y-2">
      <SetupPrimaryButton
        onClick={() => void suggest()}
        disabled={disabled}
        busy={busy}
      />
      {showProfiles && profiles.length > 0 && (
        <Drawer>
          <DrawerTrigger
            render={
              <Button
                type="button"
                variant="outline"
                className="setup-preset-trigger"
                disabled={disabled || busy}
              />
            }
          >
            Publisher presets
          </DrawerTrigger>
          <DrawerContent className="mx-auto w-full sm:max-w-2xl">
            <DrawerHeader>
              <DrawerTitle>Publisher sampling presets</DrawerTitle>
              <DrawerDescription>
                {publisher
                  ? 'Choose a preset to fill supported sampling settings in your draft. Your own values stay as they are. This does not switch reasoning or output mode.'
                  : (profileUnavailable ??
                    'These values apply to different modes. None of these presets was applied.')}
              </DrawerDescription>
            </DrawerHeader>
            <div className="space-y-4 overflow-y-auto px-5 pb-5">
              {profiles.map((profile) => {
                const link = safeSource(profile.hints[0]?.source_url ?? '');
                const supported = new Set(publisher?.supports(profile) ?? []);
                const chosen = publisher?.selected === profile.label;
                return (
                  <div
                    key={profile.label}
                    className="setup-preset-card rounded-md border p-3"
                    data-selected={chosen || undefined}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-medium">{profile.label}</h3>
                      {profile.recommended && (
                        <span className="text-sm text-muted-foreground">
                          Local helper pick · review source
                        </span>
                      )}
                      {chosen && (
                        <span className="setup-preset-selected text-xs">
                          Selected
                        </span>
                      )}
                    </div>
                    <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-sm">
                      {profile.hints.map(({ key, value }) => (
                        <div key={key} className="contents">
                          <dt className="text-muted-foreground">
                            {setupLabels[key as keyof typeof setupLabels] ??
                              key}
                          </dt>
                          <dd className="m-0 tabular-nums">
                            {value}
                            {publisher && !supported.has(key) && (
                              <small className="ms-2 text-muted-foreground">
                                Not available here
                              </small>
                            )}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    <details className="mt-2 text-sm">
                      <summary>Review source excerpts</summary>
                      {[...new Set(profile.hints.map((h) => h.quote))].map(
                        (quote) => (
                          <blockquote className="break-words" key={quote}>
                            {quote}
                          </blockquote>
                        ),
                      )}
                    </details>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      {link && (
                        <a
                          className="text-sm underline"
                          href={link}
                          target="_blank"
                          rel="noreferrer"
                        >
                          Open pinned model card
                        </a>
                      )}
                      {publisher && (
                        <DrawerClose
                          render={
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={!supported.size || disabled}
                              onClick={() =>
                                setStatus(publisher.apply(profile))
                              }
                            />
                          }
                        >
                          Use {profile.label} preset
                        </DrawerClose>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <DrawerFooter>
              <DrawerClose render={<Button type="button" variant="outline" />}>
                Close
              </DrawerClose>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      )}
      {publisher?.selected && (
        <span className="setup-preset-selected text-sm">
          Selected preset: {publisher.selected}
        </span>
      )}
      {status && (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {status}
        </p>
      )}
      {plan && review?.scope === scope && (
        <PlanReview plan={plan} guidance={review.guidance} />
      )}
      {helper && !busy && (
        <Drawer>
          <DrawerTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
              />
            }
          >
            Local helper setup
          </DrawerTrigger>
          <DrawerContent className="mx-auto w-full sm:max-w-lg">
            <DrawerHeader>
              <DrawerTitle>Optional local setup helper</DrawerTitle>
              <DrawerDescription>
                Suggest can use the model card and fit rules without the helper.
              </DrawerDescription>
            </DrawerHeader>
            <div className="grid gap-2 overflow-y-auto p-5 text-sm">
              <p>
                The helper reads a short excerpt from the card on the CPU. It
                does not use request or chat history.
              </p>
              {helper.status === 'needs-runtime' && (
                <p>
                  Install the standard llama.cpp CPU build first, then come back
                  and pick Suggest again.
                </p>
              )}
              <p>
                Choose how to interpret the next card in this browser. Only
                cited choices are offered. Larger helpers can take longer.
              </p>
              <DrawerClose
                render={
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => selectHelper('rules')}
                  />
                }
              >
                Rules only{helperId === 'rules' ? ' · selected' : ''}
              </DrawerClose>
              {helper.choices?.map((choice) => (
                <div
                  key={choice.id}
                  className="grid gap-2 rounded-md border p-3"
                >
                  <p className="font-medium">{choice.label}</p>
                  <p>
                    {Math.ceil(choice.download_bytes / 1_000_000)} MB · requires{' '}
                    {choice.ram_mib} MiB available RAM
                  </p>
                  <p>
                    {choice.id === 'smol'
                      ? 'Find individual settings.'
                      : 'Compare recipes and device-specific packings.'}
                  </p>
                  {choice.status !== 'needs-runtime' && (
                    <DrawerClose
                      render={
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() =>
                            choice.status === 'ready'
                              ? selectHelper(choice.id)
                              : void provision(choice.id)
                          }
                        />
                      }
                    >
                      {choice.status === 'needs-model'
                        ? 'Download and use'
                        : helperId === choice.id
                          ? 'Selected'
                          : 'Use helper'}
                    </DrawerClose>
                  )}
                </div>
              ))}
            </div>
            <DrawerFooter>
              <DrawerClose
                render={
                  <Button variant="outline" type="button">
                    Close
                  </Button>
                }
              />
              {!helper.choices && helper.status === 'needs-model' && (
                <DrawerClose
                  render={
                    <Button
                      type="button"
                      onClick={() => void provision('smol')}
                    >
                      Download helper
                    </Button>
                  }
                />
              )}
              {helper.status === 'needs-runtime' && (
                <Button
                  render={<a href="#/engines">View engines</a>}
                  nativeButton={false}
                />
              )}
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      )}
    </div>
  );
}

export function SetupField({
  item,
  applied,
  edit,
  use,
  children,
}: {
  item?: SetupEvidence;
  applied?: boolean;
  edit?: () => void;
  use?: () => void;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 gap-1">
      <div
        className="setup-field"
        data-setup-applied={applied || undefined}
        onInputCapture={edit}
      >
        {children}
      </div>
      {item && (
        <div className="flex flex-wrap items-center gap-x-1">
          {item.kept !== undefined && (
            <span className="text-xs text-muted-foreground">
              Your value kept.
            </span>
          )}
          <SetupWhy item={item} applied={applied} use={use} />
        </div>
      )}
    </div>
  );
}
