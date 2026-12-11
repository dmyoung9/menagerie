import * as d from './decode.ts';
import { artifact, job, repositoryManifest, runtime } from './contracts.ts';
import {
  matchingArtifact,
  matchingBuild,
  sharedFileGroups,
  type DeploymentShare,
} from './share-links.ts';
import type { RepositoryManifest, Runtime } from './types/index.ts';

const digest = /^[a-f0-9]{64}$/;
export const acquiredFiles = d.array(
  d.object({
    name: d.string,
    repo: d.string,
    source_revision: d.string,
    status: d.string,
    role: d.optional(d.nullable(d.string)),
    sha256: d.optional(d.nullable(d.string)),
    local_path: d.optional(d.nullable(d.string)),
  }),
);

export function sharedFilePlan(
  model: DeploymentShare['model'],
  manifest: RepositoryManifest,
) {
  const selected = sharedFileGroups(model, manifest);
  if (!selected)
    throw new Error(
      'The exact pinned weights or projector could not be identified.',
    );
  const weights = manifest.groups.find((group) => group.id === selected[0])!;
  const projector = model.projector
    ? manifest.groups.find((group) => group.id === selected[1])!.required[0]
    : undefined;
  const draft = model.draft?.path;
  const names = [
    ...weights.required,
    ...(projector ? [projector] : []),
    ...(draft ? [draft] : []),
  ];
  const files = names.map((name) =>
    manifest.files.find((entry) => entry.name === name),
  );
  if (!files.every((file) => file?.sha256 && digest.test(file.sha256)))
    throw new Error('A required file has no published SHA-256 checksum.');
  return {
    selected,
    repo: manifest.repo,
    revision: manifest.revision,
    projector,
    draft,
    files: files.map((file) => file!),
  };
}

export function verifiedFiles(
  plan: ReturnType<typeof sharedFilePlan>,
  manifest: RepositoryManifest,
  records: ReturnType<typeof acquiredFiles>,
) {
  if (
    manifest.repo.toLowerCase() !== plan.repo.toLowerCase() ||
    manifest.revision !== plan.revision
  )
    throw new Error('The repository revision changed during import.');
  const local = plan.files.map((file) => {
    const current = manifest.files.find((item) => item.name === file.name);
    const record = records.find(
      (entry) =>
        entry.repo.toLowerCase() === manifest.repo.toLowerCase() &&
        entry.source_revision === manifest.revision &&
        entry.name === file.name,
    );
    if (
      current?.status !== 'downloaded' ||
      current.sha256 !== file.sha256 ||
      !record?.local_path ||
      record.local_path !== current.local_path ||
      record.status !== 'downloaded' ||
      record.sha256 !== file.sha256
    )
      throw new Error('Required file is not verified: ' + file.name);
    return record;
  });
  const weightFiles = local.filter(
    (file) => file.name !== plan.projector && file.name !== plan.draft,
  );
  // llama.cpp discovers the remaining shards next to the first shard by name.
  const folders = new Set(
    weightFiles.map((file) => {
      const path = file.local_path!.replaceAll('\\', '/');
      const delimiter = path.lastIndexOf('/');
      if (path.slice(delimiter + 1) !== file.name.split('/').at(-1))
        throw new Error(
          'The installed weights do not have the expected filenames.',
        );
      return path.slice(0, delimiter);
    }),
  );
  if (folders.size !== 1)
    throw new Error('The installed weight shards are not together.');
  const projector =
    plan.projector && local.find((file) => file.name === plan.projector);
  if (plan.projector && (!projector || projector.role !== 'projector'))
    throw new Error('The downloaded companion is not a recognized projector.');
  const draft = plan.draft && local.find((file) => file.name === plan.draft);
  if (plan.draft && (!draft || draft.role !== 'draft-head'))
    throw new Error(
      'The downloaded companion is not a recognized detached MTP head.',
    );
  return {
    weights: local[0].local_path,
    projector: projector ? (projector.local_path ?? undefined) : undefined,
  };
}

