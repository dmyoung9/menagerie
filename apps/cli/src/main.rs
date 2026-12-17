use std::{error::Error, net::SocketAddr, time::Duration};

use menagerie_protocol::ReadyResponse;

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

#[tokio::main(worker_threads = 1)]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.len() != 2 || args[0] != "ready" {
        return Err("usage: menagerie-http ready LOOPBACK_ADDRESS:PORT".into());
    }
    let address: SocketAddr = args[1].parse()?;
    let result = ready(address).await?;
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}

async fn ready(address: SocketAddr) -> Result<ReadyResponse> {
    if !address.ip().is_loopback() {
        return Err("bootstrap client must use a loopback IP literal".into());
    }
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()?
        .get(format!("http://{address}/ready"))
        .send()
        .await?;
    if !response.status().is_success() {
        return Err("readiness HTTP request failed".into());
    }
    let result: ReadyResponse = response.json().await?;
    if !result.ready {
        return Err("daemon is not ready".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn response(status: &str, body: &str) -> Result<ReadyResponse> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await?;
            let mut request = [0; 1024];
            let mut length = 0;
            loop {
                let count = socket.read(&mut request[length..]).await?;
                if count == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                length += count;
                if request[..length].windows(4).any(|part| part == b"\r\n\r\n") {
                    break;
                }
                if length == request.len() {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
            }
            socket.write_all(reply.as_bytes()).await?;
            Ok::<_, std::io::Error>(())
        });
        let result = ready(address).await;
        server.await??;
        result
    }

    #[tokio::test]
    async fn readiness_requires_http_success_and_true_json() -> Result<()> {
        assert!(response("200 OK", r#"{"ready":true}"#).await?.ready);
        assert!(response("200 OK", r#"{"ready":false}"#).await.is_err());
        assert!(
            response("503 Service Unavailable", r#"{"ready":true}"#)
                .await
                .is_err()
        );
        assert!(response("302 Found", r#"{"ready":true}"#).await.is_err());
        assert!(response("200 OK", r#"{"unexpected":true}"#).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn client_refuses_a_non_loopback_address() {
        assert!(
            ready("192.0.2.1:1".parse().expect("synthetic address"))
                .await
                .is_err()
        );
    }
}
