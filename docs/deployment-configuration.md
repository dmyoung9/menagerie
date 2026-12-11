# Choose deployment settings

Begin with the engine defaults. Change one setting at a time, then send a test
request. Open a deployment's **Configuration** to find these settings.

| Setting                       | When to change it                                                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Display name and API model ID | Rename the model in Menagerie or change how another app selects it. Update any clients that use a changed ID.                             |
| Model and engine              | Select a different installed model or a compatible engine build. Review the warning before switching engines because some settings reset. |
| Context                       | Set how much text the model can work with at once. Longer context usually needs more memory.                                              |
| Concurrency                   | Set how many requests the engine can process at once, if the engine offers that control. Start with one when checking memory fit.         |
| Device placement              | Use a GPU, or use system memory and the CPU for part of the work when the engine supports it. CPU offload can be slower.                  |
| Generation                    | Adjust options such as temperature or the default reasoning mode. Clients can send their own request settings.                            |
| Model companions              | Choose the projector for image input or a compatible draft model. See [model features](model-capabilities.md).                            |

An empty field leaves a setting to the engine. **Reset** removes an override.
An explicit **Automatic** choice is different: it asks the engine to use that
specific automatic mode. A memory estimate is not a reservation and does not
guarantee that a model will load.

The dashboard shows **observed** settings when the running engine reports them.
They describe the current run, not a future one. The client catalog's maximum
output value is guidance for clients, not an engine-enforced token limit.

For loading and client availability in a shared runtime, see
[runtime pools](multi-model-deployments.md). For saving and reloading,
see [create or edit a deployment](forms.md#edit-a-deployment).
