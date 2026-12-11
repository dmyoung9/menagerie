# Share a model or deployment

## Share a model

1. Open a Hugging Face model in **Discover** or in your installed models.
2. Choose **Copy Hugging Face link** to share the repository in any browser.
   Choose **Copy Menagerie link** to share a link that opens it in Menagerie.
3. If a Menagerie link does not open directly, the recipient can paste it into
   **Deployments → Open shared link** in their own dashboard.

A Menagerie link does not contain your dashboard address. On Windows, select
**Open Menagerie links from your browser and other apps** in the native
installer. If Menagerie is already installed, run the installer again and
select that option. Your browser may ask before opening the installed app.
On Linux, run `menagerie register-links` once to register the link handler.
If the message app does not make the link clickable, use the paste-link
fallback above.

## Share one deployment

For an eligible Hugging Face GGUF model running with native llama.cpp, choose
**Copy deployment link**. The link contains the model revision and portable
settings, not the whole runtime pool. Leave **Include hardware summary** off
unless you want to share it: anyone with the link can read what you include.
Menagerie leaves out local paths, credentials, network settings, raw flags,
and custom templates.

The recipient reviews the settings and can save a disabled copy. They may need
to install the engine, model files, or a companion file first. Opening the link
does not download files or start a model.
