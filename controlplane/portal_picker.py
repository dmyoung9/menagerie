"""Optional Linux desktop portal subprocess; uses the OS Python's PyGObject."""

import json
import os
import signal
import sys
import uuid
from urllib.parse import unquote, urlsplit


def main():
    try:
        from gi.repository import Gio, GLib

    except (ImportError, ValueError):
        return 2
    try:
        connection = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    except GLib.Error:
        return 2
    token = "menagerie_" + uuid.uuid4().hex
    sender = connection.get_unique_name().lstrip(":").replace(".", "_")
    request = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
    name = "org.freedesktop.portal.Desktop"
    request_interface = "org.freedesktop.portal.Request"
    loop = GLib.MainLoop()
    result = []

    def response(_connection, _sender, _path, _interface, _signal, parameters):
        result.append(parameters.unpack())
        loop.quit()

    def subscribe(path):
        return connection.signal_subscribe(
            name,
            request_interface,
            "Response",
            path,
            None,
            Gio.DBusSignalFlags.NONE,
            response,
        )

    subscription = subscribe(request)
    try:
        folder = os.fsencode(sys.argv[1]) + b"\0"
        (actual,) = connection.call_sync(
            name,
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.FileChooser",
            "OpenFile",
            GLib.Variant(
                "(ssa{sv})",
                (
                    "",
                    "Add from File",
                    {
                        "handle_token": GLib.Variant("s", token),
                        "current_folder": GLib.Variant("ay", list(folder)),
                    },
                ),
            ),
            GLib.VariantType.new("(o)"),
            Gio.DBusCallFlags.NONE,
            5000,
            None,
        ).unpack()
        if actual != request:
            connection.signal_unsubscribe(subscription)
            request = actual
            subscription = subscribe(request)

        def close():
            try:
                connection.call_sync(
                    name,
                    request,
                    request_interface,
                    "Close",
                    None,
                    None,
                    Gio.DBusCallFlags.NONE,
                    1000,
                    None,
                )
            except GLib.Error:
                pass
            loop.quit()
            return False

        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, close)
        loop.run()
    except GLib.Error:
        return 2
    finally:
        connection.signal_unsubscribe(subscription)
    if not result or result[0][0] == 1:
        return 1
    if result[0][0] != 0:
        return 2
    try:
        uri = urlsplit(result[0][1]["uris"][0])
        if uri.scheme != "file" or uri.netloc not in ("", "localhost") or not uri.path:
            return 3
        print(json.dumps(unquote(uri.path)))
        return 0
    except (KeyError, IndexError, TypeError, ValueError):
        return 3


if __name__ == "__main__":
    sys.exit(main())
