//! Shared in-process fake SMTP server for invitation email tests and Go/Rust differential.
//! Supports `off`, `starttls` and `implicit` TLS modes plus fault injection.

#![allow(dead_code)]

#[path = "test_tls.rs"]
mod tls_identity;

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufStream, ReadBuf},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::TlsAcceptor;

#[derive(Debug, Clone)]
pub struct CapturedEmail {
    pub from: String,
    pub recipient: String,
    pub raw: Vec<u8>,
    pub authenticated: bool,
    pub tls_active: bool,
}

#[derive(Debug, Clone, Default)]
pub struct FakeSmtpBehavior {
    pub tls_mode: String,
    pub advertise_starttls: bool,
    pub require_auth: bool,
    pub username: String,
    pub password: String,
    pub fail_on: Option<String>, // "EHLO" | "STARTTLS" | "AUTH" | "MAIL" | "RCPT" | "DATA" | "DATA_BODY"
    pub hang_on: Option<String>, // "GREETING" | "EHLO"
}

impl FakeSmtpBehavior {
    pub fn plain() -> Self {
        Self {
            tls_mode: "off".to_owned(),
            ..Self::default()
        }
    }

    pub fn starttls() -> Self {
        Self {
            tls_mode: "starttls".to_owned(),
            advertise_starttls: true,
            ..Self::default()
        }
    }

    pub fn implicit() -> Self {
        Self {
            tls_mode: "implicit".to_owned(),
            ..Self::default()
        }
    }
}

pub struct FakeSmtpServer {
    pub address: String,
    pub captured: Arc<Mutex<Vec<CapturedEmail>>>,
    pub protocol_errors: Arc<Mutex<Vec<String>>>,
    pub connections: Arc<AtomicUsize>,
    handle: tokio::task::JoinHandle<()>,
}

impl FakeSmtpServer {
    pub async fn start(behavior: FakeSmtpBehavior) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake SMTP");
        let address = listener.local_addr().expect("local addr").to_string();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let protocol_errors = Arc::new(Mutex::new(Vec::new()));
        let connections = Arc::new(AtomicUsize::new(0));
        let acceptor = tls_identity::test_tls_acceptor();

        let handle = {
            let captured = captured.clone();
            let protocol_errors = protocol_errors.clone();
            let connections = connections.clone();
            tokio::spawn(async move {
                let mut tasks = tokio::task::JoinSet::new();
                while let Ok((stream, _)) = listener.accept().await {
                    connections.fetch_add(1, Ordering::SeqCst);
                    let behavior = behavior.clone();
                    let captured = captured.clone();
                    let protocol_errors = protocol_errors.clone();
                    let acceptor = acceptor.clone();
                    tasks.spawn(async move {
                        let _ = handle_connection(
                            stream,
                            behavior,
                            captured,
                            protocol_errors,
                            acceptor,
                        )
                        .await;
                    });
                }
            })
        };

        Self {
            address,
            captured,
            protocol_errors,
            connections,
            handle,
        }
    }

    pub fn last_email(&self) -> Option<CapturedEmail> {
        self.captured.lock().expect("captured").last().cloned()
    }

    pub fn captured_len(&self) -> usize {
        self.captured.lock().expect("captured").len()
    }

    pub fn protocol_error_log(&self) -> Vec<String> {
        self.protocol_errors.lock().expect("errors").clone()
    }
}

impl Drop for FakeSmtpServer {
    fn drop(&mut self) {
        // Aborts the accept loop; dropping its JoinSet aborts all active connection tasks.
        self.handle.abort();
    }
}

enum IoStream {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::server::TlsStream<TcpStream>>),
}

impl AsyncRead for IoStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            IoStream::Plain(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            IoStream::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for IoStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        data: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            IoStream::Plain(s) => std::pin::Pin::new(s).poll_write(cx, data),
            IoStream::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_write(cx, data),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            IoStream::Plain(s) => std::pin::Pin::new(s).poll_flush(cx),
            IoStream::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            IoStream::Plain(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            IoStream::Tls(s) => std::pin::Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

async fn write_text(io: &mut BufStream<IoStream>, text: &str) -> std::io::Result<()> {
    io.write_all(text.as_bytes()).await?;
    io.flush().await
}

async fn read_line_timeout(io: &mut BufStream<IoStream>) -> std::io::Result<String> {
    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(15), io.read_line(&mut line))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "read timeout"))??;
    if n == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "peer closed",
        ));
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

