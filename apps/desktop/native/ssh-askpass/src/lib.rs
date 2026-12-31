//! One-shot `SSH_ASKPASS` helper core.
//!
//! Protocol (JSON Lines over a private Unix domain socket, never a shell):
//! - Reads UDS path from `DSH_SSH_ASKPASS_SOCKET` and one-time capability from
//!   `DSH_SSH_ASKPASS_CAPABILITY`. Both must be present and valid (fail closed).
//! - Sends exactly one line:
//!   `{"version":1,"type":"request","capability":"...","prompt":"..."}\n`
//! - Accepts exactly one newline-terminated reply line:
//!   `{"version":1,"type":"secret","secret":"..."}` or `{"version":1,"type":"cancel"}`.
//! - Only `Ok(secret)` is ever written to stdout (by `main`), followed by one `\n`.
//!   Cancel and every error produce zero stdout bytes, non-zero exit status and a
//!   fixed static stderr line (never prompt, secret, capability or socket path).

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const ENV_SOCKET: &str = "DSH_SSH_ASKPASS_SOCKET";
pub const ENV_CAPABILITY: &str = "DSH_SSH_ASKPASS_CAPABILITY";
/// Test-only timeout override (ms). Supervisor `env_clear` + whitelist never
/// forwards this variable to OpenSSH or to the askpass child.
pub const ENV_TIMEOUT_MS: &str = "DSH_SSH_ASKPASS_TIMEOUT_MS";

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_CAPABILITY_BYTES: usize = 128;
pub const MAX_PROMPT_BYTES: usize = 4096;
pub const MAX_SECRET_BYTES: usize = 4096;
pub const MAX_RESPONSE_LINE_BYTES: usize = 64 * 1024;
pub const MAX_REQUEST_LINE_BYTES: usize = 64 * 1024;
/// macOS `sun_path` is 104 bytes; match supervisor's conservative 100-byte cap.
pub const MAX_SOCKET_PATH_BYTES: usize = 100;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_millis(55_000);
pub const MIN_TIMEOUT_MS: u64 = 50;
pub const MAX_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    Cancelled,
    InvalidArguments,
    InvalidEnvironment,
    SocketRejected,
    ConnectFailed,
    TimedOut,
    ProtocolError,
    IoFailed,
}

impl Failure {
    pub fn exit_code(self) -> i32 {
        match self {
            Self::Cancelled => 1,
            _ => 2,
        }
    }

    /// Fixed static strings only — never interpolate runtime data or OS errors.
    pub fn stderr_message(self) -> &'static str {
        match self {
            Self::Cancelled => "ssh-askpass: cancelled\n",
            Self::InvalidArguments => "ssh-askpass: invalid arguments\n",
            Self::InvalidEnvironment => "ssh-askpass: invalid environment\n",
            Self::SocketRejected => "ssh-askpass: socket verification failed\n",
            Self::ConnectFailed => "ssh-askpass: connection failed\n",
            Self::TimedOut => "ssh-askpass: request timed out\n",
            Self::ProtocolError => "ssh-askpass: protocol error\n",
            Self::IoFailed => "ssh-askpass: transport failed\n",
        }
    }

    pub const ALL_STATIC_MESSAGES: [&'static str; 8] = [
        "ssh-askpass: cancelled\n",
        "ssh-askpass: invalid arguments\n",
        "ssh-askpass: invalid environment\n",
        "ssh-askpass: socket verification failed\n",
        "ssh-askpass: connection failed\n",
        "ssh-askpass: request timed out\n",
        "ssh-askpass: protocol error\n",
        "ssh-askpass: transport failed\n",
    ];
}

/// Holds one-shot capability; intentionally no `Debug` derive so capability is
/// never formatted into logs/panics by accident.
pub struct Config {
    pub socket_path: PathBuf,
    pub capability: String,
    pub prompt: String,
    pub timeout: Duration,
}

pub fn parse_prompt_args<I>(args: I) -> Result<String, Failure>
where
    I: IntoIterator<Item = OsString>,
{
    let mut it = args.into_iter();
    let prompt = match it.next() {
        None => String::new(),
        Some(first) => {
            if it.next().is_some() {
                return Err(Failure::InvalidArguments);
            }
            first.into_string().map_err(|_| Failure::InvalidArguments)?
        }
    };
    if prompt.len() > MAX_PROMPT_BYTES || prompt.contains('\0') {
        return Err(Failure::InvalidArguments);
    }
    Ok(prompt)
}

