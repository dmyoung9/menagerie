/** JSON-compatible values accepted by runtime configuration and request bodies. */
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = Record<string, JsonValue>;
export type UnknownRecord = Record<string, unknown>;

export type SupportStatus = 'supported' | 'unsupported' | 'unknown';
export type CapabilityEvidence = {
  source:
    | 'artifact'
    | 'tokenizer'
    | 'model-card'
    | 'runtime'
    | 'inference-test'
    | 'user';
  detail: string;
  confidence: 'high' | 'medium' | 'low';
};
export type Capability<T = JsonValue> = {
  status: SupportStatus;
  value?: T | null;
  evidence: CapabilityEvidence[];
  conflicting?: boolean;
};
export type ParameterRecommendation = {
  parameter: string;
  value: number;
  compatible: boolean | null;
  source: string;
  detail: string;
};
export type CapabilityPreview = {
  video_setup?: boolean;
  model: Record<string, Capability>;
  effective: Record<string, Capability>;
  warnings: string[];
  recommendations: ParameterRecommendation[];
};
export type ParameterOwner =
  'installation' | 'runtime-process' | 'model-deployment' | 'request-variant';
export type ParameterPresentation = {
  category: 'model-runtime' | 'resources-context' | 'generation' | 'advanced';
  owner: ParameterOwner;
  owner_by_mode?: Partial<Record<'standalone' | 'native-pool', ParameterOwner>>;
  inheritable: boolean;
  automatic_value?: string | number | boolean | null;
  request_overridable: boolean;
  provenance: 'adapter' | 'executable-help';
};

export type RuntimeField = {
  type?: string;
  label?: string;
  description?: string;
  default?: JsonValue;
  engine_default?: number;
  default_note?: string;
  default_from?: string;
  min?: number;
  max?: number;
  enum?: JsonValue[];
  options?: JsonValue[];
  choices?: string[];
  units?: string;
  cpu_only?: boolean;
  restart_required?: boolean;
  presentation?: ParameterPresentation;
};

export type ModelCapabilities = {
  tools?: boolean;
  input: string[];
  output: string[];
  reasoning?: boolean | { supported: boolean };
};
export type ReasoningPreset = {
  id: string;
  name?: string;
  enabled: boolean;
  body: JsonObject;
  prompt_prefix?: string;
  source?: string;
};
export type ModelCatalogSettings = {
  name?: string;
  capabilities?: Partial<ModelCapabilities>;
  limit?: { output?: number; context?: number };
  variants?: { id: string; body?: JsonObject; settings?: JsonObject }[];
};
export type ModelCatalog = {
  catalog_id?: string;
  model?: ModelCatalogSettings;
  reasoning?: { presets?: ReasoningPreset[]; default_mode?: string | null };
};
export type ConfiguredModelCatalog = Omit<
  ModelCatalog,
  'model' | 'reasoning'
> & {
  model: ModelCatalogSettings & { capabilities: ModelCapabilities };
  reasoning: { presets: ReasoningPreset[]; default_mode?: string | null };
};

export type DiscoveredCapabilities = {
  findings?: Record<string, Capability>;
  recommendations?: ParameterRecommendation[];
  input?: string[];
  output?: string[];
  decision_model?: boolean;
  tools?: boolean;
  reasoning?: boolean | { supported: boolean };
  reasoning_effort?: string[];
  thinking_toggle?: boolean;
  evidence?: string[];
  note?: string;
  warnings?: string[];
  dependencies?: { name: string; size?: number | null; suggested?: boolean }[];
};
export type ArtifactMetadata = UnknownRecord & {
  config?: (UnknownRecord & { text_config?: UnknownRecord | null }) | null;
  projector?: { name: string; path: string; modalities?: string[] } | null;
  draft_head?: { name: string; path: string; sha256?: string } | null;
};
export type TemplateKind = 'published' | 'embedded' | 'custom';
export type TemplateSource = 'automatic' | TemplateKind;
export type TemplateSelection = {
  source: TemplateSource;
  asset_id: string | null;
};
export type TemplateAssetPublic = {
  id: string;
  kind: TemplateKind;
  artifact_id?: string | null;
  name: string;
  repo?: string | null;
  source_revision?: string | null;
  file_path?: string | null;
  relative_path?: string | null;
  sha256: string;
  size_bytes?: number | null;
  status?: 'available' | 'missing' | 'failed';
  error?: string | null;
};
export type EffectiveTemplate = {
  source: TemplateSource;
  asset: TemplateAssetPublic | null;
  description: string;
};

