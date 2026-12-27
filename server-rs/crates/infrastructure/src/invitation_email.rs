use std::{
    collections::HashSet,
    fmt,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use dsh_connect_app::{InvitationEmailSendError, InvitationEmailSender};
use rustls::{
    ClientConfig, RootCertStore,
    pki_types::{CertificateDer, ServerName},
    version::{TLS12, TLS13},
};
use secrecy::{ExposeSecret, SecretString};
use thiserror::Error;
use time::{OffsetDateTime, UtcOffset};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufStream, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

const MAX_SMTP_LINE_BYTES: usize = 64 * 1024;
const MAX_SMTP_REPLY_LINES: usize = 1000;

#[derive(Debug, Clone)]
pub struct SmtpEmailConfig {
    pub address: String,
    pub username: String,
    pub password: SecretString,
    pub from: String,
    pub tls_mode: String,
    pub timeout: Duration,
}

#[derive(Debug, Error)]
pub enum SmtpEmailError {
    #[error("invalid SMTP address")]
    InvalidAddress,
    #[error("invalid SMTP from address")]
    InvalidFrom,
    #[error("invalid SMTP TLS mode")]
    InvalidTlsMode,
    #[error("SMTP username and password must be configured together")]
    CredentialsIncomplete,
    #[error("invalid SMTP username")]
    InvalidUsername,
    #[error("invalid SMTP timeout")]
    InvalidTimeout,
    #[error("invalid TLS root certificate")]
    InvalidRootCertificate,
    #[error("invalid SMTP server name for TLS")]
    InvalidServerName,
}

pub struct SmtpInvitationEmailSender {
    host: String,
    port: u16,
    username: String,
    password: SecretString,
    from: String,
    tls_mode: String,
    timeout: Duration,
    server_name: ServerName<'static>,
    tls_config: Arc<ClientConfig>,
}

impl fmt::Debug for SmtpInvitationEmailSender {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SmtpInvitationEmailSender")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("from", &self.from)
            .field("tls_mode", &self.tls_mode)
            .field("timeout", &self.timeout)
            .field("has_credentials", &(!self.username.is_empty()))
            .finish_non_exhaustive()
    }
}

impl SmtpInvitationEmailSender {
    pub fn new(config: SmtpEmailConfig) -> Result<Self, SmtpEmailError> {
        Self::with_extra_root_certificates(config, &[])
    }

    /// Like `new`, with additional trusted root certificates (used by integration tests).
    pub fn with_extra_root_certificates(
        config: SmtpEmailConfig,
        extra_root_certs_der: &[Vec<u8>],
    ) -> Result<Self, SmtpEmailError> {
        let (host, port) = validate_smtp_config(&config)?;
        let server_name =
            ServerName::try_from(host.clone()).map_err(|_| SmtpEmailError::InvalidServerName)?;
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        for der in extra_root_certs_der {
            roots
                .add(CertificateDer::from(der.clone()))
                .map_err(|_| SmtpEmailError::InvalidRootCertificate)?;
        }
        let tls_config = build_tls_config(&roots);
        Ok(Self {
            host,
            port,
            username: config.username,
            password: config.password,
            from: config.from,
            tls_mode: config.tls_mode,
            timeout: config.timeout,
            server_name,
            tls_config,
        })
    }

