"""Optional Linux feedback loop for registry-backed, process-free tests."""

import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


def main():
    if not sys.platform.startswith("linux") or not Path("/dev/shm").is_mount():
        raise SystemExit("This shortcut requires Linux with /dev/shm mounted.")
    # pytest deletes its basetemp. Give it a new, private child directory,
    # never a shared mount, a caller-supplied path or another run's files.
    with TemporaryDirectory(prefix="menagerie-tests-", dir="/dev/shm") as root:
        return subprocess.call(
            [
                sys.executable,
                "-m",
                "pytest",
                "-q",
                "--basetemp",
                str(Path(root) / "cases"),
                "tests/test_slug.py",
                "tests/test_templates.py",
                "tests/test_resources.py",
                "tests/test_configuration_constraints.py",
                "tests/test_model_setup.py",
                "-k",
                "not test_process_pool_addition_review_apply_and_selected_load",
            ],
            cwd=Path(__file__).resolve().parents[1],
        )


if __name__ == "__main__":
    sys.exit(main())