export type Artifact = {
  id: string;
  revision: number;
  name: string;
  format: string;
  repo?: string | null;
  source_revision?: string | null;
  upstream_ref?: string | null;
  source?: string;
  architecture?: string | null;
  size_bytes?: number;
  quantization?: string | null;
  quantization_label?: string | null;
  local_path?: string;
  sha256?: string | null;
  metadata?: ArtifactMetadata;
  discovered_capabilities?: DiscoveredCapabilities;
  template_default?: TemplateSelection | null;
  templates?: TemplateAssetPublic[];
  weight_files?: string[];
  storage_missing?: string[];
  companion_files?: {
    id?: string;
    role?: string;
    name: string;
    size_bytes?: number | null;
    status: string;
  }[];
};
export type RuntimeCapabilities = {
  formats?: string[];
  schema?: Record<string, RuntimeField>;
  features?: Record<string, Capability>;
  sha256?: string;
  version?: string;
  flags?: string[];
};
export type Runtime = {
  id: string;
  revision: number;
  name: string;
  engine: string;
  execution_kind?: string;
  executable?: string;
  env?: Record<string, string>;
  command_template?: string[];
  trust?: boolean;
  version?: string | null;
  commit?: string | null;
  fork_url?: string | null;
  formats?: string[];
  managed?: { recipe_id?: string; backend?: string; source?: string };
  capabilities?: RuntimeCapabilities;
};
export type ProfileSnapshot = {
  artifact_id: string;
  runtime_id: string;
  config: Record<string, JsonValue>;
  raw_args: string[];
  catalog: ModelCatalog;
};
export type ResourceConfiguration = ProfileSnapshot & {
  name?: string;
};
export type DeploymentDraft = {
  identifier_mode?: 'generated' | 'custom';
  runtime_assignment?: 'automatic' | 'dedicated';
  id?: string;
  name: string;
  artifact_id: string;
  runtime_id: string;
  config: Record<string, JsonValue>;
  raw_args: string[];
  catalog: ModelCatalog;
  alias: string;
  port?: number | null;
  residency: string;
  priority: number;
  idle_timeout: number;
  allow_eviction: boolean;
  enabled: boolean;
  gpu: number | null;
  queue_timeout: number;
  template_override?: TemplateSelection | null;
};
export type DeploymentSetDraft = {
  id?: string;
  name: string;
  engine_pool?: boolean;
  runtime_id?: string | null;
  gpu?: number | null;
  port?: number | null;
  max_loaded?: number;
  residency: string;
  priority: number;
  idle_timeout: number;
  allow_eviction: boolean;
  enabled: boolean;
  queue_timeout: number;
  members: DeploymentDraft[];
};
export type DeploymentLifecycle = {
  deployed?: boolean;
  runtime?: string;
  serving?: boolean;
  failure?: string | null;
  last_stop_reason?: string | null;
};
export type Deployment = {
  icon?: string | null;
  icon_color?: string | null;
  appearance_revision?: number;
  unit_name?: string;
  member_availability?: boolean;
  router_start_target?: boolean | null;
  changes_pending?: boolean;
  runtime_assignment?: 'automatic' | 'dedicated';
  identifier_mode?: 'generated' | 'custom';
  active_alias?: string;
  draining?: boolean;
  id: string;
  name: string;
  engine_pool?: boolean;
  max_loaded?: number;
  runtime_observation?: {
    residency: string;
    resolved?: Record<string, number>;
    memory?: JsonValue;
    placement?: JsonValue;
    expert_activity?: JsonValue;
    source: string;
    observed_at?: number;
  } | null;
  artifact_id: string;
  runtime_id: string;
  config: Record<string, JsonValue>;
  raw_args: string[];
  catalog: ModelCatalog;
  profile_snapshot?: ProfileSnapshot;
  alias: string;
  port?: number | null;
  residency?: string;
  priority?: number;
  idle_timeout?: number;
  allow_eviction?: boolean;
  enabled: boolean;
  state: string;
  session_id?: string | null;
  gpu?: number | null;
  queue_timeout?: number;
  revision: number;
  member_only?: boolean;
  unit_id?: string;
  lifecycle?: DeploymentLifecycle;
  inflight?: number;
  historical_requests?: number;
  template_override?: TemplateSelection | null;
};
export type StandaloneServingDeployment = Deployment & {
  multi_model: false;
  members: Deployment[];
  member_ids: string[];
};
export type DeploymentSet = Omit<
  Deployment,
  | 'alias'
  | 'profile_snapshot'
  | 'port'
  | 'gpu'
  | 'template_override'
  | 'artifact_id'
  | 'runtime_id'
  | 'config'
  | 'raw_args'
  | 'catalog'
