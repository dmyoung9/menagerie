# Share a model or deployment

**Copy** gives you an HTTPS link you can send in chat or email. **Share** appears
alongside it when your browser supports the system share sheet. Plain HTTP on a
LAN usually offers only **Copy**. Canceling the sheet leaves the clipboard alone.

## Open a link

1. Follow the link to the [Menagerie preview](https://dmyoung9.github.io/menagerie/).
   Check the model or deployment, then choose **Open in Menagerie**.
2. Allow the browser to open Menagerie if prompted. The desktop handler opens
   your own configured dashboard.
3. If nothing opens, copy the full link, including everything after `#`. In
   **Deployments**, choose **Open shared link**, paste it, and select **Review**.
   This also works for older `menagerie://open/` links and when GitHub Pages is
   unavailable. If the link was shortened or cut off, request a fresh copy.

The preview reads the share from the URL fragment in your browser. Browsers
don't send that fragment to GitHub Pages. The link isn't encrypted: anyone
with a copy can read it. You don't need access to the sender's dashboard.

## Share a model

1. Open a Hugging Face model in **Discover** or in your installed models.
2. Choose **Share** or **Copy** to send a link that opens in Menagerie. To send a
   regular browser link instead, open **HuggingFace** from the repository page
   and share that address.

## Set up desktop opening

A Menagerie link does not contain your dashboard address. The native Windows
installer registers links by default; clear **Open Menagerie links from your
browser and other apps** to opt out. On Linux, the installer registers links when
run from a desktop session. Use `--no-links` to skip registration on this and
future installs, or run `menagerie register-links` to register manually. An
existing working handler is kept by default. Docker and headless installs do not
register desktop links. If your server is headless, register the handler on a
desktop that can reach it. On Linux, use
`menagerie register-links --dashboard https://your-dashboard.example`.

On Linux, run `menagerie register-links --check` from the intended installation
to see the selected handler, executable, dashboard override and MIME cache status.
If `this_install` is false or the launcher is missing, run `menagerie register-links`
from the intended installation to select its local dashboard. Repeat `--dashboard`
if you want a specific server instead. The installer’s explicit `--links` option
also selects that installation. A browser can still block external applications;
use the paste option above if necessary.

## Share one deployment

For an eligible Hugging Face GGUF model running with native llama.cpp, choose
**Copy deployment link** or, where available, **Share deployment link**. The link contains the
model revision and portable settings, not the whole runtime pool. Leave
**Include hardware summary** off unless you want to share it: anyone with the
link can read what you include.
Menagerie leaves out local paths, credentials, network settings, raw flags,
and custom templates.

The recipient can review the exact pinned files before clicking **Import
deployment**, including the projector and draft head when present. Menagerie
reuses verified files already on this machine and downloads what is missing.
An explicit **Max output tokens** value carries over as a client catalog setting,
not an engine-enforced ceiling. Import reuses a matching installed engine.
For builds with a comparable version from the same supplier and backend, it
can also use a newer build, or show a warning and let you try an older one.
Menagerie still verifies that the engine accepts the shared settings.
If no matching engine is installed, import can install the exact managed
build when the recipient's platform has a trusted package for it. Import
does not update an installed engine. A link can identify a custom GitHub
engine repository. If there is no matching trusted installation, the import
page links to that repository if known and shows how to install and register
the engine manually. Without a repository, ask the sender for their build;
the page shows the build fingerprint if the link carries one. Import never
downloads or builds custom code from a link. It saves an enabled copy.
The model stays unloaded until a request or manual load.
If a required file or build can't be verified, it does not save a deployment.

Opening a link alone never installs, downloads, or starts a model. After you
click **Import deployment**, the server continues even if you close the page.
Follow the stages on the import card in **Events**. If Menagerie restarts mid-import, reopen the
link and retry; completed downloads and installs are reused. Importing the
same settings and name again does not create another deployment.

Older links can reuse the original build but may need a new link to identify a
matching build on another platform. A detached MTP head installed with the
model can travel with the link if its pinned repository identity is known.
Locally supplied draft files and unsupported adapters are not portable.
