//! Core supervisor state machine and single-threaded non-blocking reactor.

use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::fs::{self, DirBuilder, Permissions};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::io::IntoRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::argv::{
    apply_env_clear_and_set, apply_home_override, build_channel_args, build_master_args,
    build_master_check_args, build_openssh_env, MasterAuthMode,
};
use crate::bridge::{BridgeNotice, BridgeSource, DataBridge};
use crate::classify::{
    classify_channel_error, classify_master_error, parse_master_pid, StderrRing,
};
use crate::error::*;
use crate::parent_watch::ParentWatcher;
use crate::protocol::{
    error_response, parse_request_line, serialize_line, success_response, CheckParams,
    ControlRequest, FramedLine, LineFramer, RequestId, ShutdownParams, StartChannelParams,
    StopParams, ValidatedMaster, PROTOCOL_VERSION,
};
use crate::sys::{
    close_fd, close_opt_fd, configure_fd, create_nonblocking_pipe, kill_group, random_hex_token,
    read_nonblocking, register_pgid, set_cloexec, set_nonblock, take_last_signal, unregister_pgid,
    write_nonblocking,
};
use crate::validate::{validate_control_path_bytes, validate_unix_socket_path_bytes};

const MAX_STDOUT_QUEUE_BYTES: usize = 2 * 1024 * 1024;
const MAX_STDIN_READ_PER_TICK: usize = 8192;
const LISTEN_BACKLOG: libc::c_int = 16;
const MAX_ACCEPT_PER_TICK: usize = 16;
const DEFAULT_CHECK_TIMEOUT: Duration = Duration::from_millis(1500);

#[cfg(target_os = "macos")]
fn set_sun_len(addr: &mut libc::sockaddr_un, len: u8) {
    addr.sun_len = len;
}

#[cfg(not(target_os = "macos"))]
fn set_sun_len(_addr: &mut libc::sockaddr_un, _len: u8) {}

#[derive(Debug, Clone)]
pub struct SupervisorOptions {
    pub ssh_path: PathBuf,
    pub runtime_dir: Option<PathBuf>,
    pub home: Option<String>,
    pub parent_pid: i32,
    pub check_getppid: bool,
    pub sigterm_grace: Duration,
    pub max_channels: usize,
    pub max_channels_per_master: usize,
    pub max_channel_rate_per_sec: usize,
    pub data_handshake_timeout: Duration,
    pub check_timeout: Duration,
    pub control_poll_ms: i32,
}

impl Default for SupervisorOptions {
    fn default() -> Self {
        Self {
            ssh_path: PathBuf::from("/usr/bin/ssh"),
            runtime_dir: None,
            home: std::env::var("HOME").ok(),
            parent_pid: unsafe { libc::getppid() },
            check_getppid: true,
            sigterm_grace: Duration::from_millis(1000),
            max_channels: 256,
            max_channels_per_master: 64,
            max_channel_rate_per_sec: 120,
            data_handshake_timeout: Duration::from_secs(15),
            check_timeout: DEFAULT_CHECK_TIMEOUT,
            control_poll_ms: 50,
        }
    }
}

struct ChannelTerm {
    reason: &'static str,
    sigterm_at: Instant,
    sigkill_at: Instant,
    sigterm_sent: bool,
    sigkill_sent: bool,
    sigkill_sent_at: Option<Instant>,
}

struct ChannelRecord {
    handle: u32,
    channel_id: String,
    attempt_id: String,
    generation: Option<u64>,
    pid: u32,
    child: Child,
    stderr_fd: Option<libc::c_int>,
    stderr: StderrRing,
    term: Option<ChannelTerm>,
}

struct MasterRecord {
    attempt_id: String,
    generation: Option<u64>,
    pid: u32,
    child: Child,
    spec: crate::argv::ConnectionSpec,
    control_path: PathBuf,
    attempt_dir: PathBuf,
    stderr_fd: Option<libc::c_int>,
    stderr: StderrRing,
    stopping: bool,
}

enum PollSource {
    Stdin,
    Stdout,
    DataListener,
    SignalPipe,
    Kqueue,
    Bridge(BridgeSource),
    ChannelStderr(u32),
    MasterStderr(String),
}

pub struct Supervisor {
    opts: SupervisorOptions,
    session_dir: PathBuf,
    data_socket_path: PathBuf,
    listener_fd: Option<libc::c_int>,
    signal_pipe_r: Option<libc::c_int>,
    signal_pipe_w: Option<libc::c_int>,
    parent_watcher: ParentWatcher,
    line_framer: LineFramer,
    stdout_out: Vec<u8>,
    stdout_pos: usize,
    bridge: DataBridge,
    masters: HashMap<String, MasterRecord>,
    channels: HashMap<u32, ChannelRecord>,
    channel_by_id: HashMap<String, u32>,
    recent_channel_spawns: VecDeque<(String, Instant)>,
    stdin_eof: bool,
    shutting_down: bool,
    cleaned_up: bool,
    exit_code: Option<i32>,
}

fn push_poll(
    pollfds: &mut Vec<libc::pollfd>,
    sources: &mut Vec<PollSource>,
    fd: libc::c_int,
    events: i16,
    src: PollSource,
) {
    pollfds.push(libc::pollfd {
        fd,
        events,
        revents: 0,
    });
    sources.push(src);
}

fn is_expected_private_dir(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(md) => {
            md.is_dir()
                && !md.file_type().is_symlink()
                && md.mode() & 0o777 == 0o700
                && md.uid() == unsafe { libc::geteuid() }
        }
        Err(_) => false,
    }
}

fn create_private_subdir(parent: &Path, prefix: char) -> io::Result<PathBuf> {
    for _ in 0..32 {
        let suffix = random_hex_token()?;
        let name = format!("{prefix}{}", &suffix[..10]);
        let dir = parent.join(name);
        match DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => {
                fs::set_permissions(&dir, Permissions::from_mode(0o700))?;
                if is_expected_private_dir(&dir) {
                    return Ok(dir);
                }
                let _ = fs::remove_dir(&dir);
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "created directory failed permission/owner verification",
                ));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "exhausted private directory name attempts",
    ))
}

/// Removes `name` inside `dir` ONLY if `dir` itself is a verified non-symlink
/// `0700` directory owned by the current euid and `name` is a unix socket, then
/// removes `dir` non-recursively. Never follows symlinks, never deletes regular
/// files, and never recursively deletes a non-empty directory.
fn remove_owned_socket_and_dir(dir: &Path, name: &str) {
    if !is_expected_private_dir(dir) {
        return;
    }
    let socket_path = dir.join(name);
    if let Ok(md) = fs::symlink_metadata(&socket_path) {
        if md.file_type().is_socket() {
            let _ = fs::remove_file(&socket_path);
        }
    }
    let _ = fs::remove_dir(dir);
}

const ISOLATED_HOME_PREFIX: &str = "dshc-pj-home-";

/// Pure lexical check for an isolated attempt HOME path:
/// absolute, no `.`/`..` components, basename `dshc-pj-home-<non-empty suffix>`.
fn is_safe_isolated_home_path(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    for comp in path.components() {
        if matches!(
            comp,
            std::path::Component::ParentDir | std::path::Component::CurDir
        ) {
            return false;
        }
    }
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    name.len() > ISOLATED_HOME_PREFIX.len() && name.starts_with(ISOLATED_HOME_PREFIX)
}

/// Removes a registered isolated attempt HOME directory recursively ONLY when it passes
/// every ownership/realpath guard below. Never errors, never follows symlinks, never touches
/// anything outside a directly-under-OS-tmpdir `dshc-pj-home-*` directory.
fn remove_isolated_home_dir(home_path: &Path, os_tmp_real: &Path, user_home: Option<&Path>) {
    if os_tmp_real == Path::new("/") || !is_safe_isolated_home_path(home_path) {
        return;
    }
    // OS tmpdir realpath itself must never be root or the user's real HOME.
    if let Some(home) = user_home {
        if let Ok(home_real) = fs::canonicalize(home) {
            if home_real == os_tmp_real {
                return;
            }
        }
    }

    // lstat/symlink_metadata (not stat): non-existent path or symlink is a silent no-op.
    let Ok(md) = fs::symlink_metadata(home_path) else {
        return;
    };
    if md.file_type().is_symlink() || !md.is_dir() {
        return;
    }
    if md.uid() != unsafe { libc::geteuid() } || md.mode() & 0o777 != 0o700 {
        return;
    }

    let Some(parent) = home_path.parent() else {
        return;
    };
    let Ok(parent_real) = fs::canonicalize(parent) else {
        return;
    };
    if parent_real == Path::new("/") || parent_real != os_tmp_real {
        return;
    }
    let Ok(home_real) = fs::canonicalize(home_path) else {
        return;
    };
    if home_real != parent_real.join(home_path.file_name().unwrap_or_default()) {
        return;
    }

    // Rust std remove_dir_all does not traverse symlinks inside the tree either.
    let _ = fs::remove_dir_all(home_path);
}