async fn read_raw_line_timeout(io: &mut BufStream<IoStream>) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    let n = tokio::time::timeout(Duration::from_secs(15), io.read_until(b'\n', &mut buf))
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "read timeout"))??;
    if n == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "peer closed",
        ));
    }
    Ok(buf)
}

async fn handle_connection(
    tcp: TcpStream,
    behavior: FakeSmtpBehavior,
    captured: Arc<Mutex<Vec<CapturedEmail>>>,
    errors: Arc<Mutex<Vec<String>>>,
    acceptor: TlsAcceptor,
) -> std::io::Result<()> {
    let (stream, mut tls_active) = if behavior.tls_mode == "implicit" {
        let tls = acceptor.accept(tcp).await?;
        (IoStream::Tls(Box::new(tls)), true)
    } else {
        (IoStream::Plain(tcp), false)
    };
    let mut io = BufStream::new(stream);

    if behavior.hang_on.as_deref() == Some("GREETING") {
        tokio::time::sleep(Duration::from_secs(30)).await;
        return Ok(());
    }
    write_text(&mut io, "220 localhost ESMTP fake ready\r\n").await?;

    let mut authenticated = false;
    loop {
        let line = match read_line_timeout(&mut io).await {
            Ok(line) => line,
            Err(_) => return Ok(()),
        };
        let upper = line.to_uppercase();
        if upper.starts_with("EHLO ") || upper.starts_with("HELO ") {
            if behavior.hang_on.as_deref() == Some("EHLO") {
                tokio::time::sleep(Duration::from_secs(30)).await;
                return Ok(());
            }
            if behavior.fail_on.as_deref() == Some("EHLO") {
                write_text(&mut io, "550 EHLO rejected\r\n").await?;
                continue;
            }
            let mut lines = vec!["localhost".to_owned(), "8BITMIME".to_owned()];
            if behavior.tls_mode == "starttls" && !tls_active && behavior.advertise_starttls {
                lines.push("STARTTLS".to_owned());
            }
            if behavior.require_auth || !behavior.username.is_empty() {
                lines.push("AUTH PLAIN".to_owned());
            }
            let mut response = String::new();
            for (index, item) in lines.iter().enumerate() {
                if index + 1 == lines.len() {
                    response.push_str(&format!("250 {item}\r\n"));
                } else {
                    response.push_str(&format!("250-{item}\r\n"));
                }
            }
            write_text(&mut io, &response).await?;
        } else if upper == "STARTTLS" {
            if behavior.tls_mode != "starttls" || tls_active || !behavior.advertise_starttls {
                write_text(&mut io, "454 TLS not available\r\n").await?;
                continue;
            }
            if behavior.fail_on.as_deref() == Some("STARTTLS") {
                write_text(&mut io, "454 TLS unavailable now\r\n").await?;
                continue;
            }
            write_text(&mut io, "220 go ahead with TLS\r\n").await?;
            let inner = io.into_inner();
            let IoStream::Plain(tcp) = inner else {
                return Err(std::io::Error::other(
                    "expected plain stream before STARTTLS",
                ));
            };
            let tls = acceptor.accept(tcp).await?;
            io = BufStream::new(IoStream::Tls(Box::new(tls)));
            tls_active = true;
        } else if upper.starts_with("AUTH PLAIN") {
            let encoded = line["AUTH PLAIN".len()..].trim();
            let decoded = BASE64.decode(encoded).unwrap_or_default();
            let parts: Vec<&[u8]> = decoded.split(|b| *b == 0).collect();
            let valid = parts.len() == 3
                && parts[1] == behavior.username.as_bytes()
                && parts[2] == behavior.password.as_bytes();
            if behavior.fail_on.as_deref() == Some("AUTH") || !valid {
                write_text(&mut io, "535 authentication failed\r\n").await?;
                continue;
            }
            authenticated = true;
            write_text(&mut io, "235 authenticated\r\n").await?;
        } else if upper.starts_with("MAIL FROM:") {
            if behavior.fail_on.as_deref() == Some("MAIL") {
                write_text(&mut io, "550 sender rejected\r\n").await?;
                continue;
            }
            let from = extract_angle_address(&line["MAIL FROM:".len()..]);
            write_text(&mut io, "250 sender ok\r\n").await?;

            let rcpt_line = read_line_timeout(&mut io).await?;
            if !rcpt_line.to_uppercase().starts_with("RCPT TO:") {
                errors
                    .lock()
                    .expect("errors")
                    .push(format!("expected RCPT, got {rcpt_line:?}"));
                write_text(&mut io, "503 need RCPT first\r\n").await?;
                continue;
            }
            if behavior.fail_on.as_deref() == Some("RCPT") {
                write_text(&mut io, "550 recipient rejected\r\n").await?;
                continue;
            }
            let recipient = extract_angle_address(&rcpt_line["RCPT TO:".len()..]);
            write_text(&mut io, "250 recipient ok\r\n").await?;

            let data_cmd = read_line_timeout(&mut io).await?;
            if !data_cmd.eq_ignore_ascii_case("DATA") {
                errors
                    .lock()
                    .expect("errors")
                    .push(format!("expected DATA, got {data_cmd:?}"));
                write_text(&mut io, "503 expected DATA\r\n").await?;
                continue;
            }
            if behavior.fail_on.as_deref() == Some("DATA") {
                write_text(&mut io, "554 DATA rejected\r\n").await?;
                continue;
            }
            write_text(&mut io, "354 end data with <CRLF>.<CRLF>\r\n").await?;

            let mut raw = Vec::new();
            loop {
                let data_line = read_raw_line_timeout(&mut io).await?;
                if data_line == b".\r\n" || data_line == b".\n" {
                    break;
                }
                if data_line.starts_with(b"..") {
                    raw.extend_from_slice(&data_line[1..]);
                } else {
                    raw.extend_from_slice(&data_line);
                }
                if raw.len() > 1024 * 1024 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "too large",
                    ));
                }
            }
            captured.lock().expect("captured").push(CapturedEmail {
                from,
                recipient,
                raw,
                authenticated,
                tls_active,
            });
            if behavior.fail_on.as_deref() == Some("DATA_BODY") {
                write_text(&mut io, "554 message content rejected\r\n").await?;
                continue;
            }
            write_text(&mut io, "250 2.0.0 message accepted\r\n").await?;
        } else if upper == "QUIT" {
            let _ = write_text(&mut io, "221 bye\r\n").await;
            return Ok(());
        } else if upper == "RSET" {
            write_text(&mut io, "250 reset\r\n").await?;
        } else {
            errors
                .lock()
                .expect("errors")
                .push(format!("unexpected command: {line:?}"));
            write_text(&mut io, "502 command not implemented\r\n").await?;
        }
    }
}

