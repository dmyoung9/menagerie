# Model capability and client API reference

See [model features](../model-capabilities.md) for dashboard steps.

## Capability preview

`POST /api/capabilities/preview` accepts `configuration` (the existing profile
shape) and an optional `template_override`. It returns separate `model` and
`effective` finding maps, warnings, and schema-checked recommendations. It neither
executes an engine nor changes registry records. A llama.cpp image-capable model
without a configured projector/advertised projector flag has unavailable effective
image input; a configured projector remains unverified until runtime evidence or
inference acceptance establishes compatibility. Client declarations are retained
as user evidence, not used to certify serving support. Other runtime families do
not inherit llama.cpp's projector requirements.

An optional `deployment_id` permits current-session operational observations only
when artifact, runtime, requested options, raw arguments and template override still
match the saved deployment. A changed draft or a previous-session observation cannot
certify the new configuration. Observed modality booleans are whitelisted from
runtime properties; they do not advance configuration revisions.

## Client exposure

Only enabled variants in the **Variants** list are emitted as catalog variants in `/v1/models`,
the OpenCode configuration export, and the existing OpenCode discovery plugin.
Their gateway selectors survive the plugin's SDK validation. Clients may display
the stable ID rather than the editable name. The metadata
does not ask clients to synthesize additional reasoning levels.

OpenCode/OpenChamber already provide a built-in Default (no variant). The plugin
maps a legacy empty Default preset to that choice, avoiding a duplicate.
Those clients retain their built-in Default even when the explicit Default preset
is not exposed in Menagerie; exposure cannot remove a client-owned base option.
That no-variant choice uses the deployment's configured default. When a named
deployment default exists, an additional `model-default` variant bypasses it.

Clients without a variant picker may send a selector to the chat endpoint:

```json
{
  "model": "my-model",
  "menagerie_variant": "high",
  "messages": [{ "role": "user", "content": "Hello" }]
}
```

The example requires a configured, exposed `high` level. Use
`"menagerie_variant": "model-default"` to bypass deployment-default overrides.
The gateway validates mode selection and required prompt content before loading
a model, removes the selector, and applies the selected mode before forwarding.
Unknown or unexposed selectors return HTTP 400.

Exposure is not access control: callers may still send native reasoning settings
directly. With no selected mode, deployment defaults fill only missing fields.
Runtime-specific reasoning behavior still needs a live serving check; metadata
inspection alone cannot prove that an engine honors a setting.

## LFM3 media and typed decisions

Menagerie keeps media inputs, speech output, and typed decisions separate. For
llama.cpp, attach the projector that matches the exact model. The catalog suggests
the publisher's matching Q8 projector where it recognizes that pairing. A
publisher claim or installed file is not proof that the configured runtime serves
every mode. In particular, video input can stay unverified until the model loads.

| Model        | What to call                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| LFM3-VL      | `POST /v1/chat/completions` for supported image or video input and text output.                                                                  |
| LFM3-Omni    | `POST /v1/chat/completions` for media input and text output; `WS /v1/realtime?model=<published-alias>` for streamed text and speech on loopback. |
| D1 / D1 Omni | `POST /v1/systemone` for typed decisions. Decision-only models are listed on `/v1/models` but not presented as OpenCode chat models.             |

For video in an API client, a chat message may contain
`{"type":"input_video","input_video":{"data":"<raw base64 clip>"}}`.
Menagerie passes that part through to the selected engine. The engine build must
support decoding video, and the loaded model and projector must accept it.
Menagerie lists `video` in `/v1/models` under `architecture.input_modalities`
only after the loaded engine reports it. This reports engine support, not the
result of a video inference test. An unloaded model may not report it yet.

Use a llama.cpp build that supports the exact model and native endpoint. For an
Omni realtime client, request `output_modalities: ["text", "audio"]` with
`response.create`. Read the interleaved text and base64 PCM16 audio events until
`response.done`. This is one response containing both outputs, not a guarantee
of full-duplex speech. See the
[llama.cpp server protocol](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
for event shapes and System One's `questions` schema.