    async fn send_session(
        &self,
        recipient: &str,
        message: &[u8],
    ) -> Result<(), InvitationEmailSendError> {
        let tcp = TcpStream::connect((self.host.as_str(), self.port))
            .await
            .map_err(|_| InvitationEmailSendError)?;
        let _ = tcp.set_nodelay(true);

        let (socket, mut tls_active) = if self.tls_mode == "implicit" {
            let connector = TlsConnector::from(self.tls_config.clone());
            let tls = connector
                .connect(self.server_name.clone(), tcp)
                .await
                .map_err(|_| InvitationEmailSendError)?;
            (Socket::Tls(Box::new(tls)), true)
        } else {
            (Socket::Plain(tcp), false)
        };

        let mut io = BufStream::new(socket);
        read_reply(&mut io, Expected::Exact(220)).await?;
        let mut extensions = ehlo_or_helo(&mut io).await?;

        if self.tls_mode == "starttls" {
            // Mandatory STARTTLS: never fall back to unencrypted SMTP.
            if !extensions.contains("STARTTLS") {
                return Err(InvitationEmailSendError);
            }
            send_command(&mut io, b"STARTTLS\r\n").await?;
            read_reply(&mut io, Expected::Exact(220)).await?;
            let inner = io.into_inner();
            let Socket::Plain(tcp) = inner else {
                return Err(InvitationEmailSendError);
            };
            let connector = TlsConnector::from(self.tls_config.clone());
            let tls = connector
                .connect(self.server_name.clone(), tcp)
                .await
                .map_err(|_| InvitationEmailSendError)?;
            io = BufStream::new(Socket::Tls(Box::new(tls)));
            tls_active = true;
            // RFC 3207: re-issue EHLO after TLS is established.
            extensions = ehlo_or_helo(&mut io).await?;
        }

        if !self.username.is_empty() {
            let is_localhost = matches!(self.host.as_str(), "localhost" | "127.0.0.1" | "::1");
            if !tls_active && !is_localhost {
                // Refuse to send AUTH PLAIN credentials over unencrypted non-localhost links.
                return Err(InvitationEmailSendError);
            }
            let payload = format!("\x00{}\x00{}", self.username, self.password.expose_secret());
            let command = format!("AUTH PLAIN {}\r\n", BASE64.encode(payload.as_bytes()));
            send_command(&mut io, command.as_bytes()).await?;
            read_reply(&mut io, Expected::Exact(235)).await?;
        }

        let mut mail_from = format!("MAIL FROM:<{}>", self.from);
        if extensions.contains("8BITMIME") {
            mail_from.push_str(" BODY=8BITMIME");
        }
        if extensions.contains("SMTPUTF8") {
            mail_from.push_str(" SMTPUTF8");
        }
        mail_from.push_str("\r\n");
        send_command(&mut io, mail_from.as_bytes()).await?;
        read_reply(&mut io, Expected::Exact(250)).await?;

        let rcpt = format!("RCPT TO:<{recipient}>\r\n");
        send_command(&mut io, rcpt.as_bytes()).await?;
        read_reply(&mut io, Expected::Tens(25)).await?;

        send_command(&mut io, b"DATA\r\n").await?;
        read_reply(&mut io, Expected::Exact(354)).await?;

        let mut payload = dot_encode(message);
        payload.extend_from_slice(b".\r\n");
        io.write_all(&payload)
            .await
            .map_err(|_| InvitationEmailSendError)?;
        io.flush().await.map_err(|_| InvitationEmailSendError)?;
        read_reply(&mut io, Expected::Exact(250)).await?;

        send_command(&mut io, b"QUIT\r\n").await?;
        read_reply(&mut io, Expected::Exact(221)).await?;
        let _ = io.shutdown().await;
        Ok(())
    }
}

async fn ehlo_or_helo(
    io: &mut BufStream<Socket>,
) -> Result<HashSet<String>, InvitationEmailSendError> {
    send_command(io, b"EHLO localhost\r\n").await?;
    if let Ok(lines) = read_reply(io, Expected::Exact(250)).await {
        let mut extensions = HashSet::new();
        for line in lines.iter().skip(1) {
            let key = line.split(' ').next().unwrap_or("");
            if !key.is_empty() {
                extensions.insert(key.to_owned());
            }
        }
        return Ok(extensions);
    }
    // Fall back to HELO when EHLO fails (returning no extensions); the caller's
    // mandatory STARTTLS check still refuses missing STARTTLS.
    send_command(io, b"HELO localhost\r\n").await?;
    read_reply(io, Expected::Exact(250)).await?;
    Ok(HashSet::new())
}

async fn send_command(
    io: &mut BufStream<Socket>,
    command: &[u8],
) -> Result<(), InvitationEmailSendError> {
    io.write_all(command)
        .await
        .map_err(|_| InvitationEmailSendError)?;
    io.flush().await.map_err(|_| InvitationEmailSendError)
}

enum Expected {
    Exact(u16),
    Tens(u16),
}

