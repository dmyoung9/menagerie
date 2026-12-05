"""Observe only allocated buffers from a successful native Prism worker load."""

import re
from collections import OrderedDict

# The router prepends the worker's numeric port to its own stderr. Neither
# aliases, paths nor arbitrary log content are needed to report placement.
_WORKER = re.compile(r"^\[\s*(\d{1,5})\]\s+(?:[\d.]+ +)?I\s+(.+)$")
_LAYERS = re.compile(r"^load_tensors:\s+offloaded (\d{1,4})/(\d{1,4}) layers to GPU$")
_BUFFER = re.compile(
    r"^(load_tensors|llama_kv_cache|sched_reserve|reserve_compute_meta):"
    r"\s+(CUDA\d{1,2}|CUDA_Host|CPU(?:_Mapped)?)\s+"
    r"(model|KV|compute) buffer size\s*=\s*(\d{1,12}(?:\.\d{1,4})?) MiB$"
)
_CONTEXT = re.compile(r"^llama_context: n_ctx\s+=\s+(\d{1,9})$")
_DRAFT = "common_speculative_init_result: creating MTP draft context "
_READY = re.compile(r"^srv\s+server_run_i:\s+model loaded$")
_MAX_WORKERS = 128


def prism_worker_port(model):
    """Use the router's selected port, never a model name found in stdout."""
    status = model.get("status")
    if not isinstance(status, dict) or status.get("value") != "loaded":
        return None
    args = status.get("args")
    if not isinstance(args, list) or "--port" not in args:
        return None
    index = args.index("--port") + 1
    if index >= len(args):
        return None
    value = args[index]
    if not isinstance(value, str) or re.fullmatch(r"\d{1,5}", value) is None:
        return None
    port = int(value)
    return port if 0 < port <= 65535 else None


class PrismPlacement:
    def __init__(self):
        self.pending = OrderedDict()
        self.loaded = OrderedDict()

    def feed(self, line):
        match = _WORKER.match(line)
        if not match:
            return
        port, message = int(match[1]), match[2].strip()

        if layers := _LAYERS.fullmatch(message):
            gpu, total = int(layers[1]), int(layers[2])
            self.loaded.pop(port, None)
            self.pending.pop(port, None)
            if 0 <= gpu <= total and total:
                self.pending[port] = {
                    "gpu_layers": gpu,
                    "total_layers": total,
                    "devices": {},
                    "draft": False,
                }
                if len(self.pending) > _MAX_WORKERS:
                    self.pending.popitem(last=False)
            return

        pending = self.pending.get(port)
        if pending is None:
            return

        if _READY.fullmatch(message):
            self.pending.pop(port)
            devices = list(pending["devices"].values())
            # Fitting uses dry tensor buffers of 0 MiB. Do not publish those,
            # or infer a placement when the actual load lines were absent.
            if any(
                device.get("model", 0) > 0 or device.get("mapped_model", 0) > 0
                for device in devices
            ):
                result = {
                    "gpu_layers": pending["gpu_layers"],
                    "total_layers": pending["total_layers"],
                    "devices": devices,
                }
                if "n_ctx" in pending:
                    result["n_ctx"] = pending["n_ctx"]
                self.loaded[port] = result
                if len(self.loaded) > _MAX_WORKERS:
                    self.loaded.popitem(last=False)
            return

        if message.startswith(_DRAFT):
            pending["draft"] = True
            return
        if context := _CONTEXT.fullmatch(message):
            if not pending["draft"]:
                pending["n_ctx"] = int(context[1])
            return
        match = _BUFFER.fullmatch(message)
        if not match:
            return
        source, buffer, category, size = match.groups()
        raw = round(float(size) * 1024**2)
        if category == "model":
            key = "model"
        elif source == "reserve_compute_meta":
            key = "projector_compute"
        else:
            key = "kv" if category == "KV" else "compute"
            if pending["draft"]:
                key = "draft_" + key
        # Preserve buffer identity. CUDA_Host is pinned system RAM, not VRAM.
        if buffer == "CUDA_Host" and key.endswith("compute"):
            key = "pinned_" + key
        elif buffer == "CPU_Mapped" and key == "model":
            key = "mapped_model"
        kind = "host" if buffer.startswith("CPU") or buffer == "CUDA_Host" else "device"
        device_name = "Host" if kind == "host" else buffer
        devices = pending["devices"]
        device = devices.setdefault(device_name, {"kind": kind, "name": device_name})
        # Some buffers are reported again when allocating for warmup; the
        # latest size for a device/category is the actual allocation, not a sum.
        device[key] = raw
