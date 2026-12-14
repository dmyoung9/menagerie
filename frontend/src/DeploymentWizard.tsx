import { SuggestAction, SetupField } from '@/components/setup-suggest';
import {
  useDraftSuggestions,
  type SetupBindings,
} from '@/hooks/use-draft-suggestions';
import {
  allowedNumber,
  samplingKeys,
  setupLabels,
  suggestedEngine,
  type SetupKey,
} from '@/setup-suggestions';
import { reasoningOptions, setReasoningOptions } from './capabilityOptions';
import { artifactLimits } from './artifact-metadata';
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, Cpu, Settings2, X } from 'lucide-react';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { useIsMobile } from '@/hooks/use-mobile';
import { SettingsSection } from '@/components/settings-section';
import { useConfirmation } from '@/hooks/use-confirmation';
import { setNavigationGuard } from './navigation';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { Capabilities } from './Capabilities';
import { DefaultReasoning, Variants } from './ReasoningVariants';
import { defaultReasoningOptions } from './capabilityOptions';
import { useResourcePreview } from './hooks/use-resource-preview';
import { DraftResources } from './Resources';
import { ChatTemplateSettings } from './ChatTemplateSettings';
import { ModelCompanions } from './ModelCompanions';
import {
  SAMPLING_KEYS,
  ATTENTION_KEYS,
  BATCH_KEYS,
} from './configuration-sections';
import { RuntimeControl } from './FormControls';
import { RuntimeFlagCard } from './RuntimeFlagCard';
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
import { Field, Tabs, message, readApi, type Registry } from './ui';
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

