import { z } from 'zod';
import type {
  Artifact,
  Deployment,
  HostSnapshot,
  RepositoryManifest,
  Runtime,
} from './types/index';

const MAX_PAYLOAD = 6000;
const repoSegment = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}';
const repoId = z
  .string()
  .regex(new RegExp('^' + repoSegment + '/' + repoSegment + '$'));
const revisionId = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const buildVersion = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/);
const cleanLabel = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cf}/\\<>]+$/u);
const safeParse = <T>(schema: z.ZodType<T>, value: unknown): T | undefined =>
  schema.safeParse(value).data;
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const decimal = (min: number, max: number) => z.number().min(min).max(max);
const bytes = int(1, 2 ** 44);
const cache = z.enum([
  'f32',
  'f16',
  'bf16',
  'q8_0',
  'q4_0',
  'q4_1',
  'q5_0',
  'q5_1',
  'iq4_nl',
]);
const policySchema = z.strictObject({
  idle_timeout: int(0, 86400),
  queue_timeout: int(1, 1800),
  priority: int(0, 100),
  allow_eviction: z.boolean(),
});
// Only values with known semantics and no host paths, filenames, free-form
// flags, executable references, URLs, network options, or template bodies.
export const portableSettings = z
  .strictObject({
    'ctx-size': int(0, 1048576),
    parallel: int(1, 64),
    temp: decimal(0, 10),
    'top-k': int(0, 100000),
    'top-p': decimal(0, 1),
    'min-p': decimal(0, 1),
    'repeat-penalty': decimal(0, 10),
    'presence-penalty': decimal(-2, 2),
    'frequency-penalty': decimal(-2, 2),
    'batch-size': int(1, 262144),
    'ubatch-size': int(1, 262144),
    'gpu-layers': z.union([int(-1, 4096), z.enum(['auto', 'all'])]),
    'n-cpu-moe': int(0, 4096),
    'n-cpu-ffn': int(0, 4096),
    'cpu-moe': z.boolean(),
    'flash-attn': z.union([z.boolean(), z.enum(['auto', 'on', 'off'])]),
    'cache-type-k': cache,
    'cache-type-v': cache,
    'spec-type': z.enum([
      'none',
      'draft-mtp',
      'ngram-simple',
      'ngram-map-k',
      'ngram-map-kv',
      'ngram-mod',
    ]),
    'draft-min': int(0, 512),
    'draft-max': int(1, 512),
  })
  .partial();
const repositoryGguf = z
  .string()
  .max(400)
  .regex(/\.gguf$/i)
  .refine((value) =>
    value
      .split('/')
      .every(
        (segment) =>
          /^[\w.() -]+$/.test(segment) &&
          !['.', '..'].includes(segment) &&
          segment.trim() === segment,
      ),
  );
export const shareSchema = z.strictObject({
  v: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  kind: z.literal('deployment'),
  name: cleanLabel,
  model: z.strictObject({
    repo: repoId,
    revision: revisionId,
    sha256: digest,
    bytes: bytes.optional(),
    variant: cleanLabel.optional(),
    draft: z
      .strictObject({
        path: repositoryGguf,
        sha256: digest,
        flag: z.enum(['spec-draft-model', 'model-draft']),
      })
      .optional(),
    projector_path: repositoryGguf.optional(),
    projector: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[\w.() -]+\.gguf$/i)
      .optional(),
  }),
  runtime: z.strictObject({
    engine: z.literal('llama.cpp'),
    repository: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_.-]{0,95}\/[a-z0-9][a-z0-9_.-]{0,95}$/)
      .optional(),
    version: buildVersion.optional(),
    commit: z
      .string()
      .regex(/^[a-f0-9]{7,40}$/)
      .optional(),
    sha256: digest.optional(),
    recipe: buildVersion.optional(),
    source: z.enum(['llama.cpp', 'prism']).optional(),
    backend: z
      .enum(['cpu', 'cuda', 'vulkan', 'metal', 'rocm', 'sycl'])
      .optional(),
  }),
  config: portableSettings,
  max_output_tokens: int(1, 1048576).optional(),
  policy: policySchema,
  sender: z
    .strictObject({
      os: z.enum(['Linux', 'Windows', 'macOS']).optional(),
      cores: int(1, 1024).optional(),
      ramGiB: int(1, 65536).optional(),
      gpuGiB: z.array(int(1, 4096)).max(16),
    })
    .optional(),
  omitted: z.boolean(),
});
const versionedShareSchema = shareSchema.refine(
  (share) =>
    (share.v === 3 ||
      (share.v === 1
        ? !share.runtime.source && !share.model.draft
        : Boolean(share.runtime.source || share.model.draft))) &&
    (share.v === 3 ||
      (!share.model.projector_path && share.max_output_tokens === undefined)) &&
    (!share.runtime.repository || (share.v === 3 && !share.runtime.source)) &&
    !(share.model.projector_path && share.model.projector) &&
    (!share.model.draft || share.config['spec-type'] === 'draft-mtp'),
  'Unsupported shared engine or draft format',
);
export type DeploymentShare = z.infer<typeof shareSchema>;

