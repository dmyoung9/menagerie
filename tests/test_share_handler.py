"""The desktop handler only opens a local review route, never sender URLs."""

from pathlib import Path
from unittest.mock import patch

import pytest

from controlplane.share_handler import destination, install, link_status, open_link

MODEL = "menagerie://open/models/repo/example/Sparrow?view=about"


def test_same_share_opens_on_recipient_selected_dashboard():
    for origin in ("http://127.0.0.1:18107", "https://dashboard.example.test"):
        with patch(
            "controlplane.share_handler.webbrowser.open", return_value=True
        ) as browser:
            assert open_link(MODEL, origin) == {"opened": True}
            browser.assert_called_once_with(
                origin + "/#/models/repo/example/Sparrow?view=about", new=2
            )


def test_handler_reports_default_browser_failure():
    with patch("controlplane.share_handler.webbrowser.open", return_value=False):
        with pytest.raises(RuntimeError, match="Couldn't open your default browser"):
            open_link(MODEL, "http://127.0.0.1:18107")


@pytest.mark.parametrize(
    "uri",
    [
        "https://other.example.test",
        "menagerie://other.example.test/" + MODEL,
        "menagerie://sender@open/models/repo/example/Sparrow?view=about",
        MODEL + "&returnTo=https://example.test",
        MODEL + "#fragment",
        "menagerie://open/models/repo/../Sparrow?view=about",
        "menagerie://open/share?deployment=" + "a" * 6001,
        "menagerie://open/settings",
    ],
)
def test_handler_rejects_routes_outside_share_review(uri):
    with pytest.raises(ValueError):
        destination(uri, "http://127.0.0.1:18107")


def test_address_is_recipient_origin_only():
    with pytest.raises(ValueError):
        destination(MODEL, "http://account@dashboard.example.test")
    with pytest.raises(ValueError):
        destination(MODEL, "https://dashboard.example.test/unexpected")


def test_opt_in_registers_argument_vector_without_shell(monkeypatch, tmp_path):
    monkeypatch.setattr("controlplane.share_handler.shutil.which", lambda _: None)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    monkeypatch.setattr("controlplane.share_handler.sys.platform", "linux")
    launcher = tmp_path / "My Apps" / "menagerie"
    launcher.parent.mkdir()
    launcher.touch()
    with patch("controlplane.share_handler.subprocess.run") as run:
        run.side_effect = [
            type("Query", (), {"stdout": ""})(),
            None,
            type("Query", (), {"stdout": "menagerie-share.desktop\n"})(),
        ]
        assert install("http://127.0.0.1:18107/", launcher)["registered"]
        calls = [c.args[0] for c in run.call_args_list]
        assert calls[1] == [
            "xdg-mime",
            "default",
            "menagerie-share.desktop",
            "x-scheme-handler/menagerie",
        ]
    entry = Path(tmp_path, "applications", "menagerie-share.desktop").read_text()
    assert (
        f'Exec="{launcher}" open-link --dashboard "http://127.0.0.1:18107" -- %u'
        in entry
    )


def test_desktop_default_uses_local_launcher_and_keeps_existing(monkeypatch, tmp_path):
    monkeypatch.setattr("controlplane.share_handler.shutil.which", lambda _: None)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    monkeypatch.setattr("controlplane.share_handler.sys.platform", "linux")
    launcher = tmp_path / "menagerie"
    launcher.touch()
    with patch("controlplane.share_handler.subprocess.run") as run:
        run.return_value.stdout = "another.desktop\n"
        assert install(None, launcher, keep_existing=True) == {
            "registered": False,
            "existing": True,
        }
        assert run.call_count == 1
        assert not (tmp_path / "applications").exists()
        run.side_effect = [
            type("Query", (), {"stdout": ""})(),
            None,
            type("Query", (), {"stdout": "menagerie-share.desktop\n"})(),
        ]
        assert install(None, launcher, keep_existing=True)["registered"]
    entry = (tmp_path / "applications/menagerie-share.desktop").read_text()
    assert f'Exec="{launcher}" open-link -- %u' in entry


def test_repair_missing_launcher_retains_dashboard_and_refreshes_cache(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    monkeypatch.setattr("controlplane.share_handler.sys.platform", "linux")
    monkeypatch.setattr(
        "controlplane.share_handler.shutil.which", lambda _: "update-desktop-database"
    )
    old, new = tmp_path / "old", tmp_path / "new"
    for launcher in (old, new):
        launcher.touch(mode=0o755)
    with patch("controlplane.share_handler.subprocess.run") as run:
        run.return_value.stdout = "menagerie-share.desktop\n"
        run.return_value.returncode = 0
        install("https://dashboard.example", old)
        assert install(None, new, keep_existing=True)["existing"]
        assert not link_status(new)["this_install"]
        old.unlink()
        assert not link_status(new)["registered"]
        assert install(None, new, keep_existing=True)["cache_refreshed"]
        run.assert_called_with(
            ["update-desktop-database", str(tmp_path / "applications")], check=False
        )
        status = link_status(new)
        assert status["registered"] and status["this_install"]
        assert status["dashboard"] == "https://dashboard.example"
        install(None, new)
        assert link_status(new)["dashboard"] is None


def test_cli_local_link_starts_verified_local_instance(monkeypatch):
    from controlplane import cli

    monkeypatch.setattr("sys.argv", ["menagerie", "open-link", "--", MODEL])
    with patch("controlplane.launcher.open_shared_link") as launch:
        assert cli.main() == 0
    launch.assert_called_once_with(MODEL, state=None, port=8017)


def test_cli_configured_dashboard_never_starts_local_instance(monkeypatch):
    from controlplane import cli

    origin = "http://127.0.0.1:18107"
    monkeypatch.setattr(
        "sys.argv", ["menagerie", "open-link", "--dashboard", origin, "--", MODEL]
    )
    with (
        patch("controlplane.share_handler.open_link", return_value={}) as open_link,
        patch("controlplane.launcher.open_shared_link") as launch,
    ):
        assert cli.main() == 0
    open_link.assert_called_once_with(MODEL, origin)
    launch.assert_not_called()
