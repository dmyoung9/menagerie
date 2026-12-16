# Design decisions

These are 3.x decisions. The adopted 4.0 ownership and dependency rules are in
[Autonomous nodes and Rust boundaries](node-ownership.md).

These decisions describe how the application works. See the [architecture
overview](README.md) for the names of the main parts.

## Keep model files separate from deployments

A model file and a deployment have different uses. The file contains weights
that can take many gigabytes of disk space. The deployment tells the engine
how to use those weights. Menagerie can use the same file in several
deployments without making another copy. Different deployments do not
automatically share memory.

A download selects files from one revision of a repository. A revision
identifies the files at one point in time. When the repository supplies a
checksum, Menagerie compares it with the downloaded file before registering
the file. A checksum can show that the file does not match. It does not tell
you if you can trust the source.

## Give one process control of a pool

A [pool](README.md#what-a-pool-shares) has one engine process and one serving
port. The engine decides which of the pool's models are in memory. Menagerie
starts and stops that process as one unit. This keeps the engine and Menagerie
from making separate decisions about which model to load or unload.

Unload the pool before you add or remove a deployment. This keeps the list of
models in the running engine consistent with the saved setup.

## Separate a saved change from a running change

A proposal does not change the running pool. Menagerie reviews the change
before it restarts the engine. It checks again before it applies the change.
If the affected models or settings change after review, review the change
again.

A busy pool can wait for current requests to finish. Menagerie holds new
requests for a limited time. A restart that interrupts active requests needs
separate confirmation. A restart clears any previous prompt work the engine
kept in memory. Models load again when clients need them.

If a restart fails, Menagerie keeps the proposal available for review and
reports whether it could restore the previous setup.

## Keep downloads separate from request handling

A separate process transfers model files. On Linux, the standard transfer can
read from the network while a single writer saves data in order. It limits
how much data can wait to be written. The job waits for writes to finish
before it verifies the file. This limits the effect of slow disk writes on
the transfer and avoids running the download in the gateway.

Stopping a download does not stop an engine. Menagerie keeps verified files
in the cache. Whether a retry can reuse part of an incomplete file depends on
the transfer method.

## Show measurements and estimates separately

A memory estimate helps you choose a model and its settings. It is not a
guarantee that the model will load. Context size, the engine, and other
programs can change memory use.

An engine can report memory use for a whole pool. Do not treat that number as
the memory use of each model. When the engine does not report a measurement,
Menagerie keeps it unknown rather than recording zero.

## Reject a database layout the application cannot read

The registry records its layout version. Menagerie checks that version before
it writes to the database. If it cannot use that version, it stops. This
protects the files needed to return to the old application. Use an empty
state directory for an installation that cannot use the old registry. Keep
the old application and its state together.
