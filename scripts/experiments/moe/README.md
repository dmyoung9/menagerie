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
