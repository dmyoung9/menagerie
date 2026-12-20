import * as d from './decode.ts';
import type * as T from './types';

export const jsonValue: d.Decoder<T.JsonValue> = (value, path = '$') => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number') return d.number(value, path);
  if (Array.isArray(value)) return d.array(jsonValue)(value, path);
  return d.record(jsonValue)(value, path);
};
export const jsonObject = d.record(jsonValue);
export const stringArray = d.array(d.string);
export const environment = d.record(d.string);
const opt = d.optional;
const maybeNumber = opt(d.nullable(d.number));
const maybeString = opt(d.nullable(d.string));
const unknownObject = d.record(d.unknown);

export const capabilityEvidence = d.object<T.CapabilityEvidence>({
  source: d.oneOf(
    'artifact',
    'tokenizer',
    'model-card',
    'runtime',
    'inference-test',
    'user',
  ),
  detail: d.string,
  confidence: d.oneOf('high', 'medium', 'low'),
});
export const capability = d.object<T.Capability>({
  status: d.oneOf('supported', 'unsupported', 'unknown'),
  value: opt(jsonValue),
  evidence: d.array(capabilityEvidence),
  conflicting: opt(d.boolean),
});
export const parameterRecommendation = d.object<T.ParameterRecommendation>({
  parameter: d.string,
  value: d.number,
  compatible: d.nullable(d.boolean),
  source: d.string,
  detail: d.string,
});
export const capabilityPreview = d.object<T.CapabilityPreview>({
  video_setup: opt(d.boolean),
  model: d.record(capability),
  effective: d.record(capability),
  warnings: stringArray,
  recommendations: d.array(parameterRecommendation),
});
const parameterOwner = d.oneOf(
  'installation',
  'runtime-process',
  'model-deployment',
  'request-variant',
);
export const parameterPresentation = d.object<T.ParameterPresentation>({
  category: d.oneOf(
    'model-runtime',
    'resources-context',
    'generation',
    'advanced',
  ),
  owner: parameterOwner,
  owner_by_mode: opt(
    d.object({
      standalone: opt(parameterOwner),
      'native-pool': opt(parameterOwner),
    }),
  ),
  inheritable: d.boolean,
  automatic_value: opt(
    d.nullable(d.union(d.string, d.union(d.number, d.boolean))),
  ),
  request_overridable: d.boolean,
  provenance: d.oneOf('adapter', 'executable-help'),
});

