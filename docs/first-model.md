# Run your first model

You can get a reply in the Menagerie dashboard before you connect another app.

1. Open **Overview → Get your first response**.
2. Install a **llama.cpp** engine. An engine is the program that runs the model.
   Choose a CPU build if you want to start without a GPU driver. Choose a CUDA
   build only if your NVIDIA driver meets the requirements shown in Menagerie.
3. Select **Choose starter variant** and download the suggested
   Qwen2.5-0.5B-Instruct GGUF file. Check the size shown before downloading.
   This small model is for trying the workflow, not for demanding tasks.
4. When the download finishes, select **Create deployment for** your model.
   A deployment pairs a model with an engine and settings. Keep the defaults
   for your first test. Save, choose **Load model**, and wait for **Ready**.
5. Return to the checklist and send a short test prompt. A text reply confirms
   that this model and engine are working together.

If the download fails, check **Models → Downloads**. If the model fails to load,
open the deployment's logs. Try a smaller model or a compatible CPU engine if
the error points to GPU memory or a driver. The memory estimate is a guide, not
a guarantee that the model will load.

Next: [connect a client](connections.md) or [download another model](models.md).
