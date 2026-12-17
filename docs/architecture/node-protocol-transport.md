# Node transport comparison and proxy proof

This contributor reference supports the [node contract](node-protocol.md).
It does not configure a production proxy or enable LAN access.

## Reference profile and decision

Use a TLS terminator that offers HTTP/1.1, forwards bounded HTTPS exchanges and
preserves WebSocket upgrades and duplex frames. Bind its node-service upstream
to loopback or an authenticated private transport. The proof uses an ephemeral
loopback upstream. No specific installed proxy is assumed: the repository does
not yet select one. #206 must validate the actual terminator and trust boundary.

For this profile, select HTTPS plus WSS. Native gRPC requires HTTP/2 through the
terminator and a compatible upstream. It cannot use this profile's HTTP/1.1-only
TLS channel. Do not silently substitute gRPC-Web; that has different streaming
and proxy requirements.

| Constraint | Native gRPC | HTTPS and WSS |
| --- | --- | --- |
| TLS application protocol | HTTP/2 (`h2`) required | HTTP/1.1 is sufficient |
| Proxy configuration | HTTP/2 upstream, trailer preservation and compatible stream timeouts | Bounded request bodies; preserve Upgrade and duplex frames |
| Schemas | Generated protobuf types; field-number and unknown-enum policy needed | Explicit JSON schema and unknown-field policy needed |
| Streams | Multiplexing and flow control built in | Explicit cursors, bounded windows and control capacity required |
| Cancellation | RPC cancellation is not durable cleanup evidence | Socket close is not durable cleanup evidence |
| Ambiguous acceptance | Requires operation ledger and status | Requires the same ledger and status |
| Colocated calls | Must not create an unnecessary RPC hop | Same application service without serialization or a socket |
| Main cost | HTTP/2 proxy and generated-code toolchain | More application-level framing and flow-control rules |

Neither transport supplies enrollment, scope checks, revision reconciliation,
exactly-once external effects or inference replay safety. These remain node
service responsibilities.

## Executable proof

```sh
uv run --no-sync python -m pytest -q tests/test_node_protocol_proxy.py
```

The fixture creates a temporary self-signed test certificate with `openssl`.
The client explicitly trusts that certificate and checks its hostname. The
fixture deletes no external files. Pytest owns the temporary keys and roots.
If `openssl` is absent, the TLS tests skip with an explicit reason; a skip is not
proxy acceptance. No additional Python dependencies or global tools are needed.

The reference TLS terminator forwards bytes to an ASGI endpoint on an ephemeral
loopback port. Both endpoints close at test exit. The ASGI endpoint calls the
same synthetic node owner as the in-process conformance suite.

The tests check:

- Trusted TLS plus HTTPS negotiation, review and one launch admission.
- Duplicate command delivery through the proxy and local status equivalence.
- WebSocket upgrade, data frames, downstream cancellation and terminal status.
- Denied HTTP and WebSocket access without the synthetic channel credential.
- TLS rejection before negotiation when the certificate is not trusted.
- Native gRPC's HTTP/2 prerequisite: an `h2`-only client cannot negotiate `h2`
  through this profile and sends no command.

The gRPC probe tests ALPN, not a gRPC implementation. It does not send protobuf,
trailers or HTTP/2 streams and does not compare throughput. It is sufficient to
reject native gRPC for this reference profile, not to reject gRPC behind an
HTTP/2-capable proxy.

The WebSocket fixture returns fake-engine frames in response to commands and
status queries. It does not prove unsolicited push, a production request engine,
TCP partition recovery or cancellation of a native process. The separate
deterministic simulator tests partitions and lost acknowledgements at the node
boundary.

## Required checks before a live remote adapter ships

1. Record the chosen proxy and explicit TLS/upstream protocol configuration.
2. Verify peer authentication cannot be replaced by caller-supplied forwarding
   headers. Test direct upstream access and trusted-proxy isolation.
3. Check certificate rotation, hostname verification, revocation and re-enrollment.
4. Repeat HTTPS and WSS conformance through the actual proxy. Include body limits,
   upgrade handling, idle timeout, backpressure and abrupt disconnect.
5. Prove cancellation reaches the real request owner and cleanup is bounded.
6. If selecting gRPC instead, test HTTP/2 ALPN, upstream HTTP/2, trailers, duplex
   streaming, deadlines and cancellation through that exact proxy.
7. Measure latency and sustained streams separately. Do not infer performance
   from this functional probe.

These checks belong to #206, #210 and the #221 trust gate. The proxy profile and
synthetic credential here are not production authentication or deployment
instructions.
