#include "ggml.h"
#include "ggml-backend.h"
#include <cuda_runtime_api.h>
#include <array>
#include <algorithm>
#include <charconv>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <chrono>
#include <ctime>
#include <fcntl.h>
#include <unistd.h>
#include <dlfcn.h>
#include <string_view>

struct ggml_backend_cuda_context;
struct ggml_cuda_topk_moe_args;
using capture_cb=void(*)(int,const int32_t*,size_t,void*);
namespace {
constexpr size_t max_layers=128, max_top=32;
thread_local int32_t * memory=nullptr;
thread_local int32_t * device_stage=nullptr;
thread_local cudaStream_t routing_stream=nullptr;
thread_local bool has_stream=false;
thread_local std::array<size_t,max_layers> widths {};
thread_local capture_cb callback=nullptr;
thread_local void * arg=nullptr;
thread_local bool inside=false;
thread_local cudaStream_t stream_seen=nullptr;
thread_local bool saw_kernel=false;
thread_local int copy_failures=0;
thread_local bool native_single=false;
thread_local int native_single_steps=0;
thread_local int completed_samples=0;
thread_local std::array<std::array<int,8>,max_layers> pending_ids{};
thread_local std::array<bool,max_layers> pending_layers{};
thread_local std::array<std::array<unsigned short,256>,max_layers> counts{};
thread_local std::array<int,max_layers> layer_rows{};
thread_local std::chrono::steady_clock::time_point last_emit {};
const char * trace_path=nullptr;
std::string arm_path;

template<class T> T library(const char * path,const char * symbol) {
    void * h=dlopen(path,RTLD_LAZY|RTLD_NOLOAD);
    if (!h) std::abort();
    void * p=dlsym(h,symbol);
    if (!p) std::abort();
    return reinterpret_cast<T>(p);
}
template<class T> T next(const char * symbol) {
    auto p=dlsym(RTLD_NEXT,symbol);
    if(!p) std::abort();
    return reinterpret_cast<T>(p);
}
int layer_id(const ggml_tensor * t) {
    std::string_view name(ggml_get_name(t));
    for(std::string_view prefix : {"ffn_moe_topk-", "ffn_moe_argsort-"}) {
        if(!name.starts_with(prefix)) continue;
        const auto end=name.data()+name.size();
        int layer=-1;
        const auto r=std::from_chars(name.data()+prefix.size(),end,layer);
        if(r.ec==std::errc{} && r.ptr==end && layer>=0 && size_t(layer)<max_layers) return layer;
    }
    return -1;
}
bool decode_graph(ggml_cgraph * graph) {
    for(int i=0;i<ggml_graph_n_nodes(graph);++i) {
        const auto * t=ggml_graph_node(graph,i);
        if(t->ne[1]==1 && layer_id(t)>=0 && t->type==GGML_TYPE_I32) return true;
    }
    return false;
}
void accumulate(int layer,const int32_t * ids,size_t width,void*) {
    if(layer<0 || size_t(layer)>=max_layers || width!=8) return;
    std::array<bool,256> seen{};
    for(size_t i=0;i<width;++i) {
        const int id=ids[i];
        if(id<0 || id>=256 || seen[id]) return;
        seen[id]=true;
    }
    if(pending_layers[layer]) return;
    for(size_t i=0;i<width;++i) pending_ids[layer][i]=ids[i];
    pending_layers[layer]=true;
}
void flush_trace() {
    auto now=std::chrono::steady_clock::now();
    if(!trace_path || completed_samples<1) return;
    if(completed_samples<24 && now-last_emit<std::chrono::milliseconds(350)) return;
    int verified=0;
    for(size_t l=0;l<max_layers;++l) if(layer_rows[l]==completed_samples) ++verified;
    // This diagnostic is deliberately restricted to the measured Qwen architecture.
    if(verified!=40) {
        if(completed_samples>=24) { counts={}; layer_rows={}; completed_samples=0; }
        return;
    }
    const bool stderr_mode=std::getenv("M43_EXPERT_TO_STDERR")!=nullptr;
    FILE * stream=stderr;
    if(!stderr_mode) {
        const int fd=open(trace_path,O_WRONLY|O_APPEND|O_CLOEXEC|O_NOFOLLOW);
        if(fd<0) return;
        stream=fdopen(fd,"w");
        if(!stream) {close(fd);return;}
    } else {
        flockfile(stream);
        std::fputs("MENAGERIE_EXPERT_V1 ",stream);
    }
    std::fprintf(stream,"{\"captured_at\":%lld,\"sampled_steps\":%d,\"experts_per_layer\":256,\"top_k\":8,\"layers\":[",
        static_cast<long long>(std::time(nullptr)),completed_samples);
    const char * lsep="";
    for(size_t l=0;l<max_layers;++l) {
        if(layer_rows[l]!=completed_samples) continue;
        std::fprintf(stream,"%s{\"layer\":%zu,\"counts\":[",lsep,l);
        const char * sep="";
        for(size_t e=0;e<256;++e) {
            if(!counts[l][e]) continue;
            std::fprintf(stream,"%s[%zu,%hu]",sep,e,counts[l][e]);
            sep=",";
        }
        std::fputs("]}",stream); lsep=",";
    }
    std::fputs("]}\n",stream);
    if(stderr_mode) { std::fflush(stream); funlockfile(stream); }
    else std::fclose(stream);
    last_emit=now;
    counts={}; layer_rows={}; completed_samples=0;
}

}
extern "C" void m43_observe_moe_graph(capture_cb fn,void * userdata) {
    callback=fn; arg=userdata;
    if(!memory) {
        // Allocate outside any graph capture; destination addresses stay fixed for replays.
        if(cudaMallocHost(reinterpret_cast<void**>(&memory), max_layers*max_top*sizeof(int32_t))!=cudaSuccess) std::abort();
        std::memset(memory,0xff,max_layers*max_top*sizeof(int32_t));
        if(cudaMalloc(reinterpret_cast<void**>(&device_stage), max_layers*max_top*sizeof(int32_t))!=cudaSuccess) std::abort();
        if(cudaMemset(device_stage,0xff,max_layers*max_top*sizeof(int32_t))!=cudaSuccess) std::abort();
    }
}