async fn read_reply(
    io: &mut BufStream<Socket>,
    expected: Expected,
) -> Result<Vec<String>, InvitationEmailSendError> {
    let mut lines = Vec::new();
    loop {
        let mut line = Vec::with_capacity(128);
        let read = io
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| InvitationEmailSendError)?;
        if read == 0 || line.len() > MAX_SMTP_LINE_BYTES || line.last() != Some(&b'\n') {
            return Err(InvitationEmailSendError);
        }
        while line.last().is_some_and(|b| matches!(b, b'\r' | b'\n')) {
            line.pop();
        }
        if line.len() < 3 || !line[..3].iter().all(u8::is_ascii_digit) {
            return Err(InvitationEmailSendError);
        }
        let code: u16 = std::str::from_utf8(&line[..3])
            .ok()
            .and_then(|digits| digits.parse().ok())
            .ok_or(InvitationEmailSendError)?;
        let continued = line.get(3) == Some(&b'-');
        let message = if line.len() > 4 {
            String::from_utf8_lossy(&line[4..]).into_owned()
        } else {
            String::new()
        };
        lines.push(message);
        if lines.len() > MAX_SMTP_REPLY_LINES {
            return Err(InvitationEmailSendError);
        }
        if !continued {
            let ok = match expected {
                Expected::Exact(want) => code == want,
                Expected::Tens(want) => code / 10 == want,
            };
            return if ok {
                Ok(lines)
            } else {
                Err(InvitationEmailSendError)
            };
        }
    }
}

#[async_trait]
impl InvitationEmailSender for SmtpInvitationEmailSender {
    async fn send_invitation_verification(
        &self,
        email: &str,
        code: &str,
        expires_at: OffsetDateTime,
    ) -> Result<(), InvitationEmailSendError> {
        if !valid_smtp_mailbox(email) {
            return Err(InvitationEmailSendError);
        }
        let message = build_invitation_email_message(
            &self.from,
            email,
            code,
            expires_at,
            OffsetDateTime::now_utc(),
        );
        tokio::time::timeout(self.timeout, self.send_session(email, &message))
            .await
            .map_err(|_| InvitationEmailSendError)?
    }
}

fn build_tls_config(roots: &RootCertStore) -> Arc<ClientConfig> {
    // Use the rustls ring provider: pure Rust/C-asm crypto with musl compatibility and no OpenSSL or aws-lc-sys.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&TLS13, &TLS12])
        .expect("ring provider supports TLS 1.2 and TLS 1.3")
        .with_root_certificates(roots.clone())
        .with_no_client_auth();
    Arc::new(config)
}

/// Shared strict validation for TOML `invitation_smtp_*` and SMTP sender construction.
pub(crate) fn validate_smtp_config(
    config: &SmtpEmailConfig,
) -> Result<(String, u16), SmtpEmailError> {
    let (host, port) = split_smtp_address(&config.address)?;
    if !valid_smtp_mailbox(&config.from) {
        return Err(SmtpEmailError::InvalidFrom);
    }
    if !matches!(config.tls_mode.as_str(), "starttls" | "implicit" | "off") {
        return Err(SmtpEmailError::InvalidTlsMode);
    }
    if config.username.is_empty() != config.password.expose_secret().is_empty() {
        return Err(SmtpEmailError::CredentialsIncomplete);
    }
    if config.username.contains(['\r', '\n', '\0']) {
        return Err(SmtpEmailError::InvalidUsername);
    }
    if config.timeout.is_zero() {
        return Err(SmtpEmailError::InvalidTimeout);
    }
    Ok((host, port))
}

fn split_smtp_address(address: &str) -> Result<(String, u16), SmtpEmailError> {
    if address.is_empty() || address.len() > 512 || address.contains([' ', '\t', '\r', '\n', '\0'])
    {
        return Err(SmtpEmailError::InvalidAddress);
    }
    let Some((raw_host, raw_port)) = address.rsplit_once(':') else {
        return Err(SmtpEmailError::InvalidAddress);
    };
    let host = if raw_host.starts_with('[') && raw_host.ends_with(']') {
        &raw_host[1..raw_host.len() - 1]
    } else {
        if raw_host.contains('[') || raw_host.contains(']') {
            return Err(SmtpEmailError::InvalidAddress);
        }
        raw_host
    };
    if host.is_empty() {
        return Err(SmtpEmailError::InvalidAddress);
    }
    let port: u16 = raw_port
        .parse()
        .ok()
        .filter(|port: &u16| *port >= 1)
        .ok_or(SmtpEmailError::InvalidAddress)?;
    Ok((host.to_owned(), port))
}