pub fn validate_capability(cap: &str) -> Result<(), Failure> {
    if cap.is_empty() || cap.len() > MAX_CAPABILITY_BYTES {
        return Err(Failure::InvalidEnvironment);
    }
    if !cap
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(Failure::InvalidEnvironment);
    }
    Ok(())
}

pub fn parse_socket_path(raw: &OsStr) -> Result<PathBuf, Failure> {
    let bytes = raw.as_bytes();
    if bytes.len() < 2
        || bytes.len() > MAX_SOCKET_PATH_BYTES
        || !bytes.starts_with(b"/")
        || bytes.iter().any(|b| *b < 0x20 || *b == 0x7f)
    {
        return Err(Failure::InvalidEnvironment);
    }
    Ok(PathBuf::from(OsString::from_vec(bytes.to_vec())))
}

pub fn parse_timeout_override(raw: Option<&OsStr>) -> Duration {
    let Some(raw) = raw else {
        return DEFAULT_TIMEOUT;
    };
    let Some(ms) = raw
        .to_str()
        .and_then(|s| s.parse::<u64>().ok())
        .map(|ms| ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
    else {
        return DEFAULT_TIMEOUT;
    };
    Duration::from_millis(ms)
}

#[derive(Serialize)]
struct RequestLine<'a> {
    version: u32,
    #[serde(rename = "type")]
    kind: &'static str,
    capability: &'a str,
    prompt: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResponseLine {
    version: u32,
    #[serde(rename = "type")]
    kind: ResponseKind,
    secret: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ResponseKind {
    Secret,
    Cancel,
}

/// Parses exactly one response line (without trailing `\n`).
/// Never returns secret bytes on cancel or on any validation error.
pub fn parse_response_line(line: &[u8]) -> Result<String, Failure> {
    let reply: ResponseLine = serde_json::from_slice(line).map_err(|_| Failure::ProtocolError)?;
    if reply.version != PROTOCOL_VERSION {
        return Err(Failure::ProtocolError);
    }
    match reply.kind {
        ResponseKind::Cancel => {
            if reply.secret.is_some() {
                return Err(Failure::ProtocolError);
            }
            Err(Failure::Cancelled)
        }
        ResponseKind::Secret => {
            let secret = reply.secret.ok_or(Failure::ProtocolError)?;
            if !is_valid_secret(&secret) {
                return Err(Failure::ProtocolError);
            }
            Ok(secret)
        }
    }
}

fn is_valid_secret(secret: &str) -> bool {
    !secret.is_empty() && secret.len() <= MAX_SECRET_BYTES && !secret.contains(['\n', '\r', '\0'])
}

fn check_socket_metadata(path: &Path) -> Result<(u64, u64), Failure> {
    let md = fs::symlink_metadata(path).map_err(|_| Failure::SocketRejected)?;
    let euid = unsafe { libc::geteuid() };
    // symlink_metadata never follows symlinks: a symlink reports is_socket() == false.
    if !md.file_type().is_socket() || md.uid() != euid || md.mode() & 0o077 != 0 {
        return Err(Failure::SocketRejected);
    }
    Ok((md.dev(), md.ino()))
}

#[cfg(any(
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn peer_euid(fd: RawFd) -> Option<u32> {
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    if unsafe { libc::getpeereid(fd, &mut euid, &mut egid) } == 0 {
        Some(euid)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn peer_euid(fd: RawFd) -> Option<u32> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc == 0 {
        Some(cred.uid)
    } else {
        None
    }
}

#[cfg(not(any(
    target_vendor = "apple",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "linux"
)))]
compile_error!("ssh-askpass supports macOS, BSD and Linux only");

