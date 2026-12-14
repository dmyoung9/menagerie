# Local MoE telemetry experiment

This is not a serving-engine package. It is a bounded diagnostic on the
matching Linux CUDA llama.cpp b12973 distribution. It uses a synthetic prompt
and emits only numeric routing aggregates and timing results. Never enable the
experimental shim by default or inject it into an existing production runtime.
Do not commit recorded diagnostics.

The original eval callback split GGML's CUDA compute graph at selected nodes.
A separate experiment that marked tensors as output also changed stock output
in a short greedy comparison. This experiment reads the existing fused CUDA
router kernel's selected IDs on its own stream without changing graph
allocation or interrupting the graph between layers. It is intentionally
version-specific, not a portable plugin ABI.

Before live use, provide a supported and versioned runtime route for the
aggregates, enable it only on an explicitly opted-in deployment, and validate
stock parity in more than one prompt and GPU configuration. Cover request
cancellation, warm/idle transitions, parallel inference, any unfused/CPU
routing path, and per-model isolation. Unsupported paths must report no data,
not guesses. The UI requires whitelisted per-layer counts, which must not be
presented as offload or cache placement. Do not retain prompts or token IDs.

A batched readback variant stages routing IDs on device and enqueues one
device-to-host transfer only for the sampled step. It was checked against
immediate per-layer host readback and the uninstrumented executable in a
short GPU decode experiment. The timing comparison is not an acceptance
benchmark: repeat it at operating context sizes and under production
concurrency, and verify behavior through the serving protocol before shipping.

The native-server proof uses the pre-existing fused CUDA routing operation on
the installed build and configures an isolated loopback server. An explicit
diagnostic arm file gates collecting sampled single-token passes. The binding
checks complete routing rows before aggregating; a partial startup pass cannot
poison the window. The native router prefixes worker stderr with its child
port, allowing scoped attribution in the registry observer only while the
worker is loaded. Numeric diagnostic snapshots are not written into Menagerie's
runtime log. This proof is not a supported or installed deployment path:
production still needs a reviewed opt-in runtime/observer bootstrapping method
and tests for partial sampling, cancellation, overlapping requests, and
non-CUDA/unfused execution.


## Version-locked opt-in runtime

`build_expert_runtime.py` creates a separate local runtime launcher from the
pinned Linux x86_64 CUDA distribution and source headers for b12973. It verifies
the engine and key library hashes and compiles a shim against the pinned ABI.
The output must be a new directory. It does not download, register or enable
anything. Do not use this launcher as a general-purpose engine distribution.

Once registered as a separate trusted native llama.cpp runtime, its probe
exposes **Sample expert activity** for a qualified GGUF layout and one explicit
parallel slot. Qwen's original layout is enabled by default. Additional layouts
are opt-in at build time with `--qualified-model` only after target hardware
verification. Menagerie requires the corresponding runtime capability and exact
GGUF shape before exposing the option. Applying the option uses the regular deployment review flow.
Menagerie passes an allowlist of enabled model aliases to its own pool launcher;
the probe checks the exact worker alias before any capture allocation. An empty
allowlist launches stock with no shim. The setting never passes through as an
unknown llama.cpp CLI flag. Model or build changes need new qualification.

The receiver keeps only validated counts and the currently loaded worker's
last sample. Disabled or other deployments do not show it. Samples do not go
into the persisted runtime log or session history. Capture is supported only
for validated CUDA paths with one visible device; an unsupported path can
have no samples rather than estimated selections. GPT-OSS also qualifies its
CUDA argsort path when the fused kernel is not used. The readout takes only
the four entries consumed by the model's stock top-k view. Other unfused,
concurrent-slot, multi-device, and CPU paths are not qualified.

### Multi-architecture capture checks

The detector matches a complete single-token graph before staging routing IDs
and cross-checks layer IDs, expert count, and selections per token against the
artifact's supported layout. Hybrid models retain actual layer numbers: the
first two LiquidAI blocks are dense and excluded, not rows of zero selections.
Do not advertise a layout that lacks complete CUDA snapshots or differs from
the stock runtime on matched greedy and placement checks.

## Stable release qualification (current target: llama.cpp v1.1.1)

Use the stable sampler check for new work. It looks up upstream's latest
non-prerelease release every time, reads that release's own binary tag, and
rejects it if the binary tag does not resolve to the same commit. In v1.1.1
the official CUDA archive is published under b12977, but both tags point to
the same commit. The check never looks for the newest b-numbered release.

On Linux x86_64 with the CUDA 12.8 build toolchain, Python 3.12+, and binutils:

```sh
python3 scripts/experiments/moe/stable_sampler.py /tmp/new-sampler-check
```

This verifies the upstream archive checksum, compiles the observer against
headers from the exact stable commit, and verifies the internal CUDA and
GGML hooks against the actual official library exports. A failure reports an
unqualified new build; it never changes an existing installation's sampler.

For a real GPU check, add `--fixture` and install NumPy, PyYAML, requests and tqdm in
the test Python environment. The test creates synthetic weights with known
expert choices, then runs stock, opted-out, and opted-in requests on the
**same** stock CUDA engine. It requires CUDA layer offload, identical greedy
tokens for two prompts, no samples for the opted-out worker, and exact
per-layer expert counts on the opted-in worker. It uses isolated loopback
ports and does not register another engine with Menagerie. An optional
`--model PATH` exercises a previously supported GGUF instead, without the
synthetic fixture's exact independent expert-count oracle.

The workflow runs the compile and exported-hook check on GitHub-hosted
runners. For CUDA inference, configure an isolated trusted runner labeled
`menagerie-cuda` and set `MENAGERIE_TRUSTED_CUDA_RUNNER=true`; the default-branch
schedule will run the full test. Do not expose a persistent GPU runner to
pull-request code. No sampler is installed on a production system by either
check.

## Menagerie integration

Linux CUDA releases can carry the sampler alongside Menagerie, not as a
second engine. The package is compiled against upstream stable headers and
records the fingerprints of the two GGML libraries whose ABI it uses. It
does not compare engine version strings or require a particular server binary. The app uses the
installed llama.cpp executable and arms only eligible, single-slot MoE
workers. Sampling is on by default for those deployments; turn off **Sample
expert activity** in Deployment Configuration to opt out on the next load.
If the package is absent or the engine libraries do not match, Menagerie
runs normally without collecting samples. The upstream stable CI check
moves with upstream; the app does not fetch binaries or compile code when a
deployment is started.