extern "C" bool ggml_backend_sched_alloc_graph(ggml_backend_sched_t scheduler,ggml_cgraph * graph) {
    static auto original=next<decltype(&ggml_backend_sched_alloc_graph)>("ggml_backend_sched_alloc_graph");
    trace_path=std::getenv("M43_NATIVE_EXPERT_TRACE");
    if(trace_path && arm_path.empty()) arm_path=std::string(trace_path)+".armed";
    if(trace_path && !memory) m43_observe_moe_graph(nullptr,nullptr);
    return original(scheduler,graph);
}
extern "C" cudaError_t cudaLaunchKernel(const void * fn,dim3 g,dim3 b,void ** args,size_t sh,cudaStream_t stream) {
    static auto original=next<decltype(&cudaLaunchKernel)>("cudaLaunchKernel");
    if(inside) { stream_seen=stream; saw_kernel=true; }
    return original(fn,g,b,args,sh,stream);
}
extern "C" cudaError_t cudaLaunchKernelExC(const cudaLaunchConfig_t * config, const void * fn, void ** args) {
    static auto original=next<decltype(&cudaLaunchKernelExC)>("cudaLaunchKernelExC");
    if(inside) { stream_seen=config->stream; saw_kernel=true; }
    return original(config,fn,args);
}

void ggml_cuda_op_topk_moe(ggml_backend_cuda_context & ctx,const ggml_tensor * logits,
    ggml_tensor * weights,ggml_tensor * ids,const ggml_tensor * denom,const ggml_tensor * scale,
    const ggml_tensor * bias,const ggml_cuda_topk_moe_args & args) {
    static auto original=library<decltype(&ggml_cuda_op_topk_moe)>(
        std::getenv("M43_CUDA_BACKEND"),
        "_Z21ggml_cuda_op_topk_moeR25ggml_backend_cuda_contextPK11ggml_tensorPS1_S4_S3_S3_S3_RK23ggml_cuda_topk_moe_args");
    const int layer=layer_id(ids);
    const size_t n=weights->ne[1];
    const bool observe=memory && layer>=0 && logits->ne[1]==1 && n>0 && n<=max_top &&
        ids->type==GGML_TYPE_I32 && ids->nb[0]==sizeof(int32_t);
    inside=observe; saw_kernel=false;
    original(ctx,logits,weights,ids,denom,scale,bias,args);
    inside=false;
    if(observe && saw_kernel) {
        // Enqueue this small read on the already-selected CUDA stream. No intermediate synchronization.
        const auto rc=cudaMemcpyAsync(device_stage+size_t(layer)*max_top,ids->data,n*sizeof(int32_t),cudaMemcpyDeviceToDevice,stream_seen);
        if(rc==cudaSuccess) {
            widths[layer]=n;
            routing_stream=stream_seen;
            has_stream=true;
        }
        else ++copy_failures;
    }
}
extern "C" enum ggml_status ggml_backend_sched_graph_compute_async(ggml_backend_sched_t scheduler,ggml_cgraph * graph) {
    static auto original=next<decltype(&ggml_backend_sched_graph_compute_async)>("ggml_backend_sched_graph_compute_async");
    // Classify every execution, not just the first use of a reused graph.
    native_single=trace_path && decode_graph(graph);
    const bool native_sample=native_single && (native_single_steps++ % 8 == 0) &&
        !arm_path.empty() && access(arm_path.c_str(),F_OK)==0;
    if (native_sample) pending_layers={};
    auto status=original(scheduler,graph);
    if(status!=GGML_STATUS_SUCCESS || (!callback && !native_sample) || copy_failures || !has_stream) return status;
    // The stock compute graph, including all observed routing kernels, has
    // already been queued on the single CUDA stream used by this test.
    auto rc=cudaMemcpyAsync(memory,device_stage,max_layers*max_top*sizeof(int32_t),
                            cudaMemcpyDeviceToHost,routing_stream);
    if(rc!=cudaSuccess) return status;
    ggml_backend_sched_synchronize(scheduler);
    for(size_t layer=0;layer<widths.size();++layer) {
        if(!widths[layer]) continue;
        if(callback) callback(layer,memory+layer*max_top,widths[layer],arg);
        else if(native_sample) accumulate(layer,memory+layer*max_top,widths[layer],nullptr);
    }
    if(native_sample) {
        const auto accepted=std::count(pending_layers.begin(),pending_layers.end(),true);
        if(accepted==40) {
            for(size_t l=0;l<max_layers;++l) if(pending_layers[l]) {
                for(int id:pending_ids[l]) ++counts[l][id];
                ++layer_rows[l];
            }
            ++completed_samples;
            flush_trace();
        }
    }
    return status;
}
