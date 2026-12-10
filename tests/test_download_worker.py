import asyncio
import os

import pytest

from controlplane.download_worker import run_transfer


def closed_pipe_fixture(pipe, _method, options):
    pipe.send(("progress", {"done_bytes": 12}))
    if options["result"] is not None:
        pipe.send(options["result"])
    pipe.close()
    if options["exitcode"]:
        os._exit(options["exitcode"])


@pytest.mark.parametrize(
    ("result", "exitcode", "error"),
    [
        (("done", "verified-file.gguf"), 0, None),
        (("error", "upstream transfer failed"), 0, "upstream transfer failed"),
        (None, 0, "Download worker stopped unexpectedly"),
        (("done", "verified-file.gguf"), 1, "Download worker stopped unexpectedly"),
    ],
)
async def test_worker_pipe_drains_final_result_and_handles_eof(result, exitcode, error):
    progress = []
    transfer = run_transfer(
        "file",
        {"result": result, "exitcode": exitcode},
        progress.append,
        target=closed_pipe_fixture,
    )
    if error:
        with pytest.raises(RuntimeError, match=error):
            await asyncio.wait_for(transfer, timeout=10)
    else:
        assert await asyncio.wait_for(transfer, timeout=10) == "verified-file.gguf"
    assert progress == [{"done_bytes": 12}]
