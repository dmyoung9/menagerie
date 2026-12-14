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

### Suggest files to download

On a pinned Hugging Face model's **Files** page, select **Suggest**. Menagerie
checks the model card, the available files, your installed engines, and the
current memory estimate. It selects a compatible set of weights, including
all required shards and files in the bundle. It includes required companion
files only when it can match them to those weights. Review any optional or
unverified projectors and draft heads separately. When the weights already
include MTP, there is no need to add a separate head.

Suggest keeps your manual selection and shows the suggested bundle as an
alternative. Nothing downloads until you select **Download selected**.
Memory estimates do not guarantee that a model will run at a given context size.

### Suggest deployment settings

In an installed model's full deployment editor, **Suggest** fills supported
settings you have not set. Select **Publisher presets** to review mode-specific
settings, then choose the preset to apply to your draft. Applying a sampling
preset does not change the model's reasoning or output mode. Violet fields
show suggested values, and **Why this suggestion?** shows their source.
Changing a value keeps it from being overwritten by later suggestions.
Nothing is saved until you save the deployment.

The optional local helper can help read model cards. Suggest works without
it, and does not use your past requests.
