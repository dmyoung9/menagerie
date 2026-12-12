# Share a model or deployment

## Share a model

1. Open a Hugging Face model in **Discover** or in your installed models.
2. Choose **Copy Hugging Face link** to share the repository in any browser.
   Choose **Copy Menagerie link** to share a link that opens it in Menagerie.
3. The recipient opens the link on a device with the Menagerie link handler
   installed. The handler opens the recipient's configured dashboard.

A Menagerie link does not contain your dashboard address. The native Windows
installer registers links by default; clear **Open Menagerie links from your
browser and other apps** to opt out. On Linux, the installer registers links when
run from a desktop session. Use `--no-links` to skip registration on this and
future installs, or run `menagerie register-links` to register manually. An
existing desktop handler is kept by default. Docker and headless installs do not
register desktop links. If your server is headless, register the handler on a
desktop that can reach it. On Linux, use
`menagerie register-links --dashboard https://your-dashboard.example`.

## Share one deployment

For an eligible Hugging Face GGUF model running with native llama.cpp, choose
**Copy deployment link**. The link contains the model revision and portable
settings, not the whole runtime pool. Leave **Include hardware summary** off
unless you want to share it: anyone with the link can read what you include.
Menagerie leaves out local paths, credentials, network settings, raw flags,
and custom templates.

The recipient reviews the settings and clicks **Import deployment**. Menagerie
reuses or fetches the exact pinned model files, including the shared projector
when present. It can install the matching managed llama.cpp build when the
recipient's platform has a trusted package for it, then saves an enabled copy.
The model stays unloaded until a request or manual load.
If a required file or build can't be verified, it does not save a deployment.

Opening a link alone never installs, downloads, or starts a model. After you
click **Import deployment**, the server continues even if you close the page.
Follow progress in **Events**. If Menagerie restarts mid-import, reopen the
link and retry; completed downloads and installs are reused. Importing the
same settings and name again does not create another deployment.

Older links can reuse the original build but may need a new link to identify a
matching build on another platform. A detached MTP head installed with the
model can travel with the link if its pinned repository identity is known.
Locally supplied draft files and unsupported adapters are not portable.