fn poll_fd(fd: RawFd, events: libc::c_short, deadline: Instant) -> Result<libc::c_short, Failure> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(Failure::TimedOut);
        }
        let remaining_ms = deadline.duration_since(now).as_millis();
        let slice_ms = remaining_ms.clamp(1, 1000) as libc::c_int;
        let mut pfd = libc::pollfd {
            fd,
            events,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, slice_ms) };
        if rc > 0 {
            if pfd.revents & libc::POLLNVAL != 0 {
                return Err(Failure::IoFailed);
            }
            return Ok(pfd.revents);
        } else if rc == 0 {
            continue;
        } else {
            let err = io::Error::last_os_error();
            if err.kind() != io::ErrorKind::Interrupted {
                return Err(Failure::IoFailed);
            }
        }
    }
}

fn connect_unix_nonblocking(path: &Path, deadline: Instant) -> Result<UnixStream, Failure> {
    let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return Err(Failure::ConnectFailed);
    }
    let stream = unsafe { UnixStream::from_raw_fd(fd) };

    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(Failure::ConnectFailed);
    }
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(Failure::ConnectFailed);
    }

    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    unsafe {
        let one: libc::c_int = 1;
        libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_NOSIGPIPE,
            (&one as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
    }

    let bytes = path.as_os_str().as_bytes();
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if bytes.is_empty() || bytes.len() >= addr.sun_path.len() {
        return Err(Failure::InvalidEnvironment);
    }
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (dst, src) in addr.sun_path.iter_mut().zip(bytes.iter()) {
        *dst = *src as libc::c_char;
    }
    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd"
    ))]
    {
        addr.sun_len = std::mem::size_of::<libc::sockaddr_un>() as u8;
    }
    let sun_len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;

    loop {
        let rc = unsafe {
            libc::connect(
                fd,
                (&addr as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
                sun_len,
            )
        };
        if rc == 0 {
            return Ok(stream);
        }
        let err = io::Error::last_os_error();
        let raw = err.raw_os_error().unwrap_or(0);
        if raw == libc::EISCONN {
            return Ok(stream);
        }
        if matches!(raw, libc::EINPROGRESS | libc::EINTR | libc::EAGAIN) {
            poll_fd(fd, libc::POLLOUT, deadline)?;
            let mut so_err: libc::c_int = 0;
            let mut slen = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
            let grc = unsafe {
                libc::getsockopt(
                    fd,
                    libc::SOL_SOCKET,
                    libc::SO_ERROR,
                    (&mut so_err as *mut libc::c_int).cast(),
                    &mut slen,
                )
            };
            if grc != 0 {
                return Err(Failure::ConnectFailed);
            }
            if so_err == 0 {
                return Ok(stream);
            }
            if so_err != libc::EINPROGRESS {
                return Err(Failure::ConnectFailed);
            }
            continue;
        }
        return Err(Failure::ConnectFailed);
    }
}

fn write_all_deadline(
    stream: &mut UnixStream,
    data: &[u8],
    deadline: Instant,
) -> Result<(), Failure> {
    let mut written = 0;
    while written < data.len() {
        if Instant::now() >= deadline {
            return Err(Failure::TimedOut);
        }
        match stream.write(&data[written..]) {
            Ok(0) => return Err(Failure::IoFailed),
            Ok(n) => written += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                poll_fd(stream.as_raw_fd(), libc::POLLOUT, deadline)?;
            }
            Err(_) => return Err(Failure::IoFailed),
        }
    }
    Ok(())
}

fn read_line_deadline(stream: &mut UnixStream, deadline: Instant) -> Result<Vec<u8>, Failure> {
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            if pos > MAX_RESPONSE_LINE_BYTES {
                return Err(Failure::ProtocolError);
            }
            return Ok(buf[..pos].to_vec());
        }
        if buf.len() > MAX_RESPONSE_LINE_BYTES {
            return Err(Failure::ProtocolError);
        }
        if Instant::now() >= deadline {
            return Err(Failure::TimedOut);
        }
        match stream.read(&mut chunk) {
            Ok(0) => return Err(Failure::IoFailed),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                poll_fd(stream.as_raw_fd(), libc::POLLIN, deadline)?;
            }
            Err(_) => return Err(Failure::IoFailed),
        }
    }
}