> & {
  multi_model: true;
  proposed_configuration?: DeploymentSetDraft;
  alias?: never;
  runtime_id?: string | null;
  port?: number | null;
  gpu?: number | null;
  failure_reason?: string | null;
  members: Deployment[];
  member_ids: string[];
};
export type ServingDeployment = StandaloneServingDeployment | DeploymentSet;
export type LaunchTarget = Deployment | ServingDeployment;
export type LaunchKind = 'deployments' | 'serving-deployments';
export type Registry = {
  models: Artifact[];
  runtimes: Runtime[];
  deployments: Deployment[];
  deployment_sets?: DeploymentSet[];
  jobs: Job[];
  host: HostSnapshot[];
  serving?: ServingDeployment[];
};

export type GpuSnapshot = {
  index: number;
  name: string;
  total_mib?: number | null;
  used_mib?: number | null;
  free_mib?: number | null;
  utilization?: number | null;
  temperature?: number | null;
  power_w?: number | null;
  clock_mhz?: number | null;
};
export type HostDeploymentMetrics = {
  session_id?: string;
  profile_hash?: string;
  gpu_by_device_mib?: Record<string, number | null>;
  gpu_mib?: number | null;
  rss_mib?: number | null;
  cpu_percent?: number | null;
  swap_mib?: number | null;
  pids?: number[];
};
export type ProcessSample = {
  gpu_index?: number | null;
  pid: number;
  name: string;
  gpu_mib: number | null;
};
export type HostSnapshot = {
  os_family?: 'Linux' | 'Windows' | 'macOS' | null;
  ts?: number;
  publication_ts?: number;
  process_sample_ts?: number;
  process_hardware_ts?: number;
  process_gpu_totals?: GpuSnapshot[];
  gpu_stale?: boolean;
  gpu_sample_ts?: number;
  age_seconds?: number;
  stale?: boolean;
  cpu_count?: number | null;
  cpu_percent?: number;
  ram_total_mib?: number;
  ram_available_mib?: number | null;
  swap_used_mib?: number;
  disk_free_gib?: number;
  disk_total_gib?: number;
  load_average?: number[];
  gpus?: GpuSnapshot[];
  processes?: ProcessSample[];
  errors?: string[];
  pressure?: boolean;
  deployments?: Record<string, HostDeploymentMetrics>;
  runtime_metrics?: Record<string, Record<string, number>>;
};
export type HostSettings = {
  gpu_headroom_mib: number;
  ram_headroom_mib: number;
  temperature_limit: number;
  max_queue: number;
  sample_seconds: number;
  retention_days: number;
  summary_days: number;
  history_quota_mib: number;
  expose_on_demand: boolean;
};
export type Settings = HostSettings;
export type HostPolicyDraft = HostSettings;
export type RuntimeRecommendation = {
  gpu_layers_max?: number | null;
  gpu_memory_utilization_min?: number;
  gpu_memory_utilization_max?: number;
  context_key?: string;
  context_recommended_max?: number | null;
  context_default?: number | null;
  parallel_recommended_max?: number | null;
  reason?: string;
};
export type EngineRecommendation = {
  engine?: string | null;
  source?: string | null;
  reason?: string;
};
export type CollectorHealth = {
  consecutive_errors: number;
  last_error?: string | null;
  last_error_at?: number | null;
};
export type AppUpdateState =
  | 'not_checked'
  | 'update_available'
  | 'up_to_date'
  | 'unsupported'
  | 'check_failed';
