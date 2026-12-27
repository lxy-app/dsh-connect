//! Shared raw TCP and process helpers for transport integration tests.

#![allow(dead_code)]

use std::{net::SocketAddr, time::Duration};

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::{Instant, timeout},
};

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub raw_head: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        let lower = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(&lower))
            .map(|(_, value)| value.as_str())
    }

    pub fn text_body(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub fn parse_response_head(raw: &[u8]) -> (u16, String, Vec<(String, String)>) {
    let head = String::from_utf8_lossy(raw).into_owned();
    let mut lines = head.split("\r\n");
    let status_line = lines.next().expect("status line");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse::<u16>()
        .expect("numeric status code");
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':') {
            headers.push((key.trim().to_owned(), value.trim().to_owned()));
        }
    }
    (status, head, headers)
}

/// Reads one HTTP/1.x response from `stream` without assuming the socket closes.
pub async fn read_response(stream: &mut TcpStream, head_only: bool) -> HttpResponse {
    timeout(Duration::from_secs(5), async {
        let mut raw = Vec::with_capacity(1024);
        let header_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            assert!(raw.len() < 128 * 1024, "response head too large: {raw:?}");
            let mut chunk = [0u8; 1024];
            let n = stream.read(&mut chunk).await.expect("read response head");
            assert!(n > 0, "EOF before response head complete: {raw:?}");
            raw.extend_from_slice(&chunk[..n]);
        };

        let (status, raw_head, headers) = parse_response_head(&raw[..header_end]);
        let content_length = headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, value)| value.parse::<usize>().ok())
            .unwrap_or(0);

        let mut body = raw[header_end..].to_vec();
        let mut response = HttpResponse {
            status,
            raw_head,
            headers,
            body: Vec::new(),
        };

        if head_only || (100..200).contains(&status) || status == 204 || status == 304 {
            return response;
        }

        let chunked = response
            .header("transfer-encoding")
            .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
        if chunked {
            // Fallback simple chunked reader over the whole remaining stream.
            let mut all = raw;
            loop {
                let read_n = stream.read_buf(&mut all).await.expect("read chunk body");
                assert!(read_n > 0, "EOF inside chunked body");
                if all.windows(5).any(|w| w == b"0\r\n\r\n") {
                    break;
                }
            }
            response.body = all[header_end..].to_vec();
            return response;
        }

        while body.len() < content_length {
            let mut chunk = vec![0u8; (content_length - body.len()).min(8192)];
            let n = stream.read(&mut chunk).await.expect("read response body");
            assert!(n > 0, "EOF before response body complete");
            body.extend_from_slice(&chunk[..n]);
        }
        response.body = body;
        response
    })
    .await
    .expect("timed out reading HTTP response")
}

pub async fn raw_request(addr: SocketAddr, request: &[u8]) -> HttpResponse {
    raw_request_with_head_flag(addr, request, false).await
}

pub async fn raw_request_with_head_flag(
    addr: SocketAddr,
    request: &[u8],
    head_only: bool,
) -> HttpResponse {
    let mut stream = TcpStream::connect(addr)
        .await
        .expect("connect for raw request");
    stream
        .write_all(request)
        .await
        .expect("write raw request bytes");
    read_response(&mut stream, head_only).await
}

/// Reads until the peer closes the socket (EOF), failing if it takes longer than `wait`.
pub async fn read_until_eof(stream: &mut TcpStream, wait: Duration) -> Vec<u8> {
    timeout(wait, async {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = stream.read(&mut buf).await.expect("read until EOF");
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        out
    })
    .await
    .expect("timed out waiting for server to close connection")
}

/// Asserts that the peer closes the socket. Process-exit tests accept a reset as
/// well as EOF because Linux may report ECONNRESET when a process exits with an
/// incomplete request still attached; either result proves the socket is closed.
pub async fn assert_connection_closed(stream: &mut TcpStream, wait: Duration) {
    timeout(wait, async {
        let mut buf = [0u8; 4096];
        loop {
            match stream.read(&mut buf).await {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => break,
                Err(error) => panic!("read until connection close: {error}"),
            }
        }
    })
    .await
    .expect("timed out waiting for server to close connection");
}

pub fn assert_elapsed_between(start: Instant, min: Duration, max: Duration, label: &str) {
    let elapsed = start.elapsed();
    assert!(
        elapsed >= min && elapsed <= max,
        "{label}: elapsed {elapsed:?} not within [{min:?}, {max:?}]"
    );
}
