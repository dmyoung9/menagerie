# Use model features

What a model can do depends on the files, engine, and client you use together.
For example, a model can support images, but it may still need a separate file
and a compatible engine to read them.

## Check a feature

Open the model's details or look at **Capability evidence** in deployment
configuration. The dashboard distinguishes what the files say from what is
known about your current setup. If a feature is **Unknown**, Menagerie does
not have enough information to report it. A capability badge or a manual
client setting does not turn on support in the engine. To confirm a feature,
send a request that uses it.

Use **Refresh capability metadata** if an older registration has incomplete
details. This does not move or download the model weights again.

## Use image or audio input

For a llama.cpp model that needs a projector, download the projector made for
that exact model. A projector is a companion file that lets the model work with
media such as images. Choose it in the deployment's model settings. If your
client needs an image-input declaration to show its image controls, set it
only after confirming the setup supports images.

Models that accept media are not necessarily able to generate speech.
Streamed audio and structured decisions need a compatible engine and client.
See the [client API reference](maintainers/capability-contract.md#lfm3-media-and-typed-decisions)
if you are connecting your own app.

## Configure video input

In **Deploy model** or **Configure**, look under **Inputs**. Menagerie shows
**Video** when it detects video support in the model metadata and the selected
llama.cpp engine exposes video options. Select **Video** to choose the model's
projector. With llama.cpp, images and video use the same projector file.

Load the deployment with an engine built for video and with FFmpeg and FFprobe
available on the server. Then send an `input_video` part through the local
[chat completions API](maintainers/capability-contract.md#lfm3-media-and-typed-decisions).
Selecting a projector configures the deployment; it does not test a video.

## Change the chat template

A chat template tells the engine how to format a conversation. Open the
installed model's **Chat templates** section to choose its default. You can use
a template from the model, a published template, your own template, or the
engine default. In deployment settings, keep **Inherit model default** or pick
a template for that deployment only. Check the **Effective** line to see what
Menagerie will use.

## Offer reasoning levels

Open **Variants** in the deployment settings. Edit or add a named option such
as Low or High, then enable the options you want clients to see. Choose a
default if requests without a selected option should use one.

A name such as “Off” does not turn reasoning off by itself. Choose a control
the model and engine understand, such as effort, a thinking toggle, or a token
budget. Test it before offering it to clients. **Model default** leaves
reasoning up to the model and engine; the model may still reason by default.

## Use a draft model

Some engine builds can speed up text generation with speculative decoding:
a smaller draft predicts text for the main model to check. If the main model
has a built-in draft, choose it only when the engine supports it. Otherwise,
select a compatible draft file if the deployment offers that option. It is
fine to leave this off.
