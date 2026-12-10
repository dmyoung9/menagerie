# Connect OpenCode or OpenChamber

Menagerie's OpenCode V2 plugin finds available models and keeps the list current.
OpenChamber uses that list when it connects to the same OpenCode server. The
plugin does not change the model you have selected.

## Install discovery

On the computer and account that run the OpenCode server, run:

```sh
menagerie plugin install
menagerie plugin status
opencode service restart
```

On native Windows, substitute
`& "$env:LOCALAPPDATA\Programs\Menagerie\menagerie-cli.exe"` for `menagerie`
when using PowerShell and the default installation folder.
If OpenChamber uses a separate OpenCode server, restart that server instead. Restarting the server can interrupt work in its clients.

Open the model picker and choose a Menagerie model. OpenCode V1 does not support
this plugin. The plugin uses a local API connection: an OpenCode server on
another computer cannot reach Menagerie through the LAN dashboard address.

## If a model does not appear

- Check that the deployment is enabled for clients in Menagerie.
- Check that the plugin was installed in the account and configuration folder
  of the server your client uses. For a non-default folder or gateway port, see
  `menagerie plugin install --help`.
- Restart the OpenCode server after installing or updating the plugin, then
  reconnect the client. An existing provider named `menagerie` keeps its own
  settings; the plugin does not replace them.

## Update or remove

Run `menagerie plugin install` again after updating Menagerie. To remove the
plugin, run `menagerie plugin remove`. Restart OpenCode after either step.
Removal does not delete your models, deployments, or manually configured
providers. If Menagerie refuses to replace edited or unmanaged plugin files,
save a copy and review the installer's message before moving them.

If you prefer not to use discovery, [connect a client manually](connections.md).
You can also use `menagerie export-opencode` to generate a provider fragment.
Merge only the provider you need; do not replace your whole client configuration.
