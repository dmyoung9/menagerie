# Install on Unraid or Docker

Run the release container on a Linux x86-64 host. The container includes the
dashboard and the local model service. It does not need privileged mode or
access to the Docker socket.

## Before you start

- Use an x86-64 Unraid server or a Linux x86-64 host with Docker.
- Set aside a permanent folder for `/data`. It holds settings, downloaded
  models, engines, logs, and backups. Make it writable by the account that runs
  the container: UID/GID `99:100` for the Unraid template or `1000:1000` for
  the default Docker image.
- For NVIDIA acceleration, install the host driver and NVIDIA container
  support first. The CPU engine does not need these.
- If the registry denies the image pull, sign in with an account that has
  package access. Do not put credentials in a template or container variable.

## Install

Open the [latest Menagerie release](https://github.com/dmyoung9/menagerie/releases/latest).

**Unraid**

1. Under **Assets**, download `menagerie-unraid.xml`.
2. Copy it to the Unraid user template folder, for example as
   `/boot/config/plugins/dockerMan/templates-user/my-menagerie.xml`.
   This is a user template, not a Community Applications listing.
3. Open **Docker → Add Container** and select the Menagerie template.
4. Set **Persistent application data** to the folder you prepared.
5. To open the dashboard from another device on a trusted network, set
   **Dashboard private IPv4 address** to the server’s private IPv4 address.
   Leave it blank for local-only access.
6. Apply the template.

**Docker on Linux**

1. Under **Assets**, download `container-image.txt`. It contains the exact
   image name and digest for this release.
2. In the commands below, replace `/absolute/path/to/menagerie-data` with
   your prepared folder. Keep the image reference from the release.

   ```sh
   docker pull "$(cat container-image.txt)"
   docker run -d --name menagerie --network host --stop-timeout 90 \
     --cap-drop ALL --security-opt no-new-privileges \
     --mount type=bind,source=/absolute/path/to/menagerie-data,target=/data \
     "$(cat container-image.txt)"
   ```

   This example uses local-only access. If you need dashboard access from a
   trusted local network, set `MENAGERIE_DASHBOARD_ADDRESS` to the host’s
   private IPv4 address. Do not publish any ports.

For a CUDA engine, enable NVIDIA GPU access on the container only after the host
can use the GPU. With Docker’s NVIDIA support, add `--gpus all` and
`-e NVIDIA_DRIVER_CAPABILITIES=compute,utility` to the run command. Choose an
engine with driver requirements that match your host.

## Open Menagerie

On the host, open [the dashboard](http://127.0.0.1:8017). If you set a private
dashboard address, you can open the Unraid **WebUI** from a trusted device.

**The dashboard has no login or TLS.** Do not expose it to the internet or to
people who should not control this Menagerie instance. The model API stays
local to the host at `http://127.0.0.1:8001/v1`. A client in a regular bridge
container cannot reach this API through its own localhost. Use the host or an
approved secure tunnel for clients and for the test prompt in **Overview →
Get your first response**.

## Update and remove

- **Update:** Back up your data. Stop the old container, then create a new one
  with the new image and the same `/data` folder, account, and network settings.
  Keep the old image until the replacement works. Do not use the Linux
  application installer inside the container.
- **Go back:** Select the previous image. If its application cannot read the
  current state, restore a matching backup with Menagerie stopped. Never use
  the same state folder from two running instances. See
  [Manage and restore your data](install/state-and-recovery.md).
- **Remove:** Stop and delete the container. This does not delete the
  host folder that you mapped to `/data`. Keep it if you might reinstall.

## Troubleshoot

- **Container exits at startup:** Review its logs and check that the
  selected UID/GID can write to `/data`.
- **The ports are in use:** Choose other ports with `MENAGERIE_PORT` for the
  dashboard and `MENAGERIE_GATEWAY_PORT` for the API. Update your WebUI link
  and client settings to match.
- **GPU details are missing:** Check GPU access and the engine driver
  requirements. The dashboard may show whole-GPU readings without a
  per-deployment breakdown. Missing readings do not mean zero GPU use.
