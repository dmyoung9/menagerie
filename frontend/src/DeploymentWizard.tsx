import { useEffect, useId, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Capabilities } from './Capabilities';
import { Variants } from './ReasoningVariants';
import { defaultReasoningOptions } from './capabilityOptions';
import { useResourcePreview } from './hooks/use-resource-preview';
import { DraftResources } from './Resources';
import { ChatTemplateSettings } from './ChatTemplateSettings';
import { ModelCompanions } from './ModelCompanions';
import { RuntimeControl, RuntimeSettings } from './FormControls';
import { DraftFormProvider, useDraftForm } from './use-draft-form';
import { defaults } from './editor-state';
import {
  capabilityPreview,
  deployment,
  runtimeCapabilities,
} from './contracts';
import { setupPlacement } from './setup-placement';
import { useSuggestedAlias } from './hooks/use-suggested-alias';
import { localAliasFallback } from './alias-suggestion';
import { Dialog, Field, message, readApi, type Registry } from './ui';
import {
  deploymentName,
  detectedCapabilities,
  capabilityOverrides,
} from './deployment-form';
import type {
  CapabilityPreview,
  Deployment,
  DeploymentDraft,
  ModelCatalog,
  ModelCapabilities,
  RuntimeCapabilities,
  TemplateSelection,
} from './types';

const generationKeys = [
  'temp',
  'top-p',
  'top-k',
  'min-p',
  'presence-penalty',
  'repeat-penalty',
];
const dedicatedKeys = [
  'ctx-size',
  'max-model-len',
  'parallel',
  'mmproj',
  'spec-type',
  'spec-draft-model',
  'model-draft',
  ...generationKeys,
];

