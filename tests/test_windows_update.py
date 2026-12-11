from pathlib import Path

import pytest

from controlplane.app_update_install import UpdateError
from controlplane.store import Store
from controlplane.windows_update import replace_application, validate_state


@pytest.fixture
def installation(tmp_path):
    app, state = tmp_path / "app", tmp_path / "state"
    app.mkdir()
    (app / "Menagerie.exe").write_bytes(b"previous")
    Store(state)
    return app, state


def test_installer_does_not_move_model_files(installation):
    app, state = installation
    model = app / "fixture.gguf"
    model.write_bytes(b"fixture")
    Store(state).put("artifact", {"id": "fixture", "local_path": str(model)})
    with pytest.raises(UpdateError, match="Move model weights"):
        validate_state(app, state)
    assert model.read_bytes() == b"fixture"


@pytest.mark.parametrize("outcome", ["success", "setup", "health", "cannot_stop"])
def test_windows_platform_application_transaction(installation, outcome):
    app, state = installation
    original = validate_state(app, state)
    previous = Path(app.with_name(app.name + ".menagerie-previous"))
    calls = []

    def install():
        calls.append("install")
        assert (previous / "Menagerie.exe").is_file()
        app.mkdir()
        (app / "Menagerie.exe").write_bytes(b"candidate")
        if outcome == "setup":
            raise UpdateError("Setup failed")

    def health():
        calls.append("health")
        if outcome in {"health", "cannot_stop"}:
            raise UpdateError("Unhealthy candidate")

    def stop():
        calls.append("stop")
        return outcome != "cannot_stop"

    if outcome == "cannot_stop":
        with pytest.raises(UpdateError, match="old application was retained"):
            replace_application(app, install, health, stop)
    else:
        assert replace_application(app, install, health, stop) == (outcome == "success")
    assert (
        calls
        == {
            "success": ["install", "health"],
            "setup": ["install", "stop"],
            "health": ["install", "health", "stop"],
            "cannot_stop": ["install", "health", "stop"],
        }[outcome]
    )
    assert validate_state(app, state) == original
    if outcome in {"success", "cannot_stop"}:
        assert (previous / "Menagerie.exe").read_bytes() == b"previous"
    else:
        assert (app / "Menagerie.exe").read_bytes() == b"previous"
