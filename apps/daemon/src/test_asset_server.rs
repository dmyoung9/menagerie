//! Single-request loopback HTTP fixtures for engine downloads.

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

pub(crate) async fn write_response(socket: &mut TcpStream, length: usize, body: &[u8]) {
    // Closing with an unread request can reset the connection and discard
    // response data. Consume the request headers before sending anything.
    let mut reader = BufReader::new(&mut *socket);
    let mut headers = Vec::new();
    for _ in 0..8192 {
        headers.push(reader.read_u8().await.unwrap());
        if headers.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    assert!(headers.ends_with(b"\r\n\r\n"), "incomplete request headers");
    assert!(headers.starts_with(b"GET /asset HTTP/1.1\r\n"));

    let response =
        format!("HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n");
    socket.write_all(response.as_bytes()).await.unwrap();
    socket.write_all(body).await.unwrap();
}

pub(crate) async fn serve_asset(bytes: Vec<u8>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        drop(listener);
        write_response(&mut socket, bytes.len(), &bytes).await;
        socket.shutdown().await.unwrap();
    });
    format!("http://{address}/asset")
}
