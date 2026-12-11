"""Entry point for the installer-owned native update helper."""

from controlplane.windows_update_helper import main

if __name__ == "__main__":
    raise SystemExit(main())
