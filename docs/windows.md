# Install on Windows

Use the Windows installer from the release you want to run. It includes the
application and its dependencies. You do not need Python, Node, Git, or WSL.

## Requirements

- 64-bit Windows 11. You can install Menagerie without administrator rights.
- An NVIDIA driver that meets the engine's requirements if you want to use CUDA.
  Menagerie does not install or update drivers. A CPU engine does not need CUDA.

If you're updating Menagerie, see [update and remove](#update-and-remove).

## Install

1. Open the [latest Menagerie release](https://github.com/dmyoung9/menagerie/releases/latest).
2. Under **Assets**, download the file ending in `windows-x64-setup.exe`.
3. Open the downloaded installer and follow the setup steps.

## Open Menagerie

Open **Menagerie** from the Start menu. It starts Menagerie and opens the
[dashboard](http://127.0.0.1:8017) on this computer.
[Set up your first model](first-model.md), then connect the app you want to use.

Closing the browser does not stop Menagerie or unload models. To stop it, open
**Stop Menagerie** from the Start menu. The installer does not set Menagerie to
start at login or make it accessible to other computers.

## Update and remove

- **Update:** If your version has **Settings → Updates**, it can check for a
  release and link to the official installer. It does not run setup for you.
  Back up your data, then run the installer for the new release in the same
  account and installation folder. It stops the running Menagerie app
  before it replaces application files. Your settings and downloads live
  separately from those files.
- **Go back:** Keep the previous installer. There is no automatic rollback.
  If the previous version cannot read your current state, use the matching
  backup. See [Manage and restore your data](install/state-and-recovery.md).
- **Remove:** Open Windows **Settings → Apps → Installed apps**, find
  **Menagerie**, and choose **Uninstall**. Leave all data options unchecked to
  keep your settings, downloads, engines, caches, and logs. If you select a
  category, the selected data is permanently deleted. Menagerie does not send
  it to the Recycle Bin. Model files in other folders are not deleted.

## Troubleshoot

- **Windows blocks the installer:** Download it from the official release page.
  On a managed computer, ask your administrator before trying again.
- **Check a download:** If you want to verify the file, download its matching
  `.sha256` file. In PowerShell, run `Get-FileHash -Algorithm SHA256` with the
  installer path and compare the hash. If it differs, download a fresh copy.
- **The dashboard does not open:** Look in `%LOCALAPPDATA%\Menagerie` for
  `launcher.log` and `daemon.log`. If you use a custom state folder, look
  there instead.
- **The port is in use:** Stop Menagerie. From PowerShell, you can select
  different ports without stopping an unrelated app. For the default
  installation location, run:

  ```powershell
  & "$env:LOCALAPPDATA\Programs\Menagerie\Menagerie.exe" open --port 8117 --gateway-port 8101
  ```

  Use the new dashboard address and update any client connections that use the
  gateway.

- **A CUDA engine does not start:** Check the engine's driver requirements.
  Update the driver from NVIDIA if needed, or use the CPU engine. A response
  from a CPU engine does not confirm that the GPU is in use.
