"""Deterministic synthetic LFM MoE weights for sampler qualification, not inference use."""

from pathlib import Path

EXPERTS = 32
TOP = 4
LAYERS = range(2, 24)


def expected_ids(layer):
    # Non-adjacent, wrap at some layers and differ by layer to catch stale rows.
    return {(layer * 3 + n * 7) % EXPERTS for n in range(TOP)}


def write_fixture(path: Path):
    import gguf
    import numpy as np

    rng = np.random.default_rng(409)
    width, ff, exp_ff = 64, 96, 32
    writer = gguf.GGUFWriter(path, "lfm2moe")
    writer.add_name("Synthetic expert sampler test fixture")
    writer.add_context_length(512)
    writer.add_embedding_length(width)
    writer.add_block_count(24)
    kv_heads = [0 if layer % 3 != 2 else 1 for layer in range(24)]
    writer.add_head_count(1)
    writer.add_head_count_kv(kv_heads)
    writer.add_rope_dimension_count(width)
    writer.add_feed_forward_length(ff)
    writer.add_layer_norm_rms_eps(1e-5)
    writer.add_shortconv_l_cache(3)
    writer.add_leading_dense_block_count(2)
    writer.add_expert_count(EXPERTS)
    writer.add_expert_used_count(TOP)
    writer.add_expert_feed_forward_length(exp_ff)
    writer.add_expert_gating_func(gguf.ExpertGatingFuncType.SIGMOID)
    # A byte-only BPE vocabulary with no learned merges.
    literal = list(range(33, 127)) + list(range(161, 173)) + list(range(174, 256))
    mapped = {b: chr(b) for b in literal}
    mapped.update(
        {
            b: chr(256 + i)
            for i, b in enumerate(b for b in range(256) if b not in mapped)
        }
    )
    tokens = [mapped[i] for i in range(256)] + ["<|fixture_bos|>", "<|fixture_eos|>"]
    writer.add_tokenizer_model("gpt2")
    writer.add_tokenizer_pre("gpt-2")
    writer.add_token_list(tokens)
    writer.add_token_types([1] * 256 + [3, 3])
    writer.add_token_merges(["a b"])
    writer.add_bos_token_id(256)
    writer.add_eos_token_id(257)

    def tensor(name, *dims, normalization=False):
        if normalization:
            values = np.ones(dims, dtype=np.float32)
        else:
            values = (rng.standard_normal(dims) * 0.04).astype(np.float32)
        writer.add_tensor(name, values)

    tensor("token_embd.weight", len(tokens), width)
    tensor("token_embd_norm.weight", width, normalization=True)
    for layer in range(24):
        prefix = f"blk.{layer}."
        for norm in ("attn_norm", "ffn_norm"):
            tensor(prefix + norm + ".weight", width, normalization=True)
        if kv_heads[layer]:
            for norm in ("attn_q_norm", "attn_k_norm"):
                tensor(prefix + norm + ".weight", width, normalization=True)
            for projection in ("q", "k", "v", "output"):
                tensor(prefix + f"attn_{projection}.weight", width, width)
        else:
            tensor(prefix + "shortconv.conv.weight", width, 3)
            tensor(prefix + "shortconv.in_proj.weight", 3 * width, width)
            tensor(prefix + "shortconv.out_proj.weight", width, width)
        if layer not in LAYERS:
            tensor(prefix + "ffn_gate.weight", ff, width)
            tensor(prefix + "ffn_up.weight", ff, width)
            tensor(prefix + "ffn_down.weight", width, ff)
            continue
        # Sigmoid router probabilities lie in [0, 1], so these biases make
        # the actual selected IDs known independently of the sampler.
        bias = np.zeros(EXPERTS, dtype=np.float32)
        for expert in expected_ids(layer):
            bias[expert] = 8.0
        writer.add_tensor(prefix + "exp_probs_b.bias", bias)
        tensor(prefix + "ffn_gate_inp.weight", EXPERTS, width)
        tensor(prefix + "ffn_gate_exps.weight", EXPERTS, exp_ff, width)
        tensor(prefix + "ffn_up_exps.weight", EXPERTS, exp_ff, width)
        tensor(prefix + "ffn_down_exps.weight", EXPERTS, width, exp_ff)
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
