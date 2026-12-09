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

## Remove a model

Check which deployments use the model before removing it. Read the removal
confirmation before continuing. Removing a deployment alone removes its
configuration, not the installed model files.

Next: [create a deployment](forms.md) or [check which features a model supports](model-capabilities.md).
