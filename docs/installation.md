# Install on Linux

Use the installer from the release you want to run. It installs Menagerie in
your account without `sudo` or a separate Python setup.

## Before you start

- Use Linux with glibc on x86-64 or ARM64. You need Bash, `curl`, `tar`,
  `sha256sum`, and an internet connection.
- You can start with a CPU engine. To use a CUDA engine, install the NVIDIA
  driver that the engine requires.
- If you already use Menagerie, read [update and remove](#update-and-remove)
  before you install.

## Install

1. Open the [latest Menagerie release](https://github.com/dmyoung9/menagerie/releases/latest).
2. Under **Assets**, download `install.sh` and `install.sh.sha256` into the same
   folder. Open a terminal in that folder.
3. Check and read the script, then run the installer:

   ```sh
   sha256sum -c install.sh.sha256
   less install.sh
   ```

   If the checksum does not match, stop before running the script. Press Q to
   exit `less`. A checksum detects file changes; it does not identify the publisher.
   When you are ready, run `bash install.sh`.

4. Choose whether to start a background service or add the OpenCode integration.
   If you choose the service, it runs under your account and starts when you log
   in. If you are not sure about OpenCode, you can add it later.

## Open Menagerie

If you did not install the background service, run:

```sh
~/.local/bin/menagerie serve
```

Keep the terminal open while you use Menagerie. Press Ctrl+C to stop it. With the
background service, you do not need to keep a terminal open.

Open [the dashboard](http://127.0.0.1:8017) on this computer.
[Set up your first model](first-model.md), then connect the app you want to use.

## Update and remove

- **Update from the dashboard:** On managed Linux, open **Settings → System**
  and select **Update** if it is available. You can do this from the host or
  the configured private LAN dashboard. Menagerie verifies the signed release,
  waits for active requests and downloads, and restarts in the same state
  directory. It backs up the registry and returns to the previous version if
  the new version cannot start. This requires a managed launcher and a GitHub
  CLI that supports artifact attestations.
- **Restart without updating:** In **Settings → System**, select **Restart server**.
  Menagerie waits for active requests and downloads to finish. The configured
  private LAN dashboard can also restart the server and view recent system logs.
- **Update manually:** If the dashboard does not offer **Update**, back up
  your state, stop Menagerie, and run `install.sh` from the desired release.
  For a background service, use `systemctl --user stop menagerie.service` and
  `systemctl --user start menagerie.service`. Keep your state directory and model
  cache. If Menagerie reports incompatible state, do not continue in an empty
  directory unless you intend to start a separate installation.
- **Go back:** Run `bash install.sh --rollback` with the installer you downloaded.
  This changes the application version. It does not restore your registry.
  Keep the old application and its matching data together when upgrading across
  incompatible versions. See [Manage and restore your data](install/state-and-recovery.md).
- **Remove:** Stop Menagerie. If you set up the service, run
  `systemctl --user disable --now menagerie.service`, then
  `~/.local/bin/menagerie service remove`. If you installed the OpenCode
  integration, run `~/.local/bin/menagerie plugin remove`. Remove the installer’s
  launcher and application directory only. The defaults are
  `~/.local/bin/menagerie` and `~/.local/share/menagerie/app`. Leave the state
  directory in place to keep your models, engines, and settings.

## Troubleshoot

- **The release download fails:** Make sure you downloaded the script from the
  release's **Assets**, not from a repository branch. Use the checksum from
  the same release. If the check fails, do not run the script.
- **The dashboard does not open:** Check the terminal that runs Menagerie. For
  the background service, run `systemctl --user status menagerie.service` or
  `journalctl --user -u menagerie.service -n 50`. The
  `~/.local/bin/menagerie doctor` command also checks the local setup.
- **The model does not load:** Open **Activity** for details. Try a smaller
  model or a compatible engine. See [operations](operations.md) for local
  ports, storage, and safe network access.

## Change ports or listen on a private network

The default dashboard port is 8017 and the default API port is 8001. To use
other ports, stop Menagerie and add `--port` and `--gateway-port` when you run
`menagerie serve`. Use the new API port in your clients.

Leave network access off unless another device needs to use the dashboard.
On a trusted network, `menagerie serve --dashboard-address PRIVATE_IPV4` adds
a dashboard listener on your computer's private IPv4 address. Replace
`PRIVATE_IPV4` with that address. Anyone who can reach this listener can manage
Menagerie; it has no login or TLS. The inference API still listens only on the
Menagerie computer. See [network safety](operations.md#trust-and-security).
