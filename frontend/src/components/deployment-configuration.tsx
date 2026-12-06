import { useEffect, useState } from 'react';
import { Editor } from '@/Editors';
import { editable } from '@/editor-state';
import { readApi, message } from '@/ui';
import { deployment as deploymentDecoder } from '@/contracts';
import { PendingChanges } from './pending-changes';
import { applyConfiguration } from '@/configuration-apply';
import { useConfirmation } from '@/hooks/use-confirmation';
import { array, object, nullable, number, boolean, oneOf } from '@/decode';
import type { SettingObservation } from './effective-setting';
import type { Deployment, Registry } from '@/types';

const effectiveSettings = object<{
  revision: number;
  context: SettingObservation | null;
}>({
  revision: number,
  context: nullable(
    object<SettingObservation>({
      value: number,
      pin: boolean,
      state: oneOf('live', 'last'),
    }),
  ),
});

export function DeploymentConfiguration({
  deployment,
  data,
  saved,
}: {
  deployment: Deployment;
  data: Registry;
  saved: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [pendingRevision, setPendingRevision] = useState<number | null>(null),
    [revisionConflict, setRevisionConflict] = useState(false);
  const [baseline, setBaseline] = useState(deployment);
  const [applying, setApplying] = useState(false);
  const [pending, setPending] = useState(false);
  const { confirm, confirmation } = useConfirmation();
  const [facts, setFacts] = useState<{
    key: string;
    context: SettingObservation | null;
  }>();
  const factKey = `${deployment.id}:${deployment.revision}:${deployment.session_id ?? ''}:${deployment.state}`;
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const data = await readApi(
          `/api/deployments/${deployment.id}/effective-settings`,
          effectiveSettings,
        );
        if (active && data.revision === deployment.revision)
          setFacts({ key: factKey, context: data.context });
      } catch {
        if (active)
          setFacts((previous) =>
            previous ? { key: factKey, context: null } : undefined,
          );
      }
    }
    void load();
    const timer = ['READY', 'LOADING', 'DEGRADED'].includes(deployment.state)
      ? window.setInterval(() => void load(), 5000)
      : undefined;
    return () => {
      active = false;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [deployment.id, deployment.state, deployment.revision, factKey]);

  const refreshed = async () => {
    const rows = await readApi(
      '/api/registry/deployments',
      array(deploymentDecoder),
    );
    const row = rows.find((r) => r.id === deployment.id);
    if (row) setBaseline(row);
    saved();
  };
  return (
    <>
      {confirmation}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <Editor
        key={`${baseline.id}-${baseline.revision}`}
        initial={{
          kind: 'deployments',
          value: editable('deployments', baseline),
        }}
        data={data}
        busy={busy}
        embedded
        applyActions
        effectiveContext={
          facts ? (facts.key === factKey ? facts.context : null) : undefined
        }
        applicationOwnsActions={pending}
        disabled={applying}
        applicationStatus={(dirty) => (
          <PendingChanges
            hideApplyActions={dirty}
            deploymentId={deployment.id}
            changed={() => void refreshed().catch((e) => setError(message(e)))}
            onBusyChange={setApplying}
            onPendingChange={setPending}
          />
        )}
        revisionConflict={revisionConflict}
        onReconciled={(fresh) => {
          setPendingRevision(fresh.revision);
          setRevisionConflict(false);
          setError('');
        }}
        save={async (editor, mode = 'apply') => {
          setBusy(true);
          setError('');
          try {
            const updated = await readApi(
              `/api/model-setups?expected=${
                pendingRevision ?? baseline.revision
              }`,
              deploymentDecoder,
              editor.value,
            );
            setBaseline(updated);
            if (updated.changes_pending && mode !== 'stage')
              await applyConfiguration(updated.id, mode, confirm);
            saved();
            setPendingRevision(null);
          } catch (e) {
            const detail = message(e);
            if (detail.includes('Revision changed')) {
              // A concurrent change: surface the conflict for review and do NOT
              // call saved() — that would refresh the deployment and remount the
              // Editor (via its revision key), resetting the (now merged) draft
              // and clobbering the user's edits.
              setRevisionConflict(true);
            } else {
              setError(detail);
            }
          } finally {
            setBusy(false);
          }
        }}
      />
    </>
  );
}
