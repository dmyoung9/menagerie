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
  setupResult,
  setupSourceKey,
  type SetupHint,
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
}: {
  source?: SetupSource;
  requestScope?: string;
  disabled?: boolean;
  onHints: (result: ReturnType<typeof setupResult>) => string;
}) {
  const key = setupSourceKey(source);
  const scope = key + '|' + requestScope;
  const latest = useRef({ scope, onHints, disabled });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [helper, setHelper] = useState<ReturnType<typeof setupHelper>>();
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    latest.current = { scope, onHints, disabled };
  }, [scope, onHints, disabled]);
  useEffect(() => {
    setStatus('');
    setBusy(false);
    return () => controller.current?.abort();
  }, [scope]);
  const suggest = async () => {
    if (!key || busy) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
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