export function modelLinks(repo: string, revision?: string | null) {
  if (!repoId.safeParse(repo).success) return null;
  const pinned = safeParse(revisionId, revision);
  return {
    huggingFace: 'https://huggingface.co/' + repo,
    path:
      'models/repo/' +
      repo +
      (pinned ? '?revision=' + pinned + '&view=about' : '?view=about'),
  };
}

const pages = 'https://dmyoung9.github.io/menagerie/#';
const native = 'menagerie://open/';
const deploymentPrefix = 'share?deployment=';
const modelRoute = new RegExp(
  `^models/repo/(${repoSegment}/${repoSegment})\\?(?:revision=([a-f0-9]{40})&)?view=about$`,
);

export function portableLink(path: string) {
  const model = modelRoute.exec(path);
  if (model) return pages + 'm/' + model[1] + (model[2] ? '/' + model[2] : '');
  if (path.startsWith(deploymentPrefix))
    return pages + 'd/' + path.slice(deploymentPrefix.length);
  throw new Error('Unsupported share route');
}

export function parsePortableLink(value: string) {
  if (value.length > MAX_PAYLOAD + 100 || /\s/.test(value)) return;
  let path: string;
  if (value.startsWith(pages + 'm/')) {
    const parts = value.slice(pages.length + 2).split('/');
    if (parts.length !== 2 && parts.length !== 3) return;
    if (parts.length === 3 && !revisionId.safeParse(parts[2]).success) return;
    const model = modelLinks(parts[0] + '/' + parts[1], parts[2]);
    if (!model) return;
    path = model.path;
  } else if (value.startsWith(pages + 'd/')) {
    path = deploymentPrefix + value.slice(pages.length + 2);
  } else if (value.startsWith(native)) {
    path = value.slice(native.length);
  } else return;
  const model = modelRoute.exec(path);
  if (model)
    return { path, uri: native + path, repo: model[1], revision: model[2] };
  if (!path.startsWith(deploymentPrefix)) return;
  const deployment = decodeShare(path.slice(deploymentPrefix.length));
  if (deployment)
    return {
      path,
      uri: native + path,
      repo: deployment.model.repo,
      revision: deployment.model.revision,
      deployment,
    };
}

export function encodeShare(share: DeploymentShare) {
  const bytes = new TextEncoder().encode(
    JSON.stringify(versionedShareSchema.parse(share)),
  );
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function decodeShare(payload: string): DeploymentShare | undefined {
  if (
    !payload ||
    payload.length > MAX_PAYLOAD ||
    !/^[a-zA-Z0-9_-]+$/.test(payload)
  )
    return undefined;
  try {
    const binary = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const json = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(binary, (c) => c.charCodeAt(0)),
    );
    return safeParse(versionedShareSchema, JSON.parse(json));
  } catch {
    return undefined;
  }
}

export function runtimeIdentity(
  runtime: Runtime,
): DeploymentShare['runtime'] | undefined {
  if (
    runtime.engine !== 'llama.cpp' ||
    runtime.execution_kind !== 'native' ||
    !runtime.capabilities?.flags?.includes('models-preset')
  )
    return undefined;
  return {
    engine: 'llama.cpp',
    repository: runtime.managed?.source
      ? undefined
      : /^(?:https:\/\/github\.com)\/([a-z0-9][a-z0-9_.-]{0,95}\/[a-z0-9][a-z0-9_.-]{0,95})\/?$/i
          .exec(runtime.fork_url?.replace(/\.git\/?$/, '') ?? '')?.[1]
          .toLowerCase(),
    version: safeParse(
      buildVersion,
      runtime.version ?? runtime.capabilities.version,
    ),
    commit: safeParse(shareSchema.shape.runtime.shape.commit, runtime.commit),
    sha256: safeParse(digest, runtime.capabilities.sha256),
    recipe: safeParse(buildVersion, runtime.managed?.recipe_id),
    source: safeParse(
      shareSchema.shape.runtime.shape.source,
      runtime.managed?.source,
    ),
    backend: safeParse(
      shareSchema.shape.runtime.shape.backend,
      runtime.managed?.backend,
    ),
  };
}