export type AppUpdateSnapshot = {
  can_update?: boolean;
  installed: {
    version: string;
    method: 'managed-linux' | 'native-windows' | 'container' | 'unmanaged';
    platform: string;
    scope: 'local' | 'server';
  };
  channel: 'stable' | 'preview';
  background: boolean;
  status: AppUpdateState;
  checking: boolean;
  last_success_at: number | null;
  last_attempt_at: number | null;
  retry_at: number | null;
  latest: {
    version: string;
    prerelease: boolean;
    release_url: string;
    image_ref: string | null;
    asset: {
      name: string;
      url: string;
      size: number;
      digest: string | null;
    } | null;
  } | null;
  error: string | null;
};
export type AppStatus = {
  version: string;
  app_update?: AppUpdateState;
  app_update_release?: { version: string; prerelease: boolean } | null;
  csrf_token: string;
  host: HostSnapshot;
  collector?: CollectorHealth;
  latest_request_throughput?: ModelRequestThroughput | null;
  current_request_throughput?: ModelRequestThroughput | null;
  model_request_throughput?: ModelRequestThroughput[];
  model_request_queue?: Record<string, number>;
  deployments: Deployment[];
  serving_deployments?: ServingDeployment[];
  settings: HostSettings;
  queue: number;
  gateway: string;
  gateway_url: string;
  state_path: string;
};
export type OperationEvent = {
  seq: number;
  ts: number;
  kind: string;
  deployment_id?: string | null;
  data?: UnknownRecord;
};
export type OperationEventPayload =
  | { kind: 'state'; to?: string; state?: string; reason?: string | null }
  | { kind: 'deployment'; enabled: boolean }
  | { kind: 'other'; value: UnknownRecord };
export type SourceBuildDraft = {
  engine: 'llama.cpp';
  url: string;
  commit: string;
};
export type SourceBuildPlan = {
  warning: string;
  commands: string[][];
  token: string;
};
export type Job = {
  operation?: string;
  engine_recipe_id?: string;
  deployment_id?: string;
  model_id?: string;
  repo?: string;
  filename?: string;
  file_names?: string[];
  selected?: string[];
  download_selection?: {
    source_revision: string;
    projector?: string;
    draft?: string;
  };
  retry_of?: string;
  result?: unknown;
  ended_at?: number;
  id: string;
  revision: number;
  name: string;
  state: string;
  created_at: number;
  progress?: string;
  transfer?: {
    done_bytes: number;
    total_bytes?: number | null;
    rate_bytes_per_second?: number | null;
  } | null;
  error?: string;
};
export type MetricSample = HostSnapshot;
export type EngineRelease = {
  id: string;
  version: string;
  backend: string;
  requirements?: string;
  source?: string;
  repository?: string;
};
export type EngineCatalogEntry = {
  id: string;
  name: string;
  description?: string;
  note?: string;
  protocol?: string;
  repository?: string;
  releases: EngineRelease[];
};
export type EngineReleaseCatalog = {
  engines: EngineCatalogEntry[];
  note?: string;
};
export type ResourceEstimate = {
  peak_mib: number | null;
  ram_mib: number | null;
  file_size_bytes: number | null;
  kv_mib: number | null;
  kv_bytes_per_token?: number | null;
  components?: Record<string, number> | null;
  basis: 'observed' | 'derived' | 'engine' | 'unavailable';
  sample_count: number;
  provenance: string;
  profile_hash: string;
};
export type ResourcePreviewMember = {
  key: string;
  name: string;
  gpu: number | null;
  estimate: ResourceEstimate;
  native_fit_evidence?: {
    context_tokens: number;
    sample_count: number;
    gpu_mib: number;
    gpu_name: string;
    available_mib: number | null;
  };
  recommendation?: RuntimeRecommendation & {
    context_default?: number | null;
    context_recommended_max?: number | null;
    parallel_recommended_max?: number | null;
  };
};
export type ResourcePreviewGpu = {
  index: number;
  name: string;
  total_mib: number | null;
  used_mib: number | null;
  free_mib: number | null;
  headroom_mib: number;
  draft_mib: number | null;
  remaining_mib: number | null;
  status: 'within_budget' | 'over_budget' | 'unavailable';
};
export type ResourcePreview = {
  ram_total_mib?: number | null;
  gpus: ResourcePreviewGpu[];
  members: ResourcePreviewMember[];
  ram_available_mib: number | null;
  ram_headroom_mib: number;
  ram_draft_mib: number | null;
  ram_remaining_mib: number | null;
  sample_ts?: number | null;
  sample_seconds?: number;
  note?: string;
};
export type ResourcePreviewDraft = {
  name?: string;
  gpu?: number | null;
  configuration?: ResourceConfiguration;
};
export type ResourceDraft = Required<ResourcePreviewDraft>;
export type ResourcePreviewRequest = { members: ResourceDraft[] };

