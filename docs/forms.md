# Create or edit a deployment

A deployment is a saved way to run one model. It keeps the engine, settings,
and the model ID that other apps use.

## Create a deployment

1. Open an installed model and select **Deploy model**. You can also start from
   **Deployments** and choose an installed model there.
2. Check the name, model, and engine. Open **Customize deployment** if you need
   to change settings such as context length or choose a companion file.
3. Select **Deploy model** to save. Saving does not start the engine. To try the
   model now, select **Load model**, review the launch, and wait for **Ready**.
   An enabled on-demand model can also load when its first request arrives.
4. Use **Connect this model** to get its API settings. Send a prompt from
   [a connected app or the terminal](connections.md).

Clear **Available to clients** during setup if you want to save without
advertising the model. Disabling an existing model keeps its settings and does
not delete its files or stop the whole runtime pool.

## Edit a deployment

Open the deployment's **Configuration** to change its settings. A change to
engine settings is not active until you apply it. If the runtime is busy, prefer
**Apply and Reload when Idle**. **Apply and Reload Now** interrupts requests
after you confirm. Reloading affects every model in the same runtime pool and
clears cached context. Wait for the reload to finish before testing the change.

If the reload fails, read the error and check whether Menagerie restored the
previous configuration. The draft stays available for retry. Review or discard
unsaved changes before leaving; a page reload does not preserve an open editor.

See [deployment settings](deployment-configuration.md) and
[serve multiple models](multi-model-deployments.md).
