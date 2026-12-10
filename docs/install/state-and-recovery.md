# Manage and restore your data

Your application files and your saved data are separate. Keep both when you
prepare for an upgrade you might need to undo.

## Find your state folder

The state folder contains the registry, which is the database for your saved
settings, deployments, file references, and history. It also holds managed
downloads, engines, and logs. Files you added from outside that folder stay in
their original locations.

| Installation     | Default state folder              |
| ---------------- | --------------------------------- |
| Linux            | `~/.local/state/menagerie`        |
| Windows          | `%LOCALAPPDATA%\Menagerie`        |
| Unraid or Docker | The host folder mapped to `/data` |

If you set `MENAGERIE_STATE` or passed `--state` for a native installation,
use that folder instead.

## Back up before changing versions

1. While Menagerie is running, run `menagerie backup`. On Windows, use
   `menagerie-cli.exe backup` from the application folder. In a running
   container named `menagerie`, use `docker exec menagerie menagerie backup`.
   If you changed the dashboard port, also pass `--port` with the current port.
2. Copy the backup from the reported path to a safe folder outside Menagerie’s
   state folder. A registry backup does **not** include models, engines, or
   runtime files.
3. For a full copy, stop Menagerie and copy the entire state folder. Also keep
   any external models and engines you want to restore.
4. Keep the previous installer or image until the new version works. Read the
   [release notes](https://github.com/dmyoung9/menagerie/releases) for changes
   that affect upgrades.

Menagerie 3 does not migrate registries from 2.x. Keep the old application and
state if you need to go back. Start version 3 with a new state folder. Do not
delete old downloads just to create a new registry.

## Restore a registry backup

1. Stop all Menagerie processes that use the state folder. This interrupts
   active requests. Do not replace a database that is in use.
2. Move the current `registry.sqlite3` and any matching `registry.sqlite3-wal`
   and `registry.sqlite3-shm` files to a private recovery folder.
3. Copy the selected backup into the state folder as `registry.sqlite3`. Do not
   copy the old `-wal` or `-shm` files back beside it. Keep access to these files
   limited to the account that runs Menagerie.
4. Start a Menagerie version that can read the backup. Check your deployments
   before you send requests. If a model or engine file is missing, restore it or
   select its current location in Menagerie.

## Before sharing logs

Logs and diagnostic reports can contain file paths or other private details.
Read them before posting a report. Keep credentials and private network
addresses out of public issues.
