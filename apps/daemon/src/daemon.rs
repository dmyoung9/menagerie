//! Normal daemon composition, also used by the in-process conformance harness.

use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use axum::{Router, body::Body, extract::ConnectInfo};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::{net::TcpListener, sync::watch, task::JoinSet};
use tower_service::Service as _;

use crate::{
    http::{self, Node, Surface, TrustedProxy},
    service::{StorageResult, Store, Work, WorkOwner},
};

pub struct Listeners {
    pub local: TcpListener,
    pub lan: Option<TcpListener>,
    pub proxy: Option<(TcpListener, TrustedProxy)>,
}

pub struct Options {
    pub state: PathBuf,
    pub resume: bool,
    pub assets: Option<PathBuf>,
}

pub async fn run(
    listeners: Listeners,
    options: Options,
    provider: Option<Arc<dyn WorkOwner>>,
    shutdown: watch::Sender<bool>,
    started: impl FnOnce(),
) -> StorageResult<()> {
    let local = listeners.local.local_addr()?;
    if !local.ip().is_loopback() {
        return Err("local management must bind loopback".into());
    }
    let lan = listeners
        .lan
        .as_ref()
        .map(TcpListener::local_addr)
        .transpose()?;
    if lan.is_some_and(|addr| !is_legacy_lan(addr)) {
        return Err("legacy dashboard must bind an explicit private address".into());
    }
    if let Some((listener, proxy)) = &listeners.proxy {
        let upstream = listener.local_addr()?;
        if !upstream.ip().is_loopback()
            || !proxy.ip.is_loopback()
            || proxy
                .authority
                .parse::<axum::http::uri::Authority>()
                .is_err()
            || proxy.authority.contains('@')
        {
            return Err("remote management requires an explicit authority and a loopback TLS proxy upstream".into());
        }
    }
    let state = options.state;
    let directory = state.clone();
    #[cfg(target_os = "linux")]
    let runtime_directory = state.clone();
    let (store, worker) =
        tokio::task::spawn_blocking(move || Store::open(&state, options.resume)).await??;
    let node_id = store.node.to_string();
    let work = provider.map(|provider| Work::new(store.clone(), provider));
    let node_work = work.clone();
    let node_shutdown = shutdown.clone();
    #[cfg(target_os = "linux")]
    let runtime_binding = work.as_ref().map(|work| work.owner.clone());
    #[cfg(target_os = "linux")]
    let runtime_node = node_id.clone();
    let node = tokio::task::spawn_blocking(move || -> StorageResult<_> {
        let node = Node::new(store, node_work, directory, options.assets, node_shutdown)
            .map_err(|_| "could not initialize node state")?;
        node.write_token()?;
        #[cfg(target_os = "linux")]
        let node = {
            let mut node = node;
            let supervisor = Arc::new(crate::runtime_supervisor::Supervisor::open(
                &runtime_directory,
                runtime_node,
                node.engines.clone(),
                std::env::current_exe()?,
            )?);
            if let Some(adapter) = runtime_binding {
                adapter.bind_runtimes(supervisor.clone())?;
            }
            node.runtimes = Some(supervisor);
            node
        };
        Ok(Arc::new(node))
    })
    .await??;
    node.recover_engine_installs().await?;
    let reconcile = work.as_ref().map(Work::reconciler);
    let refresh_node = node.clone();
    #[cfg(target_os = "linux")]
    let (runtimes, runtime_refresh) = {
        let runtimes = node.runtimes.clone().ok_or("runtime supervisor missing")?;
        let owner = runtimes.clone();
        let mut stop = shutdown.subscribe();
        let runtime_shutdown = shutdown.clone();
        let refresh = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(200));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    _ = async { let _ = stop.wait_for(|stopped| *stopped).await; } => break,
                    _ = interval.tick() => {
                        let owner = owner.clone();
                        match tokio::task::spawn_blocking(move || owner.tick()).await {
                            Ok(Ok(())) => {}
                            Ok(Err(error)) => {
                                runtime_shutdown.send_replace(true);
                                return Err(error.into());
                            }
                            Err(error) => {
                                runtime_shutdown.send_replace(true);
                                return Err(error.into());
                            }
                        }
                    }
                }
            }
            StorageResult::Ok(())
        });
        (runtimes, refresh)
    };
    let mut hardware_refresh = JoinSet::new();
    hardware_refresh.spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let _ = refresh_node
                .hardware
                .refresh_cpu(menagerie_core::hardware::CpuProvider::new(&node_id))
                .await;
        }
    });
    drop(work);

    let mut servers = JoinSet::new();
    let bind = |servers: &mut JoinSet<std::io::Result<()>>, listener, surface| {
        let router = http::router(node.clone(), surface);
        servers.spawn(serve(listener, router, shutdown.subscribe()));
    };
    bind(&mut servers, listeners.local, Surface::Local(local));
    if let (Some(listener), Some(addr)) = (listeners.lan, lan) {
        bind(&mut servers, listener, Surface::LegacyLan(addr));
    }
    if let Some((listener, proxy)) = listeners.proxy {
        bind(&mut servers, listener, Surface::Proxy(proxy));
    }
    drop(node);
    started();
    let first = servers.join_next().await;
    shutdown.send_replace(true);
    hardware_refresh.shutdown().await;
    if let Some(reconcile) = reconcile {
        reconcile.abort();
        let _ = reconcile.await;
    }
    let mut result = Ok(());
    while let Some(next) = servers.join_next().await {
        if let Err(err) = next
            .map_err(Into::into)
            .and_then(|result| result.map_err(Into::into))
        {
            result = Err(err);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let refresh = runtime_refresh.await;
        // Attempt shutdown even if periodic observation already failed.
        let stopped = tokio::task::spawn_blocking(move || runtimes.shutdown()).await;
        refresh??;
        stopped??;
    }
    tokio::task::spawn_blocking(move || worker.join().map_err(|_| "storage thread panicked"))
        .await??;
    if let Some(first) = first {
        first??;
    }
    result
}

async fn serve(
    listener: TcpListener,
    app: Router,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    const MAX_CONNECTIONS: usize = 128;
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = async {let _ = shutdown.wait_for(|stop|*stop).await;} => break,
            _ = connections.join_next(), if !connections.is_empty() => {},
            accepted = listener.accept(), if connections.len()<MAX_CONNECTIONS => {
                let (socket,peer) = accepted?;
                let router = app.clone();
                let mut stop = shutdown.clone();
                connections.spawn(async move {
                    let service = hyper::service::service_fn(move |incoming| {
                        let mut router = router.clone();
                        let mut request = hyper::Request::map(incoming, Body::new);
                        request.extensions_mut().insert(ConnectInfo(peer));
                        async move {router.call(request).await}
                    });
                    let mut connection = std::pin::pin!(hyper::server::conn::http1::Builder::new()
                        .max_buf_size(32*1024)
                        .max_headers(128)
                        .timer(TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(5))
                        .serve_connection(TokioIo::new(socket),service));
                    tokio::select! {
                        _ = &mut connection => {},
                        _ = async {let _ = stop.wait_for(|value|*value).await;} => {
                            connection.as_mut().graceful_shutdown();
                            let _ = tokio::time::timeout(Duration::from_secs(2),connection).await;
                        },
                    }
                });
            }
        }
    }
    drop(listener);
    while connections.join_next().await.is_some() {}
    Ok(())
}

pub fn is_legacy_lan(addr: SocketAddr) -> bool {
    match addr.ip() {
        std::net::IpAddr::V4(ip) => ip.is_private(),
        std::net::IpAddr::V6(ip) => ip.is_unique_local(),
    }
}
