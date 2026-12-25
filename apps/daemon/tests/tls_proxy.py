"""Disposable TLS termination fixture. No LAN binding or external services."""

import http.client
import http.server
import json
import ssl
import subprocess
import sys
import tempfile
import threading
from pathlib import Path


def check(upstream_port: int, owner_token: str) -> None:
    class Proxy(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def relay(self):
            upstream = http.client.HTTPConnection("127.0.0.1", upstream_port, timeout=3)
            try:
                headers = {"Host": "fixture.example", "X-Forwarded-Proto": "https"}
                for name in ("Authorization", "Origin", "X-Menagerie-Token"):
                    if name in self.headers:
                        headers[name] = self.headers[name]
                upstream.request(self.command, self.path, headers=headers)
                reply = upstream.getresponse()
                data = reply.read()
                self.send_response(reply.status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            finally:
                upstream.close()

        do_GET = relay
        do_POST = relay

    with tempfile.TemporaryDirectory(prefix="menagerie-tls-fixture-") as directory:
        root = Path(directory)
        config = root / "openssl.cnf"
        config.write_text(
            "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n"
            "[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n",
            encoding="utf-8",
        )
        cert, key = (root / "cert.pem"), (root / "key.pem")
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-nodes",
                "-newkey",
                "rsa:2048",
                "-days",
                "1",
                "-config",
                str(config),
                "-out",
                str(cert),
                "-keyout",
                str(key),
            ],
            check=True,
            capture_output=True,
            timeout=10,
        )
        server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_context.load_cert_chain(cert, key)
        client_context = ssl.create_default_context(cafile=str(cert))
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Proxy) as proxy:
            proxy.socket = server_context.wrap_socket(proxy.socket, server_side=True)
            worker = threading.Thread(target=proxy.serve_forever, daemon=True)
            worker.start()

            def request(method, path, expected, headers):
                client = http.client.HTTPSConnection(
                    "127.0.0.1", proxy.server_port, context=client_context, timeout=5
                )
                try:
                    client.request(method, path, headers=headers)
                    response = client.getresponse()
                    assert response.status == expected, (path, response.status)
                    return json.loads(response.read())
                finally:
                    client.close()

            try:
                bearer = {
                    "Authorization": "Bearer fixture-viewer",
                    "Origin": "https://fixture.example",
                }
                node = request("GET", "/api/v1/node", 200, bearer)
                request(
                    "GET", f"/api/v1/settings?node_id={node['node_id']}", 200, bearer
                )
                request("GET", "/api/v1/node", 401, {"X-Menagerie-Token": owner_token})
                request(
                    "GET",
                    "/api/v1/node",
                    401,
                    {**bearer, "X-Menagerie-Token": owner_token},
                )
                request(
                    "GET",
                    "/api/v1/node",
                    403,
                    {**bearer, "Origin": "http://fixture.example"},
                )
                request("GET", "/api/status", 404, bearer)
                request("POST", "/api/daemon/shutdown", 404, bearer)
                request("GET", "/raw-registry", 404, bearer)
                request("GET", "/v1/models", 404, bearer)
            finally:
                proxy.shutdown()
                worker.join(timeout=3)


if __name__ == "__main__":
    check(int(sys.argv[1]), sys.stdin.readline().strip())
