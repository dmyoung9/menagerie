# Monitor and maintain Menagerie

## Check what is happening

| To see                                             | Open                                           |
| -------------------------------------------------- | ---------------------------------------------- |
| Current model activity and available memory        | **Overview**                                   |
| GPU, system RAM, and resource history              | **Hardware** or the deployment's resource view |
| Engine installs, deployment changes, and failures  | **Activity → Events**                          |
| Individual inference requests and reported timings | **Activity → Requests**                        |
| Download progress and errors                       | **Models → Downloads**                         |
| A load or runtime error                            | The deployment's logs                          |

A blank measurement means Menagerie did not receive the data. It is not zero.
Some engines do not report every timing. A shared engine's memory total does
not show how much each model uses. Missing NVIDIA GPU readings do not tell you
whether CPU inference works or whether another GPU is present.

## Check for app updates

Open **Settings → System** to see the installed version and the last update check.
**Check now** contacts Menagerie's public GitHub releases. It does not download or
install an update. By default Menagerie checks about every six hours while it is
running, even if the dashboard is closed. Turn off **Check automatically** if you
prefer to check manually.

Stable shows stable releases only. Turn on **Include previews** to see betas as
well. Changing the channel does not downgrade Menagerie. If a check fails,
Menagerie keeps the last successful result. On a different device, this page
shows the server's version, not the device's version.

See the update instructions for [Linux](installation.md#update-and-remove),
[Windows](windows.md#update-and-remove), or [Docker and Unraid](unraid.md).

## Restart the server

Open **Settings → System → Restart server** in the local dashboard or the
configured private LAN dashboard. From a terminal on the server, run
`menagerie restart`. Pass `--port` if the server uses a non-default dashboard
port. Restart does not install an app update or change settings.

Menagerie pauses new work while active requests and downloads finish. Then it
unloads runtimes and starts a new server session. If work does not drain in five
minutes, Menagerie resumes accepting work without restarting. A real-time
session must close before the drain completes. Models configured to stay loaded
can load again after startup.

The CLI waits for the new server session before reporting success. **System
logs** shows recent server diagnostics across a graceful restart. For older
entries or startup failures, use your service manager’s logs. Anyone who can
reach the private LAN dashboard can use its administrative controls. Enable
LAN access only on a trusted network.

## Stop or recover a deployment

**Ready** means the runtime responded and reported the expected model. If a
load fails, start with the deployment's logs and check the selected engine,
driver, and available memory. Try a smaller model or a shorter context if
memory is the problem.

Use **Unload** to stop the runtime after active requests finish.
**Cancel requests and unload** interrupts them. If the deployment stays enabled
and uses on-demand loading, a new request can load it again. Disable it first
if you do not want clients to start it.

## Back up your settings

Run `menagerie backup` and copy the backup to another location. It contains
Menagerie's saved settings and history, not model files or installed engines.
Keep a separate copy of any model or engine files you cannot download again.
See [state and recovery](install/state-and-recovery.md) before restoring.

## Trust and security

By default the dashboard and the inference API are available only on the
Menagerie computer. The optional private-network dashboard listener allows
people on that network to administer Menagerie. It has no login or TLS and does
not expose the inference API. Do not forward either port to the internet or
open the dashboard to a network you do not trust.

Use trusted model files and engine builds. Menagerie runs engines in your
account; it does not isolate an engine from files your account can access.
Before sharing logs or diagnostics, remove credentials, personal paths, and
other details you do not want to share. See [security reporting](../SECURITY.md).

## External monitoring

Menagerie provides Prometheus-format counters at `/metrics`. These report
available hardware measurements, deployment readiness, and request activity.
See the [architecture notes](architecture/README.md) for the distinction
between measured values and estimates.
