import { Sparkles } from 'lucide-react';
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

export function SuggestAction({
  source,
  requestScope = '',
  disabled,
  onHints,
  showProfiles = true,
  publisher,
  profileUnavailable,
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
}) {
  const key = setupSourceKey(source);
  const scope = key + '|' + requestScope;
  const latest = useRef({ scope, onHints, disabled });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [profiles, setProfiles] = useState<PublishedSetupProfile[]>([]);
  const [helper, setHelper] = useState<ReturnType<typeof setupHelper>>();
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    latest.current = { scope, onHints, disabled };
  }, [scope, onHints, disabled]);
  useEffect(() => {
    setStatus('');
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
      });
      if (showProfiles) setProfiles(result.profiles ?? []);
      setStatus(latest.current.onHints(result));
    } catch (error) {
      if (!abort.signal.aborted) setStatus(message(error));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  };
  const provision = async () => {
    if (busy) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setStatus('Downloading the verified local helper…');
    try {
      const result = await readApi(
        '/api/setup-suggestions/helper',
        setupHelper,
        {},
        (path, body) => api(path, body, abort.signal),
      );
      if (!abort.signal.aborted) {
        setHelper(result);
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
      {helper && helper.status !== 'ready' && !busy && (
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
            <div className="space-y-2 p-5 text-sm">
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
              {helper.status === 'needs-model' && (
                <p>
                  The verified first-use download is{' '}
                  {Math.ceil(helper.download_bytes / 1_000_000)} MB. It is not
                  added as a deployment.
                </p>
              )}
            </div>
            <DrawerFooter>
              <DrawerClose
                render={
                  <Button variant="outline" type="button">
                    Close
                  </Button>
                }
              />
              {helper.status === 'needs-model' ? (
                <DrawerClose
                  render={
                    <Button type="button" onClick={() => void provision()}>
                      Download helper
                    </Button>
                  }
                />
              ) : (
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
