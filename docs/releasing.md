# Release process (maintainers)

Publication is an explicit action: merging code does not publish a release.
No step changes repository/package visibility, rewrites tags, removes previous
artifacts, or updates a live installation. Keep private distributions private
until the owner separately approves public visibility.

## Prepare

1. Update the project version, `controlplane/version.py`, frontend/plugin package
   manifests and root lock entries, installer defaults, Unraid image tag, current
   documentation examples and `uv.lock` together. Use a new semantic version;
   do not replace an existing release/tag. Catalog schema versions are independent.
2. Add user-facing notes at `docs/releases/VERSION.md`, including meaningful
   limitations. Do not include personal environment reports or raw diagnostics.
3. Run current checks and build wheel/source from the same reviewed revision.
   `python -m scripts.prepare_release --tag vVERSION` validates version alignment,
   exports locked runtime constraints and builds the versioned Linux bundle.
4. Inspect nested distribution contents with `scripts.check_distribution`. Follow
   [release validation](release-validation.md), including installed-artifact and
   authorized disposable-container checks. No real inference runs in CI.
5. Integrate the reviewed change into main. Obtain authorization to tag/publish.

## Publish

Create and push an annotated `vVERSION` tag at the reviewed main revision. The
Release workflow calls the full Checks workflow before publishing. It builds the
Linux amd64 image from the inspected wheel with pinned base-image digests and
locked Python dependency constraints. OS package updates still require a rebuild;
this is not a claim of byte-identical image reproducibility.

The job uses its repository-scoped `GITHUB_TOKEN` for GitHub assets and GHCR; no
personal token is stored in source or distributed. A new GHCR package is private
by default. An existing public package paired with a private repository causes
publication to fail rather than silently publishing private-source artifacts.
GitHub package creation/linkage policies can block the workflow; resolve those
with the owner without changing visibility or introducing embedded credentials.

The workflow pushes the versioned container and tests that exact digest. It
uploads an explicit set of assets to a GitHub draft, downloads them again, and
checks the bytes before publishing. It moves the container's `:latest` tag only
after the GitHub release is published. Published assets include:

- `install.sh`, which fetches the versioned Linux bundle and verifies it against
  `SHA256SUMS`. The bundle contains the wheel and pinned dependency constraints.
- The Windows x64 setup executable, built and checked on Windows.
- Individual checksums for the Linux script and Windows setup executable.
- The Unraid template and `container-image.txt`, which records the image digest.
- The matching source archive and `SHA256SUMS` for release downloads.
- `SHA256SUMS.sigstore.json`, a GitHub Actions attestation of the checksum
  manifest. The managed updater independently verifies the repository ID and
  exact tagged release workflow identity before trusting any checksum. Older
  unsigned releases and verifier failures use the official manual update path.

Keep wheels and constraints as build inputs. Do not upload them separately or
recommend installing them directly. Download the script from the desired
release, not from a branch; older releases keep their original installer and
asset layout. No PyPI or Community Applications publication happens automatically.

If a job fails after it creates a versioned image or draft, inspect the exact
tag and artifact digests before resuming. The workflow will not overwrite an
existing image or release. If only `:latest` promotion fails, verify the
published release is still the latest and promote the digest recorded in
`container-image.txt`; do not rebuild or re-publish the release.

## Verify and hand off

Confirm the tag/commit, release assets/checksums, image digest, package visibility
and source/license availability. Test pull/install using authorized access. Keep
Unraid hardware acceptance open until target-host results are supplied, with CPU,
acceleration and telemetry distinguished. An image build and synthetic network/
persistence checks are not evidence of actual GPU serving.

Windows build success likewise does not establish native GPU support. Before
claiming Windows 11 / RTX 5060 acceptance, record first-model onboarding,
inference, streaming, cancellation, clean shutdown and upgrade/state preservation
on that target. Record actual browser/SmartScreen/Defender/firewall prompts from
a fresh download, not assumed prompts from CI. Keep application, runtime, CUDA
acceleration and telemetry evidence separate. No signing credentials are required
to build; signing/reputation and any execution-policy blockers require explicit
delivery review.