/// Validates a bare ASCII mailbox address (no display name or header injection).
pub(crate) fn valid_smtp_mailbox(address: &str) -> bool {
    if address.is_empty() || address.len() > 254 || address.contains([' ', '\t', '\r', '\n', '\0'])
    {
        return false;
    }
    if !address.bytes().all(|b| (33..=126).contains(&b)) {
        return false;
    }
    if address.matches('@').count() != 1 {
        return false;
    }
    if address.contains(['"', '<', '>', '(', ')', ',', ';', ':', '[', ']', '\\']) {
        return false;
    }
    let Some((local, domain)) = address.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && domain.contains('.')
        && domain
            .split('.')
            .all(|label| !label.is_empty() && !label.starts_with('-') && !label.ends_with('-'))
}

pub(crate) fn build_invitation_email_message(
    from: &str,
    recipient: &str,
    code: &str,
    expires_at: OffsetDateTime,
    sent_at: OffsetDateTime,
) -> Vec<u8> {
    let expires_utc = expires_at.to_offset(UtcOffset::UTC);
    let expires_text = format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02} UTC",
        expires_utc.year(),
        u8::from(expires_utc.month()),
        expires_utc.day(),
        expires_utc.hour(),
        expires_utc.minute(),
        expires_utc.second()
    );
    let body = format!(
        "您好：\r\n\r\n您正在使用 DSH Connect 邀请功能，本次邀请验证码为：\r\n\r\n{code}\r\n\r\n验证码有效期至：{expires_text}。\r\n请在有效期内使用。请勿将验证码或本邮件转发给任何人，也不要向任何人泄露验证码。\r\n\r\n如果这不是您的操作，请忽略本邮件。\r\n"
    );
    let encoded_body = quoted_printable_encode(body.as_bytes());
    let subject = q_encode_subject("DSH Connect 邀请验证码");

    let sent_utc = sent_at.to_offset(UtcOffset::UTC);
    const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let date_header = format!(
        "{}, {:02} {} {:04} {:02}:{:02}:{:02} +0000",
        WEEKDAYS[sent_utc.weekday().number_days_from_sunday() as usize],
        sent_utc.day(),
        MONTHS[usize::from(u8::from(sent_utc.month())) - 1],
        sent_utc.year(),
        sent_utc.hour(),
        sent_utc.minute(),
        sent_utc.second()
    );

    let header = format!(
        "From: {from}\r\nTo: {recipient}\r\nSubject: {subject}\r\nDate: {date_header}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n"
    );
    let mut message = Vec::with_capacity(header.len() + encoded_body.len());
    message.extend_from_slice(header.as_bytes());
    message.extend_from_slice(&encoded_body);
    message
}

const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

/// MIME quoted-printable encoding (RFC 2045): 76-char line limit, soft breaks,
/// and trailing space encoding.
fn quoted_printable_encode(input: &[u8]) -> Vec<u8> {
    struct Qp {
        out: Vec<u8>,
        line: [u8; 78],
        i: usize,
        cr: bool,
    }
    impl Qp {
        fn flush(&mut self) {
            self.out.extend_from_slice(&self.line[..self.i]);
            self.i = 0;
        }
        fn insert_crlf(&mut self) {
            self.line[self.i] = b'\r';
            self.line[self.i + 1] = b'\n';
            self.i += 2;
            self.flush();
        }
        fn insert_soft_break(&mut self) {
            self.line[self.i] = b'=';
            self.i += 1;
            self.insert_crlf();
        }
        fn encode_byte(&mut self, b: u8) {
            if 75_usize.saturating_sub(self.i) < 3 {
                self.insert_soft_break();
            }
            self.line[self.i] = b'=';
            self.line[self.i + 1] = HEX_UPPER[usize::from(b >> 4)];
            self.line[self.i + 2] = HEX_UPPER[usize::from(b & 0x0f)];
            self.i += 3;
        }
        fn check_last_byte(&mut self) {
            if self.i > 0 && matches!(self.line[self.i - 1], b' ' | b'\t') {
                let b = self.line[self.i - 1];
                self.i -= 1;
                self.encode_byte(b);
            }
        }
        fn write_data(&mut self, data: &[u8]) {
            for &b in data {
                if b == b'\n' || b == b'\r' {
                    if self.cr && b == b'\n' {
                        self.cr = false;
                        continue;
                    }
                    if b == b'\r' {
                        self.cr = true;
                    }
                    self.check_last_byte();
                    self.insert_crlf();
                    continue;
                }
                if self.i == 75 {
                    self.insert_soft_break();
                }
                self.line[self.i] = b;
                self.i += 1;
                self.cr = false;
            }
        }
    }

    let mut qp = Qp {
        out: Vec::new(),
        line: [0; 78],
        i: 0,
        cr: false,
    };
    // Batch consecutive unescaped printable/whitespace runs; escape other bytes individually.
    let mut batch_start = 0_usize;
    for (i, &b) in input.iter().enumerate() {
        let simple =
            (b'!'..=b'~').contains(&b) && b != b'=' || matches!(b, b' ' | b'\t' | b'\n' | b'\r');
        if simple {
            continue;
        }
        if i > batch_start {
            qp.write_data(&input[batch_start..i]);
        }
        qp.encode_byte(b);
        batch_start = i + 1;
    }
    if batch_start < input.len() {
        qp.write_data(&input[batch_start..]);
    }
    qp.check_last_byte();
    qp.flush();
    qp.out
}