fn drain_fd_into_ring(fd_slot: &mut Option<libc::c_int>, ring: &mut StderrRing) {
    let mut tmp = [0u8; 8192];
    for _ in 0..16 {
        let Some(fd) = *fd_slot else { break };
        match read_nonblocking(fd, &mut tmp) {
            Ok(0) => {
                close_opt_fd(fd_slot);
                break;
            }
            Ok(n) => ring.push_slice(&tmp[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
            Err(_) => {
                close_opt_fd(fd_slot);
                break;
            }
        }
    }
}

fn exit_parts(status: &ExitStatus) -> (Option<i32>, Option<i32>) {
    (status.code(), status.signal())
}

fn control_path_str(p: &Path) -> String {
    String::from_utf8_lossy(p.as_os_str().as_bytes()).into_owned()
}

impl Supervisor {
    pub fn new(opts: SupervisorOptions) -> Result<Self, SupervisorError> {
        validate_binary_path(&opts.ssh_path)?;
        let sigterm_grace = opts
            .sigterm_grace
            .clamp(Duration::from_millis(50), Duration::from_millis(4000));

        let (session_dir, listener_fd, data_socket_path) = Self::bind_data_listener(&opts)?;
        let data_token = match random_hex_token() {
            Ok(t) => t,
            Err(_) => {
                remove_owned_socket_and_dir(&session_dir, "d");
                close_fd(listener_fd);
                return Err(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "token entropy unavailable",
                ));
            }
        };

        let parent_watcher = match ParentWatcher::new(opts.parent_pid, opts.check_getppid) {
            Ok(w) => w,
            Err(_) => {
                close_fd(listener_fd);
                remove_owned_socket_and_dir(&session_dir, "d");
                return Err(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "parent watcher failed",
                ));
            }
        };

        let (signal_r, signal_w) = match create_nonblocking_pipe() {
            Ok(p) => p,
            Err(_) => {
                close_fd(listener_fd);
                remove_owned_socket_and_dir(&session_dir, "d");
                return Err(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "signal pipe failed",
                ));
            }
        };
        // Install signal handlers BEFORE returning self to caller so no child can ever
        // be spawned in a window where SIGTERM would bypass cleanup.
        if crate::sys::install_signal_handlers(signal_w).is_err() {
            close_fd(signal_r);
            close_fd(signal_w);
            close_fd(listener_fd);
            remove_owned_socket_and_dir(&session_dir, "d");
            return Err(SupervisorError::new(
                CODE_TUNNEL_START_FAILED,
                "signal handler install failed",
            ));
        }

        let _ = set_nonblock(libc::STDIN_FILENO);
        let _ = set_nonblock(libc::STDOUT_FILENO);
        let _ = set_cloexec(libc::STDIN_FILENO);

        let hello = json!({
            "type": "hello",
            "version": PROTOCOL_VERSION,
            "pid": std::process::id(),
            "parentPid": opts.parent_pid,
            "dataSocketPath": data_socket_path.to_string_lossy(),
            "dataToken": data_token,
            "maxFrameBytes": crate::frames::MAX_FRAME_PAYLOAD,
            "maxChannels": opts.max_channels,
            "maxChannelsPerMaster": opts.max_channels_per_master,
            "maxChannelRatePerSec": opts.max_channel_rate_per_sec,
            "sigtermGraceMs": sigterm_grace.as_millis(),
        });

        Ok(Self {
            opts: SupervisorOptions {
                sigterm_grace,
                ..opts
            },
            session_dir,
            data_socket_path,
            listener_fd: Some(listener_fd),
            signal_pipe_r: Some(signal_r),
            signal_pipe_w: Some(signal_w),
            parent_watcher,
            line_framer: LineFramer::new(),
            stdout_out: serialize_line(&hello),
            stdout_pos: 0,
            bridge: DataBridge::new(data_token),
            masters: HashMap::new(),
            channels: HashMap::new(),
            channel_by_id: HashMap::new(),
            recent_channel_spawns: VecDeque::new(),
            stdin_eof: false,
            shutting_down: false,
            cleaned_up: false,
            exit_code: None,
        })
    }

    pub fn session_dir(&self) -> &Path {
        &self.session_dir
    }

    pub fn data_socket_path(&self) -> &Path {
        &self.data_socket_path
    }

    fn bind_data_listener(
        opts: &SupervisorOptions,
    ) -> Result<(PathBuf, libc::c_int, PathBuf), SupervisorError> {
        let bases: Vec<PathBuf> = match &opts.runtime_dir {
            Some(b) => {
                if !b.is_absolute() {
                    return Err(SupervisorError::profile("runtime_dir must be absolute"));
                }
                vec![b.clone()]
            }
            None => {
                let mut v = Vec::new();
                if let Ok(t) = std::env::var("TMPDIR") {
                    let p = PathBuf::from(t);
                    if p.is_absolute() {
                        v.push(p);
                    }
                }
                v.push(PathBuf::from("/tmp"));
                v
            }
        };

        let mut last_err: Option<SupervisorError> = None;
        for base in &bases {
            if fs::create_dir_all(base).is_err() {
                last_err = Some(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "runtime base directory unavailable",
                ));
                continue;
            }
            let Ok(session_dir) = create_private_subdir(base, 's') else {
                last_err = Some(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "private session directory creation failed",
                ));
                continue;
            };
            let control_candidate = session_dir.join("aXXXXXXXXXX").join("m");
            let socket_candidate = session_dir.join("d");
            if validate_control_path_bytes(&control_candidate).is_err()
                || validate_unix_socket_path_bytes(&socket_candidate).is_err()
            {
                let _ = fs::remove_dir(&session_dir);
                last_err = Some(SupervisorError::profile(
                    "runtime directory too long for 90-byte ControlPath",
                ));
                if opts.runtime_dir.is_some() {
                    break;
                }
                continue;
            }

            let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
            if fd < 0 {
                let _ = fs::remove_dir(&session_dir);
                last_err = Some(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "data socket create failed",
                ));
                continue;
            }
            if set_cloexec(fd).is_err() || set_nonblock(fd).is_err() {
                close_fd(fd);
                let _ = fs::remove_dir(&session_dir);
                last_err = Some(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "data socket fd flags failed",
                ));
                continue;
            }

            let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
            addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
            let bytes = socket_candidate.as_os_str().as_bytes();
            for (i, &b) in bytes.iter().enumerate() {
                addr.sun_path[i] = b as libc::c_char;
            }
            let sun_len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
            set_sun_len(&mut addr, sun_len as u8);

            let bound = unsafe {
                libc::bind(
                    fd,
                    (&addr as *const libc::sockaddr_un).cast::<libc::sockaddr>(),
                    sun_len,
                )
            };
            if bound != 0 || unsafe { libc::listen(fd, LISTEN_BACKLOG) } != 0 {
                close_fd(fd);
                remove_owned_socket_and_dir(&session_dir, "d");
                last_err = Some(SupervisorError::new(
                    CODE_TUNNEL_START_FAILED,
                    "data socket bind/listen failed",
                ));
                if opts.runtime_dir.is_some() {
                    break;
                }
                continue;
            }
            if let Ok(c_path) = CString::new(bytes) {
                unsafe {
                    libc::chmod(c_path.as_ptr(), 0o600);
                }
            }
            return Ok((session_dir, fd, socket_candidate));
        }
        Err(last_err.unwrap_or_else(|| {
            SupervisorError::new(CODE_TUNNEL_START_FAILED, "no usable runtime directory")
        }))
    }

    fn queue_json(&mut self, value: &Value) {
        if self.cleaned_up && value.get("type").and_then(Value::as_str) == Some("event") {
            return;
        }
        let line = serialize_line(value);
        if self.stdout_pending_len() + line.len() > MAX_STDOUT_QUEUE_BYTES {
            self.cleanup_all("stdout_backpressure");
            self.exit_code = Some(70);
            return;
        }
        self.stdout_out.extend_from_slice(&line);
    }

    fn respond_ok(&mut self, id: &RequestId, result: Value) {
        let v = success_response(id, result);
        self.queue_json(&v);
    }

    fn respond_err(&mut self, id: Option<&RequestId>, err: &SupervisorError) {
        let v = error_response(id, err);
        self.queue_json(&v);
    }

    fn stdout_pending_len(&self) -> usize {
        self.stdout_out.len() - self.stdout_pos
    }

    fn compact_stdout(&mut self) {
        if self.stdout_pos == self.stdout_out.len() {
            self.stdout_out.clear();
            self.stdout_pos = 0;
        } else if self.stdout_pos >= 64 * 1024 {
            self.stdout_out.drain(..self.stdout_pos);
            self.stdout_pos = 0;
        }
    }

    fn flush_stdout(&mut self) -> bool {
        while self.stdout_pending_len() > 0 {
            let pos = self.stdout_pos;
            let end = self.stdout_out.len();
            match write_nonblocking(libc::STDOUT_FILENO, &self.stdout_out[pos..end]) {
                Ok(0) => break,
                Ok(n) => self.stdout_pos += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => return false,
            }
        }
        self.compact_stdout();
        true
    }

    pub fn run(mut self) -> i32 {
        if !self.flush_stdout() {
            self.fast_cleanup_all();
            return 1;
        }
        if self.parent_watcher.is_parent_dead() {
            self.cleanup_all("parent_dead");
            return 0;
        }

        loop {
            self.tick(self.opts.control_poll_ms);
            if let Some(code) = self.exit_code {
                return code;
            }
        }
    }

    pub fn tick(&mut self, timeout_ms: i32) {
        if self.exit_code.is_some() {
            return;
        }

        let mut pollfds: Vec<libc::pollfd> = Vec::with_capacity(64);
        let mut sources: Vec<PollSource> = Vec::with_capacity(64);

        if !self.stdin_eof && !self.shutting_down {
            push_poll(
                &mut pollfds,
                &mut sources,
                libc::STDIN_FILENO,
                libc::POLLIN,
                PollSource::Stdin,
            );
        }
        if self.stdout_pending_len() > 0 {
            push_poll(
                &mut pollfds,
                &mut sources,
                libc::STDOUT_FILENO,
                libc::POLLOUT,
                PollSource::Stdout,
            );
        }
        if let Some(lfd) = self.listener_fd {
            push_poll(
                &mut pollfds,
                &mut sources,
                lfd,
                libc::POLLIN,
                PollSource::DataListener,
            );
        }
        if let Some(sfd) = self.signal_pipe_r {
            push_poll(
                &mut pollfds,
                &mut sources,
                sfd,
                libc::POLLIN,
                PollSource::SignalPipe,
            );
        }
        if let Some(kq) = self.parent_watcher.kqueue_fd() {
            push_poll(
                &mut pollfds,
                &mut sources,
                kq,
                libc::POLLIN,
                PollSource::Kqueue,
            );
        }

        let mut bridge_sources = Vec::new();
        self.bridge
            .append_pollfds(&mut pollfds, &mut bridge_sources);
        for bs in bridge_sources {
            sources.push(PollSource::Bridge(bs));
        }
        debug_assert_eq!(pollfds.len(), sources.len());

        for (handle, ch) in &self.channels {
            if let Some(efd) = ch.stderr_fd {
                push_poll(
                    &mut pollfds,
                    &mut sources,
                    efd,
                    libc::POLLIN,
                    PollSource::ChannelStderr(*handle),
                );
            }
        }
        for (attempt_id, m) in &self.masters {
            if let Some(efd) = m.stderr_fd {
                push_poll(
                    &mut pollfds,
                    &mut sources,
                    efd,
                    libc::POLLIN,
                    PollSource::MasterStderr(attempt_id.clone()),
                );
            }
        }
        debug_assert_eq!(pollfds.len(), sources.len());

        let rc = unsafe {
            libc::poll(
                pollfds.as_mut_ptr(),
                pollfds.len() as libc::nfds_t,
                timeout_ms.max(0),
            )
        };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() != io::ErrorKind::Interrupted {
                self.cleanup_all("poll_error");
                self.exit_code = Some(70);
                return;
            }
        }

        let mut bridge_notices: Vec<BridgeNotice> = Vec::new();
        for (idx, entry) in pollfds.iter().enumerate() {
            if entry.revents == 0 {
                continue;
            }
            let Some(src) = sources.get(idx) else {
                continue;
            };
            match src {
                PollSource::Stdin => self.handle_stdin_revents(entry.revents),
                PollSource::Stdout => {
                    if !self.flush_stdout() {
                        self.cleanup_all("stdout_closed");
                        self.exit_code = Some(0);
                        return;
                    }
                }
                PollSource::DataListener => self.accept_data_clients(),
                PollSource::SignalPipe => self.drain_signal_pipe(),
                PollSource::Kqueue => self.parent_watcher.on_kqueue_readable(),
                PollSource::Bridge(bs) => match bs {
                    BridgeSource::ClientSocket => {
                        bridge_notices.extend(self.bridge.handle_client_revents(entry.revents));
                    }
                    BridgeSource::ChannelStdin(h) => {
                        bridge_notices.extend(self.bridge.handle_channel_stdin(*h, entry.revents));
                    }
                    BridgeSource::ChannelStdout(h) => {
                        bridge_notices.extend(self.bridge.handle_channel_stdout(*h, entry.revents));
                    }
                },
                PollSource::ChannelStderr(h) => {
                    if let Some(ch) = self.channels.get_mut(h) {
                        drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
                    }
                }
                PollSource::MasterStderr(attempt) => {
                    if let Some(m) = self.masters.get_mut(attempt) {
                        drain_fd_into_ring(&mut m.stderr_fd, &mut m.stderr);
                    }
                }
            }
            if self.exit_code.is_some() {
                return;
            }
        }

        if take_last_signal() != 0 {
            self.cleanup_all("signal");
            self.exit_code = Some(0);
            return;
        }
        if self.parent_watcher.is_parent_dead() {
            self.cleanup_all("parent_dead");
            self.exit_code = Some(0);
            return;
        }
        if self.stdin_eof && !self.shutting_down {
            self.cleanup_all("control_eof");
            self.exit_code = Some(0);
            return;
        }

        bridge_notices.extend(self.bridge.check_timeouts(Instant::now()));
        self.process_bridge_notices(std::mem::take(&mut bridge_notices));
        if self.exit_code.is_some() {
            return;
        }

        bridge_notices.extend(self.bridge.pump());
        self.process_bridge_notices(bridge_notices);

        self.advance_processes();
        if !self.flush_stdout() {
            self.fast_cleanup_all();
            self.exit_code = Some(70);
        }
    }

    fn drain_signal_pipe(&mut self) {
        let mut tmp = [0u8; 128];
        if let Some(fd) = self.signal_pipe_r {
            loop {
                match read_nonblocking(fd, &mut tmp) {
                    Ok(0) => break,
                    Ok(_) => continue,
                    Err(_) => break,
                }
            }
        }
    }

    fn handle_stdin_revents(&mut self, revents: i16) {
        if self.stdin_eof || self.shutting_down {
            return;
        }
        if revents & (libc::POLLIN | libc::POLLHUP) != 0 {
            let mut buf = [0u8; MAX_STDIN_READ_PER_TICK];
            for _ in 0..4 {
                match read_nonblocking(libc::STDIN_FILENO, &mut buf) {
                    Ok(0) => {
                        self.stdin_eof = true;
                        break;
                    }
                    Ok(n) => {
                        let framed = self.line_framer.push(&buf[..n]);
                        for item in framed {
                            match item {
                                FramedLine::Overlong => {
                                    let e = crate::protocol::protocol_error_for_overlong();
                                    self.respond_err(None, &e);
                                }
                                FramedLine::Line(line) => self.handle_raw_line(&line),
                            }
                            if self.shutting_down || self.exit_code.is_some() {
                                return;
                            }
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => {
                        self.stdin_eof = true;
                        break;
                    }
                }
            }
        } else if revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
            self.stdin_eof = true;
        }
    }

    fn accept_data_clients(&mut self) {
        let Some(lfd) = self.listener_fd else { return };
        for _ in 0..MAX_ACCEPT_PER_TICK {
            let fd = unsafe { libc::accept(lfd, std::ptr::null_mut(), std::ptr::null_mut()) };
            if fd < 0 {
                break;
            }
            let _ = configure_fd(fd);
            if self.bridge.is_connected() {
                close_fd(fd);
                continue;
            }
            if self
                .bridge
                .attach_client(fd, Instant::now(), self.opts.data_handshake_timeout)
                .is_err()
            {
                close_fd(fd);
            }
        }
    }

    fn handle_raw_line(&mut self, line: &[u8]) {
        if line.iter().all(|b| b.is_ascii_whitespace()) {
            return;
        }
        match parse_request_line(line, self.opts.home.as_deref()) {
            Ok(req) => self.dispatch_request(req),
            Err(f) => self.respond_err(f.id.as_ref(), &f.error),
        }
    }

    fn dispatch_request(&mut self, req: ControlRequest) {
        if self.shutting_down && !matches!(req, ControlRequest::Shutdown(_)) {
            self.respond_err(
                Some(req.id()),
                &SupervisorError::new(CODE_SHUTDOWN_IN_PROGRESS, "supervisor is shutting down"),
            );
            return;
        }
        match req {
            ControlRequest::StartMaster(p) => self.cmd_start_master(*p),
            ControlRequest::StartChannel(p) => self.cmd_start_channel(p),
            ControlRequest::Stop(p) => self.cmd_stop(p),
            ControlRequest::Check(p) => self.cmd_check(p),
            ControlRequest::Shutdown(p) => self.cmd_shutdown(p),
        }
        let _ = self.flush_stdout();
    }

    fn spawn_command(
        &self,
        args: &[String],
        env: &[(std::ffi::OsString, std::ffi::OsString)],
        piped_io: bool,
    ) -> io::Result<Child> {
        let mut cmd = Command::new(&self.opts.ssh_path);
        cmd.args(args);
        apply_env_clear_and_set(&mut cmd, env);
        if piped_io {
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
        } else {
            // Master never reads passwords from stdin.
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
        }
        unsafe {
            cmd.pre_exec(|| crate::sys::child_pre_exec_isolate());
        }
        cmd.spawn()
    }

    fn cmd_start_master(&mut self, p: ValidatedMaster) {
        let existing_alive = match self.masters.get_mut(&p.attempt_id) {
            Some(rec) => matches!(rec.child.try_wait(), Ok(None)) && !rec.stopping,
            None => false,
        };
        if existing_alive {
            self.respond_err(
                Some(&p.id),
                &SupervisorError::new(CODE_MASTER_ALREADY_EXISTS, "master already exists"),
            );
            return;
        }
        if self.masters.contains_key(&p.attempt_id) {
            if let Some(status) = self.try_reap_master(&p.attempt_id) {
                self.finalize_master_exit(&p.attempt_id, Some(status));
            } else {
                self.terminate_master_sync(&p.attempt_id, "stopped");
            }
        }

        let attempt_dir = match create_private_subdir(&self.session_dir, 'a') {
            Ok(d) => d,
            Err(_) => {
                self.respond_err(
                    Some(&p.id),
                    &SupervisorError::new(CODE_TUNNEL_START_FAILED, "attempt dir creation failed"),
                );
                return;
            }
        };
        let control_path = attempt_dir.join("m");
        if validate_control_path_bytes(&control_path).is_err() {
            let _ = fs::remove_dir(&attempt_dir);
            self.respond_err(
                Some(&p.id),
                &SupervisorError::profile("controlPath exceeds 90-byte limit"),
            );
            return;
        }
        let cp_str = control_path_str(&control_path);
        let args = match build_master_args(&p.spec, &cp_str, p.auth.mode) {
            Ok(a) => a,
            Err(e) => {
                let _ = fs::remove_dir(&attempt_dir);
                self.respond_err(Some(&p.id), &e);
                return;
            }
        };

        let askpass_env = match (p.auth.mode, p.auth.askpass_path.as_deref()) {
            (MasterAuthMode::Interactive, Some(helper)) => {
                Some((helper, p.auth.askpass_capability.as_deref()))
            }
            _ => None,
        };
        let parent_env: Vec<_> = std::env::vars_os().collect();
        let mut env = build_openssh_env(&parent_env, true, askpass_env);
        apply_home_override(&mut env, p.spec.home_path.as_deref());

        match self.spawn_command(&args, &env, false) {
            Ok(mut child) => {
                let pid = child.id();
                register_pgid(pid as i32);
                let stderr_fd = child.stderr.take().map(|s| {
                    let fd = s.into_raw_fd();
                    let _ = configure_fd(fd);
                    fd
                });
                self.masters.insert(
                    p.attempt_id.clone(),
                    MasterRecord {
                        attempt_id: p.attempt_id.clone(),
                        generation: p.generation,
                        pid,
                        child,
                        spec: p.spec,
                        control_path: control_path.clone(),
                        attempt_dir,
                        stderr_fd,
                        stderr: StderrRing::default(),
                        stopping: false,
                    },
                );
                self.respond_ok(
                    &p.id,
                    json!({
                        "attemptId": p.attempt_id,
                        "pid": pid,
                        "masterPid": pid,
                        "controlPath": cp_str,
                        "generation": p.generation,
                    }),
                );
            }
            Err(_) => {
                let _ = fs::remove_dir(&attempt_dir);
                self.respond_err(
                    Some(&p.id),
                    &SupervisorError::new(CODE_TUNNEL_START_FAILED, "master spawn failed"),
                );
            }
        }
    }

    fn active_channel_count_for(&self, attempt_id: &str) -> usize {
        self.channels
            .values()
            .filter(|c| c.attempt_id == attempt_id)
            .count()
    }

    fn check_channel_limits(&mut self, attempt_id: &str, id: &RequestId) -> bool {
        let now = Instant::now();
        while let Some((_, t)) = self.recent_channel_spawns.front() {
            if now.duration_since(*t) >= Duration::from_secs(1) {
                self.recent_channel_spawns.pop_front();
            } else {
                break;
            }
        }
        let per_master_recent = self
            .recent_channel_spawns
            .iter()
            .filter(|(a, _)| a == attempt_id)
            .count();
        let per_master_rate_cap = self.opts.max_channel_rate_per_sec.min(60);

        let reason = if self.channels.len() >= self.opts.max_channels {
            Some("global active channel limit reached")
        } else if self.active_channel_count_for(attempt_id) >= self.opts.max_channels_per_master {
            Some("per-master active channel limit reached")
        } else if self.recent_channel_spawns.len() >= self.opts.max_channel_rate_per_sec
            || per_master_recent >= per_master_rate_cap
        {
            Some("channel creation rate limit exceeded")
        } else {
            None
        };
        if let Some(msg) = reason {
            self.respond_err(
                Some(id),
                &SupervisorError::new(CODE_SSH_CHANNEL_LIMIT_EXCEEDED, msg),
            );
            return false;
        }
        true
    }

    fn cmd_start_channel(&mut self, p: StartChannelParams) {
        if self.shutting_down {
            self.respond_err(
                Some(&p.id),
                &SupervisorError::new(CODE_SHUTDOWN_IN_PROGRESS, "supervisor is shutting down"),
            );
            return;
        }
        if !self.bridge.is_ready() {
            self.respond_err(
                Some(&p.id),
                &SupervisorError::new(
                    CODE_CHANNEL_BRIDGE_UNAVAILABLE,
                    "data bridge not connected or unauthenticated",
                ),
            );
            return;
        }

        self.advance_processes();

        // Inspect master under a short borrow; emit responses only after it ends.
        enum MasterCheck {
            Ok {
                spec: crate::argv::ConnectionSpec,
                cp_str: String,
            },
            Dead {
                status: Option<ExitStatus>,
                err: SupervisorError,
            },
            Err(SupervisorError),
        }
        let master_check = match self.masters.get_mut(&p.attempt_id) {
            None => MasterCheck::Err(SupervisorError::new(
                CODE_ATTEMPT_NOT_FOUND,
                "attemptId not found",
            )),
            Some(master) => {
                if p.generation.is_some_and(|g| master.generation != Some(g)) {
                    MasterCheck::Err(SupervisorError::new(
                        CODE_STALE_EVENT_IGNORED,
                        "generation mismatch",
                    ))
                } else if master.stopping {
                    MasterCheck::Err(SupervisorError::new(
                        CODE_MASTER_NOT_RUNNING,
                        "master is stopping",
                    ))
                } else {
                    match master.child.try_wait() {
                        Ok(None) => {
                            let cp_is_socket = fs::symlink_metadata(&master.control_path)
                                .map(|md| md.file_type().is_socket())
                                .unwrap_or(false);
                            if !cp_is_socket || !is_expected_private_dir(&master.attempt_dir) {
                                MasterCheck::Err(SupervisorError::new(
                                    CODE_MASTER_NOT_READY,
                                    "control socket not ready",
                                ))
                            } else {
                                let cp_str = control_path_str(&master.control_path);
                                MasterCheck::Ok {
                                    spec: master.spec.clone(),
                                    cp_str,
                                }
                            }
                        }
                        Ok(Some(s)) => MasterCheck::Dead {
                            status: Some(s),
                            err: SupervisorError::new(
                                CODE_MASTER_NOT_RUNNING,
                                "master is not running",
                            ),
                        },
                        Err(_) => MasterCheck::Dead {
                            status: None,
                            err: SupervisorError::new(
                                CODE_MASTER_NOT_RUNNING,
                                "master state unavailable",
                            ),
                        },
                    }
                }
            }
        };
        let (spec, cp_str) = match master_check {
            MasterCheck::Ok { spec, cp_str } => (spec, cp_str),
            MasterCheck::Err(e) => {
                self.respond_err(Some(&p.id), &e);
                return;
            }
            MasterCheck::Dead { status, err } => {
                self.finalize_master_exit(&p.attempt_id, status);
                self.respond_err(Some(&p.id), &err);
                return;
            }
        };

        if self.channel_by_id.contains_key(&p.channel_id)
            || self.channels.contains_key(&p.channel_handle)
            || self.bridge.has_channel(p.channel_handle)
        {
            self.respond_err(
                Some(&p.id),
                &SupervisorError::new(CODE_CHANNEL_ALREADY_EXISTS, "channelId or handle in use"),
            );
            return;
        }
        if !self.check_channel_limits(&p.attempt_id, &p.id) {
            return;
        }

        let remote_port = p.remote_port as u16;
        let args = match build_channel_args(&spec, &cp_str, &p.remote_host, remote_port) {
            Ok(a) => a,
            Err(e) => {
                self.respond_err(Some(&p.id), &e);
                return;
            }
        };
        let parent_env: Vec<_> = std::env::vars_os().collect();
        // Slave env NEVER includes askpass (is_master=false strips SSH_ASKPASS*).
        let mut env = build_openssh_env(&parent_env, false, None);
        apply_home_override(&mut env, spec.home_path.as_deref());

        match self.spawn_command(&args, &env, true) {
            Ok(mut child) => {
                let pid = child.id();
                let stdin_fd = child.stdin.take().map(IntoRawFd::into_raw_fd);
                let stdout_fd = child.stdout.take().map(IntoRawFd::into_raw_fd);
                let stderr_fd = child.stderr.take().map(IntoRawFd::into_raw_fd);

                let (Some(in_fd), Some(out_fd), Some(err_fd)) = (stdin_fd, stdout_fd, stderr_fd)
                else {
                    kill_group(pid as i32, libc::SIGKILL);
                    let _ = child.wait();
                    for fd in [stdin_fd, stdout_fd, stderr_fd].into_iter().flatten() {
                        close_fd(fd);
                    }
                    self.respond_err(
                        Some(&p.id),
                        &SupervisorError::new(CODE_SSH_CHANNEL_FAILED, "channel stdio missing"),
                    );
                    return;
                };

                // `bridge.add_channel` takes ownership of in_fd and out_fd in all cases.
                if self
                    .bridge
                    .add_channel(p.channel_handle, in_fd, out_fd)
                    .is_err()
                {
                    kill_group(pid as i32, libc::SIGKILL);
                    let _ = child.wait();
                    close_fd(err_fd);
                    self.respond_err(
                        Some(&p.id),
                        &SupervisorError::new(
                            CODE_SSH_CHANNEL_FAILED,
                            "channel bridge attach failed",
                        ),
                    );
                    return;
                }
                let _ = configure_fd(err_fd);
                register_pgid(pid as i32);
                self.channels.insert(
                    p.channel_handle,
                    ChannelRecord {
                        handle: p.channel_handle,
                        channel_id: p.channel_id.clone(),
                        attempt_id: p.attempt_id.clone(),
                        generation: p.generation,
                        pid,
                        child,
                        stderr_fd: Some(err_fd),
                        stderr: StderrRing::default(),
                        term: None,
                    },
                );
                self.channel_by_id
                    .insert(p.channel_id.clone(), p.channel_handle);
                self.recent_channel_spawns
                    .push_back((p.attempt_id.clone(), Instant::now()));

                self.respond_ok(
                    &p.id,
                    json!({
                        "attemptId": p.attempt_id,
                        "channelId": p.channel_id,
                        "channelHandle": p.channel_handle,
                        "pid": pid,
                    }),
                );
            }
            Err(_) => {
                self.respond_err(
                    Some(&p.id),
                    &SupervisorError::new(CODE_SSH_CHANNEL_FAILED, "channel spawn failed"),
                );
            }
        }
    }

    fn cmd_stop(&mut self, p: StopParams) {
        if p.channel_id.is_some() || p.channel_handle.is_some() {
            let resolved_handle: Option<u32> = if let Some(h) = p.channel_handle {
                if self.channels.contains_key(&h) {
                    Some(h)
                } else {
                    None
                }
            } else if let Some(cid) = &p.channel_id {
                self.channel_by_id.get(cid).copied()
            } else {
                None
            };

            let Some(handle) = resolved_handle else {
                self.respond_ok(
                    &p.id,
                    json!({ "stoppedChannels": [], "stoppedMaster": false, "alreadyClean": true }),
                );
                return;
            };
            {
                let ch = &self.channels[&handle];
                if p.channel_id
                    .as_deref()
                    .is_some_and(|cid| cid != ch.channel_id)
                    || p.attempt_id.as_deref().is_some_and(|a| a != ch.attempt_id)
                    || p.generation.is_some_and(|g| ch.generation != Some(g))
                {
                    self.respond_err(
                        Some(&p.id),
                        &SupervisorError::new(
                            CODE_STALE_EVENT_IGNORED,
                            "channel binding mismatch; nothing killed",
                        ),
                    );
                    return;
                }
            }
            let cid = self.channels[&handle].channel_id.clone();
            self.terminate_channel_sync(handle, "stopped");
            self.respond_ok(
                &p.id,
                json!({ "stoppedChannels": [cid], "stoppedMaster": false, "alreadyClean": false }),
            );
            return;
        }

        let Some(attempt_id) = p.attempt_id.clone() else {
            self.respond_ok(
                &p.id,
                json!({ "stoppedChannels": [], "stoppedMaster": false, "alreadyClean": true }),
            );
            return;
        };
        let master_gen = match self.masters.get(&attempt_id) {
            Some(m) => m.generation,
            None => {
                self.respond_ok(
                    &p.id,
                    json!({ "stoppedChannels": [], "stoppedMaster": false, "alreadyClean": true }),
                );
                return;
            }
        };
        if p.generation.is_some_and(|g| master_gen != Some(g)) {
            self.respond_err(
                Some(&p.id),
                &SupervisorError::new(CODE_STALE_EVENT_IGNORED, "generation mismatch"),
            );
            return;
        }
        if let Some(m) = self.masters.get_mut(&attempt_id) {
            m.stopping = true;
        }
        let ch_handles: Vec<u32> = self
            .channels
            .values()
            .filter(|c| c.attempt_id == attempt_id)
            .map(|c| c.handle)
            .collect();
        let mut stopped_ids = Vec::new();
        for h in ch_handles {
            if let Some(ch) = self.channels.get(&h) {
                stopped_ids.push(ch.channel_id.clone());
            }
            self.terminate_channel_sync(h, "stopped");
        }
        let stopped_master = self.terminate_master_sync(&attempt_id, "stopped");
        self.respond_ok(
            &p.id,
            json!({
                "stoppedChannels": stopped_ids,
                "stoppedMaster": stopped_master,
                "alreadyClean": false,
            }),
        );
    }

    fn terminate_channel_sync(&mut self, handle: u32, reason: &'static str) {
        self.bridge.remove_channel(handle, self.bridge.is_ready());
        let Some(mut ch) = self.channels.remove(&handle) else {
            return;
        };
        self.channel_by_id.remove(&ch.channel_id);

        let grace = self.opts.sigterm_grace.min(Duration::from_millis(1500));
        let deadline = Instant::now() + grace;
        if matches!(ch.child.try_wait(), Ok(None)) {
            kill_group(ch.pid as i32, libc::SIGTERM);
            while Instant::now() < deadline {
                drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
                if matches!(ch.child.try_wait(), Ok(Some(_))) {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
        if matches!(ch.child.try_wait(), Ok(None)) {
            kill_group(ch.pid as i32, libc::SIGKILL);
        }
        let status = reap_child_bounded(&mut ch.child, Duration::from_secs(2));
        drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
        close_opt_fd(&mut ch.stderr_fd);
        unregister_pgid(ch.pid as i32);

        let (code, sig) = status
            .as_ref()
            .map(exit_parts)
            .unwrap_or((None, Some(libc::SIGKILL)));
        let intentional = is_intentional_reason(reason);
        let error_code = classify_channel_error(&ch.stderr, code, intentional);
        self.queue_json(&json!({
            "type": "event",
            "event": "channel_exit",
            "attemptId": ch.attempt_id,
            "channelId": ch.channel_id,
            "channelHandle": ch.handle,
            "generation": ch.generation,
            "pid": ch.pid,
            "code": code,
            "signal": sig,
            "reason": reason,
            "errorCode": error_code,
        }));
    }

    fn terminate_master_sync(&mut self, attempt_id: &str, reason: &'static str) -> bool {
        let Some(mut m) = self.masters.remove(attempt_id) else {
            return false;
        };
        let was_stopping = m.stopping || reason == "stopped";
        m.stopping = true;
        let grace = self.opts.sigterm_grace.min(Duration::from_millis(1500));
        let deadline = Instant::now() + grace;
        if matches!(m.child.try_wait(), Ok(None)) {
            kill_group(m.pid as i32, libc::SIGTERM);
            while Instant::now() < deadline {
                drain_fd_into_ring(&mut m.stderr_fd, &mut m.stderr);
                if matches!(m.child.try_wait(), Ok(Some(_))) {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
        if matches!(m.child.try_wait(), Ok(None)) {
            kill_group(m.pid as i32, libc::SIGKILL);
        }
        let status = reap_child_bounded(&mut m.child, Duration::from_secs(2));
        drain_fd_into_ring(&mut m.stderr_fd, &mut m.stderr);
        close_opt_fd(&mut m.stderr_fd);
        unregister_pgid(m.pid as i32);

        remove_owned_socket_and_dir(&m.attempt_dir, "m");
        self.remove_master_home_if_unreferenced(m.spec.home_path.as_deref());
        if let Some(st) = status {
            self.emit_master_exit(&m, st, reason, was_stopping);
        } else {
            self.queue_json(&json!({
                "type": "event", "event": "master_exit", "attemptId": m.attempt_id,
                "generation": m.generation, "pid": m.pid, "code": null, "signal": libc::SIGKILL,
                "reason": reason, "errorCode": null
            }));
        }
        true
    }

    fn emit_master_exit(
        &mut self,
        m: &MasterRecord,
        status: ExitStatus,
        stop_reason: &str,
        was_stopping: bool,
    ) {
        let (code, sig) = exit_parts(&status);
        let reason = if was_stopping || stop_reason == "stopped" {
            "stopped"
        } else if sig.is_some() {
            "signal"
        } else {
            "exit"
        };
        let error_code: Option<&'static str> = if code == Some(0) || was_stopping {
            None
        } else {
            Some(classify_master_error(&m.stderr))
        };
        self.queue_json(&json!({
            "type": "event",
            "event": "master_exit",
            "attemptId": m.attempt_id,
            "generation": m.generation,
            "pid": m.pid,
            "code": code,
            "signal": sig,
            "reason": reason,
            "errorCode": error_code,
        }));
    }

    fn try_reap_master(&mut self, attempt_id: &str) -> Option<ExitStatus> {
        let m = self.masters.get_mut(attempt_id)?;
        match m.child.try_wait() {
            Ok(Some(s)) => Some(s),
            _ => None,
        }
    }

    fn finalize_master_exit(&mut self, attempt_id: &str, status: Option<ExitStatus>) {
        let Some(mut m) = self.masters.remove(attempt_id) else {
            return;
        };
        drain_fd_into_ring(&mut m.stderr_fd, &mut m.stderr);
        close_opt_fd(&mut m.stderr_fd);
        unregister_pgid(m.pid as i32);
        remove_owned_socket_and_dir(&m.attempt_dir, "m");

        let ch_handles: Vec<u32> = self
            .channels
            .values()
            .filter(|c| c.attempt_id == attempt_id)
            .map(|c| c.handle)
            .collect();
        for h in ch_handles {
            self.begin_channel_termination(h, "master_exit", Duration::ZERO);
        }

        let st = status.unwrap_or_else(|| {
            reap_child_bounded(&mut m.child, Duration::from_secs(2))
                .unwrap_or_else(|| ExitStatus::from_raw(libc::SIGKILL << 8))
        });
        let was_stopping = m.stopping;
        self.emit_master_exit(&m, st, "exit", was_stopping);
    }

    fn begin_channel_termination(
        &mut self,
        handle: u32,
        reason: &'static str,
        pre_term_delay: Duration,
    ) {
        let now = Instant::now();
        let grace = self.opts.sigterm_grace;
        match self.channels.get_mut(&handle) {
            Some(ch) => {
                if ch.term.is_none() {
                    ch.term = Some(ChannelTerm {
                        reason,
                        sigterm_at: now + pre_term_delay,
                        sigkill_at: now + pre_term_delay + grace,
                        sigterm_sent: false,
                        sigkill_sent: false,
                        sigkill_sent_at: None,
                    });
                }
            }
            None => return,
        }

        let send_close = self.bridge.is_ready() && reason != "bridge_lost";
        if reason == "exit" {
            self.bridge.drain_channel_stdout_final(handle);
        }
        self.bridge.remove_channel(handle, send_close);

        if let Some(ch) = self.channels.get_mut(&handle) {
            drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
            if matches!(ch.child.try_wait(), Ok(None)) {
                let due_now = ch.term.as_ref().is_some_and(|t| t.sigterm_at <= now);
                if due_now {
                    kill_group(ch.pid as i32, libc::SIGTERM);
                    if let Some(t) = ch.term.as_mut() {
                        t.sigterm_sent = true;
                    }
                }
            }
        }
    }

    fn advance_processes(&mut self) {
        let now = Instant::now();
        let handles: Vec<u32> = self.channels.keys().copied().collect();
        for h in handles {
            let mut reap_status: Option<ExitStatus> = None;
            let mut force_reap = false;
            if let Some(ch) = self.channels.get_mut(&h) {
                drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
                match ch.child.try_wait() {
                    Ok(Some(s)) => reap_status = Some(s),
                    Ok(None) => {
                        if let Some(term) = ch.term.as_mut() {
                            if !term.sigterm_sent && now >= term.sigterm_at {
                                kill_group(ch.pid as i32, libc::SIGTERM);
                                term.sigterm_sent = true;
                            }
                            if term.sigterm_sent && !term.sigkill_sent && now >= term.sigkill_at {
                                kill_group(ch.pid as i32, libc::SIGKILL);
                                term.sigkill_sent = true;
                                term.sigkill_sent_at = Some(now);
                            }
                            if term.sigkill_sent
                                && term.sigkill_sent_at.is_some_and(|t| {
                                    now.duration_since(t) >= Duration::from_secs(2)
                                })
                            {
                                force_reap = true;
                            }
                        } else if let Ok(Some(s)) = ch.child.try_wait() {
                            reap_status = Some(s);
                        }
                    }
                    Err(_) => {}
                }
            }
            if reap_status.is_some() || force_reap {
                self.finish_terminated_channel(h, reap_status);
            }
        }

        let master_ids: Vec<String> = self.masters.keys().cloned().collect();
        for attempt_id in master_ids {
            let mut exited = false;
            if let Some(m) = self.masters.get_mut(&attempt_id) {
                drain_fd_into_ring(&mut m.stderr_fd, &mut m.stderr);
                if matches!(m.child.try_wait(), Ok(Some(_))) {
                    exited = true;
                }
            }
            if exited {
                let status = self.try_reap_master(&attempt_id);
                self.finalize_master_exit(&attempt_id, status);
            }
        }
    }

    fn finish_terminated_channel(&mut self, handle: u32, status: Option<ExitStatus>) {
        let Some(mut ch) = self.channels.remove(&handle) else {
            return;
        };
        self.channel_by_id.remove(&ch.channel_id);
        if status.is_some() {
            self.bridge.drain_channel_stdout_final(handle);
        }
        self.bridge
            .remove_channel(handle, self.bridge.is_ready() && status.is_some());

        let term_reason = ch.term.as_ref().map(|t| t.reason).unwrap_or("exit");
        let (code, sig, reason_out) = match &status {
            Some(s) => {
                let (c, sg) = exit_parts(s);
                let intentional = is_intentional_reason(term_reason);
                let r = if intentional {
                    term_reason
                } else if sg.is_some() {
                    "signal"
                } else {
                    "exit"
                };
                (c, sg, r)
            }
            None => {
                kill_group(ch.pid as i32, libc::SIGKILL);
                let s = reap_child_bounded(&mut ch.child, Duration::from_secs(2));
                match s {
                    Some(st) => {
                        let (c, sg) = exit_parts(&st);
                        (c, sg, "stopped")
                    }
                    None => (None, Some(libc::SIGKILL), "stopped"),
                }
            }
        };
        if status.is_none() {
            if let Ok(Some(_)) = ch.child.try_wait() {
                // Reaped above if needed.
            }
        }
        drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
        close_opt_fd(&mut ch.stderr_fd);
        unregister_pgid(ch.pid as i32);

        let intentional = is_intentional_reason(reason_out);
        let error_code = classify_channel_error(&ch.stderr, code, intentional);
        self.queue_json(&json!({
            "type": "event",
            "event": "channel_exit",
            "attemptId": ch.attempt_id,
            "channelId": ch.channel_id,
            "channelHandle": ch.handle,
            "generation": ch.generation,
            "pid": ch.pid,
            "code": code,
            "signal": sig,
            "reason": reason_out,
            "errorCode": error_code,
        }));
    }

    fn process_bridge_notices(&mut self, notices: Vec<BridgeNotice>) {
        let mut lost_bridge = false;
        for notice in notices {
            match notice {
                BridgeNotice::ClientAuthenticated => {}
                BridgeNotice::ClientDisconnected | BridgeNotice::ClientProtocolError => {
                    lost_bridge = true;
                }
                BridgeNotice::ChannelCloseRequested { handle } => {
                    self.begin_channel_termination(handle, "closed_by_client", Duration::ZERO);
                }
                BridgeNotice::ChannelIoFinished { handle } => {
                    self.begin_channel_termination(handle, "exit", Duration::from_millis(300));
                }
            }
        }
        if lost_bridge {
            self.bridge.drop_client_and_channels();
            let handles: Vec<u32> = self.channels.keys().copied().collect();
            for h in handles {
                self.begin_channel_termination(h, "bridge_lost", Duration::ZERO);
            }
        }
    }

    fn cmd_check(&mut self, p: CheckParams) {
        if p.channel_id.is_some() || p.channel_handle.is_some() {
            self.cmd_check_channel(
                &p.id,
                p.channel_id.as_deref(),
                p.channel_handle,
                p.generation,
            );
            return;
        }
        if let Some(attempt_id) = &p.attempt_id {
            self.cmd_check_master(
                &p.id,
                attempt_id,
                p.generation,
                p.run_ownership_check.unwrap_or(true),
            );
            return;
        }

        let parent_alive = !self.parent_watcher.is_parent_dead();
        self.respond_ok(
            &p.id,
            json!({
                "running": true,
                "pid": std::process::id(),
                "parentPid": self.parent_watcher.expected_pid(),
                "parentAlive": parent_alive,
                "activeMasters": self.masters.len(),
                "activeChannels": self.channels.len(),
                "dataBridgeConnected": self.bridge.is_connected(),
                "dataBridgeAuthenticated": self.bridge.is_ready(),
            }),
        );
    }

    fn cmd_check_channel(
        &mut self,
        id: &RequestId,
        channel_id: Option<&str>,
        channel_handle: Option<u32>,
        generation: Option<u64>,
    ) {
        self.advance_processes();
        let handle = channel_handle
            .or_else(|| channel_id.and_then(|cid| self.channel_by_id.get(cid).copied()));
        let Some(h) = handle else {
            self.respond_ok(id, json!({ "tracked": false, "running": false }));
            return;
        };
        enum ChCheck {
            Ok(Value),
            GenMismatch,
        }
        let result = match self.channels.get_mut(&h) {
            Some(ch) => {
                if generation.is_some_and(|g| ch.generation != Some(g)) {
                    ChCheck::GenMismatch
                } else {
                    let running = matches!(ch.child.try_wait(), Ok(None));
                    ChCheck::Ok(json!({
                        "tracked": true,
                        "running": running,
                        "pid": ch.pid,
                        "channelId": ch.channel_id,
                        "channelHandle": ch.handle,
                        "attemptId": ch.attempt_id,
                    }))
                }
            }
            None => ChCheck::Ok(json!({ "tracked": false, "running": false })),
        };
        match result {
            ChCheck::Ok(v) => self.respond_ok(id, v),
            ChCheck::GenMismatch => self.respond_err(
                Some(id),
                &SupervisorError::new(CODE_STALE_EVENT_IGNORED, "generation mismatch"),
            ),
        }
    }

    fn cmd_check_master(
        &mut self,
        id: &RequestId,
        attempt_id: &str,
        generation: Option<u64>,
        run_ownership: bool,
    ) {
        self.advance_processes();
        enum MCheck {
            GenMismatch,
            Missing,
            NotRunnable(Value),
            RunOwnership(
                Box<crate::argv::ConnectionSpec>,
                String,
                u32,
                Option<u64>,
                bool,
            ),
        }
        let check_state = match self.masters.get_mut(attempt_id) {
            None => MCheck::Missing,
            Some(m) => {
                if generation.is_some_and(|g| m.generation != Some(g)) {
                    MCheck::GenMismatch
                } else {
                    let running = matches!(m.child.try_wait(), Ok(None));
                    let pid = m.pid;
                    let m_gen = m.generation;
                    let cp_str = control_path_str(&m.control_path);
                    let cp_is_socket = fs::symlink_metadata(&m.control_path)
                        .map(|md| md.file_type().is_socket())
                        .unwrap_or(false);
                    if !running || !run_ownership || !cp_is_socket {
                        MCheck::NotRunnable(json!({
                            "attemptId": attempt_id,
                            "tracked": true,
                            "running": running,
                            "generation": m_gen,
                            "pid": pid,
                            "controlPath": cp_str,
                            "controlPathSocket": cp_is_socket,
                            "ownershipVerified": false,
                            "reportedPid": Value::Null,
                            "checkExitCode": Value::Null,
                            "errorCode": if running { Value::Null } else { json!(CODE_TUNNEL_LOST) },
                        }))
                    } else {
                        MCheck::RunOwnership(
                            Box::new(m.spec.clone()),
                            cp_str,
                            pid,
                            m_gen,
                            cp_is_socket,
                        )
                    }
                }
            }
        };

        let (spec, cp_str, pid, m_gen, cp_is_socket) = match check_state {
            MCheck::GenMismatch => {
                self.respond_err(
                    Some(id),
                    &SupervisorError::new(CODE_STALE_EVENT_IGNORED, "generation mismatch"),
                );
                return;
            }
            MCheck::Missing => {
                self.respond_ok(
                    id,
                    json!({ "attemptId": attempt_id, "tracked": false, "running": false, "ownershipVerified": false }),
                );
                return;
            }
            MCheck::NotRunnable(v) => {
                self.respond_ok(id, v);
                return;
            }
            MCheck::RunOwnership(spec, cp_str, pid, m_gen, cp_sock) => {
                (spec, cp_str, pid, m_gen, cp_sock)
            }
        };

        let args = match build_master_check_args(&spec, &cp_str) {
            Ok(a) => a,
            Err(e) => {
                self.respond_err(Some(id), &e);
                return;
            }
        };
        let env = build_openssh_env(&std::env::vars_os().collect::<Vec<_>>(), true, None);
        let mut cmd = Command::new(&self.opts.ssh_path);
        cmd.args(&args);
        apply_env_clear_and_set(&mut cmd, &env);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        unsafe {
            cmd.pre_exec(|| crate::sys::child_pre_exec_isolate());
        }
        let Ok(mut child) = cmd.spawn() else {
            self.respond_ok(
                id,
                json!({
                    "attemptId": attempt_id, "tracked": true, "running": true, "pid": pid,
                    "ownershipVerified": false, "errorCode": CODE_SSH_UNKNOWN_FAILURE,
                }),
            );
            return;
        };
        let check_pid = child.id() as i32;
        let mut out_fd = child.stdout.take().map(IntoRawFd::into_raw_fd);
        let mut err_fd = child.stderr.take().map(IntoRawFd::into_raw_fd);
        if let Some(fd) = out_fd {
            let _ = set_nonblock(fd);
        }
        if let Some(fd) = err_fd {
            let _ = set_nonblock(fd);
        }
        let mut out_buf = Vec::with_capacity(1024);
        let mut err_buf = Vec::with_capacity(1024);
        let deadline = Instant::now() + self.opts.check_timeout.min(Duration::from_secs(5));
        let mut timed_out = false;
        let mut check_status: Option<ExitStatus> = None;
        let mut aborted_parent_dead = false;

        loop {
            read_bounded_fd(&mut out_fd, &mut out_buf, 8192);
            read_bounded_fd(&mut err_fd, &mut err_buf, 8192);
            if let Ok(Some(s)) = child.try_wait() {
                check_status = Some(s);
                break;
            }
            if self.parent_watcher.is_parent_dead() {
                aborted_parent_dead = true;
                break;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        if check_status.is_none() {
            kill_group(check_pid, libc::SIGKILL);
            check_status = reap_child_bounded(&mut child, Duration::from_secs(2));
        }
        read_bounded_fd(&mut out_fd, &mut out_buf, 8192);
        read_bounded_fd(&mut err_fd, &mut err_buf, 8192);
        close_opt_fd(&mut out_fd);
        close_opt_fd(&mut err_fd);

        if aborted_parent_dead {
            self.cleanup_all("parent_dead");
            self.exit_code = Some(0);
            return;
        }

        let (check_exit, check_sig) = check_status
            .as_ref()
            .map(exit_parts)
            .unwrap_or((None, None));
        let mut text = String::from_utf8_lossy(&out_buf).into_owned();
        text.push('\n');
        text.push_str(&String::from_utf8_lossy(&err_buf));
        let reported_pid = parse_master_pid(&text);
        let ownership_verified = !timed_out && check_exit == Some(0) && reported_pid == Some(pid);

        let err_code: Value = if ownership_verified {
            Value::Null
        } else if timed_out {
            json!(CODE_SSH_TIMEOUT)
        } else {
            json!(CODE_TUNNEL_LOST)
        };

        self.respond_ok(
            id,
            json!({
                "attemptId": attempt_id,
                "tracked": true,
                "running": true,
                "generation": m_gen,
                "pid": pid,
                "controlPath": cp_str,
                "controlPathSocket": cp_is_socket,
                "ownershipVerified": ownership_verified,
                "reportedPid": reported_pid,
                "checkExitCode": check_exit,
                "checkSignal": check_sig,
                "errorCode": err_code,
            }),
        );
    }

    fn cmd_shutdown(&mut self, p: ShutdownParams) {
        self.shutting_down = true;
        let masters_before = self.masters.len();
        let channels_before = self.channels.len();
        self.cleanup_all("shutdown");
        let resp = success_response(
            &p.id,
            json!({
                "cleaned": true,
                "cleanedMasters": masters_before,
                "cleanedChannels": channels_before,
                "remainingMasters": self.masters.len(),
                "remainingChannels": self.channels.len(),
            }),
        );
        self.queue_json(&resp);
        self.flush_stdout_bounded(Duration::from_secs(2));
        self.exit_code = Some(0);
    }

    fn flush_stdout_bounded(&mut self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while self.stdout_pending_len() > 0 && Instant::now() < deadline {
            if self.flush_stdout() {
                if self.stdout_pending_len() > 0 {
                    thread::sleep(Duration::from_millis(5));
                }
            } else {
                break;
            }
        }
    }

    fn cleanup_all(&mut self, _reason: &'static str) {
        if self.cleaned_up {
            return;
        }
        self.shutting_down = true;
        self.bridge.drop_client_and_channels();

        for ch in self.channels.values_mut() {
            if matches!(ch.child.try_wait(), Ok(None)) {
                kill_group(ch.pid as i32, libc::SIGTERM);
            }
        }
        for m in self.masters.values_mut() {
            m.stopping = true;
            if matches!(m.child.try_wait(), Ok(None)) {
                kill_group(m.pid as i32, libc::SIGTERM);
            }
        }

        let deadline = Instant::now() + self.opts.sigterm_grace;
        loop {
            let mut remaining = 0usize;
            for ch in self.channels.values_mut() {
                drain_fd_into_ring(&mut ch.stderr_fd, &mut ch.stderr);
                if matches!(ch.child.try_wait(), Ok(None)) {
                    remaining += 1;
                }
            }
            for m in self.masters.values_mut() {
                drain_fd_into_ring(&mut m.stderr_fd, &mut m.stderr);
                if matches!(m.child.try_wait(), Ok(None)) {
                    remaining += 1;
                }
            }
            if remaining == 0 || Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }

        for ch in self.channels.values_mut() {
            if matches!(ch.child.try_wait(), Ok(None)) {
                kill_group(ch.pid as i32, libc::SIGKILL);
            }
        }
        for m in self.masters.values_mut() {
            if matches!(m.child.try_wait(), Ok(None)) {
                kill_group(m.pid as i32, libc::SIGKILL);
            }
        }

        let handles: Vec<u32> = self.channels.keys().copied().collect();
        for h in handles {
            if let Some(mut ch) = self.channels.remove(&h) {
                let _ = reap_child_bounded(&mut ch.child, Duration::from_secs(2));
                close_opt_fd(&mut ch.stderr_fd);
                unregister_pgid(ch.pid as i32);
            }
        }
        let attempt_ids: Vec<String> = self.masters.keys().cloned().collect();
        for a in attempt_ids {
            if let Some(mut m) = self.masters.remove(&a) {
                if matches!(m.child.try_wait(), Ok(None)) {
                    kill_group(m.pid as i32, libc::SIGKILL);
                }
                let _ = reap_child_bounded(&mut m.child, Duration::from_secs(2));
                close_opt_fd(&mut m.stderr_fd);
                remove_owned_socket_and_dir(&m.attempt_dir, "m");
                self.remove_master_home_if_unreferenced(m.spec.home_path.as_deref());
                unregister_pgid(m.pid as i32);
            }
        }
        self.channel_by_id.clear();

        if let Some(lfd) = self.listener_fd.take() {
            close_fd(lfd);
        }
        remove_owned_socket_and_dir(&self.session_dir, "d");
        self.cleaned_up = true;
        let _ = self.flush_stdout();
        if let Some(sfd) = self.signal_pipe_r.take() {
            close_fd(sfd);
        }
        if let Some(sfd) = self.signal_pipe_w.take() {
            close_fd(sfd);
        }
    }

    fn fast_cleanup_all(&mut self) {
        if self.cleaned_up {
            return;
        }
        self.shutting_down = true;
        self.bridge.drop_client_and_channels();
        for ch in self.channels.values() {
            kill_group(ch.pid as i32, libc::SIGKILL);
        }
        for m in self.masters.values() {
            kill_group(m.pid as i32, libc::SIGKILL);
        }
        for (_, mut ch) in self.channels.drain() {
            let _ = ch.child.wait();
            close_opt_fd(&mut ch.stderr_fd);
            unregister_pgid(ch.pid as i32);
        }
        let mut drained_homes: Vec<String> = Vec::new();
        for (_, mut m) in self.masters.drain() {
            if let Some(home) = m.spec.home_path.clone() {
                drained_homes.push(home);
            }
            let _ = m.child.wait();
            close_opt_fd(&mut m.stderr_fd);
            remove_owned_socket_and_dir(&m.attempt_dir, "m");
            unregister_pgid(m.pid as i32);
        }
        for home in drained_homes {
            self.remove_master_home_if_unreferenced(Some(&home));
        }
        self.channel_by_id.clear();
        if let Some(lfd) = self.listener_fd.take() {
            close_fd(lfd);
        }
        remove_owned_socket_and_dir(&self.session_dir, "d");
        if let Some(sfd) = self.signal_pipe_r.take() {
            close_fd(sfd);
        }
        if let Some(sfd) = self.signal_pipe_w.take() {
            close_fd(sfd);
        }
        self.cleaned_up = true;
    }

    fn remove_master_home_if_unreferenced(&self, home_path: Option<&str>) {
        let Some(home) = home_path else {
            return;
        };
        if self
            .masters
            .values()
            .any(|other| other.spec.home_path.as_deref() == Some(home))
        {
            return;
        }
        let Ok(os_tmp_real) = fs::canonicalize(std::env::temp_dir()) else {
            return;
        };
        remove_isolated_home_dir(
            Path::new(home),
            &os_tmp_real,
            self.opts.home.as_deref().map(Path::new),
        );
    }
}

fn is_intentional_reason(reason: &str) -> bool {
    matches!(
        reason,
        "stopped" | "closed_by_client" | "master_exit" | "bridge_lost" | "shutdown"
    )
}

fn reap_child_bounded(child: &mut Child, timeout: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(s)) => return Some(s),
            Ok(None) => {
                if Instant::now() >= deadline {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(_) => return child.wait().ok(),
        }
    }
    child.wait().ok()
}

fn read_bounded_fd(fd_slot: &mut Option<libc::c_int>, out: &mut Vec<u8>, cap: usize) {
    let mut tmp = [0u8; 4096];
    for _ in 0..16 {
        let Some(fd) = *fd_slot else { break };
        match read_nonblocking(fd, &mut tmp) {
            Ok(0) => {
                close_opt_fd(fd_slot);
                break;
            }
            Ok(n) => {
                let room = cap.saturating_sub(out.len());
                if room > 0 {
                    out.extend_from_slice(&tmp[..n.min(room)]);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
            Err(_) => {
                close_opt_fd(fd_slot);
                break;
            }
        }
    }
}

fn validate_binary_path(path: &Path) -> Result<(), SupervisorError> {
    let b = path.as_os_str().as_bytes();
    if !path.is_absolute() || b.len() < 2 || b.len() > 1024 || b.contains(&0) {
        return Err(SupervisorError::profile("sshPath must be an absolute path"));
    }
    if b.iter().any(|c| *c < 0x20 || *c == 0x7f) {
        return Err(SupervisorError::profile(
            "sshPath contains control characters",
        ));
    }
    Ok(())
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        if !self.cleaned_up {
            self.fast_cleanup_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    fn temp_base_dir(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "dshc-suptest-{tag}-{}",
            &random_hex_token().unwrap()[..10]
        ));
        DirBuilder::new().mode(0o700).create(&base).unwrap();
        fs::set_permissions(&base, Permissions::from_mode(0o700)).unwrap();
        base
    }

    #[test]
    fn cleanup_helper_never_deletes_regular_files_or_follows_symlink_dirs() {
        let base = temp_base_dir("rmguard");

        // 1. Regular file named `m` inside private dir is NOT deleted and dir stays.
        let d1 = create_private_subdir(&base, 'a').unwrap();
        fs::write(d1.join("m"), b"user regular file").unwrap();
        remove_owned_socket_and_dir(&d1, "m");
        assert!(d1.join("m").exists());
        assert!(d1.exists());

        // 2. Real private dir with unix socket `m` IS cleaned (non-recursively).
        let d2 = create_private_subdir(&base, 'a').unwrap();
        let l2 = UnixListener::bind(d2.join("m")).unwrap();
        remove_owned_socket_and_dir(&d2, "m");
        assert!(!d2.join("m").exists());
        assert!(!d2.exists());
        drop(l2);

        // 3. Symlink `dir` pointing at a target 0700 dir containing a real socket must NOT be followed.
        let target = create_private_subdir(&base, 'a').unwrap();
        let target_listener = UnixListener::bind(target.join("m")).unwrap();
        let link = base.join("link-a");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        remove_owned_socket_and_dir(&link, "m");
        assert!(link.exists(), "symlink itself must not be touched");
        assert!(
            target.join("m").exists(),
            "socket behind symlink dir must not be unlinked"
        );

        drop(target_listener);
        let _ = fs::remove_file(&link);
        let _ = fs::remove_file(target.join("m"));
        let _ = fs::remove_dir(&target);
        let _ = fs::remove_file(d1.join("m"));
        let _ = fs::remove_dir(&d1);
        let _ = fs::remove_dir(&base);
    }

    #[test]
    fn drop_kills_child_groups_reaps_and_removes_private_dirs() {
        let orig_stdin_flags = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFL) };
        let base = PathBuf::from(format!("/tmp/dst-{}", &random_hex_token().unwrap()[..8]));
        DirBuilder::new().mode(0o700).create(&base).unwrap();
        fs::set_permissions(&base, Permissions::from_mode(0o700)).unwrap();
        let opts = SupervisorOptions {
            ssh_path: PathBuf::from("/usr/bin/sleep"),
            runtime_dir: Some(base.clone()),
            ..SupervisorOptions::default()
        };
        let mut sup = Supervisor::new(opts).unwrap();
        let session_dir = sup.session_dir().to_path_buf();

        // Spawn a real sleeping child in its own session/pgid (no shell, no ssh).
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        unsafe {
            cmd.pre_exec(|| crate::sys::child_pre_exec_isolate());
        }
        let child = cmd.spawn().unwrap();
        let pid = child.id();
        register_pgid(pid as i32);

        let attempt_dir = create_private_subdir(&session_dir, 'a').unwrap();
        let control_path = attempt_dir.join("m");
        let listener = UnixListener::bind(&control_path).unwrap();

        // Also insert a channel child to verify channel cleanup on Drop.
        let mut c2cmd = Command::new("/bin/sleep");
        c2cmd
            .arg("30")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        unsafe {
            c2cmd.pre_exec(|| crate::sys::child_pre_exec_isolate());
        }
        let mut ch2 = c2cmd.spawn().unwrap();
        let ch2_pid = ch2.id();
        let ch2_stderr = ch2.stderr.take().map(IntoRawFd::into_raw_fd);
        register_pgid(ch2_pid as i32);
        drop(ch2.stdin.take());
        drop(ch2.stdout.take());

        sup.masters.insert(
            "drop-att".into(),
            MasterRecord {
                attempt_id: "drop-att".into(),
                generation: Some(1),
                pid,
                child,
                spec: crate::argv::ConnectionSpec::validated(
                    "drop.invalid",
                    None,
                    22,
                    None,
                    None,
                    None,
                    "/tmp/kh",
                    None,
                    "/etc/ssh/ssh_known_hosts",
                    false,
                )
                .unwrap(),
                control_path,
                attempt_dir: attempt_dir.clone(),
                stderr_fd: None,
                stderr: StderrRing::default(),
                stopping: false,
            },
        );
        sup.channels.insert(
            77,
            ChannelRecord {
                handle: 77,
                channel_id: "drop-ch".into(),
                attempt_id: "drop-att".into(),
                generation: Some(1),
                pid: ch2_pid,
                child: ch2,
                stderr_fd: ch2_stderr,
                stderr: StderrRing::default(),
                term: None,
            },
        );
        drop(listener);

        drop(sup); // Exercises Drop -> fast_cleanup_all without touching stdin/stdout.

        if orig_stdin_flags >= 0 {
            unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_SETFL, orig_stdin_flags) };
        }

        assert_eq!(
            unsafe { libc::kill(pid as i32, 0) },
            -1,
            "child must be reaped (ESRCH)"
        );
        assert_eq!(
            unsafe { libc::kill(ch2_pid as i32, 0) },
            -1,
            "channel child must be reaped"
        );
        assert!(!attempt_dir.exists(), "attempt dir removed on Drop");
        assert!(!session_dir.exists(), "session dir removed on Drop");
        let _ = fs::remove_dir(&base);
    }

    fn make_tmp_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dshc-pj-home-{tag}-{}",
            &random_hex_token().unwrap()[..10]
        ));
        DirBuilder::new().mode(0o700).create(&dir).unwrap();
        fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
        let ssh_dir = dir.join(".ssh");
        DirBuilder::new().mode(0o700).create(&ssh_dir).unwrap();
        fs::write(ssh_dir.join("config"), b"Host *\n").unwrap();
        dir
    }

    #[test]
    fn isolated_home_path_validation_is_strict_about_prefix_and_lexical_components() {
        assert!(is_safe_isolated_home_path(Path::new(
            "/tmp/dshc-pj-home-abc"
        )));
        for bad in [
            "dshc-pj-home-abc",              // relative
            "/tmp/dshc-pj-home-",            // empty suffix (len == prefix)
            "/tmp/dshc-pj-home",             // missing trailing dash
            "/tmp/dshc-pj-home2abc",         // wrong prefix char
            "/tmp/not-pj-home-abc",          // unrelated basename
            "/tmp/a/../dshc-pj-home-abc",    // ParentDir component
            "/tmp/dshc-pj-home-abc\nsuffix", // control char inside name (also not trailing suffix) - still prefix valid lexically
        ] {
            if bad.contains('\n') {
                continue;
            }
            assert!(
                !is_safe_isolated_home_path(Path::new(bad)),
                "bad path accepted: {bad:?}"
            );
        }
        // Control char inside suffix is rejected at protocol validation (validate_abs_path), not lexical prefix check.
        assert!(crate::validate::validate_abs_path("/tmp/dshc-pj-home-abc\nsuffix").is_err());
        assert!(!is_safe_isolated_home_path(Path::new("  dshc-pj-home-x")));
    }

    #[test]
    fn remove_isolated_home_dir_removes_only_strict_owned_tmp_children_and_never_errors() {
        let os_tmp_real = fs::canonicalize(std::env::temp_dir()).unwrap();
        let user_home = std::env::var("HOME").ok();
        let user_home_path = user_home.as_deref().map(Path::new);

        // Valid directly-under-tmpdir 0700 home is removed recursively (including .ssh/config).
        let valid = make_tmp_home("valid");
        remove_isolated_home_dir(&valid, &os_tmp_real, user_home_path);
        assert!(!valid.exists());
        // Non-existent path: silent no-op, no panic/error.
        remove_isolated_home_dir(&valid, &os_tmp_real, user_home_path);

        // Nested parent (real directory but parent != tmpdir realpath) is NOT removed.
        let decoy_parent = temp_base_dir("pj-decoy");
        let nested = decoy_parent.join(format!(
            "dshc-pj-home-nested-{}",
            &random_hex_token().unwrap()[..8]
        ));
        DirBuilder::new().mode(0o700).create(&nested).unwrap();
        fs::set_permissions(&nested, Permissions::from_mode(0o700)).unwrap();
        remove_isolated_home_dir(&nested, &os_tmp_real, user_home_path);
        assert!(
            nested.exists(),
            "nested non-tmpdir-parent home must not be deleted"
        );
        // Path with `..` lexical traversal is rejected by is_safe_isolated_home_path.
        let traversal_raw = PathBuf::from(format!(
            "{}/sub/../{}",
            decoy_parent.to_string_lossy(),
            nested.file_name().unwrap().to_str().unwrap()
        ));
        assert!(traversal_raw
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir)));
        remove_isolated_home_dir(&traversal_raw, &os_tmp_real, user_home_path);
        assert!(nested.exists(), "`..` traversal path must be rejected");

        // Symlink named with valid prefix in tmpdir pointing at victim: neither symlink nor victim removed.
        let victim = temp_base_dir("pj-victim");
        let symlink_home = std::env::temp_dir().join(format!(
            "dshc-pj-home-link-{}",
            &random_hex_token().unwrap()[..8]
        ));
        std::os::unix::fs::symlink(&victim, &symlink_home).unwrap();
        remove_isolated_home_dir(&symlink_home, &os_tmp_real, user_home_path);
        assert!(fs::symlink_metadata(&symlink_home)
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(victim.exists());

        // Regular file with matching name is NOT removed; mode != 0700 directory NOT removed.
        let regular_file = std::env::temp_dir().join(format!(
            "dshc-pj-home-file-{}",
            &random_hex_token().unwrap()[..8]
        ));
        fs::write(&regular_file, b"keep").unwrap();
        remove_isolated_home_dir(&regular_file, &os_tmp_real, user_home_path);
        assert!(regular_file.is_file());

        let wide_dir = make_tmp_home("wide");
        fs::set_permissions(&wide_dir, Permissions::from_mode(0o755)).unwrap();
        remove_isolated_home_dir(&wide_dir, &os_tmp_real, user_home_path);
        assert!(
            wide_dir.exists(),
            "non-0700 dir must not be recursively deleted"
        );

        // Pathological tmp root = "/" or = user HOME never deletes inside them.
        remove_isolated_home_dir(&valid, Path::new("/"), user_home_path);
        let fake_home_root = Path::new(user_home.as_deref().unwrap_or("/nonexistent"));
        if let Ok(home_real) = fs::canonicalize(fake_home_root) {
            remove_isolated_home_dir(&wide_dir, &home_real, user_home_path);
            assert!(
                wide_dir.exists(),
                "tmpdir realpath equal to user HOME must be rejected"
            );
        }

        let _ = fs::remove_file(symlink_home);
        let _ = fs::remove_file(regular_file);
        let _ = fs::remove_dir_all(&wide_dir);
        let _ = fs::remove_dir_all(&nested);
        let _ = fs::remove_dir_all(&decoy_parent);
        let _ = fs::remove_dir_all(&victim);
    }

    #[test]
    fn drop_removes_registered_isolated_home_via_spec_home_path_and_keeps_unreferenced_guard() {
        let orig_stdin_flags = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFL) };
        let base = PathBuf::from(format!("/tmp/dpj-{}", &random_hex_token().unwrap()[..8]));
        DirBuilder::new().mode(0o700).create(&base).unwrap();
        fs::set_permissions(&base, Permissions::from_mode(0o700)).unwrap();
        let opts = SupervisorOptions {
            ssh_path: PathBuf::from("/usr/bin/sleep"),
            runtime_dir: Some(base.clone()),
            ..SupervisorOptions::default()
        };
        let mut sup = Supervisor::new(opts).unwrap();
        let session_dir = sup.session_dir().to_path_buf();

        let home_a = make_tmp_home("dropA");
        let home_shared = make_tmp_home("dropShared");
        let shared_str = home_shared.to_string_lossy().into_owned();

        for (att, home_opt) in [
            ("att-1", Some(home_a.clone())),
            ("att-2", Some(home_shared.clone())),
            ("att-3", Some(home_shared.clone())),
        ] {
            let mut cmd = Command::new("/bin/sleep");
            cmd.arg("30")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            unsafe {
                cmd.pre_exec(|| crate::sys::child_pre_exec_isolate());
            }
            let child = cmd.spawn().unwrap();
            let pid = child.id();
            register_pgid(pid as i32);
            let attempt_dir = create_private_subdir(&session_dir, 'a').unwrap();
            let control_path = attempt_dir.join("m");
            sup.masters.insert(
                att.into(),
                MasterRecord {
                    attempt_id: att.into(),
                    generation: Some(1),
                    pid,
                    child,
                    spec: crate::argv::ConnectionSpec::validated(
                        "drop.invalid",
                        None,
                        22,
                        None,
                        None,
                        home_opt.as_deref().and_then(|s| s.to_str()),
                        "/tmp/kh",
                        None,
                        "/etc/ssh/ssh_known_hosts",
                        false,
                    )
                    .unwrap(),
                    control_path,
                    attempt_dir,
                    stderr_fd: None,
                    stderr: StderrRing::default(),
                    stopping: false,
                },
            );
        }

        // While another master still references home_shared, unreferenced check keeps it.
        sup.remove_master_home_if_unreferenced(Some(&shared_str));
        assert!(
            home_shared.exists(),
            "shared home kept while still referenced by masters"
        );

        // Drop removes all masters/channels first, then cleans every unreferenced home.
        drop(sup);
        if orig_stdin_flags >= 0 {
            unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_SETFL, orig_stdin_flags) };
        }
        assert!(!home_a.exists(), "home A removed on Drop");
        assert!(
            !home_shared.exists(),
            "shared home removed on Drop after all masters cleaned"
        );
        let _ = fs::remove_dir(&base);
    }
}