fn extract_angle_address(rest: &str) -> String {
    let trimmed = rest.trim();
    if let (Some(start), Some(end)) = (trimmed.find('<'), trimmed.find('>'))
        && end > start
    {
        return trimmed[start + 1..end].to_owned();
    }
    trimmed.split_whitespace().next().unwrap_or("").to_owned()
}

pub fn decode_qp(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0_usize;
    while i < input.len() {
        if input[i] == b'=' {
            if i + 2 < input.len() && input[i + 1] == b'\r' && input[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < input.len() && input[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < input.len() {
                let hex_str = std::str::from_utf8(&input[i + 1..i + 3]).unwrap_or("");
                if let Ok(byte) = u8::from_str_radix(hex_str, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

pub fn decode_message_body(message: &[u8]) -> String {
    let text = String::from_utf8_lossy(message);
    let body_start = text
        .find("\r\n\r\n")
        .map(|index| index + 4)
        .or_else(|| text.find("\n\n").map(|index| index + 2))
        .unwrap_or(text.len());
    String::from_utf8_lossy(&decode_qp(text[body_start..].as_bytes())).into_owned()
}

pub fn extract_six_digit_code(message: &[u8]) -> String {
    let body = decode_message_body(message);
    for token in body.split(|c: char| c.is_whitespace()) {
        if token.len() == 6 && token.bytes().all(|b| b.is_ascii_digit()) {
            return token.to_owned();
        }
    }
    panic!("six-digit code not found in email body: {body}");
}

pub fn test_cert_der() -> Vec<u8> {
    tls_identity::test_ca_cert_der()
}
