#include "llama.h"
#include "ggml-backend.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <dlfcn.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

struct capture {
    bool enabled = false;
    int observed = 0;
    int rejected = 0;
    int expert_count = 0;
    int sample_step = -1;
    std::map<int,std::map<int,std::vector<int>>> step_layers;
    std::map<int, std::map<int, int>> layers;
};

using graph_observer = void (*)(int,const int32_t *,size_t,void *);
using graph_control = void (*)(graph_observer,void *);
graph_control configure_graph = nullptr;

void accept_graph(int layer,const int32_t * ids,size_t n,void * ptr) {
    auto & c = *static_cast<struct capture *>(ptr);
    std::set<int> seen;
    for(size_t i=0;i<n;++i) {
        if(ids[i]<0 || ids[i]>=c.expert_count || !seen.insert(ids[i]).second) {
            ++c.rejected;
            return;
        }
    }
    for(const int id : seen) ++c.layers[layer][id];
    c.step_layers[c.sample_step][layer]=std::vector<int>(ids, ids+n);
    ++c.observed;
}

bool expert_eval(ggml_tensor * t, bool ask, void * ptr) {
    auto & capture = *static_cast<struct capture *>(ptr);
    if (!capture.enabled) return !ask;
    const std::string_view name(ggml_get_name(t));
    const std::string_view prefix = "ffn_moe_topk-";
    if (!name.starts_with(prefix) || t->type != GGML_TYPE_I32 ||
        t->ne[0] < 1 || t->ne[0] > 32 || t->ne[1] != 1 ||
        t->ne[2] != 1 || t->ne[3] != 1 || t->nb[0] != sizeof(int32_t)) {
        return !ask;
    }
    int layer = -1;
    const auto parsed = std::from_chars(name.data() + prefix.size(), name.data() + name.size(), layer);
    if (parsed.ec != std::errc{} || parsed.ptr != name.data() + name.size() || layer < 0 || layer >= 256) {
        return !ask;
    }
    if (ask) return true;

    std::array<int32_t,32> ids{};
    const auto n = size_t(t->ne[0]);
    ggml_backend_tensor_get(t, ids.data(), 0, n * sizeof(int32_t));
    std::set<int> seen;
    for (size_t i = 0; i < n; ++i) {
        if (ids[i] < 0 || ids[i] >= capture.expert_count || !seen.insert(ids[i]).second) {
            ++capture.rejected;
            return true;
        }
    }
    for (const int id : seen) ++capture.layers[layer][id];
    ++capture.observed;
    return true;
}

std::string meta(const llama_model * model, const char * key) {
    std::array<char, 256> buf{};
    int len=llama_model_meta_val_str(model, key, buf.data(), buf.size());
    return len>0 && size_t(len)<buf.size() ? std::string(buf.data(),size_t(len)) : std::string();
}

struct run_result {
    std::vector<llama_token> sequence;
    double ms;
};

run_result run(llama_context * ctx, struct capture & capture, const std::vector<llama_token> & prompt, int sample_every, const std::vector<llama_token> * fixed=nullptr) {
    llama_memory_clear(llama_get_memory(ctx), true);
    capture.enabled=false;
    std::vector<llama_token> input=prompt;
    if(llama_decode(ctx,llama_batch_get_one(input.data(),input.size()))!=0) std::abort();
    auto * sampler=llama_sampler_init_greedy();
    run_result out {};
    constexpr int steps=96;
    const auto start=std::chrono::steady_clock::now();
    for(int step=0; step<steps; ++step) {
        auto predicted = llama_sampler_sample(sampler,ctx,-1);
        out.sequence.push_back(predicted);
        auto token = fixed ? (*fixed)[step] : predicted;
        capture.enabled=sample_every>0 && step%sample_every==0;
        if(capture.enabled) ++capture.sample_step;
        if(configure_graph) configure_graph(capture.enabled ? accept_graph : nullptr,&capture);
        if(llama_decode(ctx,llama_batch_get_one(&token,1))!=0) std::abort();
    }
    capture.enabled=false;
    if(configure_graph) configure_graph(nullptr,nullptr);
    llama_synchronize(ctx);
    out.ms=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-start).count();
    llama_sampler_free(sampler);
    return out;
}

