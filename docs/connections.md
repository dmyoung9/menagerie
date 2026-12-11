# Connect another app

You can use a deployed model from an app that supports the OpenAI API format.

1. Open **Connections** in Menagerie, or select **Connect this model** on a
   deployment.
2. Copy the API base URL and model ID from Menagerie. The default URL is
   `http://127.0.0.1:8001/v1`.
3. Enter both values in your client and send a test prompt. If the deployment is
   on demand, the first request can take longer because it loads the model.

The API listens on the Menagerie computer only by default. On another computer,
`127.0.0.1` refers to that computer, not the one running Menagerie. The
[network safety guide](operations.md#trust-and-security) explains the
difference between the dashboard and the API.

If you use [OpenCode or OpenChamber](opencode.md), the discovery plugin can find
your available models without adding each model ID by hand.

## Test from a terminal

Run this on the Menagerie computer. Replace `my-model` with the model ID from
**Connections**:

```sh
curl http://127.0.0.1:8001/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"my-model","messages":[{"role":"user","content":"Say hello."}]}'
```