function orderedVersion(source: string | undefined, version?: string) {
  if (!version) return undefined;
  if (source !== 'prism') {
    const stable = /^v?([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})$/.exec(version);
    if (stable) return { kind: 'stable', parts: stable.slice(1).map(Number) };
  }
  if (!source) return undefined;
  const build = (
    source === 'llama.cpp'
      ? /^b([0-9]{1,9})$/
      : /^prism-b([0-9]{1,9})-[a-f0-9]+$/
  ).exec(version);
  return build ? { kind: 'build', parts: [Number(build[1])] } : undefined;
}

export function matchingBuild(
  source: DeploymentShare['runtime'],
  runtime: Runtime,
  order?: 'newer' | 'older',
) {
  const local = runtimeIdentity(runtime);
  if (!local) return false;
  if (source.repository && source.repository !== local.repository) return false;
  if (order) {
    const managedMatch =
      source.source &&
      source.source === local.source &&
      source.backend &&
      source.backend === local.backend &&
      runtime.managed?.recipe_id;
    const customMatch = source.repository && !source.backend;
    if ((!managedMatch && !customMatch) || !local.sha256) return false;
    const minimum = orderedVersion(source.source, source.version);
    const installed = orderedVersion(
      source.source,
      runtime.version ?? undefined,
    );
    if (!minimum || !installed || minimum.kind !== installed.kind) return false;
    const first = installed.parts.findIndex(
      (part, i) => part !== minimum.parts[i],
    );
    return (
      first >= 0 &&
      (order === 'newer'
        ? installed.parts[first] > minimum.parts[first]
        : installed.parts[first] < minimum.parts[first])
    );
  }
  if (source.sha256 && local.sha256 === source.sha256)
    return (['source', 'backend'] as const).every(
      (key) => !source[key] || !local[key] || source[key] === local[key],
    );
  if (source.repository) {
    if (source.commit) return source.commit === local.commit;
    const required = orderedVersion(undefined, source.version);
    const installed = orderedVersion(undefined, local.version);
    return Boolean(
      required &&
      installed &&
      required.parts.every((part, index) => part === installed.parts[index]),
    );
  }
  if (source.source)
    return (
      local.source === source.source &&
      Boolean(
        source.version &&
        local.version === source.version &&
        source.backend &&
        local.backend === source.backend,
      ) &&
      (!source.commit || source.commit === local.commit)
    );
  if (
    !source.recipe ||
    source.recipe !== local.recipe ||
    (source.backend && source.backend !== local.backend)
  )
    return false;
  return source.commit
    ? local.commit === source.commit
    : Boolean(source.version && local.version === source.version);
}

export function matchingArtifact(
  ref: DeploymentShare['model'],
  artifact: Artifact,
) {
  return (
    artifact.format === 'gguf' &&
    artifact.sha256 === ref.sha256 &&
    artifact.repo?.toLowerCase() === ref.repo.toLowerCase() &&
    artifact.source_revision === ref.revision
  );
}

