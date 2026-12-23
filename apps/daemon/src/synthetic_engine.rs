//! A supervised synthetic engine with a real request owner in a subprocess.
//! Pipe ownership is deliberately limited to this cooperative fixture tree.
use std::{
    io::{BufRead, Read, Write},
    net::{SocketAddr, TcpStream as BlockingStream},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinSet,
    time::timeout,
};

use crate::Result;

const DEADLINE: Duration = Duration::from_secs(2);
const STREAM_LIMIT: Duration = Duration::from_secs(10);
const HOST: &str = "127.0.0.1:0";
const CLIENT_DISCONNECT: u8 = b'C';

struct OwnedChild(Child);

impl OwnedChild {
    fn spawn(mode: &str, stdout: Stdio) -> Result<Self> {
        let mut command = Command::new(std::env::current_exe()?);
        command
            .arg(mode)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(stdout)
            .stderr(Stdio::null());
        #[cfg(windows)]
        if let Some(root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", root);
        }
        Ok(Self(command.spawn()?))
    }

    fn stop(&mut self) -> Result<()> {
        drop(self.0.stdin.take());
        let cutoff = Instant::now() + DEADLINE;
        loop {
            if let Some(status) = self.0.try_wait()? {
                return if status.success() {
                    Ok(())
                } else {
                    Err("synthetic child failed".into())
                };
            }
            if Instant::now() >= cutoff {
                return Err("synthetic child did not confirm teardown".into());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if self.stop().is_err() && self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

pub(crate) struct Engine {
    root: OwnedChild,
    address: SocketAddr,
}

impl Engine {
    pub(crate) fn start() -> Result<Self> {
        let mut root = OwnedChild::spawn("--synthetic-engine-root", Stdio::piped())?;
        let stdout = root
            .0
            .stdout
            .take()
            .ok_or("missing synthetic engine pipe")?;
        let (ready, read_ready) = mpsc::sync_channel(1);
        let reader = std::thread::spawn(move || {
            let mut line = String::new();
            let result = std::io::BufReader::new(stdout)
                .take(128)
                .read_line(&mut line)
                .map(|_| line.trim().parse::<SocketAddr>());
            let _ = ready.send(result);
        });
        let result = read_ready.recv_timeout(DEADLINE);
        if result.is_err() {
            drop(root);
            // EOF is reached after the root and its cooperative leaf drop the pipe.
            reader
                .join()
                .map_err(|_| "synthetic engine pipe panicked")?;
            return Err("synthetic engine startup deadline exceeded".into());
        }
        reader
            .join()
            .map_err(|_| "synthetic engine pipe panicked")?;
        let address = result???;
        if !address.ip().is_loopback() || address.port() == 0 {
            return Err("invalid synthetic engine listener".into());
        }
        let engine = Self { root, address };
        engine.stats()?;
        Ok(engine)
    }

    pub(crate) fn stop(mut self) -> Result<()> {
        self.root.stop()?;
        if BlockingStream::connect_timeout(&self.address, Duration::from_millis(100)).is_ok() {
            return Err("synthetic engine listener survived teardown".into());
        }
        Ok(())
    }

    pub(crate) fn address(&self) -> SocketAddr {
        self.address
    }

    pub(crate) fn stats(&self) -> Result<Value> {
        let mut socket = BlockingStream::connect_timeout(&self.address, DEADLINE)?;
        socket.set_read_timeout(Some(DEADLINE))?;
        socket.set_write_timeout(Some(DEADLINE))?;
        socket.write_all(b"status\n")?;
        let mut line = String::new();
        std::io::BufReader::new(socket)
            .take(256)
            .read_line(&mut line)?;
        Ok(serde_json::from_str(&line)?)
    }
}

pub(crate) fn run_root() -> Result<()> {
    let mut leaf = OwnedChild::spawn("--synthetic-engine-leaf", Stdio::inherit())?;
    std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink())?;
    leaf.stop()
}

#[derive(Default)]
struct Counts {
    active: bool,
    served: u64,
    last_exit: Option<&'static str>,
}

struct RequestOwner {
    counts: Arc<Mutex<Counts>>,
    exit: &'static str,
}

impl RequestOwner {
    fn accept(counts: Arc<Mutex<Counts>>) -> Option<Self> {
        {
            let mut counters = counts.lock().expect("counts lock");
            if counters.active {
                return None;
            }
            counters.active = true;
            counters.served += 1;
            counters.last_exit = None;
        }
        Some(Self {
            counts,
            exit: "aborted",
        })
    }
}

impl Drop for RequestOwner {
    fn drop(&mut self) {
        let mut counts = self.counts.lock().expect("counts lock");
        counts.last_exit = Some(self.exit);
        counts.active = false;
    }
}

async fn engine_request(
    stream: TcpStream,
    counts: Arc<Mutex<Counts>>,
    stream_limit: Duration,
) -> Result<()> {
    let mut stream = BufReader::new(stream);
    let mut line = String::new();
    timeout(DEADLINE, (&mut stream).take(16).read_line(&mut line)).await??;
    match line.as_str() {
        "status\n" => {
            let status = {
                let counts = counts.lock().expect("counts lock");
                json!({"active": counts.active, "served": counts.served, "last_exit": counts.last_exit})
            };
            timeout(DEADLINE, stream.write_all(format!("{status}\n").as_bytes())).await??;
        }
        "stream\n" => {
            let mut owner =
                RequestOwner::accept(counts).ok_or("synthetic request already active")?;
            let (mut read, mut write) = tokio::io::split(stream);
            let mut tick = tokio::time::interval(Duration::from_millis(25));
            // Only the gateway's explicit signal carries the downstream EOF
            // reason. Upstream EOF alone could be a gateway timeout or error.
            let mut disconnect = [0];
            owner.exit = timeout(stream_limit, async {
                loop {
                    tokio::select! {
                        result = read.read(&mut disconnect) => return match result {
                            Ok(0) => "peer_closed",
                            Ok(_) if disconnect[0] == CLIENT_DISCONNECT => "client_disconnect",
                            Ok(_) => "unexpected_input",
                            Err(_) => "read_failed",
                        },
                        _ = tick.tick() => {
                            if !matches!(timeout(DEADLINE, write.write_all(b"synthetic\n")).await, Ok(Ok(()))) {
                                return "write_failed";
                            }
                        }
                    }
                }
            })
            .await
            .unwrap_or("timed_out");
        }
        _ => return Err("unsupported synthetic command".into()),
    }
    Ok(())
}

pub(crate) async fn run_leaf() -> Result<()> {
    let listener = TcpListener::bind(HOST).await?;
    println!("{}", listener.local_addr()?);
    std::io::stdout().flush()?;
    let counts = Arc::new(Mutex::new(Counts::default()));
    let mut tasks = JoinSet::new();
    let mut parent = tokio::io::stdin();
    let mut buffer = [0];
    loop {
        tokio::select! {
            result = parent.read(&mut buffer) => { result?; break; }
            accepted = listener.accept(), if tasks.len() < 8 => {
                let (stream, _) = accepted?;
                tasks.spawn(engine_request(stream, Arc::clone(&counts), STREAM_LIMIT));
            }
            _ = tasks.join_next(), if !tasks.is_empty() => {}
        }
    }
    tasks.shutdown().await;
    Ok(())
}

pub(crate) async fn forward_stream(downstream: TcpStream, address: SocketAddr) -> Result<()> {
    let mut upstream = timeout(DEADLINE, TcpStream::connect(address)).await??;
    upstream.write_all(b"stream\n").await?;
    let mut upstream = BufReader::new(upstream);
    let (mut down_read, mut down_write) = downstream.into_split();
    timeout(STREAM_LIMIT, async {
        let mut line = String::new();
        let mut disconnected = [0];
        let mut started = false;
        loop {
            line.clear();
            let mut frame = (&mut upstream).take(32);
            tokio::select! {
                biased;
                result = down_read.read(&mut disconnected) => {
                    if result? == 0 {
                        upstream.write_all(&[CLIENT_DISCONNECT]).await?;
                    }
                    break;
                }
                received = frame.read_line(&mut line) => {
                    if received? == 0 { break; }
                    if !started {
                        down_write.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await?;
                        started = true;
                    }
                    let chunk = format!("{:x}\r\n{line}\r\n", line.len());
                    down_write.write_all(chunk.as_bytes()).await?;
                }
            }
        }
        Ok::<(), std::io::Error>(())
    })
    .await??;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_open_stream_expires_without_reporting_client_disconnect() -> Result<()> {
        let listener = TcpListener::bind(HOST).await?;
        let mut client = TcpStream::connect(listener.local_addr()?).await?;
        let (stream, _) = listener.accept().await?;
        let counts = Arc::new(Mutex::new(Counts::default()));
        client.write_all(b"stream\n").await?;
        // Keep the client socket open and idle until the owner exits.
        engine_request(stream, Arc::clone(&counts), Duration::from_millis(50)).await?;
        let counts = counts.lock().expect("counts lock");
        assert_eq!(counts.served, 1);
        assert!(!counts.active);
        assert_eq!(counts.last_exit, Some("timed_out"));
        Ok(())
    }
}
