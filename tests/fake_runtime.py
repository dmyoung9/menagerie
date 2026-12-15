#!/usr/bin/env python3
"""Subprocess fixture for lifecycle/streaming tests; never loads weights or CUDA."""

import argparse
import configparser
import json
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

if "--fixture-child" in sys.argv:
    time.sleep(90)
    raise SystemExit()
if "--version" in sys.argv:
    print("fixture-runtime 1.0")
    raise SystemExit()
parser = argparse.ArgumentParser()
parser.add_argument("--model")
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--alias")
parser.add_argument("--no-ui", action="store_true")
parser.add_argument("--metrics", action="store_true")
parser.add_argument("--fail", action="store_true")
parser.add_argument("--spawn-child", action="store_true")
parser.add_argument("--gpu-layers", type=int, default=0)
parser.add_argument("--models-preset")
parser.add_argument("--models-max", type=int, default=4)
parser.add_argument("--models-memory-margin", type=int, default=0)
parser.add_argument("--models-autoload", action="store_true")
parser.add_argument("--sleep-idle-seconds", type=int, default=-1)
parser.add_argument("--fit", choices=["on", "off"], default="on")
args = parser.parse_args()
presets = configparser.ConfigParser(interpolation=None)
if args.models_preset:
    presets.read_string(Path(args.models_preset).read_text().partition("\n\n")[2])
models = (
    [s for s in presets.sections() if s != "*"] if args.models_preset else [args.alias]
)
loaded = set()
video_seen = set()
if args.fail:
    print("Fixture engine error: CUDA out of memory", file=sys.stderr, flush=True)
    raise SystemExit(42)
if args.spawn_child:
    command = [sys.executable]
    if not getattr(sys, "frozen", False):
        command.append(__file__)
    child = subprocess.Popen(command + ["--fixture-child"])
    Path(args.model).with_suffix(".child.pid").write_text(str(child.pid))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, data, status=200):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/health":
            self.send({"status": "ok"})
        elif self.path == "/v1/models":
            self.send({"data": [{"id": name} for name in models]})
        elif self.path == "/models":
            self.send(
                {
                    "data": [
                        {
                            "id": name,
                            "status": {
                                "value": "loaded" if name in loaded else "unloaded"
                            },
                            **(
                                {
                                    "architecture": {
                                        "input_modalities": ["text", "image", "video"]
                                    }
                                }
                                if name in video_seen
                                else {}
                            ),
                            "memory": {
                                "status": "measured",
                                "min": {
                                    "n_ctx": 4096,
                                    "devices": [
                                        {
                                            "kind": "device",
                                            "name": "fixture",
                                            "model": 1024,
                                            "context": 512,
                                            "compute": 256,
                                        }
                                    ],
                                },
                            },
                        }
                        for name in models
                    ]
                }
            )
        else:
            self.send({"error": "missing"}, 404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        parts = [
            part
            for message in body.get("messages", [])
            if isinstance(message.get("content"), list)
            for part in message["content"]
            if isinstance(part, dict) and part.get("type") == "input_video"
        ]
        if parts:
            if parts != [
                {"type": "input_video", "input_video": {"data": "AAECAwQFBgc="}}
            ]:
                return self.send({"error": "fixture video bytes changed"}, 400)
            video_seen.add(body.get("model"))
        if args.models_preset:
            if body.get("model") not in models:
                return self.send({"error": "unknown model"}, 404)
            if self.path == "/models/unload":
                loaded.discard(body["model"])
                return self.send({"success": True})
            loaded.add(body["model"])
        if self.path == "/models/load":
            return self.send({"success": True})
        if not body.get("stream"):
            return self.send(
                {
                    "choices": [{"message": {"content": "fixture response"}}],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 2},
                    "timings": {"prompt_per_second": 100, "predicted_per_second": 40},
                }
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for _ in range(3):
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"word"}}]}\n\n')
            self.wfile.flush()
            time.sleep(0.03)
        self.wfile.write(
            b'data:{"usage":null,"choices":[{"delta":{},"finish_reason":"stop"}],'
            b'"timings":{"predicted_n":3,"prompt_n":2,"cache_n":10,'
            b'"prompt_per_second":200,"predicted_per_second":50}}\n\n'
            b"data: [DONE]\n\n"
        )


ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()