/// Performs one request on a fresh UDS connection. Never retries, never invokes
/// a shell and returns the secret string only after full response validation.
pub fn execute(config: &Config) -> Result<String, Failure> {
    validate_capability(&config.capability).map_err(|_| Failure::InvalidEnvironment)?;
    if config.prompt.len() > MAX_PROMPT_BYTES || config.prompt.contains('\0') {
        return Err(Failure::InvalidArguments);
    }
    parse_socket_path(config.socket_path.as_os_str())?;

    let deadline = Instant::now() + config.timeout;
    let before = check_socket_metadata(&config.socket_path)?;
    let mut stream = connect_unix_nonblocking(&config.socket_path, deadline)?;

    // Authenticate the peer before sending capability or prompt over the socket.
    let our_euid = unsafe { libc::geteuid() };
    if peer_euid(stream.as_raw_fd()) != Some(our_euid) {
        return Err(Failure::SocketRejected);
    }
    let after = check_socket_metadata(&config.socket_path)?;
    if before != after {
        return Err(Failure::SocketRejected);
    }

    let mut line = serde_json::to_vec(&RequestLine {
        version: PROTOCOL_VERSION,
        kind: "request",
        capability: &config.capability,
        prompt: &config.prompt,
    })
    .map_err(|_| Failure::ProtocolError)?;
    line.push(b'\n');
    if line.len() > MAX_REQUEST_LINE_BYTES {
        return Err(Failure::ProtocolError);
    }
    write_all_deadline(&mut stream, &line, deadline)?;
    let response_line = read_line_deadline(&mut stream, deadline)?;
    parse_response_line(&response_line)
}

