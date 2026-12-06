"""The desktop handler only opens a local review route, never sender URLs."""

from pathlib import Path
from unittest.mock import patch

import pytest

from controlplane.share_handler import destination, install, open_link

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