export const runtimeField = d.object<T.RuntimeField>({
  type: opt(d.string),
  label: opt(d.string),
  description: opt(d.string),
  default: opt(jsonValue),
  engine_default: opt(d.number),
  default_from: opt(d.string),
  default_note: opt(d.string),
  min: opt(d.number),
  max: opt(d.number),
  enum: opt(d.array(jsonValue)),
  options: opt(d.array(jsonValue)),
  choices: opt(stringArray),
  units: opt(d.string),
  cpu_only: opt(d.boolean),
  restart_required: opt(d.boolean),
  presentation: opt(parameterPresentation),
});
const reasoning = d.union(
  d.boolean,
  d.object<{ supported: boolean }>({ supported: d.boolean }),
);
export const modelCapabilities = d.object<T.ModelCapabilities>({
  tools: opt(d.boolean),
  input: stringArray,
  output: stringArray,
  reasoning: opt(reasoning),
});
const partialCapabilities: d.Decoder<Partial<T.ModelCapabilities>> = (
  value,
  path,
) => {
  const fields = d.object({
    tools: opt(d.boolean),
    input: opt(stringArray),
    output: opt(stringArray),
    reasoning: opt(reasoning),
  });
  return fields(value, path);
};
const preset = d.object<T.ReasoningPreset>({
  id: d.string,
  name: opt(d.string),
  enabled: d.boolean,
  body: jsonObject,
  prompt_prefix: opt(d.string),
  source: opt(d.string),
});
const variant = d.object<{
  id: string;
  body?: T.JsonObject;
  settings?: T.JsonObject;
}>({ id: d.string, body: opt(jsonObject), settings: opt(jsonObject) });
const catalogSettings = d.object<T.ModelCatalogSettings>({
  name: opt(d.string),
  capabilities: opt(partialCapabilities),
  limit: opt(d.object({ output: opt(d.number), context: opt(d.number) })),
  variants: opt(d.array(variant)),
});
export const modelCatalog = d.object<T.ModelCatalog>({
  catalog_id: opt(d.string),
  model: opt(catalogSettings),
  reasoning: opt(
    d.object({
      presets: opt(d.array(preset)),
      default_mode: opt(d.nullable(d.string)),
    }),
  ),
});
const dependency = d.object<{
  name: string;
  size?: number | null;
  suggested?: boolean;
}>({
  name: d.string,
  size: maybeNumber,
  suggested: opt(d.boolean),
});
export const discoveredCapabilities = d.object<T.DiscoveredCapabilities>({
  findings: opt(d.record(capability)),
  recommendations: opt(d.array(parameterRecommendation)),
  input: opt(stringArray),
  output: opt(stringArray),
  decision_model: opt(d.boolean),
  tools: opt(d.boolean),
  reasoning: opt(reasoning),
  reasoning_effort: opt(stringArray),
  thinking_toggle: opt(d.boolean),
  evidence: opt(stringArray),
  note: opt(d.string),
  warnings: opt(stringArray),
  dependencies: opt(d.array(dependency)),
});
const metadata: d.Decoder<T.ArtifactMetadata> = (value, path) => {
  const result = unknownObject(value, path);
  if (result.config !== undefined && result.config !== null) {
    const config = unknownObject(result.config, `${path}.config`);
    if (config.text_config !== undefined && config.text_config !== null)
      config.text_config = unknownObject(
        config.text_config,
        `${path}.config.text_config`,
      );
    result.config = config;
  }
  if (result.draft_head !== undefined && result.draft_head !== null)
    result.draft_head = d.object({
      name: d.string,
      path: d.string,
      sha256: opt(d.string),
    })(result.draft_head, `${path}.draft_head`);
  if (result.projector !== undefined && result.projector !== null)
    result.projector = d.object({
      name: d.string,
      path: d.string,
      modalities: opt(stringArray),
    })(result.projector, `${path}.projector`);
  return result as T.ArtifactMetadata;
};
const templateKind = d.oneOf('published', 'embedded', 'custom');
const templateSource = d.oneOf('automatic', 'embedded', 'published', 'custom');
const templateStatus = d.oneOf('available', 'missing', 'failed');
export const templateAssetPublic = d.object<T.TemplateAssetPublic>({
  id: d.string,
  kind: templateKind,
  artifact_id: d.nullable(d.string),
  name: d.string,
  repo: d.nullable(d.string),
  source_revision: d.nullable(d.string),
  file_path: d.nullable(d.string),
  relative_path: d.nullable(d.string),
  sha256: d.string,
  size_bytes: d.nullable(d.number),
  status: opt(templateStatus),
  error: d.nullable(d.string),
});
export const templateSelection = d.object<T.TemplateSelection>({
  source: templateSource,
  asset_id: d.nullable(d.string),
});
export const artifact = d.object<T.Artifact>({
  id: d.string,
  revision: d.number,
  name: d.string,
  format: d.string,
  repo: maybeString,
  source_revision: maybeString,
  upstream_ref: maybeString,
  source: opt(d.string),
  architecture: maybeString,
  size_bytes: opt(d.number),
  quantization: maybeString,
  quantization_label: maybeString,
  local_path: opt(d.string),
  sha256: maybeString,
  metadata: opt(metadata),
  discovered_capabilities: opt(discoveredCapabilities),
  template_default: opt(d.nullable(templateSelection)),
  templates: opt(d.array(templateAssetPublic)),
  weight_files: opt(d.array(d.string)),
  storage_missing: opt(d.array(d.string)),
  companion_files: opt(
    d.array(
      d.object({
        id: opt(d.string),
        role: opt(d.string),
        name: d.string,
        size_bytes: maybeNumber,
        status: d.string,
      }),
    ),
  ),
});
export const runtimeCapabilities = d.object<T.RuntimeCapabilities>({
  features: opt(d.record(capability)),
  sha256: opt(d.string),
  version: opt(d.string),
  flags: opt(stringArray),
  formats: opt(stringArray),
  schema: opt(d.record(runtimeField)),
});
export const runtime = d.object<T.Runtime>({
  id: d.string,
  revision: d.number,
  name: d.string,
  engine: d.string,
  execution_kind: opt(d.string),
  executable: opt(d.string),
  env: opt(environment),
  command_template: opt(stringArray),
  trust: opt(d.boolean),
  version: maybeString,
  commit: maybeString,
  fork_url: maybeString,
  formats: opt(stringArray),
  managed: opt(
    d.object({
      recipe_id: opt(d.string),
      backend: opt(d.string),
      source: opt(d.string),
    }),
  ),
  capabilities: opt(runtimeCapabilities),
});
export const runtimeDraft = d.object<T.RuntimeDraft>({
  id: opt(d.string),
  name: d.string,
  engine: d.string,
  execution_kind: d.string,
  executable: d.string,
  env: environment,
  command_template: stringArray,
  trust: d.boolean,
  version: maybeString,
  commit: maybeString,
  fork_url: maybeString,
  formats: opt(stringArray),
});
export const profileSnapshot = d.object<T.ProfileSnapshot>({
  artifact_id: d.string,
  runtime_id: d.string,
  config: jsonObject,
  raw_args: stringArray,
  catalog: modelCatalog,
});
export const resourceConfiguration = d.object<T.ResourceConfiguration>({
  name: opt(d.string),
  artifact_id: d.string,
  runtime_id: d.string,
  config: jsonObject,
  raw_args: stringArray,
  catalog: modelCatalog,
});
const lifecycle = d.object<T.DeploymentLifecycle>({
  deployed: opt(d.boolean),
  runtime: opt(d.string),
  serving: opt(d.boolean),
  failure: maybeString,
  last_stop_reason: maybeString,
});
export const deployment: d.Decoder<T.Deployment> = (value, path) =>
  d.object<T.Deployment>({
    draining: opt(d.boolean),
    icon: maybeString,
    icon_color: maybeString,
    appearance_revision: opt(d.number),
    engine_pool: opt(d.boolean),
    max_loaded: opt(d.number),
    id: d.string,
    name: d.string,
    artifact_id: d.string,
    runtime_id: d.string,
    config: jsonObject,
    raw_args: stringArray,
    catalog: modelCatalog,
    profile_snapshot: opt(profileSnapshot),
    alias: d.string,
    unit_name: opt(d.string),
    member_availability: opt(d.boolean),
    router_start_target: opt(d.nullable(d.boolean)),
    changes_pending: opt(d.boolean),
    runtime_assignment: opt(d.oneOf('automatic', 'dedicated')),
    identifier_mode: opt(d.oneOf('generated', 'custom')),
    active_alias: opt(d.string),
    port: opt(d.nullable(d.number)),
    residency: opt(d.string),
    priority: opt(d.number),
    idle_timeout: opt(d.number),
    allow_eviction: opt(d.boolean),
    enabled: d.boolean,
    state: d.string,
    session_id: opt(d.nullable(d.string)),
    gpu: opt(d.nullable(d.number)),
    queue_timeout: opt(d.number),
    revision: d.number,
    member_only: opt(d.boolean),
    unit_id: opt(d.string),
    lifecycle: opt(lifecycle),
    inflight: opt(d.number),
    historical_requests: opt(d.number),
    template_override: opt(d.nullable(templateSelection)),
    runtime_observation: opt(
      d.nullable(
        d.object({
          residency: d.string,
          resolved: opt(d.record(d.number)),
          memory: opt(jsonValue),
          source: d.string,
          observed_at: opt(d.number),
        }),
      ),
    ),
  })(value, path);
