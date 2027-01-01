//! Rust daemon and narrow disposable node checkpoint, separate from 3.x state.
use std::{error::Error, net::SocketAddr, path::PathBuf};

use menagerie_daemon::daemon::{self, Listeners, Options};
use tokio::io::{AsyncBufReadExt, BufReader};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

mod demo_node;
mod demo_store;
mod review;
mod synthetic_engine;

async fn shutdown(stdin_shutdown: bool) {
    let stdin = async {
        if !stdin_shutdown {
            std::future::pending::<()>().await;
        }
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line == "shutdown" {
                return;
            }
        }
        // A lost supervising pipe also ends this disposable process.
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {},
        _ = terminate => {},
        _ = stdin => {},
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let mut args = std::env::args_os().skip(1).peekable();
    let arguments = args.len();
    match args.peek().and_then(|arg| arg.to_str()) {
        #[cfg(target_os = "linux")]
        Some("--runtime-watchdog") => {
            args.next();
            return menagerie_daemon::runtime_supervisor::run_watchdog(args).map_err(Into::into);
        }
        Some("--node-demo") => {
            args.next();
            let state = args.next().ok_or("missing disposable node state")?;
            let node = args
                .next()
                .ok_or("missing demo node identity")?
                .into_string()
                .map_err(|_| "invalid demo node identity")?;
            let resume = match args.next() {
                None => false,
                Some(option) if option == "--resume-demo-state" && args.next().is_none() => true,
                _ => return Err("invalid demo arguments".into()),
            };
            return demo_node::run(std::path::Path::new(&state), node, resume).await;
        }
        Some("--synthetic-engine-root") if arguments == 1 => return synthetic_engine::run_root(),
        Some("--synthetic-engine-leaf") if arguments == 1 => {
            return synthetic_engine::run_leaf().await;
        }
        _ => {}
    }
    let mut state = None;
    let mut listen = None;
    let mut stdin_shutdown = false;
    let mut resume_state = false;
    let mut lan = None;
    let mut assets = None;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--state" | "--resume-state") if state.is_none() => {
                state = Some(PathBuf::from(args.next().ok_or("missing state directory")?));
                resume_state = arg == "--resume-state";
            }
            Some("--listen") => {
                listen = Some(
                    args.next()
                        .ok_or("missing --listen value")?
                        .to_str()
                        .ok_or("listen address must be UTF-8")?
                        .parse::<SocketAddr>()?,
                )
            }
            Some("--shutdown-stdin") => stdin_shutdown = true,
            Some("--assets") if assets.is_none() => {
                assets = Some(PathBuf::from(args.next().ok_or("missing asset directory")?));
            }
            Some("--lan-listen") if lan.is_none() => {
                let address = args.next().ok_or("missing --lan-listen value")?;
                let address = address.to_str().ok_or("LAN address must be UTF-8")?.parse()?;
                if !daemon::is_legacy_lan(address) {return Err("legacy dashboard must bind a private address".into())}
                lan = Some(address);
            }
            _ => return Err("usage: menagerie-daemon (--state NEW_DIRECTORY | --resume-state RUST_DIRECTORY) --listen LOOPBACK:0 [--assets DIRECTORY] [--lan-listen PRIVATE_IP:PORT] [--shutdown-stdin]".into()),
        }
    }
    let state = state.ok_or("--state or --resume-state is required")?;
    let listen = listen.ok_or("--listen is required")?;
    if !listen.ip().is_loopback() {
        return Err("bootstrap listener must be loopback".into());
    }
    let listener = tokio::net::TcpListener::bind(listen).await?;
    let address = listener.local_addr()?;
    let lan = match lan {
        Some(addr) => Some(tokio::net::TcpListener::bind(addr).await?),
        None => None,
    };
    let lan_address = lan
        .as_ref()
        .map(tokio::net::TcpListener::local_addr)
        .transpose()?;
    let (stop, _) = tokio::sync::watch::channel(false);
    let trigger = stop.clone();
    let signal = tokio::spawn(async move {
        shutdown(stdin_shutdown).await;
        trigger.send_replace(true);
    });
    let result = daemon::run(
        Listeners {local:listener,lan,proxy:None},
        Options {state,resume:resume_state,assets},
        None,stop,
        || println!("{}",serde_json::json!({"listening": address.to_string(), "lan":lan_address.map(|a|a.to_string())})),
    ).await;
    signal.abort();
    result
}
