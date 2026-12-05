from controlplane.memory_placement import PrismPlacement, prism_worker_port


def test_prism_placement_excludes_fit_probes_and_keeps_workers_separate():
    tracker = PrismPlacement()

    def feed(port, *lines):
        for line in lines:
            tracker.feed(f"[{port:5}] 0.01.020.000 I {line}")

    feed(
        8050,
        "load_tensors: offloaded 66/66 layers to GPU",
        "load_tensors:  CUDA0 model buffer size = 0.00 MiB",
        "llama_kv_cache: CUDA0 KV buffer size = 0.00 MiB",
    )
    feed(
        8051,
        "load_tensors: offloaded 65/66 layers to GPU",
        "load_tensors: CUDA0 model buffer size = 6441.58 MiB",
    )
    feed(
        8050,
        "load_tensors: offloaded 48/66 layers to GPU",
        "load_tensors: CPU_Mapped model buffer size = 2072.64 MiB",
        "load_tensors: CUDA0 model buffer size = 5219.51 MiB",
        "llama_context: n_ctx = 232192",
        "llama_kv_cache: CPU KV buffer size = 1020.38 MiB",
        "llama_kv_cache: CUDA0 KV buffer size = 3061.12 MiB",
        "sched_reserve: CUDA0 compute buffer size = 1650.11 MiB",
        "sched_reserve: CUDA_Host compute buffer size = 1259.36 MiB",
        "common_speculative_init_result: creating MTP draft context against synthetic model",
        "llama_context: n_ctx = 233000",
        "llama_kv_cache: CUDA0 KV buffer size = 907.00 MiB",
        "sched_reserve: CUDA0 compute buffer size = 1179.06 MiB",
        "sched_reserve: CUDA_Host compute buffer size = 987.07 MiB",
        "reserve_compute_meta: CUDA0 compute buffer size = 248.10 MiB",
        "reserve_compute_meta: CPU compute buffer size = 24.93 MiB",
        "sched_reserve: CUDA0 compute buffer size = 1179.06 MiB",
    )
    assert not tracker.loaded
    feed(8050, "srv  server_run_i: model loaded")
    assert len(tracker.loaded) == 1
    placement = tracker.loaded[8050]
    assert (placement["gpu_layers"], placement["total_layers"]) == (48, 66)
    assert placement["n_ctx"] == 232192
    host, gpu = placement["devices"]
    assert host == {
        "kind": "host",
        "name": "Host",
        "kv": round(1020.38 * 1024**2),
        "mapped_model": round(2072.64 * 1024**2),
        "pinned_compute": round(1259.36 * 1024**2),
        "pinned_draft_compute": round(987.07 * 1024**2),
        "projector_compute": round(24.93 * 1024**2),
    }
    assert gpu == {
        "kind": "device",
        "name": "CUDA0",
        "model": round(5219.51 * 1024**2),
        "kv": round(3061.12 * 1024**2),
        "compute": round(1650.11 * 1024**2),
        "draft_kv": 907 * 1024**2,
        "draft_compute": round(1179.06 * 1024**2),
        "projector_compute": round(248.10 * 1024**2),
    }
    feed(8051, "srv  server_run_i: model loaded")
    assert tracker.loaded[8051]["gpu_layers"] == 65
    feed(8050, "load_tensors: offloaded 1/66 layers to GPU")
    assert 8050 not in tracker.loaded
    feed(8050, "load_tensors: CUDA0 model buffer size = 0.00 MiB")
    feed(8050, "srv server_run_i: model loaded")
    assert 8050 not in tracker.loaded


def test_worker_attribution_needs_loaded_child_and_valid_port():
    assert (
        prism_worker_port({"status": {"value": "loaded", "args": ["--port", "8050"]}})
        == 8050
    )
    for invalid in (["--port", "0"], ["--port", "99999"], ["--port", 8017], ["--port"]):
        assert (
            prism_worker_port({"status": {"value": "loaded", "args": invalid}}) is None
        )
    assert (
        prism_worker_port({"status": {"value": "sleeping", "args": ["--port", "8050"]}})
        is None
    )