fn q_encode_subject(text: &str) -> String {
    const MAX_CONTENT_LEN: usize = 75 - "=?UTF-8?q?".len() - "?=".len();
    let bytes = text.as_bytes();
    let mut out = String::from("=?UTF-8?q?");
    let mut current_len = 0_usize;
    let mut index = 0_usize;
    while index < bytes.len() {
        let byte = bytes[index];
        let (char_len, enc_len) =
            if (b' '..=b'~').contains(&byte) && !matches!(byte, b'=' | b'?' | b'_') {
                (1, 1)
            } else {
                let rune = text[index..].chars().next().expect("valid utf8 char");
                (rune.len_utf8(), 3 * rune.len_utf8())
            };
        if current_len + enc_len > MAX_CONTENT_LEN {
            out.push_str("?= =?UTF-8?q?");
            current_len = 0;
        }
        let slice = &bytes[index..index + char_len];
        for &b in slice {
            match b {
                b' ' => out.push('_'),
                b'!'..=b'~' if !matches!(b, b'=' | b'?' | b'_') => out.push(char::from(b)),
                _ => {
                    out.push('=');
                    out.push(char::from(HEX_UPPER[usize::from(b >> 4)]));
                    out.push(char::from(HEX_UPPER[usize::from(b & 0x0f)]));
                }
            }
        }
        current_len += enc_len;
        index += char_len;
    }
    out.push_str("?=");
    out
}

fn dot_encode(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + 64);
    let mut at_line_start = true;
    let mut previous_cr = false;
    for &b in message {
        if at_line_start && b == b'.' {
            out.push(b'.');
        }
        if b == b'\n' {
            if !previous_cr {
                out.push(b'\r');
            }
            out.push(b'\n');
            at_line_start = true;
            previous_cr = false;
            continue;
        }
        previous_cr = b == b'\r';
        at_line_start = false;
        out.push(b);
    }
    match (at_line_start, previous_cr) {
        (true, false) => {} // Already ended with CRLF.
        (_, true) => out.push(b'\n'),
        _ => out.extend_from_slice(b"\r\n"),
    }
    out
}