pub fn run_from_process() -> Result<String, Failure> {
    let prompt = parse_prompt_args(std::env::args_os().skip(1))?;
    let socket_raw = std::env::var_os(ENV_SOCKET).ok_or(Failure::InvalidEnvironment)?;
    let socket_path = parse_socket_path(&socket_raw)?;
    let capability = std::env::var(ENV_CAPABILITY).map_err(|_| Failure::InvalidEnvironment)?;
    validate_capability(&capability)?;
    let timeout_raw = std::env::var_os(ENV_TIMEOUT_MS);
    let timeout = parse_timeout_override(timeout_raw.as_deref());
    execute(&Config {
        socket_path,
        capability,
        prompt,
        timeout,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, DirBuilder, File};
    use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};
    use std::os::unix::net::UnixListener;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;

    const DUMMY_CAP: &str = "0123456789abcdef0123456789abcdef";

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = PathBuf::from(format!("/tmp/dsh-askpass-ut-{}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            DirBuilder::new().mode(0o700).create(&dir).unwrap();
            Self(dir)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn bind_private_socket(dir: &TempDir, name: &str) -> (UnixListener, PathBuf) {
        let path = dir.path(name);
        let listener = UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        (listener, path)
    }

    fn base_config(socket_path: PathBuf) -> Config {
        Config {
            socket_path,
            capability: DUMMY_CAP.to_owned(),
            prompt: "alice@example's password: ".to_owned(),
            timeout: Duration::from_millis(500),
        }
    }

    #[test]
    fn prompt_args_accepts_zero_or_one_rejects_more_and_non_utf8() {
        assert_eq!(parse_prompt_args(Vec::<OsString>::new()).unwrap(), "");
        assert_eq!(
            parse_prompt_args([OsString::from("pass: \"x\" $(id)")]).unwrap(),
            "pass: \"x\" $(id)"
        );
        assert_eq!(
            parse_prompt_args([OsString::from("one"), OsString::from("two")]),
            Err(Failure::InvalidArguments)
        );
        assert_eq!(
            parse_prompt_args([OsString::from_vec(vec![0xff, 0xfe])]),
            Err(Failure::InvalidArguments)
        );
        assert_eq!(
            parse_prompt_args([OsString::from("x".repeat(MAX_PROMPT_BYTES + 1))]),
            Err(Failure::InvalidArguments)
        );
    }

    #[test]
    fn capability_rules_match_supervisor_charset_and_length() {
        assert!(validate_capability(DUMMY_CAP).is_ok());
        assert!(validate_capability("a").is_ok());
        assert!(validate_capability("Ab-1_9").is_ok());
        assert!(validate_capability(&"A".repeat(128)).is_ok());
        for bad in [
            "",
            "has space",
            "bad\nline",
            "bad;$(id)",
            "中文",
            "A".repeat(129).as_str(),
        ] {
            assert_eq!(
                validate_capability(bad),
                Err(Failure::InvalidEnvironment),
                "must reject invalid capability"
            );
        }
    }

    #[test]
    fn socket_path_rules_reject_relative_long_and_control_bytes() {
        assert!(parse_socket_path(OsStr::new("/tmp/a.sock")).is_ok());
        for bad in [
            "",
            "/",
            "tmp/a.sock",
            "relative.sock",
            "/tmp/bad\n.sock",
            "/tmp/bad\t.sock",
        ] {
            assert_eq!(
                parse_socket_path(OsStr::new(bad)),
                Err(Failure::InvalidEnvironment)
            );
        }
        let long = format!("/tmp/{}.sock", "a".repeat(120));
        assert_eq!(
            parse_socket_path(OsStr::new(&long)),
            Err(Failure::InvalidEnvironment)
        );
    }

    #[test]
    fn timeout_override_clamps_and_defaults() {
        assert_eq!(parse_timeout_override(None), DEFAULT_TIMEOUT);
        assert_eq!(
            parse_timeout_override(Some(OsStr::new("bad"))),
            DEFAULT_TIMEOUT
        );
        assert_eq!(
            parse_timeout_override(Some(OsStr::new("1"))),
            Duration::from_millis(MIN_TIMEOUT_MS)
        );
        assert_eq!(
            parse_timeout_override(Some(OsStr::new("99999999"))),
            Duration::from_millis(MAX_TIMEOUT_MS)
        );
        assert_eq!(
            parse_timeout_override(Some(OsStr::new("250"))),
            Duration::from_millis(250)
        );
    }

    #[test]
    fn response_parser_strict_fields_version_and_secret_rules() {
        let ok = parse_response_line(
            r#"{"version":1,"type":"secret","secret":"p@ss\"word\\$`x`秘密"}"#.as_bytes(),
        )
        .unwrap();
        assert_eq!(ok, "p@ss\"word\\$`x`秘密");

        assert_eq!(
            parse_response_line(br#"{"version":1,"type":"cancel"}"#),
            Err(Failure::Cancelled)
        );
        assert_eq!(Failure::Cancelled.exit_code(), 1);
        assert_eq!(Failure::ProtocolError.exit_code(), 2);

        let bad_lines: &[&[u8]] = &[
            br#"{"version":2,"type":"secret","secret":"dummy-s"}"#,
            br#"{"version":1,"type":"response","ok":true,"secret":"dummy-s"}"#,
            br#"{"version":1,"type":"secret","secret":"dummy-s","extra":1}"#,
            br#"{"version":1,"type":"secret"}"#,
            br#"{"version":1,"type":"secret","secret":null}"#,
            br#"{"version":1,"type":"secret","secret":""}"#,
            br#"{"version":1,"type":"cancel","secret":"sneaky-dummy"}"#,
            br#"{"version":1,"type":"secret","secret":"line1\nline2"}"#,
            br#"{"version":1,"type":"secret","secret":"line1\rline2"}"#,
            br#"{"version":1,"type":"secret","secret":"nul\0byte"}"#,
            br#"{"version":1,"type":"secret","secret":"a"} {"version":1,"type":"secret","secret":"b"}"#,
            b"not json",
            b"\xff\xfe",
            br#"{"version":1,"type":"secret","secret":"unterminated"#,
        ];
        for line in bad_lines {
            assert_eq!(
                parse_response_line(line),
                Err(Failure::ProtocolError),
                "expected ProtocolError for invalid line"
            );
        }

        let too_long = format!(
            "{{\"version\":1,\"type\":\"secret\",\"secret\":\"{}\"}}",
            "a".repeat(MAX_SECRET_BYTES + 1)
        );
        assert_eq!(
            parse_response_line(too_long.as_bytes()),
            Err(Failure::ProtocolError)
        );
        // 4096 bytes is still accepted.
        let max_ok = format!(
            "{{\"version\":1,\"type\":\"secret\",\"secret\":\"{}\"}}",
            "a".repeat(MAX_SECRET_BYTES)
        );
        assert!(parse_response_line(max_ok.as_bytes()).is_ok());
        for msg in Failure::ALL_STATIC_MESSAGES {
            assert!(msg.starts_with("ssh-askpass: ") && msg.ends_with('\n'));
            assert!(msg.len() < 64);
            assert!(!msg.contains(DUMMY_CAP));
        }
    }

    #[test]
    fn socket_metadata_enforces_owner_socket_type_and_private_mode() {
        let dir = TempDir::new();
        let (listener, good) = bind_private_socket(&dir, "good.sock");
        assert!(check_socket_metadata(&good).is_ok());

        fs::set_permissions(&good, fs::Permissions::from_mode(0o666)).unwrap();
        assert_eq!(check_socket_metadata(&good), Err(Failure::SocketRejected));
        fs::set_permissions(&good, fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(check_socket_metadata(&good), Err(Failure::SocketRejected));
        drop(listener);
        let _ = fs::remove_file(&good);

        let (l2, s2) = bind_private_socket(&dir, "link-target.sock");
        fs::set_permissions(&s2, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(check_socket_metadata(&s2).is_ok());
        let link = dir.path("link.sock");
        symlink(&s2, &link).unwrap();
        assert_eq!(check_socket_metadata(&link), Err(Failure::SocketRejected));
        drop(l2);

        let regular = dir.path("regular.sock");
        File::create(&regular).unwrap();
        fs::set_permissions(&regular, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            check_socket_metadata(&regular),
            Err(Failure::SocketRejected)
        );
    }

    #[test]
    fn execute_valid_secret_and_cancel_over_real_uds() {
        let dir = TempDir::new();
        let (listener, path) = bind_private_socket(&dir, "ok.sock");
        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut line = Vec::new();
            let mut b = [0u8; 1];
            loop {
                conn.read_exact(&mut b).unwrap();
                if b[0] == b'\n' {
                    break;
                }
                line.push(b[0]);
            }
            let v: serde_json::Value = serde_json::from_slice(&line).unwrap();
            assert_eq!(v["version"], serde_json::json!(1));
            assert_eq!(v["type"], serde_json::json!("request"));
            assert_eq!(v["capability"], serde_json::json!(DUMMY_CAP));
            assert_eq!(v["prompt"], serde_json::json!("alice@example's password: "));
            conn.write_all(b"{\"version\":1,\"type\":\"secret\",\"secret\":\"dummy-sec-42\"}\n")
                .unwrap();
        });
        let got = execute(&base_config(path)).unwrap();
        assert_eq!(got, "dummy-sec-42");
        server.join().unwrap();

        let (l2, p2) = bind_private_socket(&dir, "cancel.sock");
        let server2 = thread::spawn(move || {
            let (mut conn, _) = l2.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = conn.read(&mut buf).unwrap();
            conn.write_all(b"{\"version\":1,\"type\":\"cancel\"}\n")
                .unwrap();
        });
        assert_eq!(execute(&base_config(p2)), Err(Failure::Cancelled));
        server2.join().unwrap();
    }

    #[test]
    fn execute_rejects_world_accessible_socket_before_sending_anything() {
        let dir = TempDir::new();
        let (listener, path) = bind_private_socket(&dir, "open.sock");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let cfg = base_config(path);
        assert_eq!(execute(&cfg), Err(Failure::SocketRejected));
        assert!(
            listener.accept().is_err(),
            "helper must not connect to 0666 socket"
        );
    }

    #[test]
    fn execute_bounds_trickling_server_by_absolute_deadline() {
        let dir = TempDir::new();
        let (listener, path) = bind_private_socket(&dir, "trickle.sock");
        let server = thread::spawn(move || {
            if let Ok((mut conn, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = conn.read(&mut buf);
                // Drip partial JSON for far longer than the client's deadline.
                for _ in 0..30 {
                    if conn.write_all(b" ").is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
            }
        });
        let mut cfg = base_config(path);
        cfg.timeout = Duration::from_millis(120);
        let start = Instant::now();
        assert_eq!(execute(&cfg), Err(Failure::TimedOut));
        assert!(start.elapsed() < Duration::from_millis(500));
        server.join().unwrap();
    }
}
