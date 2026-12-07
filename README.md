<p align="center"><img src="frontend/public/logo.png" alt="Menagerie" width="520"></p>

# Menagerie

**Your models. One home. One endpoint.**

Download models, install inference engines, and run single- or multi-model
deployments from a local dashboard. Connect clients through an OpenAI-compatible
streaming gateway or the bundled OpenCode discovery plugin.

## Install

For native Windows 11 x64, use the [Windows installer](docs/windows.md).
Windows hardware acceptance is separate from the automated packaging checks.

On Linux, download and inspect the release installer,
then run it to install the application in your user account:

```sh
curl -fLSs https://raw.githubusercontent.com/dmyoung9/menagerie/main/install.sh -o install.sh
bash install.sh
```

This requires publicly accessible release assets and internet access. To install
a downloaded wheel, use `bash install.sh --wheel /path/to/menagerie.whl` instead.
See [installation and recovery](docs/installation.md) for prerequisites and options.

The installer supplies an isolated Python environment and dependencies, then
offers a background user service, OpenCode plugin installation, and opening the
dashboard. Use `--yes` for unattended installation; optional actions require
`--service`, `--plugin`, or `--open`. No sudo or shell startup-file changes.

Run `~/.local/bin/menagerie serve`, or use the optional service. Keep the
terminal open for foreground operation; press Ctrl+C to stop. Open
**[127.0.0.1:8017](http://127.0.0.1:8017)**.

## Your first model

Open **Overview → Get your first response** for an engine/model checklist and a
small starter-model option. After saving and loading a deployment, send a test
prompt there without installing a separate client. Existing local models work too.

1. **Models → Discover:** search Hugging Face, choose a variant, and download.
   **+ Add from File** accepts an existing GGUF file or Safetensors model folder.
   On a supported desktop, browse with the system picker from the local dashboard.
   For remote or headless use, enter the path on the Menagerie host. Files stay in place.
2. Create a deployment and add the model. Install an engine from its configuration
   or **Settings → Engines**: llama.cpp for GGUF, vLLM for supported safetensors,
   or another compatible build registered with the same adapter. Model names do not
   prove kernel support; choose an appropriate build for specialized artifacts.
3. Choose context, concurrency, and residency; save and load. Settings use model
   metadata and memory estimates. CPU/RAM offload is an explicit, slower option.
   External memory use can still cause a launch to fail.
4. Send a request using the deployment's API alias:

```sh
curl http://127.0.0.1:8001/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"my-model","messages":[{"role":"user","content":"Hello!"}],"stream":true}'
```

## Share a model or deployment

From an installed Hugging Face model or its Discover page, use **Copy Hugging
Face link** or **Copy Menagerie link**. A `menagerie://` link contains no
dashboard address. Share the same link with anyone. They can paste it into
**Deployments → Open shared link** in their own instance.

For one-click opening on a Linux desktop, the **recipient** can run
`menagerie register-links` once. It opens links in that device's dashboard at
`http://127.0.0.1:8017`. For a separate server, run the same command with
`--dashboard https://your-dashboard.example` using your own dashboard address.
This does not change network listeners or start a daemon. If the message app or
browser won't open a custom link, copy and paste it into Menagerie instead.

**Copy deployment link** is available for configured Hugging Face GGUF models
with pinned, verified weights served by native llama.cpp. It includes the
pinned model and build identity when known, and portable settings. **Include
hardware summary** adds OS family, logical CPU count and rounded memory
capacities. Links omit paths, network settings, raw flags, custom templates, and
credentials. Anyone with the link can read the data you chose to include. A
deployment link shares one model, not its whole pool.

The recipient reviews the settings, chooses an installed engine if necessary,
and sees an advisory fit check against their own hardware. If the pinned model
or associated projector is missing, open the repository at the shared revision
and install the matching files. Nothing is downloaded or started merely by
opening the link. **Save as disabled** makes an editable local copy; enable it
and review a load just like any other deployment.

## Connections

Open **Connections** in the dashboard to copy the local API base URL and a model
ID. You can also open it from a deployment with that model preselected.

**Harness integrations** are separate from manual API setup. The OpenCode
integration discovers your models automatically; you don't need to add IDs
individually.

### OpenCode

```sh
menagerie plugin install
```

Restart the owning OpenCode server. The plugin discovers deployment aliases and
capabilities without replacing unrelated client configuration. See
[OpenCode setup](docs/opencode.md).

## Operations and support

For a persistent container deployment, see [Unraid and containers](docs/unraid.md).
The initial image is Linux x86_64; target-host hardware acceptance is separate.

`menagerie doctor`, `status`, `backup`, and `--help` provide diagnostics and
operations. Re-running the installer upgrades in place and retains the previous
release; `bash install.sh --rollback` switches back to it. Engine updates install
alongside existing versions; choose the new version in a deployment before
removing its predecessor.

This is a single-user local application. NVIDIA is the GPU telemetry path;
drivers remain a host prerequisite. Windows hardware, WSL, and cross-distribution acceptance
are pending. See [installation and recovery](docs/installation.md),
[operations](docs/operations.md), and [release validation](docs/release-validation.md)
for safety boundaries and release requirements.

## Documentation

- [Model capabilities and reasoning](docs/model-capabilities.md)
- [Deployment configuration](docs/deployment-configuration.md)
- [Multi-model deployments](docs/multi-model-deployments.md)
- [Editing deployments](docs/forms.md)
- [Contributor guide](docs/development.md), [testing policy](docs/testing.md),
  and [release checklist](docs/release-validation.md)

## License

Menagerie is licensed under the **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)**. See the [LICENSE](LICENSE) file for details.
