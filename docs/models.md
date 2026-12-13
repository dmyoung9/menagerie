# Find and manage models

## Download a model

1. Open **Models → Discover**. Search for a model or paste its Hugging Face
   repository link.
2. Open the repository and choose a file or variant. A variant is a copy of the
   model in a particular format or precision. A smaller file usually needs less
   memory, but file size alone does not tell you whether it will run.
3. Download the variant. When a model is split across several files, keep the
   complete set. Some models require another file, such as a projector for
   image input.
4. Open **Models → Downloads** to check progress, cancel a download, or see an
   error. Open the installed model to see the variants you have and to set one up.

## Use a model file you already have

If **Add from File** is available in your version, use it to register a model
from the computer that runs Menagerie. The file stays in place. A path on the
computer where you opened the browser does not work unless Menagerie can access
that same path.

## Check for newer model files

Open **Models → Installed → Check for updates**. Menagerie compares the exact
installed variant with its recorded Hugging Face branch. A new README or a
change to a different variant does not count as an update. Open **Review update**
to see the changed files and any available size estimates.

A variant without a recorded branch stays pinned. **Compare with main once**
checks that branch without changing what the model tracks. If Menagerie cannot
verify a file, it says so rather than reporting that the variant is up to date.

Checking and reviewing do not download weights, change the installed revision,
or change deployments.

## Remove a model

Open **Models → Installed → Files → Remove model**. The confirmation lists
the deployments that will be removed. Clear the option to delete the downloaded
weights if you want to keep them. Removing a deployment alone leaves the files.

To remove only selected files, use the checkboxes or trash buttons on **Files**.
Menagerie keeps files still needed by another model. If an installed model is
missing its managed files, **Re-download model files** restores them from the
pinned revision without changing its deployment settings.

## Free up storage

Open **Settings → Storage** to see how much space models, engines, and caches
use. You can review eligible incomplete downloads before clearing them.
Clearing a partial download means those bytes must be downloaded again on retry.
It does not remove installed models or deployments.

Next: [create a deployment](forms.md) or [check which features a model supports](model-capabilities.md).

### Suggest a starting setup

On a pinned Hugging Face model's Files page, select **Suggest** to highlight a
GGUF variant. Menagerie checks the model card and the current memory estimates.
Nothing downloads until you select **Download selected**. If you already
picked files, Menagerie keeps them and shows an alternative when it has one.

For a deployment made from an installed model with a pinned model card,
**Suggest** can fill supported settings you haven't set. Violet fields are
suggested values. Select **Suggested** or **Why this suggestion?** to see the
publisher's wording or the hardware estimate. Editing a value protects it
from later suggestions. Saving uses the ordinary deployment save and review
flow. Menagerie leaves unsupported or unclear settings alone.

The optional local helper is a 106 MB download and uses the standard
llama.cpp CPU build. It reads short model-card excerpts, not request history.
You can use Suggest without it. Memory recommendations are estimates, not
proof that a model or context size will run.
