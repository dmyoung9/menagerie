# Serve multiple models

A runtime pool uses one engine process to serve one or more models. Each model
has its own API model ID and settings. The pool shares an engine, device, and
private port. Menagerie can set up a pool for you when you deploy your first
model. You do not need to create an empty pool first.

Native pools need a compatible llama.cpp build with router support. When a pool
starts, available models load on demand as clients request them. A compatible
engine can unload an idle model to free resources when you allow it.

## Add a model to a pool

1. Open **Deployments → Advanced: runtime pools**.
2. Select the pool you want to use, or select **New pool** to create an empty
   one. Set its name, engine, and device.
3. Start **Deploy model** and choose the target runtime in the setup options
   if Menagerie offers more than one. An active pool must be unloaded to
   change its membership.
4. Save the deployment. Each enabled model appears under its own ID in
   **Connections**.

You can use the same model files in more than one pool without copying them.
Separate running instances can still use separate memory.

## Change or remove a model

- Edit the model for settings such as context or generation. Edit the pool to
  change the shared engine, device, or loading policy.
- Disable a model to hide it from clients without deleting its configuration.
- Unload the pool before adding or removing a member. Review the confirmation
  before deleting a pool: this removes its deployment records. The model
  files remain on disk.
- Reloading a pool affects all its members and clears cached context. See
  [how to apply changes](forms.md#edit-a-deployment).

If you restore a configuration from history, Menagerie creates a disabled copy.
Review it before you make it available to clients.