export const servingDeployment: d.Decoder<T.ServingDeployment> = (
  value,
  path = '$',
) => {
  const input = d.recordValue(value, path);
  const members = d.array(deployment)(input.members, `${path}.members`);
  const member_ids = stringArray(input.member_ids, `${path}.member_ids`);
  const multi = d.boolean(input.multi_model, `${path}.multi_model`);
  if (!multi)
    return {
      ...deployment(value, path),
      multi_model: false,
      members,
      member_ids,
    };
  // A group has no member-specific alias or profile snapshot; it does own
  // the pool runtime, device and serving port.
  for (const key of ['alias', 'profile_snapshot']) {
    if (input[key] !== undefined)
      d.fail(`${path}.${key}`, 'no member-specific field on a serving group');
  }
  const common = d.object({
    draining: opt(d.boolean),
    proposed_configuration: opt(deploymentSetDraft),
    id: d.string,
    name: d.string,
    enabled: d.boolean,
    engine_pool: opt(d.boolean),
    runtime_id: opt(d.nullable(d.string)),
    gpu: opt(d.nullable(d.number)),
    port: opt(d.nullable(d.number)),
    max_loaded: opt(d.number),
    state: d.string,
    residency: opt(d.string),
    priority: opt(d.number),
    idle_timeout: opt(d.number),
    queue_timeout: opt(d.number),
    allow_eviction: opt(d.boolean),
    revision: d.number,
    lifecycle: opt(lifecycle),
    inflight: opt(d.number),
    historical_requests: opt(d.number),
  })(value, path);
  return { ...common, multi_model: true, members, member_ids };
};
export const deploymentDraft = d.object<T.DeploymentDraft>({
  identifier_mode: opt(d.oneOf('generated', 'custom')),
  runtime_assignment: opt(d.oneOf('automatic', 'dedicated')),
  id: opt(d.string),
  name: d.string,
  artifact_id: d.string,
  runtime_id: d.string,
  config: jsonObject,
  raw_args: stringArray,
  catalog: modelCatalog,
  alias: d.string,
  port: d.nullable(d.number),
  residency: d.string,
  priority: d.number,
  idle_timeout: d.number,
  allow_eviction: d.boolean,
  enabled: d.boolean,
  gpu: d.nullable(d.number),
  queue_timeout: d.number,
  template_override: opt(d.nullable(templateSelection)),
});
export const deploymentSetDraft = d.object<T.DeploymentSetDraft>({
  id: opt(d.string),
  name: d.string,
  engine_pool: opt(d.boolean),
  runtime_id: opt(d.nullable(d.string)),
  gpu: opt(d.nullable(d.number)),
  port: opt(d.nullable(d.number)),
  max_loaded: opt(d.number),
  residency: d.string,
  priority: d.number,
  idle_timeout: d.number,
  allow_eviction: d.boolean,
  enabled: d.boolean,
  queue_timeout: d.number,
  members: d.array(deploymentDraft),
});
export const gpu = d.object<T.GpuSnapshot>({
  index: d.number,
  name: d.string,
  total_mib: maybeNumber,
  used_mib: maybeNumber,
  free_mib: maybeNumber,
  utilization: maybeNumber,
  temperature: maybeNumber,
  power_w: maybeNumber,
  clock_mhz: maybeNumber,
});
const deploymentMetrics = d.object<T.HostDeploymentMetrics>({
  session_id: opt(d.string),
  profile_hash: opt(d.string),
  gpu_by_device_mib: opt(d.record(d.nullable(d.number))),
  gpu_mib: maybeNumber,
  rss_mib: maybeNumber,
  cpu_percent: maybeNumber,
  swap_mib: maybeNumber,
  pids: opt(d.array(d.number)),
});
export const host = d.object<T.HostSnapshot>({
  os_family: d.optional(d.nullable(d.oneOf('Linux', 'Windows', 'macOS'))),
  ts: opt(d.number),
  publication_ts: opt(d.number),
  process_sample_ts: opt(d.number),
  process_hardware_ts: opt(d.number),
  gpu_stale: opt(d.boolean),
  gpu_sample_ts: opt(d.number),
  age_seconds: opt(d.number),
  stale: opt(d.boolean),
  cpu_count: maybeNumber,
  cpu_percent: opt(d.number),
  ram_total_mib: opt(d.number),
  ram_available_mib: maybeNumber,
  swap_used_mib: opt(d.number),
  disk_free_gib: opt(d.number),
  disk_total_gib: opt(d.number),
  load_average: opt(d.array(d.number)),
  process_gpu_totals: opt(d.array(gpu)),
  gpus: opt(d.array(gpu)),
  processes: opt(
    d.array(
      d.object<T.ProcessSample>({
        gpu_index: maybeNumber,
        pid: d.number,
        name: d.string,
        gpu_mib: d.nullable(d.number),
      }),
    ),
  ),
  errors: opt(stringArray),
  pressure: opt(d.boolean),
  deployments: opt(d.record(deploymentMetrics)),
  runtime_metrics: opt(d.record(d.record(d.number))),
});
export const settings = d.object<T.HostSettings>({
  gpu_headroom_mib: d.number,
  ram_headroom_mib: d.number,
  temperature_limit: d.number,
  max_queue: d.number,
  sample_seconds: d.number,
  retention_days: d.number,
  summary_days: d.number,
  history_quota_mib: d.number,
  expose_on_demand: d.boolean,
});
const requestThroughputFields = {
  ts: d.number,
  prefill_tok_s: d.nullable(d.number),
  generation_tok_s: d.nullable(d.number),
  draft_n: opt(d.number),
  draft_n_accepted: opt(d.number),
};
export const requestThroughput = d.object<T.RequestThroughput>(
  requestThroughputFields,
);
const decodeSample = d.object<T.DecodeSample>({
  ts: d.number,
  rate: d.number,
  segment: d.number,
});
const modelRequestThroughput = d.object<T.ModelRequestThroughput>({
  ...requestThroughputFields,
  deployment_id: d.string,
  trend: opt(d.array(decodeSample)),
});
export const deploymentThroughput = d.object<T.DeploymentThroughput>({
  inflight: d.number,
  current: d.nullable(modelRequestThroughput),
  last: d.nullable(modelRequestThroughput),
  sampled_at: d.number,
  trend: d.array(decodeSample),
});
export const deploymentLive = d.object<T.DeploymentLive>({
  deployment_id: d.string,
  throughput: deploymentThroughput,
  observation: d.nullable(
    d.object({
      residency: d.nullable(d.string),
      expert_activity: jsonValue,
      expert_live: opt(d.boolean),
    }),
  ),
});
export const appUpdateState = d.oneOf(
  'not_checked',
  'update_available',
  'up_to_date',
  'unsupported',
  'check_failed',
);
const officialReleaseUrl: d.Decoder<string> = (value, path = '$') => {
  const url = d.string(value, path);
  return /^https:\/\/github\.com\/dmyoung9\/menagerie\/releases\/(tag|download)\/v[0-9][A-Za-z0-9./-]*$/.test(
    url,
  )
    ? url
    : d.fail(path, 'an official release URL');
};
export const appUpdates = d.object<T.AppUpdateSnapshot>({
  can_update: d.optional(d.boolean),
  installed: d.object({
    version: d.string,
    method: d.oneOf(
      'managed-linux',
      'native-windows',
      'container',
      'unmanaged',
    ),
    platform: d.string,
    scope: d.oneOf('local', 'server'),
  }),
  channel: d.oneOf('stable', 'preview'),
  background: d.boolean,
  status: appUpdateState,
  checking: d.boolean,
  last_success_at: d.nullable(d.number),
  last_attempt_at: d.nullable(d.number),
  retry_at: d.nullable(d.number),
  latest: d.nullable(
    d.object({
      version: d.string,
      prerelease: d.boolean,
      release_url: officialReleaseUrl,
      image_ref: d.nullable(d.string),
      asset: d.nullable(
        d.object({
          name: d.string,
          url: officialReleaseUrl,
          size: d.number,
          digest: d.nullable(d.string),
        }),
      ),
    }),
  ),
  error: d.nullable(d.string),
});
export const status = d.object<T.AppStatus>({
  version: d.string,
  app_update: opt(appUpdateState),
  app_update_release: opt(
    d.nullable(d.object({ version: d.string, prerelease: d.boolean })),
  ),
  csrf_token: d.string,
  host,
  latest_request_throughput: opt(d.nullable(modelRequestThroughput)),
  current_request_throughput: opt(d.nullable(modelRequestThroughput)),
  model_request_throughput: opt(d.array(modelRequestThroughput)),
  model_request_queue: opt(d.record(d.number)),
  collector: opt(
    d.object<T.CollectorHealth>({
      consecutive_errors: d.number,
      last_error: maybeString,
      last_error_at: maybeNumber,
    }),
  ),
  deployments: d.array(deployment),
  serving_deployments: opt(d.array(servingDeployment)),
  settings,
  queue: d.number,
  gateway: d.string,
  gateway_url: d.string,
  state_path: d.string,
});
export function eventPayload(event: T.OperationEvent): T.OperationEventPayload {
  const data = event.data || {};
  if (event.kind === 'state')
    return {
      ...d.object<{ to?: string; state?: string; reason?: string | null }>({
        to: opt(d.string),
        state: opt(d.string),
        reason: maybeString,
      })(data),
      kind: 'state',
    };
  if (event.kind === 'deployment' && typeof data.enabled === 'boolean')
    return { kind: 'deployment', enabled: data.enabled };
  return { kind: 'other', value: data };
}
export const operationEvent: d.Decoder<T.OperationEvent> = (value, path) => {
  const event = d.object<T.OperationEvent>({
    seq: d.number,
    ts: d.number,
    kind: d.string,
    deployment_id: maybeString,
    data: opt(unknownObject),
  })(value, path);
  eventPayload(event);
  return event;
};
export const job = d.object<T.Job>({
  operation: opt(d.string),
  engine_recipe_id: opt(d.string),
  deployment_id: opt(d.string),
  model_id: opt(d.string),
  repo: opt(d.string),
  filename: opt(d.string),
  file_names: opt(d.array(d.string)),
  selected: opt(d.array(d.string)),
  download_selection: opt(
    d.object({
      source_revision: d.string,
      projector: opt(d.string),
      draft: opt(d.string),
    }),
  ),
  retry_of: opt(d.string),
  result: opt(d.unknown),
  ended_at: opt(d.number),
  id: d.string,
  revision: d.number,
  name: d.string,
  state: d.string,
  created_at: d.number,
  progress: opt(d.string),
  transfer: opt(
    d.nullable(
      d.object({
        done_bytes: d.number,
        total_bytes: maybeNumber,
        rate_bytes_per_second: maybeNumber,
      }),
    ),
  ),
  error: opt(d.string),
});
export const recommendation = d.object<T.RuntimeRecommendation>({
  gpu_layers_max: maybeNumber,
  gpu_memory_utilization_min: opt(d.number),
  gpu_memory_utilization_max: opt(d.number),
  context_key: opt(d.string),
  context_recommended_max: maybeNumber,
  context_default: maybeNumber,
  parallel_recommended_max: maybeNumber,
  reason: opt(d.string),
});
export const engineRecommendation = d.object<T.EngineRecommendation>({
  engine: maybeString,
  source: maybeString,
  reason: opt(d.string),
});
export const resourceEstimate = d.object<T.ResourceEstimate>({
  peak_mib: d.nullable(d.number),
  ram_mib: d.nullable(d.number),
  file_size_bytes: d.nullable(d.number),
  kv_mib: d.nullable(d.number),
  kv_bytes_per_token: maybeNumber,
  components: opt(d.nullable(d.record(d.number))),
  basis: d.oneOf('observed', 'derived', 'engine', 'unavailable'),
  sample_count: d.number,
  provenance: d.string,
  profile_hash: d.string,
});
const peakSummary = d.object<T.ResourceHistoryGroup['gpu']>({
  sample_count: d.number,
  mean_peak_mib: d.nullable(d.number),
  max_peak_mib: d.nullable(d.number),
});
export const resourceHistory = d.array(
  d.object<T.ResourceHistoryGroup>({
    configuration: opt(jsonObject),
    runtime_name: maybeString,
    gpu_index: maybeNumber,
    artifact_id: d.nullable(d.string),
    model_name: d.string,
    profile_hash: d.string,
    run_count: d.number,
    first_run_at: d.number,
    last_run_at: d.number,
    gpu: peakSummary,
    ram: peakSummary,
    runs: d.array(
      d.object<T.ResourceHistoryGroup['runs'][number]>({
        id: d.string,
        started_at: d.number,
        ended_at: d.nullable(d.number),
        outcome: d.string,
        peak_gpu_mib: d.nullable(d.number),
        peak_ram_mib: d.nullable(d.number),
      }),
    ),
  }),
);
export const resourcePreview = d.object<T.ResourcePreview>({
  ram_total_mib: maybeNumber,
  members: d.array(
    d.object<T.ResourcePreviewMember>({
      key: d.string,
      name: d.string,
      gpu: d.nullable(d.number),
      estimate: resourceEstimate,
      native_fit_evidence: opt(
        d.object({
          context_tokens: d.number,
          sample_count: d.number,
          gpu_mib: d.number,
          gpu_name: d.string,
          available_mib: d.nullable(d.number),
        }),
      ),
      recommendation: opt(recommendation),
    }),
  ),
  gpus: d.array(
    d.object<T.ResourcePreviewGpu>({
      index: d.number,
      name: d.string,
      total_mib: d.nullable(d.number),
      used_mib: d.nullable(d.number),
      free_mib: d.nullable(d.number),
      headroom_mib: d.number,
      draft_mib: d.nullable(d.number),
      remaining_mib: d.nullable(d.number),
      status: d.oneOf('within_budget', 'over_budget', 'unavailable'),
    }),
  ),
  ram_available_mib: d.nullable(d.number),
  ram_headroom_mib: d.number,
  ram_draft_mib: d.nullable(d.number),
  ram_remaining_mib: d.nullable(d.number),
  sample_ts: maybeNumber,
  sample_seconds: opt(d.number),
  note: opt(d.string),
});
export const resourcePreviewDraft = d.object<T.ResourcePreviewDraft>({
  name: opt(d.string),
  gpu: opt(d.nullable(d.number)),
  configuration: opt(resourceConfiguration),
});
export const resourceDraft = d.object<T.ResourceDraft>({
  name: d.string,
  gpu: d.nullable(d.number),
  configuration: resourceConfiguration,
});
export const resourcePreviewRequest = d.object<T.ResourcePreviewRequest>({
  members: d.array(resourceDraft),
});
export const launchPlan = d.object<T.LaunchPlan>({
  resources: opt(resourcePreview),
  estimates: d.record(resourceEstimate),
  stops: stringArray,
  errors: stringArray,
  warnings: stringArray,
  plan_token: d.string,
});
export const engineCatalog = d.object<T.EngineReleaseCatalog>({
  engines: d.array(
    d.object<T.EngineCatalogEntry>({
      id: d.string,
      name: d.string,
      description: opt(d.string),
      note: opt(d.string),
      protocol: opt(d.string),
      repository: opt(d.string),
      releases: d.array(
        d.object<T.EngineRelease>({
          id: d.string,
          version: d.string,
          backend: d.string,
          requirements: opt(d.string),
          source: opt(d.string),
          repository: opt(d.string),
        }),
      ),
    }),
  ),
  note: opt(d.string),
});
export const catalogModel = d.object<T.CatalogModel>({
  id: d.string,
  tags: opt(d.nullable(stringArray)),
  downloads: maybeNumber,
  likes: maybeNumber,
  pipeline_tag: maybeString,
  capabilities: opt(
    d.object({
      input: stringArray,
      output: stringArray,
      decision_model: d.boolean,
    }),
  ),
  gated: opt(d.nullable(d.union(d.boolean, d.string))),
});
const catalogFile = d.object<import('./variants').CatalogFile>({
  role: opt(d.string),
  quantization: opt(d.string),
  name: d.string,
  size: d.nullable(d.number),
  sha256: maybeString,
});
const catalogDependencies = d.array(
  d.object({
    name: d.string,
    size: d.nullable(d.number),
    sha256: maybeString,
    suggested: opt(d.boolean),
    matched_weights: opt(stringArray),
    match_reason: opt(d.string),
    modalities: opt(stringArray),
    kind: opt(d.string),
    status: opt(d.string),
  }),
);
export const catalogFiles = d.object<T.CatalogFiles>({
  revision: d.string,
  bundle_map: opt(d.object({ 'Model snapshot': opt(stringArray) })),
  files: d.array(catalogFile),
  capabilities: opt(
    d.object({
      input: stringArray,
      output: opt(stringArray),
      decision_model: opt(d.boolean),
      tools: opt(d.boolean),
      reasoning: opt(reasoning),
      evidence: stringArray,
      note: opt(d.string),
      warnings: opt(stringArray),
      dependencies: catalogDependencies,
    }),
  ),
});
export const catalogRevision = d.object<T.CatalogRevision>({
  name: d.string,
  kind: d.string,
});

