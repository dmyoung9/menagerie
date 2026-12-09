# Install on Windows

Use the Windows installer from the release you want to run. It includes the
application and its dependencies. You do not need Python, Node, Git, or WSL.

## Before you start

- Use 64-bit Windows 11. You can install Menagerie in your own account without
  administrator rights.
- Start with a llama.cpp CPU engine and a GGUF model. To use a CUDA engine, you
  need a compatible NVIDIA driver and a CUDA build for Windows. Menagerie does
  not install or update the driver. Managed vLLM installation is not available
  on Windows.
- If you already use Menagerie, read [update and remove](#update-and-remove)
  before you install.

## Install

1. Open the [latest Menagerie release](https://github.com/dmyoung9/menagerie/releases/latest).
2. Under **Assets**, download the file that ends in `windows-x64-setup.exe`
   and its matching `.sha256` file.
3. In PowerShell, run
   `Get-FileHash -Algorithm SHA256 -LiteralPath ".\menagerie-<version>-windows-x64-setup.exe"`
   from the download folder. Replace `<version>` with the actual version from
   the installer name. Compare the result with the checksum file. If they
   differ, do not run the installer.
4. Run the installer. The installer may be unsigned. A matching checksum detects
   file changes; it does
   not prove who made the file. Do not disable SmartScreen or other security
   protections to get past a warning. If your device blocks the installer,
   contact your administrator.

## Open Menagerie

Open **Menagerie** from the Start menu. It starts Menagerie and opens the
[dashboard](http://127.0.0.1:8017) on this computer. Go to **Overview → Get your
first response** to install an engine, choose a small model, and send a test
prompt. You do not need a separate chat app.

Closing the browser does not stop Menagerie or unload models. To stop it, open
**Stop Menagerie** from the Start menu. The installer does not set Menagerie to
start at login or make it accessible to other computers.

## Update and remove

- **Update:** Back up your data. Run the installer for the new release in the
  same account and installation folder. It stops the running Menagerie app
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
