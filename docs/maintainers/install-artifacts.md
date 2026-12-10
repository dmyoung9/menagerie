# Test installation artifacts

Use this guide for unpublished builds and release checks. For ordinary
installation, use the [platform guides](../README.md#start-here).

## Test a locally built wheel on Linux

Build the release inputs from one revision. See [Prepare a release](releasing.md#prepare).
Use an isolated prefix, launcher folder, and state directory. Pass the dependency
constraints for the same build.

```sh
test_root="$(mktemp -d)"
bash install.sh --wheel /path/to/build.whl --constraints /path/to/requirements.txt \
  --prefix "$test_root/app" --bin-dir "$test_root/bin" --yes
MENAGERIE_STATE="$test_root/state" "$test_root/bin/menagerie" --version
```

Replace the two artifact paths with the actual filenames. This path still uses
the network to set up Python and install dependencies. It is not the offline
installation procedure. Before publication, verify the dashboard, API, and data
handling with the isolated [installed-artifact check](development.md#installed-artifact-check).

## Test the Windows installer

Use the candidate installer from the Windows Checks artifact. Test in a
disposable Windows account. Verify launch, stop, update, and uninstall without
clearing data. Record any installer or execution-policy warning as seen; do not
treat packaging checks as proof of CUDA support. For a hardware run, see the
[release checklist](release-validation.md).

## Test the container on its target host

- Open the dashboard through the intended address. Confirm that the LAN
  dashboard cannot serve inference, and that the local model API works only
  through the host or an approved tunnel.
- In an authorized test, use a small model to verify first response, streaming,
  cancellation, unload, and clean shutdown.
- Confirm that settings, downloads, and engines remain usable after replacing
  the container with the same `/data` mount and account.
- If the host has NVIDIA support, test CPU serving, GPU offload, and telemetry
  independently. Record versions and limits without credentials, private
  addresses, local paths, or raw logs. Do not infer hardware support from a
  synthetic container test.
