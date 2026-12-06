# Comparing deployments: contributor contract

The benchmark core accepts two server-resolved applied deployment identities
and a cancellable stream adapter. The control plane exposes a loopback-only
`POST /api/benchmarks/compare` protected with the normal dashboard token. There
is no background inference, download, or launch. It accepts two deployment IDs
and exactly one of a short `prompt` (one request per model) or a fixed `suite`
(`generation` or `quality`, at most six requests total). It shares gateway
in-memory admission accounting without writing to request history. An arriving
gateway request aborts the comparison and proceeds normally. Apply, unload, or
target identity changes interrupt the comparison rather than mixing samples.

The first adapter admits only native llama.cpp routers that report a supported
installed build. It checks real native `GET /models` readiness without invoking
a worker, then passes the documented `autoload=false` query to the native
completion endpoint. The allowlist reflects the request dispatch implementation
in [upstream b12973](https://github.com/ggml-org/llama.cpp/blob/59b716523f1ba73be12a9f0f51eb4c072b7fa523/tools/server/server-models.cpp)
and [Prism b12128](https://github.com/PrismML-Eng/llama.cpp/blob/d7b28968306207fd176e7ff10796ccb6be607865/tools/server/server-models.cpp).
Reject missing, sleeping, disabled, busy, or unsupported selections. Native
worker residency can still change independently. These results do not claim
the same running state guarantees as an isolated warm microbenchmark.

The first two suites use small, authored synthetic prompts:

- **Generation smoke** compares time to first visible text, wall time, output
  token count, and native decode throughput when reported. It is not a quality
  evaluation. Do not substitute whole-request tokens divided by elapsed time
  for decode throughput.
- **Task smoke** checks basic arithmetic, short-text comprehension, and exact
  format adherence. It grades only complete answers against fixed expectations
  and runs no generated code. Report correct, scored, and attempted together so
  truncation and timeouts cannot look like a perfect score.

Both targets receive the same request settings and prompts, serially in
alternating order. Each sample reports its own status, missing metrics stay
missing, and medians include their contributing sample counts. The workload
digest identifies the suite contents, settings, repetitions, timeout, and
scheduling policy. Keep the execution identities with the results. These are
small smoke suites, not a ranking of model quality. Tokenizers can differ, and
end-to-end timings can include load or scheduling. Only label a run warm if
the caller verified residency beforehand and throughout. If adding memory,
capture each verified worker's native attribution; never copy shared router RSS
or VRAM into both model columns.

**Compare deployments** should have two deployment selections, one explicit Run
action, and two result columns. An ad hoc prompt shows transient visible replies
only in the immediate response; no prompt digest, saved chat, or automated score
is produced. The fixed suites return no reply content. Do not record prompt or
reply content, raw errors, credentials, paths, or host identifiers. The tests
exercise fixture streams only; they do not demonstrate GPU or model quality.