const acquisitionStatus = d.oneOf(
  'not_downloaded',
  'downloading',
  'downloaded',
  'failed',
  'missing',
);
const manifestFile = d.object<T.ManifestFile>({
  name: d.string,
  role: opt(d.string),
  mtp: opt(d.oneOf('built-in', 'detached-head')),
  size: d.nullable(d.number),
  sha256: maybeString,
  status: acquisitionStatus,
  available_locally: opt(d.boolean),
  local_path: opt(d.nullable(d.string)),
  error: opt(d.nullable(d.string)),
});
const manifestGroup = d.object<T.ManifestGroup>({
  id: d.string,
  name: d.string,
  kind: d.oneOf('gguf_split', 'safetensors', 'companion', 'standalone'),
  required: stringArray,
  complete: d.boolean,
  local_status: d.record(acquisitionStatus),
  downloaded_count: d.number,
  failed_count: d.number,
  downloading_count: d.number,
});
export const repositoryManifest = d.object<T.RepositoryManifest>({
  pipeline_tag: opt(d.nullable(d.string)),
  likes: opt(d.nullable(d.number)),
  downloads: opt(d.nullable(d.number)),
  tags: opt(stringArray),
  repo: d.string,
  revision: d.string,
  gated: opt(d.nullable(d.union(d.boolean, d.string))),
  files: d.array(manifestFile),
  groups: d.array(manifestGroup),
  dependencies: opt(catalogDependencies),
  selected: opt(stringArray),
  required_files: opt(stringArray),
  pending: opt(stringArray),
  retry_targets: opt(stringArray),
});
export const repositoryReadme = d.object<T.RepositoryReadme>({
  repo: d.string,
  revision: d.string,
  content: d.nullable(d.string),
});
export const historySession = d.object<T.HistorySession>({
  id: d.string,
  started_at: d.number,
  deployment_snapshot: (value, path) => {
    const input = d.recordValue(value, path);
    return {
      ...deployment(value, path),
      profile_snapshot: profileSnapshot(
        input.profile_snapshot,
        `${path}.profile_snapshot`,
      ),
    };
  },
  peak_gpu_mib: opt(d.number),
  peak_ram_mib: opt(d.number),
  outcome: opt(d.string),
});
export const historyRequest = d.object<T.HistoryRequest>({
  ts: opt(d.number),
  deployment_id: opt(d.string),
  id: d.string,
  data: d.object({
    model_alias: opt(d.string),
    latency: maybeNumber,
    ttft: maybeNumber,
    prompt_tokens: maybeNumber,
    cached_prompt_tokens: maybeNumber,
    output_tokens: maybeNumber,
    error: maybeString,
  }),
});
export const historyActivation = d.object<T.HistoryActivation>({
  id: d.string,
  state: d.string,
  started_at: d.number,
  deployment_name: opt(d.string),
});
export const logs = d.object<{ text: string }>({ text: d.string });
export const backup = d.object<{ path: string }>({ path: d.string });
export const identity = d.object<{ id: string }>({ id: d.string });
export const configurationSave = d.object<{
  id: string;
  changes_pending?: boolean;
}>({ id: d.string, changes_pending: opt(d.boolean) });
export const sourceBuildPlan = d.object<T.SourceBuildPlan>({
  warning: d.string,
  commands: d.array(stringArray),
  token: d.string,
});
