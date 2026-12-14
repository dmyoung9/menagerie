# Run your first model

Menagerie runs the model. Send your first prompt from a connected app or the
terminal, not from the dashboard.

1. Open **Engines → Discover** and install a **llama.cpp** engine. An engine is
   the program that runs the model. Choose a CPU build if you want to start
   without a GPU driver. Choose a CUDA build only if your NVIDIA driver meets
   the engine's requirements.
2. Open **Models → Discover**. Search for `Qwen2.5-0.5B-Instruct-GGUF`,
   choose a small GGUF variant, and check the download size. This model is for
   trying the workflow, not for demanding tasks.
3. Once it downloads, open **Models → Installed**, select the model, and
   choose **Deploy model**. A deployment pairs the model with an engine and
   settings. Choose the llama.cpp engine you installed. Save the deployment.
4. Select **Load model**, review the launch, and wait for **Ready**.
5. Choose **Connect this model**. Use the API URL and model ID in your app, or
   follow the [terminal example](connections.md#test-from-a-terminal).
   A reply confirms that the model and engine are working together.

**Engines → Discover** shows the latest stable release from each supplier.
Select **Check for updates** to refresh the list. Updates replace the installed
build for that supplier and backend, without changing runtime assignments.
Stop deployments that use the engine before updating it.

If an engine install fails, **Engines → Discover** shows the error next to that
build. Fix the reported problem and select **Retry install**, or choose another
compatible build.

If the download fails, check **Models → Downloads**. If the model fails to load,
open the deployment's logs. Try a smaller model or a compatible CPU engine if
the error points to GPU memory or a driver. The memory estimate is a guide, not
a guarantee that the model will load.

Next: [connect a client](connections.md) or [download another model](models.md).
