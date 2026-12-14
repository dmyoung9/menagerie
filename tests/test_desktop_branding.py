import os
import struct
from pathlib import Path
from unittest.mock import patch

import pytest

from controlplane import cli
from controlplane.desktop import install

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(os.name != "posix", reason="Linux desktop paths")
def test_linux_app_registration_uses_the_gateway_mark(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    monkeypatch.setattr("controlplane.desktop.sys.platform", "linux")
    launcher = tmp_path / "My Applications" / "menagerie"
    launcher.parent.mkdir()
    launcher.touch()

    assert install(launcher) == {"registered": True}
    icon = tmp_path / "icons/hicolor/scalable/apps/menagerie.svg"
    assert (
        icon.read_bytes()
        == (ROOT / "frontend/src/assets/menagerie-arch.svg").read_bytes()
    )
    entry = (tmp_path / "applications/menagerie.desktop").read_text()
    assert f'Exec="{launcher}" desktop open\n' in entry
    assert "\nIcon=menagerie\n" in entry
    assert "Terminal=false\n" in entry


def test_desktop_open_reuses_native_launcher():
    with patch(
        "controlplane.launcher.run", return_value="http://127.0.0.1:8017"
    ) as run:
        assert cli.main(["desktop", "open"]) == 0
    run.assert_called_once_with("open", None, 8017)


def test_brand_assets_cover_tab_and_native_icon_sizes():
    front = ROOT / "frontend"
    assert (front / "public/favicon.svg").read_bytes() == (
        front / "src/assets/menagerie-arch-compact.svg"
    ).read_bytes()
    native = ROOT / "deploy/windows"
    ico = (native / "menagerie.ico").read_bytes()
    reserved, kind, count = struct.unpack_from("<HHH", ico)
    frames = [
        struct.unpack_from("<BBBBHHII", ico, 6 + 16 * index) for index in range(count)
    ]
    assert (reserved, kind) == (0, 1)
    assert [entry[0] or 256 for entry in frames] == [16, 24, 32, 48, 64, 128, 256]
    assert all(
        w == h and size + offset <= len(ico) for w, h, *_, size, offset in frames
    )
    assert "SetupIconFile=menagerie.ico" in (native / "menagerie.iss").read_text()
    assert (native / "menagerie.spec").read_text().count("icon=icon") == 2