export type RuntimeDraft = {
  id?: string;
  name: string;
  engine: string;
  execution_kind: string;
  executable: string;
  env: Record<string, string>;
  command_template: string[];
  trust: boolean;
  version?: string | null;
  commit?: string | null;
  fork_url?: string | null;
  formats?: string[];
};
export type EditorDraftMap = {
  deployments: DeploymentDraft;
  runtimes: RuntimeDraft;
};
export type EditorKind = keyof EditorDraftMap;
export type EditorDraft = EditorDraftMap[EditorKind];
export type EditableSourceMap = {
  deployments: Deployment;
  runtimes: Runtime;
  deployment_sets: DeploymentSet;
};
export type EditableSource = EditableSourceMap[keyof EditableSourceMap];
export type EditAction = <K extends keyof EditableSourceMap>(
  kind: K,
  row?: EditableSourceMap[K],
  clone?: boolean,
) => void;
export type EditorState = {
  [K in EditorKind]: { kind: K; value: EditorDraftMap[K] };
}[EditorKind];
export type EditModal = EditorState & {
  type: 'edit';
  memberOnly?: boolean;
  expected?: number;
  pull?: boolean;
};
export type DeleteModal = EditorState & {
  type: 'delete';
  memberOnly?: boolean;
  expected?: number;
  pull?: boolean;
};

export type LaunchModal = {
  type: 'launch';
  kind: LaunchKind;
  row: LaunchTarget;
};
export type ModalState =
  | { type: 'wizard'; modelId?: string; poolId?: string }
  | { type: 'pool-wizard'; engineId?: string }
  | {
      type: 'deployment-set';
      row?: DeploymentSet;
      modelId?: string;
    }
  | { type: 'source' }
  | LaunchModal
  | { type: 'stop'; kind: LaunchKind; row: LaunchTarget }
  | { type: 'enable'; row: LaunchTarget; enabled: boolean }
  | EditModal
  | DeleteModal
  | { type: 'inspect'; title: string; value: unknown }
  | { type: 'model'; title: string; value: Artifact }
  | { type: 'policy' }
  | { type: 'purge'; days: number }
  | { type: 'backup'; path?: string }
  | { type: 'restore'; path: string; text: string };

export type CatalogModel = {
  id: string;
  tags?: string[] | null;
  downloads?: number | null;
  likes?: number | null;
  pipeline_tag?: string | null;
  capabilities?: Pick<
    DiscoveredCapabilities,
    'input' | 'output' | 'decision_model'
  >;
  gated?: boolean | string | null;
};
export type CatalogFiles = {
  revision: string;
  bundle_map?: { 'Model snapshot'?: string[] };
  files: import('../variants').CatalogFile[];
  capabilities?: {
    input: string[];
    output?: string[];
    decision_model?: boolean;
    tools?: boolean;
    reasoning?: boolean | { supported: boolean };
    evidence: string[];
    note?: string;
    warnings?: string[];
    dependencies: (import('../variants').CatalogFile & {
      suggested?: boolean;
      matched_weights?: string[];
      match_reason?: string;
      modalities?: string[];
      kind?: string;
      status?: string;
    })[];
  };
};
export type CatalogRevision = { name: string; kind: string };