const hardwareGroups = [
  {
    title: 'Model placement',
    description:
      'Choose how much of this model goes on the GPU and how work is split across devices.',
    keys: [
      'gpu-layers',
      'fit',
      'fit-target',
      'fit-ctx',
      'device',
      'split-mode',
      'tensor-split',
      'override-tensor',
      'cpu-moe',
      'n-cpu-ffn',
      'n-cpu-moe',
      'gpu-memory-utilization',
    ],
  },
  {
    title: 'Attention & cache',
    description:
      'Trade memory and speed for cache precision and attention settings.',
    keys: ATTENTION_KEYS,
  },
  {
    title: 'CPU & batching',
    description:
      'Tune threads and batches for prompt processing and generation.',
    keys: BATCH_KEYS,
  },
];
const dedicatedKeys = [
  'ctx-size',
  'max-model-len',
  'parallel',
  'mmproj',
  'spec-type',
  'spec-draft-model',
  'model-draft',
  ...SAMPLING_KEYS,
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
  workspace = false,
  openWorkspace,
}: {
  data: Registry;
  modelId?: string;
  poolId?: string;
  close: () => void;
  created: (row: Deployment) => void;
  acquireModel: () => void;
  installEngine: () => void;
  suspended?: boolean;
  workspace?: boolean;
  openWorkspace: () => void;
}) {
  const formId = useId();
  const mobile = useIsMobile();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [section, setSection] = useState('Deployment');
  const { confirm, confirmation } = useConfirmation();
  useEffect(() => {
    if (workspace && !suspended) heading.current?.focus();
  }, [workspace, suspended]);
  const [selected, select] = useState(modelId ?? '');
  const artifactId =
    selected || data.models?.find((m) => !m.storage_missing?.length)?.id || '';
  const artifact = data.models?.find(
    (row) => row.id === artifactId && !row.storage_missing?.length,
  );
  const [name, setName] = useState<string | null>(null);
  const [customAlias, setCustomAlias] = useState<string | null>(null);
  const [runtimeId, setRuntimeId] = useState('');
  const [placement, setPlacement] = useState('');
  const [projectorChoice, setProjectorChoice] = useState<string | null>(null);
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
    (r) =>
      r.id ===
      (owner?.runtime_id ||
        (choice === 'new' ? runtimeId || options.runtimeId : undefined)),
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
  const downloadedProjector = artifact?.metadata?.projector;
  const projectorPath = schema.mmproj
    ? (projectorChoice ?? downloadedProjector?.path)
    : undefined;
  const config: DeploymentDraft['config'] = {
    ...draft.config,
    ...(projectorPath ? { mmproj: projectorPath } : {}),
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
            // The capability endpoint uses the projector, not sampling or context.
            config: config.mmproj ? { mmproj: config.mmproj } : {},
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
  const selectedDownloadedProjector = Boolean(
    projectorPath && downloadedProjector?.path === projectorPath,
  );
  const detected = detectedCapabilities(
    artifact,
    findings,
    Boolean(config.mmproj),
    Boolean(schema.mmproj),
    selectedDownloadedProjector,
  );
  const catalog: ModelCatalog = {
    ...manualCatalog,
    model: {
      ...manualCatalog.model,
      capabilities: {
        ...detected,
        ...manualCaps,
        input: (manualCaps.input ?? detected.input)?.filter(
          (modality) =>
            modality !== 'image' || Boolean(schema.mmproj && config.mmproj),
        ),
      },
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
  const source = { repo: artifact?.repo, revision: artifact?.source_revision };
  const scope = JSON.stringify([artifact?.id, source.revision, choice]);
  const bindings: SetupBindings = {};
  const contextMax = artifactLimits(artifact).context;
  const availableContext =
    resources.data?.members?.[0]?.recommendation?.context_recommended_max;
  if (schema[ctx]) {
    bindings.context = {
      label: 'Context per request',
      current: context ? Number(context) : undefined,
      resolve: (next) => {
        if (typeof next !== 'number') return;
        const slots = schema.parallel ? concurrency : 1;
        const bound =
          typeof availableContext === 'number' && availableContext > 0
            ? Math.floor(availableContext / slots)
            : next;
        const candidate = Math.min(next, contextMax ?? next, bound);
        const total = candidate * slots;
        return Number.isSafeInteger(total) &&
          total > 0 &&
          allowedNumber(total, schema[ctx])
          ? candidate
          : undefined;
      },
      reason: availableContext
        ? 'This value accounts for the current resource estimate and configured concurrency.'
        : undefined,
    };
  }
  if (choice === 'new' && !owner) {
    bindings.engine = {
      label: 'Engine',
      current: runtime?.id,
      resolve: (value) =>
        suggestedEngine(value, artifact?.format, options.engines),
      display: (id) =>
        options.engines.find((engine) => engine.id === id)?.name ?? String(id),
      advisory: !!runtime,
      reason: runtime
        ? 'Use the engine picker to review engine changes. Switching can reset engine-specific settings.'
        : undefined,
    };
  }
  if (workspace) {
    for (const key of samplingKeys) {
      const current = draft.config[key];
      if (schema[key])
        bindings[key] = {
          label: setupLabels[key],
          current: typeof current === 'number' ? current : undefined,
          resolve: (next) =>
            allowedNumber(next, schema[key]) ? next : undefined,
        };
    }
    bindings.reasoning = {
      label: 'Default reasoning level',
      current: catalog.reasoning?.default_mode,
      resolve: (next) =>
        reasoningOptions(catalog).some(
          (mode) => mode.id === next && mode.enabled,
        )
          ? next
          : undefined,
    };
  }
  const setup = useDraftSuggestions(scope, bindings, (patch) => {
    const next = { ...draft.config };
    for (const key of samplingKeys) {
      if (!Object.hasOwn(patch, key)) continue;
      const val = patch[key];
      if (val === undefined) delete next[key];
      else next[key] = val;
    }
    if (samplingKeys.some((key) => Object.hasOwn(patch, key))) setConfig(next);
    if (typeof patch.context === 'number') setContext(String(patch.context));
    if (typeof patch.engine === 'string') setRuntimeId(patch.engine);
    if (typeof patch.reasoning === 'string') {
      const next = setReasoningOptions(catalog, reasoningOptions(catalog));
      next.reasoning.default_mode = patch.reasoning;
      changeCatalog(next);
    }
  });
  const editSampling = (config: DeploymentDraft['config']) => {
    for (const key of samplingKeys)
      if (config[key] !== draft.config[key]) setup.mark(key);
    setConfig(config);
  };
  const resetEngine = () => {
    setup.reset();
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
      guard.current = async () => true;
      created(row);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  const changed =
    name !== null ||
    selected !== (modelId ?? '') ||
    Boolean(
      placement ||
      runtimeId ||
      !enabled ||
      context ||
      parallel ||
      customAlias ||
      projectorChoice !== null ||
      template ||
      Object.keys(draft.config).length ||
      Object.keys(manualCaps).length ||
      manualCatalog.reasoning?.default_mode ||
      Object.keys(manualCatalog.model || {}).length ||
      JSON.stringify(manualCatalog.reasoning?.presets) !==
        JSON.stringify(defaultReasoningOptions()),
    );
  const guard = useRef<() => Promise<boolean>>(async () => true);
  const mayLeave = async () =>
    !busy &&
    (!changed ||
      (await confirm(
        'Leave without creating this deployment? Your changes will be discarded.',
        'Discard changes',
        { title: 'Discard unsaved changes?', cancel: 'Keep editing' },
      )));
  guard.current = async () => {
    if (!(await mayLeave())) return false;
    close();
    return true;
  };
  useEffect(() => {
    if (workspace && !suspended)
      return setNavigationGuard(() => guard.current());
  }, [workspace, suspended]);

  useEffect(() => {
    if (workspace || suspended || !changed) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changed, suspended, workspace]);

  if (suspended) return null;
  const needsEngine = Boolean(artifact && !options.engines.length);
  const generation = SAMPLING_KEYS.filter((key) => schema[key]);
  const extraSchema = Object.fromEntries(
    Object.entries(schema).filter(
      ([key]) =>
        !dedicatedKeys.includes(key) &&
        !hardwareGroups.some(({ keys }) => keys.includes(key)) &&
        !['reasoning-budget', 'draft-min', 'draft-max'].includes(key) &&
        !key.startsWith('spec-draft-n-'),
    ),
  );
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
      value={{
        ...draft,
        config: {
          ...draft.config,
          ...(projectorPath ? { mmproj: projectorPath } : {}),
        },
      }}
      schema={{ mmproj: schema.mmproj }}
      change={(d) =>
        setProjectorChoice(
          typeof d.config.mmproj === 'string' ? d.config.mmproj : '',
        )
      }
      allowProjectorPath
    />
  ) : null;
  const blocked =
    !available ||
    busy ||
    evidencePending ||
    hasConflict ||
    invalidContext ||
    invalidParallel ||
    Object.values(invalid).some(Boolean);

  const footer = (dismiss: () => void) => (
    <footer
      className={
        workspace
          ? 'sticky bottom-0 z-10 mt-6 flex flex-wrap items-center justify-between gap-3 border-t bg-background p-4'
          : 'flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-5 py-3'
      }
    >
      {workspace ? (
        <p className="muted text-sm" role="status">
          {hasConflict
            ? 'That API model ID is already in use.'
            : invalidContext || invalidParallel
              ? 'Review the values in Hardware & context.'
              : Object.values(invalid).some(Boolean)
                ? 'Review the highlighted fields under Compatibility.'
                : evidencePending
                  ? 'Checking what this engine supports…'
                  : available
                    ? 'Settings take effect when the model loads.'
                    : 'Choose an available engine or runtime under Deployment.'}
        </p>
      ) : (
        !needsEngine && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setSection('Deployment');
              openWorkspace();
            }}
            disabled={busy || !artifact}
          >
            <Settings2 data-icon="inline-start" /> Customize deployment
          </Button>
        )
      )}
      <div className="ml-auto flex gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={dismiss}
          disabled={busy}
        >
          Cancel
        </Button>
        {!workspace && needsEngine ? (
          <Button type="button" disabled={busy} onClick={installEngine}>
            <Cpu data-icon="inline-start" /> Install engine
          </Button>
        ) : (
          <Button type="submit" form={formId} disabled={blocked}>
            {busy ? 'Deploying…' : 'Deploy model'}
          </Button>
        )}
      </div>
    </footer>
  );
  const identity = !workspace || !runtime || section === 'Deployment';
  const identityFields = (
    <>
      <section
        className="grid grid-cols-1 gap-x-5 gap-y-3 sm:grid-cols-2"
        aria-label="Model and deployment"
      >
        <Field label="Model">
          <ChoicePicker
            label="Model"
            value={artifactId}
            onValueChange={(pickedValue) => {
              select(pickedValue);
              setName(null);
              setCustomAlias(null);
              setRuntimeId('');
              setPlacement('');
              setProjectorChoice(null);
              setTemplate(null);
              setManualCaps({});
              setManualCatalog({
                reasoning: { presets: defaultReasoningOptions() },
              });
              resetEngine();
            }}
          >
            {!artifact && (
              <PickerOption value="">Select an installed model</PickerOption>
            )}
            {(data.models || [])
              .filter((m) => !m.storage_missing?.length)
              .map((m) => (
                <PickerOption key={m.id} value={m.id}>
                  {deploymentName(m, [])}
                </PickerOption>
              ))}
          </ChoicePicker>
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
          <Button type="button" variant="outline" onClick={acquireModel}>
            Discover models
          </Button>
        </div>
      )}
      {needsEngine && (
        <Alert>
          <Cpu />
          <AlertDescription>
            <p className="font-medium text-foreground">
              This model needs an engine
            </p>
            <p>
              Install a compatible engine to deploy it. Your settings will be
              here when you return.
            </p>
            {workspace && (
              <Button type="button" onClick={installEngine}>
                Install engine
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      {options.pools.length > 0 && (workspace || !owner) && (
        <Field
          label="Runtime"
          hint="Reuse an unloaded runtime or create a separate one."
        >
          <ChoicePicker
            label="Runtime"
            value={choice}
            onValueChange={(pickedValue) => {
              setPlacement(pickedValue);
              resetEngine();
            }}
          >
            <PickerOption value="">Choose a runtime</PickerOption>
            {options.pools.map((p) => (
              <PickerOption key={p.id} value={'pool:' + p.id}>
                {p.name}
                {p.runtime_id
                  ? ` · ${options.engines.find((r) => r.id === p.runtime_id)?.name || 'llama.cpp'}`
                  : ''}
              </PickerOption>
            ))}
            <PickerOption value="new">Separate runtime</PickerOption>
          </ChoicePicker>
        </Field>
      )}
      {artifact && options.engines.length > 0 && (
        <div className="space-y-2">
          <SetupField {...setup.field('engine')}>
            <Field
              label="Engine"
              hint={
                owner
                  ? 'Choose another engine to create a separate runtime.'
                  : options.running.length
                    ? 'A compatible runtime is running. Choose an engine to create a separate runtime without unloading it.'
                    : 'Menagerie will create a separate runtime for this deployment.'
              }
            >
              <ChoicePicker
                label="Engine"
                value={runtime?.id ?? ''}
                onValueChange={(pickedValue) => {
                  setPlacement('new');
                  setRuntimeId(pickedValue);
                  resetEngine();
                  setup.mark('engine');
                }}
              >
                {(!runtime || options.engines.length > 1) && (
                  <PickerOption value="" disabled>
                    Choose an installed engine
                  </PickerOption>
                )}
                {options.engines.map((r) => (
                  <PickerOption key={r.id} value={r.id}>
                    {r.name}
                  </PickerOption>
                ))}
              </ChoicePicker>
            </Field>
          </SetupField>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={installEngine}
          >
            <Cpu data-icon="inline-start" /> Install another engine
          </Button>
        </div>
      )}

      {workspace && (
        <Field
          label="API model ID"
          hint="Leave blank to generate an ID from the deployment name."
        >
          <Input
            value={customAlias || ''}
            placeholder={alias || 'Generated from name'}
            aria-invalid={hasConflict}
            onChange={(e) => setCustomAlias(e.target.value || null)}
          />
        </Field>
      )}
      {workspace && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          Available to clients
        </label>
      )}
      {!workspace && schema[ctx] && (
        <SetupField {...setup.field('context')} edit={undefined}>
          <Field
            label="Context per request"
            hint="Leave blank to use the engine default."
          >
            <Input
              type="number"
              min={1}
              step={1}
              placeholder="Engine default"
              value={context}
              aria-invalid={invalidContext}
              onChange={(e) => {
                setup.mark('context');
                setContext(e.target.value);
              }}
            />
          </Field>
        </SetupField>
      )}
    </>
  );
  const content = (
    <>
      <SuggestAction
        source={source}
        requestScope={scope}
        onHints={setup.apply}
        publisher={
          workspace
            ? {
                apply: setup.applyPreset,
                supports: setup.presetSupports,
                selected: setup.selectedPreset,
              }
            : undefined
        }
        profileUnavailable="Open Customize deployment to apply supported sampling presets."
        disabled={busy || suspended}
      />
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <DraftFormProvider value={form}>
        <form
          id={formId}
          className={
            workspace
              ? 'deployment-create max-w-5xl'
              : 'deployment-create space-y-5'
          }
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <FieldSet disabled={busy}>
            {identity &&
              (workspace ? (
                <SettingsSection
                  name="deployment"
                  title="Deployment identity"
                  description="Choose the model and how clients will find it."
                >
                  {identityFields}
                </SettingsSection>
              ) : (
                <div className="space-y-4">{identityFields}</div>
              ))}
            {!workspace && projector && imageEvidence && (
              <Alert>
                <AlertDescription>
                  {projectorPath
                    ? catalog.model?.capabilities?.input?.includes('image')
                      ? selectedDownloadedProjector && downloadedProjector
                        ? `Image input is on with ${downloadedProjector.name}. `
                        : 'Image input is on. '
                      : 'A projector is selected, but image input is off. '
                    : 'This model has an image input option. '}
                  <button
                    type="button"
                    className="underline underline-offset-2"
                    onClick={() => {
                      setSection('Compatibility');
                      openWorkspace();
                    }}
                  >
                    {projectorPath ? 'Change projector' : 'Choose a projector'}
                  </button>
                  {!projectorPath && ' to enable it.'}
                </AlertDescription>
              </Alert>
            )}
            {workspace &&
              artifact &&
              runtime &&
              section === 'Hardware & context' && (
                <>
                  <SettingsSection
                    name="context"
                    title="Context & concurrency"
                    description="Set how much each request can see and how many can run at once."
                  >
                    <div className="grid gap-x-5 sm:grid-cols-2">
                      {schema[ctx] && (
                        <SetupField
                          {...setup.field('context')}
                          edit={undefined}
                        >
                          <Field
                            label="Context per request"
                            hint="Tokens per request. Blank uses the engine default."
                          >
                            <Input
                              type="number"
                              min={1}
                              step={1}
                              placeholder="Engine default"
                              value={context}
                              aria-invalid={invalidContext}
                              onChange={(e) => {
                                setup.mark('context');
                                setContext(e.target.value);
                              }}
                            />
                          </Field>
                        </SetupField>
                      )}
                      {schema.parallel && (
                        <Field
                          label="Concurrent requests"
                          hint="Blank uses the engine default."
                        >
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
                    </div>
                    {context &&
                      parallel &&
                      !invalidContext &&
                      !invalidParallel && (
                        <p className="muted">
                          {total.toLocaleString()} total tokens across{' '}
                          {concurrency} requests.
                        </p>
                      )}
                  </SettingsSection>
                  <SettingsSection
                    name="hardware"
                    title="Hardware & memory"
                    description={
                      owner
                        ? 'Device and loading policy come from ' +
                          owner.name +
                          '. Tune the allocation for this model below.'
                        : 'The engine manages placement by default. Override it here when you need to.'
                    }
                  >
                    <DraftResources
                      preview={resources.data}
                      error={resources.error}
                    />
                  </SettingsSection>
                  {hardwareGroups.map(
                    ({ title, description, keys }) =>
                      keys.some((key) => schema[key]) && (
                        <SettingsSection
                          key={title}
                          name={title}
                          title={title}
                          description={description}
                        >
                          <div className="grid items-start gap-4 sm:grid-cols-2">
                            {keys
                              .filter((key) => schema[key])
                              .map((key) => (
                                <RuntimeControl
                                  key={key}
                                  configKey={key}
                                  schema={schema}
                                  value={draft.config}
                                  change={setConfig}
                                  host={data.host?.[0]}
                                  recommendation={
                                    resources.data?.members?.[0]?.recommendation
                                  }
                                  compact
                                />
                              ))}
                          </div>
                        </SettingsSection>
                      ),
                  )}
                  <RuntimeFlagCard
                    name="engine-options"
                    disabled={busy}
                    formPath="config"
                    title="Other engine options"
                    keys={Object.keys(extraSchema)}
                    schema={extraSchema}
                    value={draft.config}
                    change={setConfig}
                    host={data.host?.[0] || {}}
                    showEmpty={false}
                  />
                </>
              )}
            {workspace && artifact && runtime && section === 'Generation' && (
              <>
                <SettingsSection
                  name="sampling"
                  title="Sampling"
                  description="Blank controls use engine defaults. Clients can override these per request."
                >
                  {generation.length ? (
                    <div className="grid items-start gap-4 sm:grid-cols-2">
                      {generation.map((key) => (
                        <SetupField key={key} {...setup.field(key as SetupKey)}>
                          <RuntimeControl
                            configKey={key}
                            schema={schema}
                            value={draft.config}
                            change={editSampling}
                            compact
                          />
                        </SetupField>
                      ))}
                    </div>
                  ) : (
                    <p className="muted">
                      This engine does not advertise sampling controls.
                    </p>
                  )}
                  {schema['reasoning-budget'] && (
                    <RuntimeControl
                      configKey="reasoning-budget"
                      schema={schema}
                      value={draft.config}
                      change={setConfig}
                      compact
                    />
                  )}
                </SettingsSection>
                <SetupField {...setup.field('reasoning')}>
                  <DefaultReasoning
                    catalog={catalog}
                    change={(next) => {
                      setup.mark('reasoning');
                      changeCatalog(next);
                    }}
                  />
                </SetupField>
                <Variants
                  catalog={catalog}
                  change={changeCatalog}
                  showDefault={false}
                />
                {(schema['spec-type'] ||
                  schema['spec-draft-model'] ||
                  schema['model-draft']) && (
                  <SettingsSection
                    name="speculative"
                    title="Speculative decoding"
                    description="Use a draft model or built-in prediction for faster generation when supported."
                  >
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
                  </SettingsSection>
                )}
              </>
            )}
            {workspace &&
              artifact &&
              runtime &&
              section === 'Compatibility' && (
                <>
                  <SettingsSection
                    name="client-capabilities"
                    title="Client capabilities"
                    description="What your clients can send to this deployment and what they can expect back."
                  >
                    {projector}
                    <p className="muted" role="status">
                      {evidencePending
                        ? 'Checking model and runtime evidence…'
                        : selectedDownloadedProjector &&
                            detected.input?.includes('image')
                          ? 'Image input is suggested because you downloaded a projector with these weights. Not verified by a request.'
                          : findings
                            ? 'Suggested from the model and engine metadata. Not verified by a request.'
                            : 'Engine capability check unavailable. Using model metadata.'}
                    </p>
                    {findings?.warnings.map((warning) => (
                      <p key={warning} className="muted">
                        {warning}
                      </p>
                    ))}
                    <Capabilities
                      catalog={catalog}
                      change={changeCatalog}
                      valid={(key, valid) =>
                        setInvalid((v) => ({ ...v, [key]: !valid }))
                      }
                      showOutputLimit={false}
                      imageInputUnavailable={
                        !schema.mmproj
                          ? 'The selected engine does not advertise projector support.'
                          : !projectorPath
                            ? 'Choose a projector to enable image input.'
                            : undefined
                      }
                    />
                  </SettingsSection>
                  <SettingsSection
                    name="prompt-format"
                    title="Prompt format"
                    description="Keep the model’s chat template unless it needs a different prompt format."
                  >
                    <ChatTemplateSettings
                      label="Chat template"
                      model={artifact}
                      override={template}
                      onChange={setTemplate}
                    />
                  </SettingsSection>
                </>
              )}
          </FieldSet>
        </form>
      </DraftFormProvider>
    </>
  );

  const discard = async () => {
    if (await mayLeave()) close();
  };
  if (!workspace)
    return (
      <Drawer
        open
        swipeDirection={mobile ? 'down' : 'right'}
        onOpenChange={(open, details) => {
          if (!open) {
            details.cancel();
            void discard();
          }
        }}
      >
        <DrawerContent>
          {confirmation}
          <DrawerHeader>
            <div className="flex items-center justify-between gap-2">
              <DrawerTitle className="text-lg">Deploy model</DrawerTitle>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close deployment panel"
                disabled={busy}
                onClick={() => void discard()}
              >
                <X />
              </Button>
            </div>
            <DrawerDescription>
              {needsEngine
                ? 'Install an engine to continue.'
                : 'Choose a model and give the deployment a name.'}
            </DrawerDescription>
          </DrawerHeader>
          <div className="dialog-body min-h-0 flex-1 overflow-y-auto overscroll-contain p-5">
            {content}
          </div>
          {footer(() => void discard())}
        </DrawerContent>
      </Drawer>
    );

  return (
    <section aria-labelledby={headingId} className="max-w-5xl space-y-5">
      {confirmation}
      <Button
        type="button"
        variant="ghost"
        onClick={() => void discard()}
        disabled={busy}
        className="-ml-2"
      >
        <ArrowLeft data-icon="inline-start" /> Back
      </Button>
      <header>
        <p className="muted text-sm">
          {artifact ? deploymentName(artifact, []) : 'New deployment'}
        </p>
        <h1 ref={heading} tabIndex={-1} id={headingId}>
          Configure deployment
        </h1>
        <p className="muted">
          Change what you need, then deploy. Unchanged settings use their
          defaults.
        </p>
      </header>
      <Tabs
        items={
          runtime
            ? [
                'Deployment',
                'Hardware & context',
                'Generation',
                'Compatibility',
              ]
            : ['Deployment']
        }
        value={section}
        onChange={setSection}
        label="Deployment settings"
      />
      {content}
      {footer(() => void discard())}
    </section>
  );
}