export function makeDeploymentShare(
  deployment: Deployment,
  artifact: Artifact | undefined,
  runtime: Runtime | undefined,
  host: HostSnapshot,
  os?: NonNullable<DeploymentShare['sender']>['os'],
  managedProjector?: string,
): DeploymentShare | undefined {
  const runtimeRef = runtime && runtimeIdentity(runtime);
  if (!runtimeRef || !artifact || artifact.format !== 'gguf') return undefined;
  const saved = deployment.profile_snapshot ?? deployment;
  const config: Record<string, unknown> = {};
  const projector = artifact.metadata?.projector;
  const sharedProjector =
    saved.config.mmproj === projector?.path
      ? projector?.name
      : managedProjector;
  const projectorName = safeParse(repositoryGguf, sharedProjector);
  const output = saved.catalog?.model?.limit?.output;
  const maxOutputTokens = safeParse(int(1, 1048576), output);
  const { output: _output, ...remainingLimits } =
    saved.catalog?.model?.limit || {};
  const { limit: _limit, ...remainingModel } = saved.catalog?.model || {};
  const { model: _model, ...remainingCatalog } = saved.catalog || {};
  const localDraft = artifact.metadata?.draft_head;
  const keys = ['spec-draft-model', 'model-draft'] as const;
  const flags = keys.filter((key) => Boolean(saved.config[key]));
  const draft =
    flags.length === 1 &&
    localDraft?.path &&
    localDraft.path === saved.config[flags[0]] &&
    saved.config['spec-type'] === 'draft-mtp'
      ? safeParse(shareSchema.shape.model.shape.draft, {
          path: localDraft.name,
          sha256: localDraft.sha256,
          flag: flags[0],
        })
      : undefined;
  let omitted = Boolean(
    saved.raw_args?.length ||
    deployment.template_override ||
    deployment.gpu != null ||
    (deployment.residency && deployment.residency !== 'on-demand') ||
    (output !== undefined && maxOutputTokens === undefined) ||
    Object.keys(remainingLimits).length ||
    Object.keys(remainingModel).length ||
    Object.keys(remainingCatalog).length,
  );
  for (const [key, input] of Object.entries(saved.config)) {
    if (key === 'mmproj' && projectorName) continue;
    if (draft && key === draft.flag) continue;
    if (!Object.hasOwn(portableSettings.shape, key)) {
      omitted = true;
      continue;
    }
    const value = safeParse<unknown>(
      portableSettings.shape[key as keyof typeof portableSettings.shape],
      input,
    );
    if (value === undefined) omitted = true;
    else config[key] = value;
  }
  // External or unverified draft paths remain non-portable.
  if (flags.length && !draft) {
    omitted = true;
    delete config['spec-type'];
    delete config['draft-min'];
    delete config['draft-max'];
  }
  const roundedGiB = (mib?: number | null) =>
    typeof mib === 'number' && Number.isFinite(mib) && mib >= 1024
      ? Math.round(mib / 1024)
      : undefined;
  const name = safeParse(cleanLabel, deployment.name) ?? 'Shared deployment';
  return safeParse(shareSchema, {
    v:
      projectorName || maxOutputTokens || runtimeRef.repository
        ? 3
        : runtimeRef.source || draft
          ? 2
          : 1,
    kind: 'deployment',
    name,
    model: {
      repo: artifact.repo,
      revision: artifact.source_revision,
      sha256: artifact.sha256,
      bytes: safeParse(bytes, artifact.size_bytes),
      variant: safeParse(cleanLabel, artifact.name),
      projector_path: projectorName,
      draft,
    },
    runtime: runtimeRef,
    max_output_tokens: maxOutputTokens,
    config,
    policy: {
      priority: deployment.priority ?? 50,
      idle_timeout: deployment.idle_timeout ?? 300,
      queue_timeout: deployment.queue_timeout ?? 300,
      allow_eviction: deployment.allow_eviction ?? false,
    },
    sender: {
      os,
      cores: safeParse(int(1, 1024), host.cpu_count),
      ramGiB: roundedGiB(host.ram_total_mib),
      gpuGiB: (host.gpus ?? [])
        .flatMap((gpu) => roundedGiB(gpu.total_mib) ?? [])
        .slice(0, 16),
    },
    omitted,
  });
}

// A pinned manifest can identify the exact weights without guessing by quant
// names. Match the first shard hash and select the complete group, not one shard.
export function sharedFileGroups(
  ref: DeploymentShare['model'],
  manifest: RepositoryManifest,
) {
  if (
    manifest.repo.toLowerCase() !== ref.repo.toLowerCase() ||
    manifest.revision !== ref.revision
  )
    return null;
  const groupMatches = manifest.groups.filter(
    (group) =>
      group.complete &&
      (group.kind === 'gguf_split' || group.kind === 'standalone') &&
      manifest.files.some(
        (file) =>
          file.name === group.required[0] &&
          file.name.toLowerCase().endsWith('.gguf') &&
          file.sha256 === ref.sha256,
      ),
  );
  if (groupMatches.length !== 1) return null;
  const selected = [groupMatches[0].id];
  if (ref.projector || ref.projector_path) {
    const projectors = manifest.groups.filter(
      (group) =>
        group.complete &&
        group.kind === 'companion' &&
        group.required.length === 1 &&
        (ref.projector_path
          ? group.required[0] === ref.projector_path
          : group.required[0].split('/').at(-1) === ref.projector),
    );
    if (projectors.length !== 1) return null;
    selected.push(projectors[0].id);
  }
  if (ref.draft) {
    const drafts = manifest.groups.filter(
      (group) =>
        group.complete &&
        group.kind === 'companion' &&
        group.required.length === 1 &&
        group.required[0] === ref.draft?.path &&
        manifest.files.some(
          (file) =>
            file.name === ref.draft?.path && file.sha256 === ref.draft.sha256,
        ),
    );
    if (drafts.length !== 1 || selected.includes(drafts[0].id)) return null;
    selected.push(drafts[0].id);
  }
  return selected;
}