export function reusableBuild(
  ref: DeploymentShare['runtime'],
  runtimes: Runtime[],
) {
  const matches = runtimes.filter(
    (candidate) =>
      candidate.trust &&
      candidate.capabilities?.formats?.includes('gguf') &&
      matchingBuild(ref, candidate),
  );
  if (matches.length > 1)
    throw new Error(
      'Multiple matching engine installations were found. Remove the ambiguity before importing.',
    );
  return matches[0];
}

export const canResolveSharedBuild = (ref: DeploymentShare['runtime']) =>
  Boolean(
    (ref.source && ref.version && ref.backend) ||
    (ref.recipe && digest.test(ref.recipe)),
  );

type ReadApi = <T>(
  path: string,
  decoder: d.Decoder<T>,
  body?: unknown,
) => Promise<T>;

export async function acquireSharedDeployment(
  shared: DeploymentShare,
  read: ReadApi,
  progress: (text: string) => void,
  assertCurrent: () => void,
) {
  const readManifest = () =>
    read('/api/downloads/manifest', repositoryManifest, {
      repo: shared.model.repo,
      revision: shared.model.revision,
      verify_local: true,
    });
  const runtimes = () => read('/api/registry/runtimes', d.array(runtime));
  async function waitForJob(id: string) {
    let missing = 0;
    for (;;) {
      assertCurrent();
      const active = (await read('/api/registry/jobs', d.array(job))).find(
        (item) => item.id === id,
      );
      if (!active && ++missing >= 10)
        throw new Error(
          'The acquisition job is no longer available. Return to this link and try again.',
        );
      if (active?.state === 'SUCCEEDED') return;
      if (active?.state === 'FAILED' || active?.state === 'CANCELLED')
        throw new Error(
          active.error || 'The acquisition job did not complete.',
        );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  progress('Finding the exact files…');
  const manifest = await readManifest();
  const plan = sharedFilePlan(shared.model, manifest);
  let selectedRuntime = reusableBuild(shared.runtime, await runtimes());
  if (!selectedRuntime) {
    if (!canResolveSharedBuild(shared.runtime))
      throw new Error(
        'The exact engine is not installed and this link does not identify a managed build.',
      );
    assertCurrent();
    progress('Installing the matching engine…');
    const { source, recipe, version, backend } = shared.runtime;
    const queued = await read('/api/engines/install-shared', job, {
      source,
      recipe,
      version,
      backend,
    });
    await waitForJob(queued.id);
    selectedRuntime = reusableBuild(shared.runtime, await runtimes());
    if (!selectedRuntime)
      throw new Error('The installed engine did not match the shared build.');
  }

  assertCurrent();
  const readModels = () => read('/api/models', d.array(artifact));
  let models = await readModels();
  const alreadyRegistered = models.filter(
    (entry) =>
      matchingArtifact(shared.model, entry) && !entry.storage_missing?.length,
  );
  if (
    plan.files.some((file) => file.status !== 'downloaded') ||
    alreadyRegistered.length === 0
  ) {
    progress('Downloading and verifying the exact model files…');
    const queued = await read('/api/downloads/files', job, {
      repo: manifest.repo,
      revision: manifest.revision,
      selected: plan.selected,
      verify_local: true,
    });
    await waitForJob(queued.id);
    models = await readModels();
  }
  const local = verifiedFiles(
    plan,
    await readManifest(),
    await read('/api/registry/downloaded_files', acquiredFiles),
  );
  const matches = models.filter(
    (entry) =>
      matchingArtifact(shared.model, entry) &&
      !entry.storage_missing?.length &&
      entry.local_path === local.weights,
  );
  if (matches.length !== 1)
    throw new Error(
      'The exact model files did not resolve to one complete installed variant.',
    );
  const draft =
    shared.model.draft &&
    (await read(
      '/api/models/' +
        encodeURIComponent(matches[0].id) +
        '/verify-shared-draft',
      d.object({ path: d.string }),
      { name: shared.model.draft.path, sha256: shared.model.draft.sha256 },
    ));
  assertCurrent();
  return {
    artifact: matches[0],
    runtime: selectedRuntime,
    projector: local.projector,
    draft: draft ? draft.path : undefined,
  };
}
