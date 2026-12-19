"""Backend-independent conformance fixture. Times are monotonic milliseconds."""

import socket
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts.check_support import isolated_environment


def faults(requests, children, stopping, now, budget):
    result = []
    for id in sorted(requests):
        result.append(f"request:{id}")
    for id in sorted(children):
        result.append(f"child:{id}")
    for id, timestamp in sorted(stopping.items()):
        # Strictly greater: a cancellation that took exactly budget ms is not a fault.
        if now - timestamp > budget:
            result.append(f"cancellation:{id}")
    return result


class Case:
    """Report leaks before cleanup so cleanup cannot hide a failing case."""

    def __init__(self, clock, budget_ms):
        self.clock = clock
        self.budget = budget_ms
        self.requests = set()
        self.stopping = {}
        self.children = {}
        self.stack = ExitStack()

    def __enter__(self):
        with ExitStack() as stack:
            self.root = Path(stack.enter_context(TemporaryDirectory()))
            self.env = isolated_environment(self.root)
            listener = stack.enter_context(socket.socket())
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            self.address = listener.getsockname()
            self.stack = stack.pop_all()
        return self

    def fake_child(self):
        # A blocked read keeps the synthetic child alive until the parent
        # releases the pipe. No shell, actual engine or model is involved.
        child = subprocess.Popen(
            [sys.executable, "-I", "-B", "-c", "import sys; sys.stdin.read()"],
            cwd=self.root,
            env=self.env,
            stdin=subprocess.PIPE,
        )
        self.children[child.pid] = child
        self.stack.callback(self._reap, child)
        return child

    @staticmethod
    def _reap(child):
        child.stdin.close()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=3)

    def acknowledge_stop(self, request):
        if request not in self.requests:
            raise ValueError("unknown request")
        self.stopping.setdefault(request, self.clock())

    def complete(self, request):
        if request not in self.requests:
            raise ValueError(f"unknown request: {request}")
        self.requests.remove(request)
        self.stopping.pop(request, None)

    def __exit__(self, kind, exc, tb):
        try:
            live = {pid for pid, child in self.children.items() if child.poll() is None}
            issues = faults(
                self.requests, live, self.stopping, self.clock(), self.budget
            )
            failure = None
            if issues:
                message = "leaks: " + ", ".join(issues)
                if exc is None:
                    # Capture the leak failure in a local variable instead of
                    # raising immediately; this lets the finally block attach
                    # a cleanup note to the same failure when cleanup also
                    # raises (the class contract says cleanup must not hide a
                    # failing case).
                    failure = AssertionError(message)
                else:
                    exc.add_note(message)
                # Raise the leak failure only when the body did not raise;
                # otherwise the body exception continues with the leak note.
                if exc is None:
                    raise failure
        finally:
            try:
                self.stack.close()
            except BaseException as err:
                # Preserve the cleanup failure even when a leak report or the
                # original exception is propagating.  String formatting avoids
                # a second exception path that could mask everything.
                note = f"cleanup failed: {err.__class__.__name__}: {err}"
                if failure is not None and exc is None:
                    # Leak failure stored locally (clean body with leaks):
                    # attach the cleanup note to it instead of raising a
                    # replacement AssertionError.
                    failure.add_note(note)
                elif exc is None:
                    raise AssertionError(note) from err
                else:
                    exc.add_note(note)