enum Socket {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

impl AsyncRead for Socket {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Socket::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            Socket::Tls(stream) => Pin::new(stream.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Socket {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Socket::Plain(stream) => Pin::new(stream).poll_write(cx, data),
            Socket::Tls(stream) => Pin::new(stream.as_mut()).poll_write(cx, data),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Socket::Plain(stream) => Pin::new(stream).poll_flush(cx),
            Socket::Tls(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Socket::Plain(stream) => Pin::new(stream).poll_shutdown(cx),
            Socket::Tls(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        build_invitation_email_message, q_encode_subject, quoted_printable_encode,
        split_smtp_address, valid_smtp_mailbox,
    };
    use time::OffsetDateTime;

    #[test]
    fn subject_q_encoding_matches_go_golden() {
        assert_eq!(
            q_encode_subject("DSH Connect 邀请验证码"),
            "=?UTF-8?q?DSH_Connect_=E9=82=80=E8=AF=B7=E9=AA=8C=E8=AF=81=E7=A0=81?="
        );
    }

    #[test]
    fn quoted_printable_matches_go_golden_bytes() {
        let body = "您好：\r\n\r\n您正在使用 DSH Connect 邀请功能，本次邀请验证码为：\r\n\r\n739164\r\n\r\n验证码有效期至：2026-12-20 20:30:00 CST。\r\n请在有效期内使用。请勿将验证码或本邮件转发给任何人，也不要向任何人泄露验证码。\r\n\r\n如果这不是您的操作，请忽略本邮件。\r\n";
        let encoded = String::from_utf8(quoted_printable_encode(body.as_bytes())).unwrap();
        let expected = concat!(
            "=E6=82=A8=E5=A5=BD=EF=BC=9A\r\n\r\n=E6=82=A8=E6=AD=A3=E5=9C=A8=E4=BD=BF=E7=94=A8 DSH Connect =E9=82=80=E8=AF=\r\n",
            "=B7=E5=8A=9F=E8=83=BD=EF=BC=8C=E6=9C=AC=E6=AC=A1=E9=82=80=E8=AF=B7=E9=AA=8C=\r\n",
            "=E8=AF=81=E7=A0=81=E4=B8=BA=EF=BC=9A\r\n\r\n739164\r\n\r\n=E9=AA=8C=E8=AF=81=E7=A0=81=E6=9C=89=E6=95=88=E6=9C=9F=E8=87=B3=EF=BC=9A202=\r\n",
            "6-12-20 20:30:00 CST=E3=80=82\r\n=E8=AF=B7=E5=9C=A8=E6=9C=89=E6=95=88=E6=9C=9F=E5=86=85=E4=BD=BF=E7=94=A8=E3=\r\n",
            "=80=82=E8=AF=B7=E5=8B=BF=E5=B0=86=E9=AA=8C=E8=AF=81=E7=A0=81=E6=88=96=E6=9C=\r\n",
            "=AC=E9=82=AE=E4=BB=B6=E8=BD=AC=E5=8F=91=E7=BB=99=E4=BB=BB=E4=BD=95=E4=BA=BA=\r\n",
            "=EF=BC=8C=E4=B9=9F=E4=B8=8D=E8=A6=81=E5=90=91=E4=BB=BB=E4=BD=95=E4=BA=BA=E6=\r\n",
            "=B3=84=E9=9C=B2=E9=AA=8C=E8=AF=81=E7=A0=81=E3=80=82\r\n\r\n=E5=A6=82=E6=9E=9C=E8=BF=99=E4=B8=8D=E6=98=AF=E6=82=A8=E7=9A=84=E6=93=8D=E4=\r\n",
            "=BD=9C=EF=BC=8C=E8=AF=B7=E5=BF=BD=E7=95=A5=E6=9C=AC=E9=82=AE=E4=BB=B6=E3=80=\r\n=82\r\n"
        );
        assert_eq!(encoded, expected);
    }

    #[test]
    fn message_headers_and_expiry_format_match_go() {
        let expires = OffsetDateTime::from_unix_timestamp(1_793_000_000).unwrap();
        let message = String::from_utf8(build_invitation_email_message(
            "invitations@example.com",
            "new-member@example.com",
            "739164",
            expires,
            OffsetDateTime::from_unix_timestamp(1_793_000_000).unwrap(),
        ))
        .unwrap();
        assert!(message.starts_with("From: invitations@example.com\r\nTo: new-member@example.com\r\nSubject: =?UTF-8?q?DSH_Connect_"));
        assert!(message.contains("\r\nDate: "));
        assert!(!message.contains(" GMT"));
        assert!(message.contains("MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n"));
    }

    #[test]
    fn smtp_address_and_mailbox_validation_match_go() {
        assert_eq!(
            split_smtp_address("127.0.0.1:2525").unwrap(),
            ("127.0.0.1".to_owned(), 2525)
        );
        assert_eq!(
            split_smtp_address("[::1]:25").unwrap(),
            ("::1".to_owned(), 25)
        );
        for bad in [
            "",
            "localhost",
            "localhost:smtp",
            "localhost:0",
            "localhost:65536",
            "localhost:25\r\nBcc: x@y.z",
        ] {
            assert!(split_smtp_address(bad).is_err(), "accepted {bad:?}");
        }
        assert!(valid_smtp_mailbox("invitations@example.com"));
        assert!(valid_smtp_mailbox("user+tag@sub.example.co"));
        for bad in [
            "",
            "Invites <invitations@example.com>",
            "invitations@example.com\r\nBcc: victim@example.com",
            "a b@example.com",
            "a@@example.com",
            "a@localhost",
        ] {
            assert!(!valid_smtp_mailbox(bad), "accepted {bad:?}");
        }
    }
}
