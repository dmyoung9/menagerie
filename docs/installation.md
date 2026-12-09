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

Open [the dashboard](http://127.0.0.1:8017) on this computer. Go to **Overview →
Get your first response** to install an engine, choose a small model, and send a
test prompt. You do not need a separate chat app.

## Update and remove

- **Update:** Back up your state and stop Menagerie. Download `install.sh` from
  the new release and repeat the installation. To stop the service, run
  `systemctl --user stop menagerie.service`. To start it again, run
  `systemctl --user start menagerie.service`.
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