export type AcquisitionStatus =
  'not_downloaded' | 'downloading' | 'downloaded' | 'failed' | 'missing';

export type ManifestFile = {
  name: string;
  role?: string;
  mtp?: 'built-in' | 'detached-head';
  size: number | null;
  sha256?: string | null;
  status: AcquisitionStatus;
  /** Identical bytes are available via another path at this revision. */
  available_locally?: boolean;
  local_path?: string | null;
  error?: string | null;
};

export type ManifestGroupKind =
  'gguf_split' | 'safetensors' | 'companion' | 'standalone';

export type ManifestGroup = {
  id: string;
  name: string;
  kind: ManifestGroupKind;
  required: string[];
  complete: boolean;
  local_status: Record<string, AcquisitionStatus>;
  downloaded_count: number;
  failed_count: number;
  downloading_count: number;
};

export type RepositoryManifest = {
  pipeline_tag?: string | null;
  likes?: number | null;
  downloads?: number | null;
  tags?: string[];
  repo: string;
  revision: string;
  gated?: boolean | string | null;
  files: ManifestFile[];
  groups: ManifestGroup[];
  dependencies?: NonNullable<CatalogFiles['capabilities']>['dependencies'];
  selected?: string[];
  required_files?: string[];
  pending?: string[];
  retry_targets?: string[];
};

export type RepositoryReadme = {
  repo: string;
  revision: string;
  content: string | null;
};

export type DeploymentActions = {
  enable: (row: LaunchTarget, enabled: boolean) => void;
  stop: (kind: LaunchKind, row: LaunchTarget) => void;
  load: (kind: LaunchKind, row: LaunchTarget) => void;
  unloadModel: (row: Deployment) => void;
  edit: EditAction;
};
export type LaunchPlan = {
  resources?: ResourcePreview;
  estimates: Record<string, ResourceEstimate>;
  stops: string[];
  errors: string[];
  warnings: string[];
  plan_token: string;
};

export type HistoryRequest = {
  ts?: number;
  deployment_id?: string;
  id: string;
  data: {
    model_alias?: string;
    latency?: number | null;
    ttft?: number | null;
    prompt_tokens?: number | null;
    cached_prompt_tokens?: number | null;
    output_tokens?: number | null;
    error?: string | null;
  } & UnknownRecord;
};
export type DecodeSample = { ts: number; rate: number; segment: number };
export type ModelRequestThroughput = RequestThroughput & {
  deployment_id: string;
  trend?: DecodeSample[];
};
export type RequestThroughput = {
  ts: number;
  prefill_tok_s: number | null;
  generation_tok_s: number | null;
  draft_n?: number;
  draft_n_accepted?: number;
};
export type DeploymentThroughput = {
  inflight: number;
  current: ModelRequestThroughput | null;
  last: ModelRequestThroughput | null;
  sampled_at: number;
  trend: DecodeSample[];
};
export type DeploymentLive = {
  deployment_id: string;
  throughput: DeploymentThroughput;
  observation: {
    residency: string | null;
    expert_activity: JsonValue;
    expert_live?: boolean;
  } | null;
};
export type HistorySession = {
  id: string;
  started_at: number;
  deployment_snapshot: Deployment & {
    profile_snapshot: ProfileSnapshot;
  };
  peak_gpu_mib?: number;
  peak_ram_mib?: number;
  outcome?: string;
};
export type ResourceHistoryGroup = {
  configuration?: JsonObject;
  runtime_name?: string | null;
  gpu_index?: number | null;
  artifact_id: string | null;
  model_name: string;
  profile_hash: string;
  run_count: number;
  first_run_at: number;
  last_run_at: number;
  gpu: {
    sample_count: number;
    mean_peak_mib: number | null;
    max_peak_mib: number | null;
  };
  ram: {
    sample_count: number;
    mean_peak_mib: number | null;
    max_peak_mib: number | null;
  };
  runs: {
    id: string;
    started_at: number;
    ended_at: number | null;
    outcome: string;
    peak_gpu_mib: number | null;
    peak_ram_mib: number | null;
  }[];
};
export type HistoryActivation = {
  id: string;
  state: string;
  started_at: number;
  deployment_name?: string;
};
