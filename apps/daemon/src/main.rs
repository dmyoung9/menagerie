//! Disposable Rust bootstrap and narrow node checkpoint, separate from 3.x state.
use std::{error::Error, net::SocketAddr, path::PathBuf, sync::Arc};

use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use menagerie_core::Readiness;
use menagerie_protocol::ReadyResponse;
use tokio::io::{AsyncBufReadExt, BufReader};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

mod demo_node;
mod demo_store;
mod review;
mod synthetic_engine;

// SQLite stays on its own blocking thread; HTTP tasks never hold a connection.
struct Storage {
    sender: std::sync::mpsc::SyncSender<tokio::sync::oneshot::Sender<bool>>,
    thread: std::thread::JoinHandle<()>,
}

impl Storage {
    fn open(path: PathBuf) -> Result<Self> {
        let connection = rusqlite::Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE bootstrap (id INTEGER PRIMARY KEY CHECK(id = 1));
             INSERT INTO bootstrap VALUES (1);",
        )?;
        let (sender, receiver) =
            std::sync::mpsc::sync_channel::<tokio::sync::oneshot::Sender<bool>>(32);
        let thread = std::thread::spawn(move || {
            while let Ok(reply) = receiver.recv() {
                let available = connection
                    .query_row("SELECT id FROM bootstrap WHERE id = 1", [], |row| {
                        row.get::<_, i64>(0)
                    })
                    .is_ok_and(|id| id == 1);
                // A disconnected requester does not terminate storage.
                let _ = reply.send(available);
            }
            drop(connection);
        });
        Ok(Self { sender, thread })
    }

    fn close(self) -> Result<()> {
        drop(self.sender);
        self.thread.join().map_err(|_| "storage thread panicked")?;
        Ok(())
    }
}

type Probe = std::sync::mpsc::SyncSender<tokio::sync::oneshot::Sender<bool>>;

async fn readiness(State(probe): State<Arc<Probe>>) -> (StatusCode, Json<ReadyResponse>) {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let available = if probe.try_send(sender).is_ok() {
        tokio::time::timeout(std::time::Duration::from_secs(2), receiver)
            .await
            .is_ok_and(|result| result.unwrap_or(false))
    } else {
        false
    };
    let ready = Readiness {
        storage_available: available,
    };
    (
        if ready.is_ready() {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(ready.into()),
    )
}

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
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--state") => state = args.next().map(PathBuf::from),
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
            _ => return Err("usage: menagerie-daemon --state NEW_DIRECTORY --listen LOOPBACK:0 [--shutdown-stdin]".into()),
        }
    }
    let state = state.ok_or("--state is required")?;
    let listen = listen.ok_or("--listen is required")?;
    if !listen.ip().is_loopback() {
        return Err("bootstrap listener must be loopback".into());
    }
    // Never open an existing registry or infer a user's state location.
    std::fs::create_dir(&state)?;
    let storage = Storage::open(state.join("bootstrap.sqlite3"))?;
    let listener = tokio::net::TcpListener::bind(listen).await?;
    let address = listener.local_addr()?;
    let app = Router::new()
        .route("/ready", get(readiness))
        .with_state(Arc::new(storage.sender.clone()));
    println!("{}", serde_json::json!({"listening": address.to_string()}));
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown(stdin_shutdown))
        .await;
    storage.close()?;
    result?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unavailable_storage_is_not_ready() {
        let (probe, receiver) = std::sync::mpsc::sync_channel(1);
        drop(receiver);
        let (status, Json(response)) = readiness(State(Arc::new(probe))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(!response.ready);
    }

    #[tokio::test]
    async fn saturated_probe_queue_is_not_ready() {
        let (probe, _receiver) = std::sync::mpsc::sync_channel(1);
        let (reply, _result) = tokio::sync::oneshot::channel();
        probe.try_send(reply).expect("first probe fits");
        let (status, Json(response)) = readiness(State(Arc::new(probe))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(!response.ready);
    }
}
