# Menagerie architecture

This page describes the 3.x implementation. For the adopted 4.0 design, see
[Autonomous nodes and Rust boundaries](node-ownership.md). That record separates
design decisions from implementation evidence.

Menagerie runs language models on the computer where you install it. This
page explains how the parts work together. See [design
decisions](decisions.md) for the reasons behind this design.

## Main parts

| Part                                             | What it does                                                                                                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [Dashboard](../../frontend/)                     | Lets you find models, set them up, and see what is running.                                                                   |
| [Background service](../../controlplane/api.py)  | Takes requests from the dashboard and command line. It manages files, settings, and engine processes.                         |
| [Registry](../../controlplane/store.py)          | Stores settings and history in a local database. It does not contain the model files.                                         |
| [Gateway](../../controlplane/api.py)             | Gives clients one OpenAI-compatible address. It uses the model ID in a request to select a deployment.                        |
| [Engine](../../controlplane/runtime_protocol.py) | Runs the model and sends the response. The engine is a separate program.                                                      |
| [OpenCode plugin](../../plugins/opencode/)       | Gets the list of available models from the gateway. OpenCode does not need this plugin if you set up its connection manually. |

## From a model file to a response

1. Download a model or select an installed model. The model files contain its
   weights: the values the engine uses to run the model.
2. Set up the model. Menagerie saves its engine settings and an API model ID.
   This saved setup is a **deployment**. More than one deployment can use the
   same files.
3. Make the deployment available to clients. This lets the gateway accept
   requests for that deployment. It does not mean the model is in memory.
4. Send a request to the gateway. The gateway sends the request to the engine.
   If the client requests a stream, the gateway passes parts of the response
   back as they arrive.

## What a pool shares

A **pool** is a group of deployments that use one engine process. A pool can
contain one model. The process directs requests to the correct model and
loads models when clients need them.

The pool controls the engine build, which devices the engine can see, the
serving port, and the rules for loading and unloading models. A deployment
controls its API model ID and settings that apply only to that model.
Menagerie can enable or disable a deployment without stopping the pool.
Stopping the pool stops all of its deployments.

Menagerie creates pools for compatible builds of llama.cpp. The first model
setup can create a pool, so you do not need to create one first.

## Local access

The dashboard and gateway accept connections from the same computer by
default. If you enable a private network address for the dashboard, other
devices that can reach it can manage Menagerie. This access has no login or
connection encryption. Keep it off networks you do not trust. The gateway
still accepts model requests only from the same computer.

You must trust the engines you install. Menagerie does not isolate an engine
from your user account.