int main(int argc, char ** argv) {
    if(argc!=4) return 2;
    llama_log_set([](enum ggml_log_level level,const char * text,void*) {
         if(level>=GGML_LOG_LEVEL_ERROR) std::fputs(text,stderr);
    },nullptr);
    ggml_backend_load_all_from_path(argv[1]);
    llama_backend_init();
    const bool stock=std::string_view(argv[3])=="gpu-stock";
    const bool gpu=stock || std::string_view(argv[3])=="gpu";
    auto model_params=llama_model_default_params();
    model_params.n_gpu_layers=gpu ? 999 : 0;
    auto * model=llama_model_load_from_file(argv[2],model_params);
    if(!model) return 3;
    const auto arch=meta(model,"general.architecture");
    const auto experts=meta(model,(arch+".expert_count").c_str());
    const auto top=meta(model,(arch+".expert_used_count").c_str());
    struct capture capture;
    if(experts.empty() || top.empty()) return 4;
    capture.expert_count=std::stoi(experts);
    if(capture.expert_count<2 || capture.expert_count>4096) return 4;
    auto options=llama_context_default_params();
    options.n_ctx=512;
    options.n_batch=128;
    options.n_ubatch=128;
    options.n_threads=4;
    options.n_threads_batch=4;
    configure_graph=reinterpret_cast<graph_control>(dlsym(RTLD_DEFAULT,"m43_observe_moe_graph"));
    if (configure_graph) configure_graph(nullptr,nullptr);
    options.cb_eval=(configure_graph || stock) ? nullptr : expert_eval;
    options.cb_eval_user_data=&capture;
    auto * ctx=llama_init_from_model(model,options);
    if(!ctx) return 5;
    auto * vocab=llama_model_get_vocab(model);
    const std::string prompt="Write ten steps for organizing a fictional neighborhood book swap.";
    std::vector<llama_token> tokens(128);
    const auto n = llama_tokenize(vocab,prompt.data(),prompt.size(),tokens.data(),tokens.size(),true,false);
    if(n<1) return 6;
    tokens.resize(n);
    auto seed=run(ctx,capture,tokens,0);
    uint64_t output_hash=14695981039346656037ull;
    for (const auto token : seed.sequence) {
        output_hash ^= uint32_t(token);
        output_hash *= 1099511628211ull;
    }
    auto a=run(ctx,capture,tokens,0,&seed.sequence);
    if (stock) {
        auto second=run(ctx,capture,tokens,0,&seed.sequence);
        std::printf("{\"fingerprint\":\"%016llx\",\"ms\":[%.2f,%.2f]}\n",(unsigned long long)output_hash,a.ms,second.ms);
        llama_free(ctx); llama_model_free(model); llama_backend_free();
        return 0;
    }
    auto b=run(ctx,capture,tokens,8,&seed.sequence);
    auto c=run(ctx,capture,tokens,8,&seed.sequence);
    auto d=run(ctx,capture,tokens,0,&seed.sequence);
    int mismatch_ab=0, mismatch_cd=0, mismatch_ad=0;
    for (size_t i=0;i<a.sequence.size();++i) {
        mismatch_ab += a.sequence[i]!=b.sequence[i];
        mismatch_cd += c.sequence[i]!=d.sequence[i];
        mismatch_ad += a.sequence[i]!=d.sequence[i];
    }
    if(capture.layers.empty() || capture.rejected || !capture.observed) {
        std::fprintf(stderr,"capture failure: observed=%d rejected=%d layers=%zu\\n",capture.observed,capture.rejected,capture.layers.size());
        return 8;
    }
    std::printf("{\"architecture\":\"%s\",\"experts\":%d,\"top_k\":%d,\"sample_every\":8,\"mode\":\"%s\",\"argmax_mismatches\":[%d,%d,%d],\"timing_ms\":{\"baseline\":[%.2f,%.2f],\"sampled\":[%.2f,%.2f]},\"samples\":%d,\"layers\":[",
                arch.c_str(),capture.expert_count,std::stoi(top),gpu?"gpu":"cpu",mismatch_ab,mismatch_cd,mismatch_ad,a.ms,d.ms,b.ms,c.ms,capture.observed);
    const char * sep="";
    for(const auto & [layer, experts] : capture.layers) {
        std::printf("%s{\"layer\":%d,\"counts\":[",sep,layer);
        sep=",";
        const char * csep="";
        for(const auto & [id,n] : experts) {
            std::printf("%s[%d,%d]",csep,id,n);
            csep=",";
        }
        std::printf("]}");
    }
    std::printf("],\"fingerprint\":\"%016llx\",\"steps\":[",(unsigned long long)output_hash);
    sep="";
    for(const auto & [step,layers] : capture.step_layers) {
        std::printf("%s{\"step\":%d,\"layers\":[",sep,step);
        sep=",";
        const char * lsep="";
        for(const auto & [layer,ids] : layers) {
            std::printf("%s[%d,[",lsep,layer);
            lsep=",";
            const char * isep="";
            for(int id : ids) { std::printf("%s%d",isep,id); isep=","; }
            std::printf("]]");
        }
        std::printf("]}");
    }
    std::puts("]}");
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
}