export function DeploymentWizard({
  data,
  modelId,
  poolId,
  close,
  created,
  acquireModel,
  installEngine,
  suspended = false,
}: {
  data: Registry;
  modelId?: string;
  poolId?: string;
  close: () => void;
  created: (row: Deployment) => void;
  acquireModel: (local: boolean) => void;
  installEngine: () => void;
  suspended?: boolean;
}) {
  const formId = useId();
  const [selected, select] = useState(modelId ?? '');
  const artifactId = selected || data.models?.[0]?.id || '';
  const artifact = data.models?.find((row) => row.id === artifactId);
  const [name, setName] = useState<string | null>(null);
  const [customAlias, setCustomAlias] = useState<string | null>(null);
  const [runtimeId, setRuntimeId] = useState('');
  const [placement, setPlacement] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [context, setContext] = useState('');
  const [parallel, setParallel] = useState('');
  const [template, setTemplate] = useState<TemplateSelection | null>(null);
  const [manualCaps, setManualCaps] = useState<Partial<ModelCapabilities>>({});
  const [manualCatalog, setManualCatalog] = useState<ModelCatalog>(() => ({
    reasoning: { presets: defaultReasoningOptions() },
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState<Record<string, boolean>>({});
  const [engineInfo, setEngineInfo] = useState<{
    key: string;
    value: RuntimeCapabilities;
  }>();
  const [evidence, setEvidence] = useState<{
    key: string;
    value?: CapabilityPreview;
  }>();

  const options = setupPlacement(
    artifact?.format,
    data.runtimes || [],
    data.serving || [],
  );
  const choice = placement || (poolId ? 'pool:' + poolId : options.placement);
  const owner = options.pools.find((p) => choice === 'pool:' + p.id);
  const runtime = options.engines.find(
    (r) => r.id === (owner?.runtime_id || runtimeId || options.runtimeId),
  );
  const runtimeKey = runtime ? runtime.id + ':' + runtime.revision : '';
  useEffect(() => {
    if (!runtimeKey || suspended) return;
    let cancelled = false;
    const id = runtimeKey.split(':')[0];
    void readApi(
      '/api/runtimes/' + encodeURIComponent(id) + '/capabilities',
      runtimeCapabilities,
    )
      .then((value) => {
        if (!cancelled) setEngineInfo({ key: runtimeKey, value });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [runtimeKey, suspended]);
  const schema = {
    ...runtime?.capabilities?.schema,
    ...(engineInfo?.key === runtimeKey ? engineInfo.value.schema : undefined),
  };
  const displayName =
    name ??
    deploymentName(artifact, data.deployments?.map((d) => d.name) || []);
  const suggested = useSuggestedAlias(displayName, customAlias === null);
  const alias =
    customAlias === null
      ? suggested.alias || localAliasFallback(displayName)
      : customAlias.trim();
  const {
    form,
    value: draft,
    setValue: setDraft,
  } = useDraftForm<DeploymentDraft>(
    { ...defaults.deployments, config: {}, raw_args: [] },
    () => {},
  );
  const setConfig = (config: DeploymentDraft['config']) =>
    setDraft((d) => ({ ...d, config }));
  const previousEngine = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousEngine.current && previousEngine.current !== runtime?.id)
      setDraft((d) => ({ ...d, config: {} }));
    previousEngine.current = runtime?.id;
  }, [runtime?.id, setDraft]);
  const ctx = runtime?.engine === 'vllm' ? 'max-model-len' : 'ctx-size';
  const concurrency = parallel ? Number(parallel) : 1;
  const total = context
    ? Number(context) * (schema.parallel ? concurrency : 1)
    : 0;
  const available = Boolean(
    artifact &&
    runtime &&
    (owner || (choice === 'new' && options.port !== undefined)),
  );
  const config: DeploymentDraft['config'] = {
    ...draft.config,
    ...(context && schema[ctx] ? { [ctx]: total } : {}),
    ...(parallel && schema.parallel ? { parallel: concurrency } : {}),
  };
  const resources = useResourcePreview(
    runtime && artifact && !suspended
      ? [
          {
            ...defaults.deployments,
            name: displayName,
            gpu: owner?.gpu ?? null,
            configuration: {
              name: displayName,
              artifact_id: artifact.id,
              runtime_id: runtime.id,
              config,
              raw_args: [],
              catalog: {},
            },
          },
        ]
      : [],
    data.host?.[0]?.ts,
  );
  const previewKey =
    runtime && artifact && !suspended
      ? JSON.stringify({
          configuration: {
            name: 'Capability preview',
            artifact_id: artifact.id,
            runtime_id: runtime.id,
            config,
            raw_args: [],
          },
          template_override: template,
        })
      : '';
  useEffect(() => {
    if (!previewKey) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void readApi(
        '/api/capabilities/preview',
        capabilityPreview,
        JSON.parse(previewKey),
      )
        .then((value) => {
          if (!cancelled) setEvidence({ key: previewKey, value });
        })
        .catch(() => {
          if (!cancelled) setEvidence({ key: previewKey });
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [previewKey]);
  const evidencePending = Boolean(previewKey && evidence?.key !== previewKey);
  const findings = evidence?.key === previewKey ? evidence.value : undefined;
  const detected = detectedCapabilities(
    artifact,
    findings,
    Boolean(config.mmproj),
    Boolean(schema.mmproj),
  );
  const catalog: ModelCatalog = {
    ...manualCatalog,
    model: {
      ...manualCatalog.model,
      capabilities: { ...detected, ...manualCaps },
    },
  };
  const changeCatalog = (next: ModelCatalog) => {
    setManualCaps(
      capabilityOverrides(detected, next.model?.capabilities || {}),
    );
    const model = { ...next.model };
    delete model.capabilities;
    setManualCatalog({ ...next, model });
  };
  const resetEngine = () => {
    setConfig({});
    setContext('');
    setParallel('');
    setInvalid({});
  };
  const hasConflict =
    customAlias !== null &&
    (data.deployments || []).some((d) => d.alias === alias);
  const invalidContext =
    context !== '' &&
    (!Number.isSafeInteger(total) ||
      total < (schema[ctx]?.min || 1) ||
      total > (schema[ctx]?.max || 1048576));
  const invalidParallel =
    parallel !== '' &&
    (!Number.isSafeInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > (schema.parallel?.max || 64));

  async function save() {
    if (!artifact || !runtime || !available || busy) return;
    if (
      !displayName.trim() ||
      !alias ||
      hasConflict ||
      invalidContext ||
      invalidParallel ||
      Object.values(invalid).some(Boolean)
    ) {
      setError('Check the name, API model ID, and settings before deploying.');
      return;
    }
    setBusy(true);
    setError('');
    const policy = {
      residency: owner?.residency ?? 'on-demand',
      priority: owner?.priority ?? 50,
      idle_timeout: owner?.idle_timeout ?? 300,
      allow_eviction: owner?.allow_eviction ?? true,
      queue_timeout: owner?.queue_timeout ?? 300,
    };
    try {
      const row = await readApi('/api/model-setups', deployment, {
        name: displayName.trim(),
        artifact_id: artifact.id,
        runtime_id: runtime.id,
        config,
        raw_args: [],
        catalog,
        alias,
        identifier_mode: customAlias === null ? 'generated' : 'custom',
        runtime_assignment: 'automatic',
        gpu: owner?.gpu ?? null,
        port: null,
        enabled,
        template_override: template,
        ...policy,
        ...(owner
          ? { pool_id: owner.id }
          : {
              pool: {
                name: displayName.trim() + ' runtime',
                runtime_id: runtime.id,
                gpu: null,
                port: options.port,
                enabled: true,
                ...policy,
              },
            }),
      });
      created(row);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  if (suspended) return null;
  const generation = generationKeys.filter((key) => schema[key]);
  const generationOverrides = generation.filter(
    (key) => key in draft.config,
  ).length;
  const imageEvidence =
    findings?.model.input_image?.status === 'supported' ||
    artifact?.discovered_capabilities?.findings?.input_image?.status ===
      'supported' ||
    artifact?.discovered_capabilities?.input?.includes('image') ||
    Boolean(artifact?.metadata?.projector || config.mmproj);
  const projector = schema.mmproj ? (
    <ModelCompanions
      model={artifact}
      models={data.models || []}
      value={draft}
      schema={{ mmproj: schema.mmproj }}
      change={(d) => setConfig(d.config)}
      allowProjectorPath
    />
  ) : null;
  return (
    <Dialog
      title="Deploy model"
      close={close}
      busy={busy}
      wide
      changed={
        name !== null ||
        selected !== (modelId ?? '') ||
        !enabled ||
        Boolean(
          context ||
          parallel ||
          customAlias ||
          template ||
          Object.keys(draft.config).length ||
          Object.keys(manualCaps).length,
        )
      }
      footer={(dismiss) => (
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              disabled={busy}
            />{' '}
            Available to clients
          </label>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={dismiss}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={
                !available ||
                busy ||
                evidencePending ||
                hasConflict ||
                invalidContext ||
                invalidParallel
              }
            >
              {busy ? 'Deploying…' : 'Deploy model'}
            </Button>
          </div>
        </footer>
      )}
    >
      <p className="muted mb-4">
        {enabled
          ? (owner?.residency ?? 'on-demand') === 'on-demand'
            ? 'Save to make the model available to clients. The first request loads it.'
            : 'Save the configuration here, then manage loading from the deployment page.'
          : 'This deployment will be saved but hidden from clients until you enable it.'}
      </p>
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <DraftFormProvider value={form}>
        <form
          id={formId}
          className="deployment-create space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <FieldSet disabled={busy}>
            <section
              className="grid gap-x-5 gap-y-3 sm:grid-cols-2"
              aria-label="Model and deployment"
            >
              <Field label="Model">
                <NativeSelect
                  value={artifactId}
                  onChange={(e) => {
                    select(e.target.value);
                    setName(null);
                    setCustomAlias(null);
                    setRuntimeId('');
                    setPlacement('');
                    setTemplate(null);
                    setManualCaps({});
                    setManualCatalog({
                      reasoning: { presets: defaultReasoningOptions() },
                    });
                    resetEngine();
                  }}
                >
                  {!artifact && (
                    <NativeSelectOption value="">
                      Select an installed model
                    </NativeSelectOption>
                  )}
                  {(data.models || []).map((m) => (
                    <NativeSelectOption key={m.id} value={m.id}>
                      {deploymentName(m, [])}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
              <Field label="Deployment name">
                <Input
                  required
                  value={displayName}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
            </section>
            {!artifact && (
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => acquireModel(false)}
                >
                  Discover models
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => acquireModel(true)}
                >
                  Add from file
                </Button>
              </div>
            )}
            {artifact && !options.engines.length && (
              <Alert>
                <AlertDescription>
                  <p>No compatible runtime is installed for this model.</p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={installEngine}
                  >
                    Install engine
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {artifact &&
              options.running.length > 0 &&
              !options.pools.length &&
              !choice && (
                <Alert>
                  <AlertDescription>
                    <p>
                      A compatible runtime is running. Unload it in Deployments
                      to reuse it, or use a separate runtime without
                      interrupting it.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setPlacement('new')}
                    >
                      Use a separate runtime
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
            {options.pools.length > 0 && !owner && choice !== 'new' && (
              <Field
                label="Runtime"
                hint="Choose a runtime when available options use different settings."
              >
                <NativeSelect
                  value={choice}
                  onChange={(e) => {
                    setPlacement(e.target.value);
                    resetEngine();
                  }}
                >
                  <NativeSelectOption value="">
                    Choose a runtime
                  </NativeSelectOption>
                  {options.pools.map((p) => (
                    <NativeSelectOption key={p.id} value={'pool:' + p.id}>
                      {p.name}
                    </NativeSelectOption>
                  ))}
                  <NativeSelectOption value="new">
                    Separate runtime
                  </NativeSelectOption>
                </NativeSelect>
              </Field>
            )}
            {choice === 'new' && options.engines.length > 1 && (
              <Field label="Engine">
                <NativeSelect
                  value={runtimeId}
                  onChange={(e) => {
                    setRuntimeId(e.target.value);
                    resetEngine();
                  }}
                >
                  <NativeSelectOption value="">
                    Choose an installed engine
                  </NativeSelectOption>
                  {options.engines.map((r) => (
                    <NativeSelectOption key={r.id} value={r.id}>
                      {r.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            )}
            {artifact && runtime && (
              <>
                <section
                  className="grid gap-x-5 sm:grid-cols-2"
                  aria-label="Context"
                >
                  {schema[ctx] && (
                    <Field
                      label="Context per request"
                      hint={
                        schema.parallel && parallel
                          ? 'Tokens per request. Total capacity is this value × concurrent requests.'
                          : 'Tokens per request. Leave blank to use the engine default.'
                      }
                    >
                      <Input
                        type="number"
                        min={1}
                        step={1}
                        placeholder="Engine default"
                        value={context}
                        aria-invalid={invalidContext}
                        onChange={(e) => setContext(e.target.value)}
                      />
                    </Field>
                  )}
                </section>
                {projector && (
                  <details
                    open={imageEvidence || undefined}
                    className="deployment-projector rounded-lg border border-[var(--border)] p-3"
                  >
                    <summary className="cursor-pointer font-medium">
                      Image input{' '}
                      <span className="muted text-sm">
                        ·{' '}
                        {config.mmproj
                          ? 'Projector selected'
                          : imageEvidence
                            ? 'Choose a projector or keep text-only'
                            : 'Optional projector'}
                      </span>
                    </summary>
                    <div className="mt-3">{projector}</div>
                  </details>
                )}
                {generation.length > 0 && (
                  <details className="rounded-lg border border-[var(--border)] p-3">
                    <summary className="cursor-pointer font-medium">
                      Generation{' '}
                      <span className="muted text-sm">
                        ·{' '}
                        {generationOverrides
                          ? generationOverrides + ' overridden'
                          : 'Engine defaults'}
                      </span>
                    </summary>
                    <div className="mt-3 grid gap-x-5 sm:grid-cols-2">
                      {generation.map((key) => (
                        <RuntimeControl
                          key={key}
                          configKey={key}
                          schema={schema}
                          value={draft.config}
                          change={setConfig}
                          compact
                        />
                      ))}
                    </div>
                  </details>
                )}
                <details className="rounded-lg border border-[var(--border)] p-3">
                  <summary className="cursor-pointer font-medium">
                    Modalities and capabilities
                    <span className="muted ml-2 text-sm">
                      Input: {catalog.model?.capabilities?.input?.join(', ')} ·
                      Output: {catalog.model?.capabilities?.output?.join(', ')}
                      {catalog.model?.capabilities?.tools ? ' · Tools' : ''}
                      {catalog.model?.capabilities?.reasoning
                        ? ' · Reasoning'
                        : ''}
                    </span>
                  </summary>
                  <p className="muted mt-3" role="status">
                    {evidencePending
                      ? 'Checking model and runtime evidence…'
                      : findings
                        ? 'Suggestions are based on model and runtime evidence, not a test request.'
                        : 'Based on model metadata. Runtime capability check unavailable.'}
                  </p>
                  {findings?.warnings.map((warning) => (
                    <p key={warning} className="muted">
                      {warning}
                    </p>
                  ))}
                  <details className="mt-2">
                    <summary className="cursor-pointer">
                      Override client capabilities
                    </summary>
                    <Capabilities
                      catalog={catalog}
                      change={changeCatalog}
                      valid={(key, valid) =>
                        setInvalid((v) => ({ ...v, [key]: !valid }))
                      }
                      showOutputLimit={false}
                    />
                  </details>
                </details>
                <details className="rounded-lg border border-[var(--border)] p-3">
                  <summary className="cursor-pointer font-medium">
                    Advanced
                  </summary>
                  <div className="mt-3">
                    <Field
                      label="API model ID"
                      hint="Leave blank to generate the ID from the deployment name."
                    >
                      <Input
                        value={customAlias || ''}
                        placeholder={alias || 'Generated from name'}
                        aria-invalid={hasConflict}
                        onChange={(e) => setCustomAlias(e.target.value || null)}
                      />
                    </Field>
                    {schema.parallel && (
                      <Field label="Concurrent requests">
                        <Input
                          type="number"
                          min={1}
                          step={1}
                          placeholder="Engine default"
                          value={parallel}
                          aria-invalid={invalidParallel}
                          onChange={(e) => setParallel(e.target.value)}
                        />
                      </Field>
                    )}
                    <ChatTemplateSettings
                      label="Chat template"
                      model={artifact}
                      override={template}
                      onChange={setTemplate}
                    />
                    <ModelCompanions
                      model={artifact}
                      models={data.models || []}
                      value={draft}
                      schema={Object.fromEntries(
                        Object.entries(schema).filter(
                          ([key]) => key !== 'mmproj',
                        ),
                      )}
                      change={(d) => setConfig(d.config)}
                    />
                    <Variants catalog={catalog} change={changeCatalog} />
                    <DraftResources
                      preview={resources.data}
                      error={resources.error}
                    />
                    <RuntimeSettings
                      schema={Object.fromEntries(
                        Object.entries(schema).filter(
                          ([key]) => !dedicatedKeys.includes(key),
                        ),
                      )}
                      value={draft.config}
                      change={setConfig}
                    />
                  </div>
                </details>
              </>
            )}
          </FieldSet>
        </form>
      </DraftFormProvider>
    </Dialog>
  );
}
