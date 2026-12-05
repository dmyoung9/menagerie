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
constexpr size_t max_layers=128, max_top=32, max_experts=256;
struct RoutingLayout {
    size_t first, last, experts, top;
};
constexpr std::array layouts {
    RoutingLayout{0, 40, 256, 8}, // Qwen3.6-35B-A3B; trailing auxiliary block
    RoutingLayout{2, 24, 32, 4},  // LFM2.5-8B-A1B; two leading dense layers
    RoutingLayout{0, 24, 32, 4},  // gpt-oss-20b
};
thread_local int32_t * memory=nullptr;
thread_local int32_t * device_stage=nullptr;
thread_local cudaStream_t routing_stream=nullptr;
thread_local bool has_stream=false;
thread_local std::array<size_t,max_layers> widths {};
thread_local std::array<size_t,max_layers> expert_widths {};
thread_local const RoutingLayout * sampled_layout=nullptr;
thread_local const ggml_cgraph * last_decode_graph=nullptr;
thread_local const RoutingLayout * observed_layout=nullptr;
thread_local capture_cb callback=nullptr;
thread_local void * arg=nullptr;
thread_local bool inside=false;
thread_local bool stage_current_graph=false;
thread_local const RoutingLayout * executing_layout=nullptr;
thread_local cudaStream_t stream_seen=nullptr;
thread_local bool saw_kernel=false;
thread_local int copy_failures=0;
thread_local int native_single_steps=0;
thread_local int completed_samples=0;
thread_local std::array<std::array<int,max_top>,max_layers> pending_ids{};
thread_local std::array<bool,max_layers> pending_layers{};
thread_local std::array<std::array<unsigned short,max_experts>,max_layers> counts{};
thread_local std::array<int,max_layers> layer_rows{};
thread_local std::chrono::steady_clock::time_point last_emit {};
const char * trace_path=nullptr;
bool managed_capture=false;
bool managed_worker() {
    const char * allowed=std::getenv("MENAGERIE_EXPERT_ALIASES");
    if (!allowed || !*allowed || !std::getenv("LLAMA_SERVER_ROUTER_PORT")) return false;
    std::array<char, 65536> command{};
    const int fd=open("/proc/self/cmdline",O_RDONLY|O_CLOEXEC);
    if(fd<0) return false;
    size_t length=0;
    while(length<command.size()) {
        const auto read_size=read(fd,command.data()+length,command.size()-length);
        if(read_size<=0) break;
        length+=size_t(read_size);
    }
    close(fd);
    if(length==0 || length==command.size() || command[length-1]!=0) return false;
    bool expect_alias=false;
    for(size_t offset=0;offset<length;) {
        std::string_view token(command.data()+offset);
        offset+=token.size()+1;
        if(!expect_alias) { expect_alias=token=="--alias"; continue; }
        std::string_view aliases(allowed);
        while(!aliases.empty()) {
            size_t sep=aliases.find(',');
            if(aliases.substr(0,sep)==token) return true;
            if(sep==aliases.npos) break;
            aliases.remove_prefix(sep+1);
        }
        return false;
    }
    return false;
}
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
const RoutingLayout * decode_layout(ggml_cgraph * graph) {
    std::array<const ggml_tensor *,max_layers> rows{};
    for(int i=0;i<ggml_graph_n_nodes(graph);++i) {
        const auto * t=ggml_graph_node(graph,i);
        if(!std::string_view(ggml_get_name(t)).starts_with("ffn_moe_topk-")) continue;
        const int layer=layer_id(t);
        if(layer<0 || rows[layer] || t->ne[1]!=1 || t->ne[2]!=1 ||
                t->ne[3]!=1 || t->type!=GGML_TYPE_I32) return nullptr;
        rows[layer]=t;
    }
    for(const auto & layout : layouts) {
        bool matches=true;
        for(size_t layer=0;layer<rows.size() && matches;++layer) {
            const auto * t=rows[layer];
            if(layer<layout.first || layer>=layout.last) matches=t==nullptr;
            else matches=t && t->ne[0]==int64_t(layout.top) && t->src[0] &&
                t->src[0]->ne[0]==int64_t(layout.experts);
        }
        if(matches) return &layout;
    }
    return nullptr;
}
void accumulate(int layer,const int32_t * ids,size_t width,const RoutingLayout & layout) {
    if(layer<0 || size_t(layer)<layout.first || size_t(layer)>=layout.last ||
            width!=layout.top || expert_widths[layer]!=layout.experts) return;
    std::array<bool,max_experts> seen{};
    for(size_t i=0;i<width;++i) {
        const int id=ids[i];
        if(id<0 || size_t(id)>=layout.experts || seen[id]) return;
        seen[id]=true;
    }
    if(pending_layers[layer]) return;
    for(size_t i=0;i<width;++i) pending_ids[layer][i]=ids[i];
    pending_layers[layer]=true;
}
void flush_trace() {
    auto now=std::chrono::steady_clock::now();
    if((!trace_path && !managed_capture) || completed_samples<1) return;
    if(completed_samples<24 && now-last_emit<std::chrono::milliseconds(350)) return;
    if(!sampled_layout) return;
    const auto & layout=*sampled_layout;
    for(size_t l=layout.first;l<layout.last;++l) {
        if(layer_rows[l]!=completed_samples) {
            counts={}; layer_rows={}; completed_samples=0;
            return;
        }
    }
    const bool stderr_mode=managed_capture || std::getenv("M43_EXPERT_TO_STDERR")!=nullptr;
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
    std::fprintf(stream,"{\"captured_at\":%.3f,\"sampled_steps\":%d,\"experts_per_layer\":%zu,\"top_k\":%zu,\"layers\":[",
        std::chrono::duration<double>(
            std::chrono::system_clock::now().time_since_epoch()).count(),completed_samples,layout.experts,layout.top);
    const char * lsep="";
    for(size_t l=layout.first;l<layout.last;++l) {
        std::fprintf(stream,"%s{\"layer\":%zu,\"counts\":[",lsep,l);
        const char * sep="";
        for(size_t e=0;e<layout.experts;++e) {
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
    static const bool managed_match=managed_worker();
    if(managed_match && !memory) {
        static const bool single_device=[] {
            int count=0;
            return cudaGetDeviceCount(&count)==cudaSuccess && count==1;
        }();
        if(single_device && cudaMallocHost(reinterpret_cast<void**>(&memory),
                max_layers*max_top*sizeof(int32_t))==cudaSuccess) {
            if(cudaMalloc(reinterpret_cast<void**>(&device_stage),
                    max_layers*max_top*sizeof(int32_t))==cudaSuccess &&
                    cudaMemset(device_stage,0xff,max_layers*max_top*sizeof(int32_t))==cudaSuccess) {
                managed_capture=true;
            } else {
                if(device_stage) cudaFree(device_stage);
                cudaFreeHost(memory);
                device_stage=nullptr;
                memory=nullptr;
            }
        }
    }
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

void stage_experts(int layer, const ggml_tensor * ids, size_t top, size_t experts) {
    const auto rc=cudaMemcpyAsync(device_stage+size_t(layer)*max_top,ids->data,
            top*sizeof(int32_t),cudaMemcpyDeviceToDevice,stream_seen);
    if(rc==cudaSuccess) {
        widths[layer]=top;
        expert_widths[layer]=experts;
        routing_stream=stream_seen;
        has_stream=true;
    } else ++copy_failures;
}

void ggml_cuda_op_argsort(ggml_backend_cuda_context & ctx,ggml_tensor * ids) {
    static auto original=library<decltype(&ggml_cuda_op_argsort)>(
        std::getenv("M43_CUDA_BACKEND"),
        "_Z20ggml_cuda_op_argsortR25ggml_backend_cuda_contextP11ggml_tensor");
    // GPT-OSS may take its unfused CUDA argsort path with delayed softmax.
    // Read the first four entries of the same sorting output consumed by the
    // stock view. No CPU routing or other intermediate sort is sampled.
    const int layer=layer_id(ids);
    const auto * layout=executing_layout;
    const bool observe=memory && layout==&layouts[2] && layer>=0 &&
        size_t(layer)<layout->last && ids->ne[0]==int64_t(layout->experts) &&
        ids->ne[1]==1 && ids->type==GGML_TYPE_I32 && ids->nb[0]==sizeof(int32_t) &&
        std::string_view(ggml_get_name(ids)).starts_with("ffn_moe_argsort-");
    inside=observe; saw_kernel=false;
    original(ctx,ids);
    inside=false;
    if(observe && saw_kernel) stage_experts(layer,ids,layout->top,layout->experts);
}

void ggml_cuda_op_topk_moe(ggml_backend_cuda_context & ctx,const ggml_tensor * logits,
    ggml_tensor * weights,ggml_tensor * ids,const ggml_tensor * denom,const ggml_tensor * scale,
    const ggml_tensor * bias,const ggml_cuda_topk_moe_args & args) {
    static auto original=library<decltype(&ggml_cuda_op_topk_moe)>(
        std::getenv("M43_CUDA_BACKEND"),
        "_Z21ggml_cuda_op_topk_moeR25ggml_backend_cuda_contextPK11ggml_tensorPS1_S4_S3_S3_S3_RK23ggml_cuda_topk_moe_args");
    const int layer=layer_id(ids);
    const size_t n=weights->ne[1];
    const bool observe=memory && stage_current_graph && layer>=0 && logits->ne[1]==1 && n>0 && n<=max_top &&
        ids->type==GGML_TYPE_I32 && ids->nb[0]==sizeof(int32_t);
    inside=observe; saw_kernel=false;
    original(ctx,logits,weights,ids,denom,scale,bias,args);
    inside=false;
    if(observe && saw_kernel) stage_experts(layer,ids,n,logits->ne[0]);
}
extern "C" enum ggml_status ggml_backend_sched_graph_compute_async(ggml_backend_sched_t scheduler,ggml_cgraph * graph) {
    static auto original=next<decltype(&ggml_backend_sched_graph_compute_async)>("ggml_backend_sched_graph_compute_async");
    // Classify every execution, not just the first use of a reused graph.
    const auto * layout=(trace_path || managed_capture) ? decode_layout(graph) : nullptr;
    if(layout && (graph!=last_decode_graph || layout!=observed_layout)) {
        widths={}; expert_widths={}; has_stream=false;
        last_decode_graph=graph;
        observed_layout=layout;
    }
    const bool native_sample=layout && (native_single_steps++ % 8 == 0) &&
        (managed_capture || (!arm_path.empty() && access(arm_path.c_str(),F_OK)==0));
    if(native_sample) {
        if(sampled_layout!=layout) { counts={}; layer_rows={}; completed_samples=0; }
        sampled_layout=layout;
        pending_layers={};
    }
    // A cropped prefill can have one row on its last layer; it must not
    // overwrite any staged rows from the fully eligible decode graph.
    stage_current_graph=layout || callback;
    executing_layout=layout;
    auto status=original(scheduler,graph);
    executing_layout=nullptr;
    stage_current_graph=false;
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
        else if(native_sample) accumulate(layer,memory+layer*max_top,widths[layer],*layout);
    }
    if(native_sample) {
        const auto accepted=std::count(pending_layers.begin(),pending_layers.end(),true);
        if(size_t(accepted)==layout->last-layout->first) {
            for(size_t l=0;l<max_layers;++l) if(pending_layers[l]) {
                for(size_t k=0;k<layout->top;++k) ++counts[l][pending_ids[l][k]];
                ++layer_rows[l];
            }
            ++completed_samples;
            flush_trace();
        }
    }
    return status;
}
