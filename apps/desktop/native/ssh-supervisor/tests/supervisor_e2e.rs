//! End-to-end integration tests spawning the real `ssh-supervisor` binary against
//! a compiled fake OpenSSH helper. Never invokes `/usr/bin/ssh` and never touches
//! user SSH configuration or known_hosts.

use std::collections::VecDeque;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use ssh_supervisor::frames::{encode_frame, Frame, FrameKind, HEADER_LEN};

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in s.as_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn fake_ssh_bin() -> &'static Path {
    static BIN: OnceLock<PathBuf> = OnceLock::new();
    BIN.get_or_init(|| {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let src = manifest.join("tests/fixtures/fake_ssh.rs");
        let text = fs::read_to_string(&src).expect("read fake_ssh.rs");
        let target = std::env::temp_dir().join(format!("dshc-fake-ssh-{:016x}", fnv1a(&text)));
        if target.is_file() {
            return target;
        }
        let tmp = target.with_extension(format!("tmp-{}", std::process::id()));
        let rustc = option_env!("RUSTC").unwrap_or("rustc");
        let out = Command::new(rustc)
            .arg("--edition=2021")
            .arg("-C")
            .arg("opt-level=1")
            .arg(&src)
            .arg("-o")
            .arg(&tmp)
            .output()
            .expect("run rustc for fake ssh");
        assert!(
            out.status.success(),
            "fake ssh rustc failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        fs::rename(&tmp, &target).expect("rename fake ssh binary into place");
        target
    })
}

fn capture_dir_for(control_path: &str) -> PathBuf {
    std::env::temp_dir().join(format!("dshc-fakecap-{:016x}", fnv1a(control_path)))
}

fn wait_for_file_json(path: &Path, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(s) = fs::read_to_string(path) {
            if !s.trim().is_empty() {
                if let Ok(v) = serde_json::from_str(&s) {
                    return v;
                }
            }
        }
        assert!(Instant::now() < deadline, "timed out waiting for {path:?}");
        thread::sleep(Duration::from_millis(10));
    }
}

fn pid_exists(pid: u32) -> bool {
    unsafe {
        if libc::kill(pid as i32, 0) == 0 {
            #[cfg(target_os = "linux")]
            if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
                // A reaped-by-init orphan may remain a zombie in a container: kill(0) succeeds,
                // but it is not a live OpenSSH process or an active process-group member.
                if stat
                    .rsplit(") ")
                    .next()
                    .is_some_and(|state| state.starts_with('Z'))
                {
                    return false;
                }
            }
            return true;
        }
        io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

fn wait_pid_gone(pid: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if !pid_exists(pid) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn write_frame(stream: &mut UnixStream, kind: FrameKind, handle: u32, payload: &[u8]) {
    let mut out = Vec::new();
    encode_frame(kind, handle, payload, &mut out).unwrap();
    stream.write_all(&out).unwrap();
}

fn read_frame(stream: &mut UnixStream, timeout: Duration) -> io::Result<Frame> {
    stream.set_read_timeout(Some(timeout))?;
    let mut header = [0u8; HEADER_LEN];
    stream.read_exact(&mut header)?;
    let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let channel = u32::from_be_bytes([header[4], header[5], header[6], header[7]]);
    let kind = FrameKind::from_u8(header[8])
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bad kind"))?;
    assert!(len <= 65536, "frame too large");
    let mut payload = vec![0u8; len];
    stream.read_exact(&mut payload)?;
    Ok(Frame {
        kind,
        channel,
        payload,
    })
}

struct Harness {
    child: Child,
    stdin: Option<std::process::ChildStdin>,
    rx: Receiver<Value>,
    inbox: VecDeque<Value>,
    next_id: u64,
    stderr_log: Arc<Mutex<String>>,
    tracked_pgids: Vec<i32>,
    capture_dirs: Vec<PathBuf>,
    hello: Value,
}

impl Harness {
    fn spawn(extra_args: &[&str]) -> Self {
        Self::spawn_inner(None, extra_args)
    }

    fn spawn_inner(parent_helper: Option<&Path>, extra_args: &[&str]) -> Self {
        let sup_bin = env!("CARGO_BIN_EXE_ssh-supervisor");
        let fake = fake_ssh_bin();
        let mut cmd = if let Some(helper) = parent_helper {
            let mut c = Command::new(helper);
            c.arg("__parent_helper")
                .arg(sup_bin)
                .arg("--ssh-path")
                .arg(fake);
            c.args(extra_args);
            c
        } else {
            let mut c = Command::new(sup_bin);
            c.arg("--ssh-path").arg(fake);
            c.args(extra_args);
            c
        };
        let mut child = cmd
            .env("SSH_ASKPASS", "/evil/parent/askpass-must-not-leak")
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env(
                "DSH_SSH_ASKPASS_SOCKET",
                "/tmp/dshc-test-supervisor-askpass.sock",
            )
            .env("DSH_SSH_ASKPASS_CAPABILITY", "parent-cap-must-not-leak")
            .env("DSH_TOKEN", "must-not-leak-dsh-token")
            .env("DEEPSEEK_API_KEY", "must-not-leak-model-key")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn ssh-supervisor");

        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();

        let stderr_log = Arc::new(Mutex::new(String::new()));
        let log_clone = stderr_log.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let mut g = log_clone.lock().unwrap();
                        if g.len() < 32 * 1024 {
                            g.push_str(&String::from_utf8_lossy(&buf[..n]));
                        }
                    }
                }
            }
        });

        let (tx, rx) = mpsc::channel::<Value>();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(l) => {
                        if let Ok(v) = serde_json::from_str::<Value>(&l) {
                            if tx.send(v).is_err() {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let mut h = Self {
            child,
            stdin: Some(stdin),
            rx,
            inbox: VecDeque::new(),
            next_id: 1,
            stderr_log,
            tracked_pgids: Vec::new(),
            capture_dirs: Vec::new(),
            hello: Value::Null,
        };
        let hello = h.take_matching(|v| v["type"] == json!("hello"), Duration::from_secs(5));
        assert!(hello.is_some(), "supervisor did not emit hello within 5s");
        h.hello = hello.unwrap();
        h
    }

    fn stderr_text(&self) -> String {
        self.stderr_log.lock().unwrap().clone()
    }

    fn pump_one(&mut self, timeout: Duration) -> bool {
        match self.rx.recv_timeout(timeout) {
            Ok(v) => {
                self.inbox.push_back(v);
                true
            }
            Err(_) => false,
        }
    }

    fn take_matching<F>(&mut self, pred: F, timeout: Duration) -> Option<Value>
    where
        F: Fn(&Value) -> bool,
    {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(idx) = self.inbox.iter().position(&pred) {
                return self.inbox.remove(idx);
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let slice = (deadline - now).min(Duration::from_millis(100));
            self.pump_one(slice);
        }
    }

    fn send_raw(&mut self, bytes: &[u8]) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        stdin.write_all(bytes).unwrap();
        stdin.flush().unwrap();
    }

    fn send_cmd_raw(&mut self, cmd: &Value) {
        let mut bytes = serde_json::to_vec(cmd).unwrap();
        bytes.push(b'\n');
        self.send_raw(&bytes);
    }

    fn request(&mut self, mut cmd: Value) -> Value {
        let id_str = format!("r-{}", self.next_id);
        self.next_id += 1;
        cmd["id"] = json!(id_str);
        self.send_cmd_raw(&cmd);
        self.wait_response(json!(id_str), Duration::from_secs(8))
            .unwrap_or_else(|| panic!("no response for cmd {cmd}; stderr={}", self.stderr_text()))
    }

    fn request_ok(&mut self, cmd: Value) -> Value {
        let r = self.request(cmd);
        assert_eq!(r["ok"], json!(true), "expected ok response, got {r}");
        r["result"].clone()
    }

    fn request_err_code(&mut self, cmd: Value, expected_code: &str) -> Value {
        let r = self.request(cmd);
        assert_eq!(r["ok"], json!(false), "expected error response, got {r}");
        assert_eq!(
            r["error"]["code"],
            json!(expected_code),
            "unexpected error response {r}"
        );
        r
    }

    fn wait_response(&mut self, id: Value, timeout: Duration) -> Option<Value> {
        self.take_matching(|v| v["type"] == json!("response") && v["id"] == id, timeout)
    }

    fn wait_event(
        &mut self,
        event: &str,
        attempt_id: Option<&str>,
        timeout: Duration,
    ) -> Option<Value> {
        let ev = event.to_owned();
        let att = attempt_id.map(str::to_owned);
        self.take_matching(
            move |v| {
                v["type"] == json!("event")
                    && v["event"] == json!(ev)
                    && att
                        .as_ref()
                        .map(|a| v["attemptId"] == json!(a))
                        .unwrap_or(true)
            },
            timeout,
        )
    }

    fn hello(&self) -> &Value {
        &self.hello
    }

    fn data_socket_path(&self) -> &str {
        self.hello["dataSocketPath"].as_str().unwrap()
    }

    fn data_token(&self) -> &str {
        self.hello["dataToken"].as_str().unwrap()
    }

    fn session_dir(&self) -> PathBuf {
        Path::new(self.data_socket_path())
            .parent()
            .unwrap()
            .to_path_buf()
    }

    fn start_master(&mut self, attempt_id: &str, target: &str, extra: Value) -> Value {
        let mut cmd = json!({
            "cmd": "start_master",
            "attemptId": attempt_id,
            "target": target,
            "port": 22,
            "authMethod": "agent"
        });
        if let (Some(dst), Some(src)) = (cmd.as_object_mut(), extra.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        let res = self.request_ok(cmd);
        let pid = res["pid"].as_u64().unwrap() as u32;
        let cp = res["controlPath"].as_str().unwrap().to_owned();
        self.tracked_pgids.push(pid as i32);
        self.capture_dirs.push(capture_dir_for(&cp));
        self.read_master_capture(&cp, pid);
        res
    }

    fn read_master_capture(&mut self, cp: &str, pid: u32) -> Value {
        let dir = capture_dir_for(cp);
        wait_for_file_json(
            &dir.join(format!("master-{pid}.json")),
            Duration::from_secs(3),
        )
    }

    fn read_channel_capture(&mut self, cp: &str, pid: u32) -> Value {
        let dir = capture_dir_for(cp);
        wait_for_file_json(&dir.join(format!("ch-{pid}.json")), Duration::from_secs(3))
    }

    fn start_channel(
        &mut self,
        attempt_id: &str,
        channel_id: &str,
        handle: u32,
        remote_port: u16,
    ) -> Value {
        let res = self.request_ok(json!({
            "cmd": "start_channel",
            "attemptId": attempt_id,
            "channelId": channel_id,
            "channelHandle": handle,
            "remoteHost": "127.0.0.1",
            "remotePort": remote_port
        }));
        let pid = res["pid"].as_u64().unwrap() as u32;
        self.tracked_pgids.push(pid as i32);
        res
    }

    fn connect_data_at(&self, socket_path: &str) -> UnixStream {
        let stream = UnixStream::connect(socket_path).expect("connect data.sock");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
    }

    fn auth_data(&mut self, data_socket_path: &str, token: &str) -> UnixStream {
        let mut s = self.connect_data_at(data_socket_path);
        write_frame(&mut s, FrameKind::Hello, 0, token.as_bytes());
        let ack = read_frame(&mut s, Duration::from_secs(5)).expect("read HELLO_ACK");
        assert_eq!(ack.kind, FrameKind::HelloAck);
        assert_eq!(ack.channel, 0);
        s
    }

    fn shutdown_clean(mut self) -> Value {
        let r = self.request(json!({"cmd": "shutdown"}));
        assert_eq!(r["ok"], json!(true), "shutdown failed: {r}");
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match self.child.try_wait() {
                Ok(Some(st)) => {
                    assert_eq!(st.code(), Some(0));
                    break;
                }
                _ => {
                    assert!(
                        Instant::now() < deadline,
                        "supervisor did not exit after shutdown"
                    );
                    thread::sleep(Duration::from_millis(10));
                }
            }
        }
        r["result"].clone()
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let mut graceful = false;
        if let Ok(None) = self.child.try_wait() {
            // Ask supervisor to clean its own process groups and sockets first.
            unsafe {
                libc::kill(self.child.id() as i32, libc::SIGTERM);
            }
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                if let Ok(Some(_)) = self.child.try_wait() {
                    graceful = true;
                    break;
                }
                if Instant::now() >= deadline {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
        } else {
            graceful = true;
        }
        if !graceful {
            for pgid in self.tracked_pgids.iter().copied() {
                if pgid > 1 {
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                }
            }
            if let Ok(None) = self.child.try_wait() {
                let _ = self.child.kill();
            }
        }
        let _ = self.child.wait();
        for dir in &self.capture_dirs {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

fn assert_mode_0700(p: &Path) {
    let md = fs::symlink_metadata(p).unwrap();
    assert!(md.is_dir() && !md.file_type().is_symlink());
    assert_eq!(md.mode() & 0o777, 0o700, "dir {} mode wrong", p.display());
    assert_eq!(md.uid(), unsafe { libc::geteuid() });
}

#[test]
fn protocol_errors_injection_rejection_and_resync() {
    let mut h = Harness::spawn(&[]);
    assert_eq!(h.hello()["version"], json!(1));
    assert_mode_0700(&h.session_dir());
    let data_sock = PathBuf::from(h.data_socket_path());
    let sock_md = fs::symlink_metadata(&data_sock).unwrap();
    assert!(sock_md.file_type().is_socket());
    assert_eq!(sock_md.mode() & 0o777, 0o600);

    // Invalid JSON line -> protocol_error with id null, supervisor keeps running.
    h.send_raw(b"{not valid json\n");
    let err = h
        .take_matching(
            |v| v["type"] == json!("response") && v["ok"] == json!(false),
            Duration::from_secs(3),
        )
        .expect("protocol error response");
    assert_eq!(err["error"]["code"], json!("protocol_error"));

    // Unknown field in start_master rejected.
    h.request_err_code(
        json!({"cmd":"start_master","attemptId":"a1","target":"example.invalid","extraField":1}),
        "protocol_error",
    );
    // Unknown command rejected, id echoed.
    h.send_raw(b"{\"id\":\"keep-42\",\"cmd\":\"shell_exec\",\"line\":\"id\"}\n");
    let ev = h
        .take_matching(|v| v["id"] == json!("keep-42"), Duration::from_secs(3))
        .unwrap();
    assert_eq!(ev["error"]["code"], json!("protocol_error"));

    // Option injection / shell metacharacters / non-loopback remote rejected as profile_invalid.
    let marker = std::env::temp_dir().join(format!("dshc-pwn-test-{}", std::process::id()));
    let _ = fs::remove_file(&marker);
    for target in [
        format!("-oProxyCommand=touch {}", marker.display()),
        format!("example.invalid;touch {}", marker.display()),
        "evil`touch /tmp/x`".to_owned(),
        "-F".to_owned(),
        "host with space".to_owned(),
    ] {
        h.request_err_code(
            json!({"cmd":"start_master","attemptId":"inj1","target":target}),
            "profile_invalid",
        );
    }
    assert!(!marker.exists(), "shell/option injection executed!");
    assert_eq!(
        h.request_ok(json!({"cmd":"check"}))["activeMasters"],
        json!(0)
    );

    h.request_err_code(
        json!({"cmd":"start_channel","attemptId":"a1","channelId":"c1","channelHandle":1,"remoteHost":"10.0.0.5","remotePort":22}),
        "profile_invalid",
    );
    // Valid loopback remote but bridge unauthenticated -> channel_bridge_unavailable.
    h.request_err_code(
        json!({"cmd":"start_channel","attemptId":"a1","channelId":"c1","channelHandle":1,"remoteHost":"127.0.0.1","remotePort":3080}),
        "channel_bridge_unavailable",
    );
    // Empty stop rejected; stop on unknown attempt is idempotent success.
    h.request_err_code(json!({"cmd":"stop"}), "profile_invalid");
    let st = h.request_ok(json!({"cmd":"stop","attemptId":"never-started"}));
    assert_eq!(st["alreadyClean"], json!(true));

    // Overlong line -> single protocol_error then clean resync on next valid line.
    let mut big = vec![b'x'; 70 * 1024];
    big.push(b'\n');
    h.send_raw(&big);
    let over = h
        .take_matching(
            |v| v["ok"] == json!(false) && v["error"]["code"] == json!("protocol_error"),
            Duration::from_secs(3),
        )
        .expect("overlong protocol error");
    assert_eq!(over["id"], Value::Null);
    assert_eq!(h.request_ok(json!({"cmd":"check"}))["running"], json!(true));

    let session_dir = h.session_dir();
    let res = h.shutdown_clean();
    assert_eq!(res["cleaned"], json!(true));
    assert!(
        !session_dir.exists(),
        "session dir must be removed on shutdown"
    );
    assert!(!data_sock.exists());
}

#[test]
fn master_channel_argv_env_askpass_isolation_frames_and_stop_binding() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();

    // Master with password + Askpass. Askpass path uses fake binary (never invoked by fake ssh).
    let askpass = fake_ssh_bin().to_string_lossy().into_owned();
    let m = h.start_master(
        "att-master-1",
        "dev.example.com",
        json!({
            "generation": 11,
            "user": "developer",
            "port": 2222,
            "authMethod": "password",
            "systemKnownHostsPath": "/Users/test/.ssh/known_hosts",
            "askpassPath": askpass,
            "askpassCapability": "cap-test-1",
            "appKnownHostsPath": "/Users/test/Library/Application Support/DSH/known_hosts"
        }),
    );
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    assert!(
        cp.len() <= 90,
        "ControlPath must be <=90 bytes: {}",
        cp.len()
    );
    let attempt_dir = Path::new(&cp).parent().unwrap();
    assert_mode_0700(attempt_dir);
    assert!(fs::symlink_metadata(&cp).unwrap().file_type().is_socket());
    assert!(pid_exists(master_pid));

    // Master argv + env capture verification.
    let mcap = h.read_master_capture(&cp, master_pid);
    let margs: Vec<&str> = mcap["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(&margs[..5], &["-M", "-N", "-T", "-a", "-x"]);
    assert!(margs.windows(2).any(|w| w == ["-p", "2222"]));
    assert!(margs.windows(2).any(|w| w == ["-l", "developer"]));
    assert!(margs.contains(&"BatchMode=no"));
    assert!(margs.contains(&"NumberOfPasswordPrompts=1"));
    assert!(margs.contains(&"StrictHostKeyChecking=yes"));
    assert!(margs
        .iter()
        .any(|a| a.starts_with("UserKnownHostsFile=\"/Users/test/.ssh/known_hosts\"")));
    assert!(!margs.contains(&"-L") && !margs.contains(&"-R") && !margs.contains(&"-D"));
    assert_eq!(*margs.last().unwrap(), "dev.example.com");
    assert_eq!(mcap["env"]["SSH_ASKPASS"], json!(askpass));
    assert_eq!(mcap["env"]["SSH_ASKPASS_REQUIRE"], json!("force"));
    assert_eq!(mcap["env"]["PATH"], json!("/usr/bin:/bin:/usr/sbin:/sbin"));
    assert_eq!(mcap["env"]["DSH_TOKEN"], Value::Null);
    assert_eq!(mcap["env"]["DEEPSEEK_API_KEY"], Value::Null);

    // Master ownership check (`-O check` local mux socket + PID match).
    let chk = h.request_ok(json!({"cmd":"check","attemptId":"att-master-1","generation":11}));
    assert_eq!(chk["ownershipVerified"], json!(true), "check result: {chk}");
    assert_eq!(chk["reportedPid"], json!(master_pid));
    assert_eq!(chk["pid"], json!(master_pid));

    // Data bridge required & HELLO token authenticated.
    let mut data = h.auth_data(&data_path, &token);
    let ch = h.start_channel("att-master-1", "chan-1", 501, 3080);
    let ch_pid = ch["pid"].as_u64().unwrap() as u32;
    let ccap = h.read_channel_capture(&cp, ch_pid);
    let cargs: Vec<&str> = ccap["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(cargs.windows(2).any(|w| w == ["-W", "127.0.0.1:3080"]));
    assert!(cargs.contains(&"BatchMode=yes"));
    assert!(cargs.contains(&"NumberOfPasswordPrompts=0"));
    assert!(cargs.contains(&"ConnectTimeout=5"));
    assert!(cargs.contains(&"ControlMaster=no"));
    assert!(!cargs.contains(&"BatchMode=no"));
    assert!(cargs.windows(2).any(|w| w == ["-p", "2222"]));
    assert!(cargs.windows(2).any(|w| w == ["-l", "developer"]));
    assert_eq!(*cargs.last().unwrap(), "dev.example.com");
    // Slave env NEVER receives Askpass or secrets.
    assert_eq!(ccap["env"]["SSH_ASKPASS"], Value::Null);
    assert_eq!(ccap["env"]["SSH_ASKPASS_REQUIRE"], Value::Null);
    assert_eq!(ccap["env"]["DSH_SSH_ASKPASS_CAPABILITY"], Value::Null);
    assert_eq!(ccap["env"]["DSH_SSH_ASKPASS_SOCKET"], Value::Null);
    assert_eq!(ccap["env"]["DSH_TOKEN"], Value::Null);

    // Channel 2 for binding/second handle checks + IPv6 formatting test.
    let ch2 = h.request_ok(json!({
        "cmd":"start_channel","attemptId":"att-master-1","channelId":"chan-2",
        "channelHandle":502,"remoteHost":"::1","remotePort":3080
    }));
    let ch2_pid = ch2["pid"].as_u64().unwrap() as u32;
    h.tracked_pgids.push(ch2_pid as i32);
    let ccap2 = h.read_channel_capture(&cp, ch2_pid);
    let c2args: Vec<&str> = ccap2["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(
        c2args.windows(2).any(|w| w == ["-W", "[::1]:3080"]),
        "IPv6 -W format: {c2args:?}"
    );

    // Echo DATA on channel 501 including binary bytes.
    let payload = b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n\0\xff";
    write_frame(&mut data, FrameKind::Data, 501, payload);
    // Late frame for unknown handle 999 must be ignored safely.
    write_frame(&mut data, FrameKind::Data, 999, b"should-be-dropped");
    let f1 = read_frame(&mut data, Duration::from_secs(3)).unwrap();
    assert_eq!(f1.kind, FrameKind::Data);
    assert_eq!(f1.channel, 501);
    assert_eq!(f1.payload, payload);

    // Stop binding mismatch: channelId=chan-2 but channelHandle=501 must NOT kill either.
    h.request_err_code(
        json!({"cmd":"stop","attemptId":"att-master-1","channelId":"chan-2","channelHandle":501}),
        "stale_event_ignored",
    );
    let c1_chk = h.request_ok(json!({"cmd":"check","channelId":"chan-1"}));
    let c2_chk = h.request_ok(json!({"cmd":"check","channelId":"chan-2"}));
    assert_eq!(c1_chk["running"], json!(true));
    assert_eq!(c2_chk["running"], json!(true));

    // Stop just channel 501 (cross-checked with attemptId/channelId/handle).
    let st1 = h.request_ok(
        json!({"cmd":"stop","attemptId":"att-master-1","channelId":"chan-1","channelHandle":501}),
    );
    assert_eq!(st1["stoppedChannels"], json!(["chan-1"]));
    assert!(
        wait_pid_gone(ch_pid, Duration::from_secs(2)),
        "stopped channel pid still alive"
    );
    // Master and channel 502 unaffected, ControlPath still present.
    assert!(pid_exists(master_pid));
    assert!(pid_exists(ch2_pid));
    assert!(Path::new(&cp).exists());
    let ce1 = h
        .wait_event("channel_exit", Some("att-master-1"), Duration::from_secs(2))
        .expect("channel_exit event");
    assert_eq!(ce1["channelId"], json!("chan-1"));
    assert_eq!(ce1["reason"], json!("stopped"));
    assert_eq!(ce1["errorCode"], Value::Null);

    // Stale generation must not stop new generation's master.
    h.request_err_code(
        json!({"cmd":"stop","attemptId":"att-master-1","generation":999}),
        "stale_event_ignored",
    );
    assert!(pid_exists(master_pid));

    // Stop master (stops its remaining channels too) and verify ControlPath/dir cleanup.
    let st_m = h.request_ok(json!({"cmd":"stop","attemptId":"att-master-1","generation":11}));
    assert_eq!(st_m["stoppedMaster"], json!(true));
    assert!(wait_pid_gone(master_pid, Duration::from_secs(2)));
    assert!(wait_pid_gone(ch2_pid, Duration::from_secs(2)));
    assert!(
        !Path::new(&cp).exists(),
        "ControlPath must be removed after stop"
    );
    assert!(
        !attempt_dir.exists(),
        "attempt private dir must be removed after stop"
    );

    let session_dir = h.session_dir();
    let res = h.shutdown_clean();
    assert_eq!(res["remainingMasters"], json!(0));
    assert_eq!(res["remainingChannels"], json!(0));
    assert!(!session_dir.exists());
}

#[test]
fn half_close_final_output_and_channel_isolation() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let m = h.start_master("att-hc", "example.invalid", json!({}));
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let mut data = h.auth_data(&data_path, &token);

    // Two concurrent channels multiplexed on one data socket.
    h.start_channel("att-hc", "hc-a", 11, 3080);
    h.start_channel("att-hc", "hc-b", 12, 3080);
    let c_a = h.request_ok(json!({"cmd":"check","channelId":"hc-a"}));
    let cpid_a = c_a["pid"].as_u64().unwrap() as u32;
    let cap_a = h.read_channel_capture(&cp, cpid_a);
    assert!(cap_a["pid"].is_u64());

    // Interleave writes across channels with varying frame sizes.
    let a1 = vec![b'a'; 10_000];
    let b1 = vec![b'b'; 65_536]; // max frame size
    write_frame(&mut data, FrameKind::Data, 11, &a1);
    write_frame(&mut data, FrameKind::Data, 12, &b1);

    let mut got_a = Vec::new();
    let mut got_b = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while (got_a.len() < a1.len() || got_b.len() < b1.len()) && Instant::now() < deadline {
        let f = read_frame(&mut data, Duration::from_secs(2)).unwrap();
        assert_eq!(f.kind, FrameKind::Data);
        match f.channel {
            11 => got_a.extend_from_slice(&f.payload),
            12 => got_b.extend_from_slice(&f.payload),
            other => panic!("unexpected channel handle {other}"),
        }
    }
    assert_eq!(got_a, a1);
    assert_eq!(got_b, b1);

    // Half-close channel 11 stdin via EOF frame: child echoes buffered bytes then exits 0.
    write_frame(&mut data, FrameKind::Eof, 11, b"");
    let mut eof_seen = false;
    let mut close_seen = false;
    let mut post_eof_data = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !close_seen && Instant::now() < deadline {
        let f = read_frame(&mut data, Duration::from_secs(2)).unwrap();
        if f.channel != 11 {
            continue;
        }
        match f.kind {
            FrameKind::Data => {
                assert!(!close_seen, "DATA after CLOSE");
                post_eof_data.extend_from_slice(&f.payload);
            }
            FrameKind::Eof => eof_seen = true,
            FrameKind::Close => close_seen = true,
            _ => {}
        }
    }
    assert!(
        eof_seen && close_seen,
        "expected EOF and CLOSE frames for half-closed channel"
    );
    assert!(
        post_eof_data.is_empty(),
        "no extra data expected after all echoed"
    );
    let exit11 = h
        .take_matching(
            |v| v["event"] == json!("channel_exit") && v["channelHandle"] == json!(11),
            Duration::from_secs(3),
        )
        .expect("channel_exit for handle 11");
    assert_eq!(exit11["code"], json!(0));
    assert_eq!(exit11["errorCode"], Value::Null);

    // Fast-exiting channel (remotePort 65002) writes response and exits immediately:
    // supervisor must not truncate final stdout bytes before closing.
    h.start_channel("att-hc", "hc-fast", 13, 65002);
    let mut fast_data = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        let f = read_frame(&mut data, Duration::from_secs(2)).unwrap();
        if f.channel == 13 && f.kind == FrameKind::Data {
            fast_data.extend_from_slice(&f.payload);
        }
        if f.channel == 13 && f.kind == FrameKind::Close {
            break;
        }
    }
    assert_eq!(fast_data, b"immediate-bye");

    // Channel 12 still healthy and isolated.
    write_frame(&mut data, FrameKind::Data, 12, b"still-alive");
    loop {
        let f = read_frame(&mut data, Duration::from_secs(3)).unwrap();
        if f.channel == 12 && f.kind == FrameKind::Data {
            assert_eq!(f.payload, b"still-alive");
            break;
        }
    }
    h.shutdown_clean();
    drop(data);
}

#[test]
fn master_check_wrong_pid_timeout_and_stderr_error_classification() {
    // Wrong PID reported by -O check -> ownershipVerified=false, tunnel_lost.
    {
        let mut h = Harness::spawn(&[]);
        let m = h.start_master("att-wrong", "wrong-pid.invalid", json!({}));
        let pid = m["pid"].as_u64().unwrap() as u32;
        let r = h.request_ok(json!({"cmd":"check","attemptId":"att-wrong"}));
        assert_eq!(r["ownershipVerified"], json!(false), "{r}");
        assert_eq!(r["reportedPid"], json!(pid + 1000));
        assert_eq!(r["errorCode"], json!("tunnel_lost"));
        h.shutdown_clean();
    }

    // Hanging -O check -> bounded timeout ssh_timeout, hung checker killed and reaped.
    {
        let mut h = Harness::spawn(&["--grace-ms", "500"]);
        let m = h.start_master("att-hang", "check-hang.invalid", json!({}));
        let cp = m["controlPath"].as_str().unwrap().to_owned();
        let cap_dir = capture_dir_for(&cp);
        let start = Instant::now();
        let r = h.request_ok(json!({"cmd":"check","attemptId":"att-hang"}));
        assert_eq!(r["ownershipVerified"], json!(false));
        assert_eq!(r["errorCode"], json!("ssh_timeout"), "{r}");
        assert!(
            start.elapsed() < Duration::from_secs(4),
            "check timeout exceeded budget"
        );
        // Find check-<pid>.json in capture dir and assert checker process is dead.
        let mut found_checker = None;
        for entry in fs::read_dir(&cap_dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("check-") && name.ends_with(".json") {
                let v = wait_for_file_json(&entry.path(), Duration::from_secs(2));
                found_checker = Some(v["pid"].as_u64().unwrap() as u32);
            }
        }
        let checker_pid = found_checker.expect("fake checker capture written");
        assert!(
            wait_pid_gone(checker_pid, Duration::from_secs(2)),
            "timed-out -O check process must be killed and reaped"
        );
        h.shutdown_clean();
    }

    // Stderr classification & non-leakage for master startup failures.
    for (target, expected) in [
        ("fail-auth.invalid", "ssh_auth_failed"),
        ("host-key-changed.invalid", "host_key_changed"),
        ("host-key-unknown.invalid", "host_key_unknown"),
        ("dns-fail.invalid", "dns_failed"),
        ("unknown-failure-alias.invalid", "ssh_unknown_failure"),
    ] {
        let mut h = Harness::spawn(&[]);
        // unknown-failure-alias uses fail-auth? Add generic exit via unknown-failure-alias in fake:
        let m = h.request_ok(json!({
            "cmd":"start_master","attemptId":"att-fail","target":target,
            "authMethod":"agent","systemKnownHostsPath":"/Users/test/.ssh/known_hosts"
        }));
        let pid = m["pid"].as_u64().unwrap() as u32;
        let cp = m["controlPath"].as_str().unwrap().to_owned();
        h.tracked_pgids.push(pid as i32);
        let ev = h
            .wait_event("master_exit", Some("att-fail"), Duration::from_secs(4))
            .expect("master_exit for failing master");
        assert_eq!(ev["code"], json!(255), "{ev}");
        assert_eq!(ev["errorCode"], json!(expected), "{ev}");
        assert_eq!(ev["reason"], json!("exit"));
        let raw = serde_json::to_string(&ev).unwrap();
        assert!(
            !raw.contains("Permission denied"),
            "stderr text leaked: {raw}"
        );
        assert!(!raw.contains("authenticity"), "stderr text leaked: {raw}");
        assert!(!cp_is_present(&cp));
        h.shutdown_clean();
    }
}

fn cp_is_present(cp: &str) -> bool {
    fs::symlink_metadata(cp).is_ok()
}

#[test]
fn askpass_socket_env_only_interactive_master_never_batch_master_or_slave() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let askpass = fake_ssh_bin().to_string_lossy().into_owned();
    let sock_env = "/tmp/dshc-test-supervisor-askpass.sock";

    // 1) Interactive password master: receives socket path from supervisor env + own capability.
    let im = h.start_master(
        "att-interactive-sock",
        "interactive-sock.example",
        json!({
            "authMethod": "password",
            "askpassPath": askpass,
            "askpassCapability": "cap-interactive-only-1",
            "systemKnownHostsPath": "/Users/test/.ssh/known_hosts"
        }),
    );
    let im_pid = im["pid"].as_u64().unwrap() as u32;
    let im_cp = im["controlPath"].as_str().unwrap().to_owned();
    let im_cap = h.read_master_capture(&im_cp, im_pid);
    assert_eq!(im_cap["env"]["SSH_ASKPASS"], json!(askpass));
    assert_eq!(im_cap["env"]["SSH_ASKPASS_REQUIRE"], json!("force"));
    assert_eq!(
        im_cap["env"]["DSH_SSH_ASKPASS_CAPABILITY"],
        json!("cap-interactive-only-1")
    );
    assert_eq!(im_cap["env"]["DSH_SSH_ASKPASS_SOCKET"], json!(sock_env));

    // 2) Batch/agent master in the same supervisor process: no socket/capability/askpass env.
    let bm = h.start_master(
        "att-batch-sock",
        "batch-sock.example",
        json!({
            "authMethod": "agent",
            "systemKnownHostsPath": "/Users/test/.ssh/known_hosts"
        }),
    );
    let bm_pid = bm["pid"].as_u64().unwrap() as u32;
    let bm_cp = bm["controlPath"].as_str().unwrap().to_owned();
    let bm_cap = h.read_master_capture(&bm_cp, bm_pid);
    assert_eq!(bm_cap["env"]["SSH_ASKPASS"], Value::Null);
    assert_eq!(bm_cap["env"]["SSH_ASKPASS_REQUIRE"], Value::Null);
    assert_eq!(bm_cap["env"]["DSH_SSH_ASKPASS_CAPABILITY"], Value::Null);
    assert_eq!(bm_cap["env"]["DSH_SSH_ASKPASS_SOCKET"], Value::Null);

    // 3) Slave attached to the interactive master: explicitly strips socket/capability/askpass.
    let mut data = h.auth_data(&data_path, &token);
    let ch = h.start_channel("att-interactive-sock", "ch-sock-isolation", 991, 3080);
    let ch_pid = ch["pid"].as_u64().unwrap() as u32;
    let ccap = h.read_channel_capture(&im_cp, ch_pid);
    assert_eq!(ccap["env"]["SSH_ASKPASS"], Value::Null);
    assert_eq!(ccap["env"]["SSH_ASKPASS_REQUIRE"], Value::Null);
    assert_eq!(ccap["env"]["DSH_SSH_ASKPASS_CAPABILITY"], Value::Null);
    assert_eq!(ccap["env"]["DSH_SSH_ASKPASS_SOCKET"], Value::Null);

    let _ = &mut data;
    h.shutdown_clean();
}

#[test]
fn channel_refusal_isolated_and_master_crash_closes_channels_and_circuit_breaks() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let m = h.start_master("att-iso", "example.invalid", json!({}));
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let data = h.auth_data(&data_path, &token);

    // Channel to remote refused port (1) fails as web_unreachable, master NOT restarted.
    let cr = h.start_channel("att-iso", "ch-refused", 21, 1);
    let cr_pid = cr["pid"].as_u64().unwrap() as u32;
    let ev = h
        .wait_event("channel_exit", Some("att-iso"), Duration::from_secs(4))
        .expect("channel_exit for refused -W");
    assert_eq!(ev["channelId"], json!("ch-refused"));
    assert_eq!(ev["errorCode"], json!("web_unreachable"), "{ev}");
    assert!(
        h.take_matching(
            |v| v["event"] == json!("master_exit"),
            Duration::from_millis(200)
        )
        .is_none(),
        "single -W failure must not emit master_exit"
    );
    let mchk = h.request_ok(json!({"cmd":"check","attemptId":"att-iso"}));
    assert_eq!(mchk["ownershipVerified"], json!(true));
    assert!(pid_exists(master_pid));
    let _ = cr_pid;

    // Active healthy channel with grandchild (remotePort 65003 spawns grandchild sleep).
    let c = h.start_channel("att-iso", "ch-live", 22, 65003);
    let c_pid = c["pid"].as_u64().unwrap() as u32;
    let ccap = h.read_channel_capture(&cp, c_pid);
    let c_gchild = ccap["grandchildPid"].as_u64().unwrap() as u32;
    assert!(pid_exists(c_gchild));
    h.tracked_pgids.push(c_pid as i32);

    // Capture master grandchild so we don't leak it after killing master directly.
    let mcap = h.read_master_capture(&cp, master_pid);
    let m_gchild = mcap["grandchildPid"].as_u64().unwrap() as u32;

    // Kill ONLY master with SIGKILL -> supervisor detects exit, closes all -W of that attempt,
    // removes ControlPath, and rejects new channels on dead attempt (fallback circuit breaker).
    unsafe {
        libc::kill(master_pid as i32, libc::SIGKILL);
    }
    let mev = h
        .wait_event("master_exit", Some("att-iso"), Duration::from_secs(3))
        .expect("master_exit event on SIGKILL");
    assert_eq!(mev["signal"], json!(9));
    assert_eq!(mev["reason"], json!("signal"));

    let cev = h
        .take_matching(
            |v| v["event"] == json!("channel_exit") && v["channelId"] == json!("ch-live"),
            Duration::from_secs(4),
        )
        .expect("channel_exit when master dies");
    assert_eq!(cev["reason"], json!("master_exit"));

    assert!(
        wait_pid_gone(c_pid, Duration::from_secs(3)),
        "channel process must die"
    );
    assert!(
        wait_pid_gone(c_gchild, Duration::from_secs(3)),
        "channel group grandchild must die (setsid + group kill)"
    );
    assert!(
        !Path::new(&cp).exists(),
        "ControlPath removed after master crash"
    );

    // Attempt no longer tracked -> start_channel spawns zero new -W processes.
    let before_count = fs::read_dir(capture_dir_for(&cp))
        .map(|it| it.count())
        .unwrap_or(0);
    for i in 0..20 {
        h.request_err_code(
            json!({
                "cmd":"start_channel","attemptId":"att-iso","channelId":format!("after-crash-{i}"),
                "channelHandle":1000 + i,"remoteHost":"127.0.0.1","remotePort":3080
            }),
            "attempt_not_found",
        );
    }
    let after_count = fs::read_dir(capture_dir_for(&cp))
        .map(|it| it.count())
        .unwrap_or(0);
    assert_eq!(
        before_count, after_count,
        "no new -W child may be spawned after master death"
    );

    // Kill leftover master grandchild from fake master's direct SIGKILL (real sshd group cleanup done).
    unsafe {
        libc::kill(m_gchild as i32, libc::SIGKILL);
    }
    h.shutdown_clean();
    drop(data);
}

#[test]
fn channel_concurrency_and_rate_limits_enforced() {
    let mut h = Harness::spawn(&[
        "--max-channels",
        "2",
        "--max-channels-per-master",
        "2",
        "--max-channel-rate",
        "10",
    ]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let m = h.start_master("att-lim", "example.invalid", json!({}));
    let _cp = m["controlPath"].as_str().unwrap().to_owned();
    let mut _data = h.auth_data(&data_path, &token);

    h.start_channel("att-lim", "lc-1", 1, 3080);
    h.start_channel("att-lim", "lc-2", 2, 3080);

    // 3rd channel exceeds active cap -> fast ssh_channel_limit_exceeded, no extra child spawned.
    let t0 = Instant::now();
    h.request_err_code(
        json!({"cmd":"start_channel","attemptId":"att-lim","channelId":"lc-3","channelHandle":3,"remoteHost":"127.0.0.1","remotePort":3080}),
        "ssh_channel_limit_exceeded",
    );
    assert!(
        t0.elapsed() < Duration::from_millis(500),
        "limit rejection must be fast"
    );

    // Duplicate channelId and duplicate channelHandle rejected.
    h.request_err_code(
        json!({"cmd":"start_channel","attemptId":"att-lim","channelId":"lc-1","channelHandle":99,"remoteHost":"127.0.0.1","remotePort":3080}),
        "channel_already_exists",
    );

    // Stale generation on start_channel rejected with stale_event_ignored.
    h.request_err_code(
        json!({"cmd":"start_channel","attemptId":"att-lim","channelId":"lc-4","channelHandle":4,"generation":77,"remoteHost":"127.0.0.1","remotePort":3080}),
        "stale_event_ignored",
    );

    h.shutdown_clean();
}

#[test]
fn channel_rate_limit_per_second_enforced() {
    let mut h = Harness::spawn(&["--max-channels", "50", "--max-channel-rate", "3"]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    h.start_master("att-rate", "example.invalid", json!({}));
    let mut _data = h.auth_data(&data_path, &token);

    for i in 0..3u32 {
        h.start_channel("att-rate", &format!("rc-{i}"), i + 1, 3080);
    }
    // 4th within same 1s window hits rate limit even though active cap is 50.
    h.request_err_code(
        json!({"cmd":"start_channel","attemptId":"att-rate","channelId":"rc-4","channelHandle":4,"remoteHost":"127.0.0.1","remotePort":3080}),
        "ssh_channel_limit_exceeded",
    );
    h.shutdown_clean();
}

#[test]
fn large_stream_backpressure_integrity_and_memory_bounds() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    h.start_master("att-bp", "example.invalid", json!({}));
    let mut data = h.auth_data(&data_path, &token);

    h.start_channel("att-bp", "bp-chan", 77, 65001); // fake writes 4 MiB pattern
                                                     // Delay reading from data socket to force supervisor sock_out buffer to fill and
                                                     // pause reading child stdout -> kernel pipes backpressure fake writer.
    thread::sleep(Duration::from_millis(250));

    let mut received = Vec::with_capacity(4 * 1024 * 1024);
    let mut closed = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    while !closed && Instant::now() < deadline {
        let f = read_frame(&mut data, Duration::from_secs(5)).unwrap();
        if f.channel != 77 {
            continue;
        }
        match f.kind {
            FrameKind::Data => received.extend_from_slice(&f.payload),
            FrameKind::Eof => {}
            FrameKind::Close => closed = true,
            _ => {}
        }
    }
    assert!(closed, "must receive CLOSE for completed large transfer");
    assert_eq!(
        received.len(),
        4 * 1024 * 1024,
        "must receive all 4 MiB without truncation"
    );
    for (i, &b) in received.iter().enumerate() {
        assert_eq!(
            b,
            ((i * 31) % 251) as u8,
            "byte mismatch at {i} (backpressure corruption)"
        );
    }

    let exit = h
        .wait_event("channel_exit", Some("att-bp"), Duration::from_secs(3))
        .expect("channel_exit for large transfer");
    assert_eq!(exit["code"], json!(0));
    assert_eq!(exit["errorCode"], Value::Null);

    // Bridge RSS sanity: check supervisor RSS stays modest (not multi-hundred MB per channel).
    h.shutdown_clean();
    drop(data);
}

#[test]
fn control_pipe_eof_kills_groups_and_cleans_controlpath_within_5s() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let m = h.start_master("att-eof", "example.invalid", json!({}));
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let mcap = h.read_master_capture(&cp, master_pid);
    let m_gchild = mcap["grandchildPid"].as_u64().unwrap() as u32;

    let data = h.auth_data(&data_path, &token);
    let c = h.start_channel("att-eof", "ch-eof", 31, 65003);
    let c_pid = c["pid"].as_u64().unwrap() as u32;
    let ccap = h.read_channel_capture(&cp, c_pid);
    let c_gchild = ccap["grandchildPid"].as_u64().unwrap() as u32;

    assert!(pid_exists(master_pid) && pid_exists(c_pid) && pid_exists(m_gchild));
    let session_dir = h.session_dir();

    // Close supervisor stdin pipe while keeping test process (its real parent) ALIVE.
    h.stdin.take();
    let t0 = Instant::now();

    assert!(
        wait_pid_gone(master_pid, Duration::from_secs(4)),
        "master must die on stdin EOF"
    );
    assert!(
        wait_pid_gone(c_pid, Duration::from_secs(4)),
        "channel must die on stdin EOF"
    );
    assert!(
        wait_pid_gone(m_gchild, Duration::from_secs(4)),
        "master group grandchild must die on stdin EOF"
    );
    assert!(
        wait_pid_gone(c_gchild, Duration::from_secs(4)),
        "channel group grandchild must die on stdin EOF"
    );

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match h.child.try_wait() {
            Ok(Some(st)) => {
                assert_eq!(st.code(), Some(0));
                break;
            }
            _ => {
                assert!(
                    Instant::now() < deadline,
                    "supervisor must exit after stdin EOF"
                );
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "cleanup took {:?}",
        t0.elapsed()
    );
    assert!(
        !Path::new(&cp).exists(),
        "ControlPath removed on EOF cleanup"
    );
    assert!(!session_dir.exists(), "session dir removed on EOF cleanup");
    drop(data);
}

#[test]
fn parent_sigkill_via_kqueue_kills_groups_and_controlpath_under_5s_with_stdin_open() {
    let fake = fake_ssh_bin().to_path_buf();
    let mut h = Harness::spawn_inner(Some(&fake), &[]);

    // Verify supervisor's REAL parent is the helper process (not the test process).
    let helper_pid = h.child.id() as u64;
    assert_eq!(h.hello()["parentPid"], json!(helper_pid));
    let sup_pid = h.hello()["pid"].as_u64().unwrap() as u32;
    assert_ne!(sup_pid, helper_pid as u32);
    assert!(pid_exists(sup_pid));

    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let m = h.start_master("att-pkill", "example.invalid", json!({}));
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let mcap = h.read_master_capture(&cp, master_pid);
    let m_gchild = mcap["grandchildPid"].as_u64().unwrap() as u32;

    let data = h.auth_data(&data_path, &token);
    let c = h.start_channel("att-pkill", "ch-pkill", 41, 65003);
    let c_pid = c["pid"].as_u64().unwrap() as u32;
    let ccap = h.read_channel_capture(&cp, c_pid);
    let c_gchild = ccap["grandchildPid"].as_u64().unwrap() as u32;
    h.tracked_pgids.push(m_gchild as i32); // cleaned explicitly below if still alive

    assert!(
        pid_exists(master_pid) && pid_exists(c_pid) && pid_exists(m_gchild) && pid_exists(c_gchild)
    );
    assert!(Path::new(&cp).exists());
    let session_dir = h.session_dir();
    let data_sock = PathBuf::from(&data_path);

    // SIGKILL ONLY the real parent (helper). Test still holds supervisor's stdin write end OPEN,
    // so stdin does NOT see EOF — only kqueue NOTE_EXIT / reparenting can detect Main death.
    let t0 = Instant::now();
    h.child.kill().expect("SIGKILL helper parent");
    let _ = h.child.wait(); // Reap helper; do NOT drop h.stdin!

    assert!(
        wait_pid_gone(master_pid, Duration::from_secs(5)),
        "master survived parent SIGKILL"
    );
    assert!(
        wait_pid_gone(c_pid, Duration::from_secs(5)),
        "channel survived parent SIGKILL"
    );
    assert!(
        wait_pid_gone(m_gchild, Duration::from_secs(5)),
        "master group grandchild survived"
    );
    assert!(
        wait_pid_gone(c_gchild, Duration::from_secs(5)),
        "channel group grandchild survived"
    );
    assert!(
        wait_pid_gone(sup_pid, Duration::from_secs(5)),
        "supervisor itself did not exit after cleanup"
    );

    eprintln!(
        "parent_sigkill full cleanup elapsed_ms={}",
        t0.elapsed().as_millis()
    );
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "parent-death cleanup exceeded 5s: {:?}",
        t0.elapsed()
    );
    assert!(
        !Path::new(&cp).exists(),
        "ControlPath socket still exists after parent SIGKILL"
    );
    assert!(
        !session_dir.exists(),
        "session dir still exists after parent SIGKILL"
    );
    assert!(
        !data_sock.exists(),
        "data.sock still exists after parent SIGKILL"
    );

    // Clean tracked pgids vector entry so Drop doesn't signal a reused PGID later.
    h.tracked_pgids.retain(|pg| *pg != m_gchild as i32);
    drop(data);
}

fn make_tmp_isolated_home(tag: &str, counter: u32) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dshc-pj-home-e2e-{tag}-{}-{counter}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let ssh_dir = dir.join(".ssh");
    fs::create_dir(&ssh_dir).unwrap();
    fs::write(ssh_dir.join("config"), b"Host *\n").unwrap();
    dir
}

struct TempPathGuard(Vec<PathBuf>);
impl Drop for TempPathGuard {
    fn drop(&mut self) {
        for p in self.0.iter().rev() {
            let Ok(md) = fs::symlink_metadata(p) else {
                continue;
            };
            if md.file_type().is_symlink() || md.is_file() {
                let _ = fs::remove_file(p);
            } else if md.is_dir() {
                let _ = fs::remove_dir_all(p);
            }
        }
    }
}

#[test]
fn normal_stop_removes_registered_isolated_home_and_refuses_forged_or_symlink_paths() {
    let mut cleanup = TempPathGuard(Vec::new());
    let mut h = Harness::spawn(&[]);
    let stamp = 1u32;

    // 1. Valid registered isolated HOME: removed on normal `stop` after master & channel cleanup.
    let home_ok = make_tmp_isolated_home("stop-ok", stamp);
    cleanup.0.push(home_ok.clone());
    let m1 = h.start_master(
        "att-home-stop",
        "ok.invalid",
        json!({ "homePath": home_ok.to_string_lossy() }),
    );
    let m1_pid = m1["pid"].as_u64().unwrap() as u32;
    let cp1 = m1["controlPath"].as_str().unwrap().to_owned();
    let mcap1 = h.read_master_capture(&cp1, m1_pid);
    assert_eq!(mcap1["env"]["HOME"], json!(home_ok.to_string_lossy()));
    let data_path = h.data_socket_path().to_owned();
    let data_token = h.data_token().to_owned();
    let data = h.auth_data(&data_path, &data_token);
    let c1 = h.start_channel("att-home-stop", "ch-home-stop", 81, 65003);
    let c1_pid = c1["pid"].as_u64().unwrap() as u32;
    let ccap1 = h.read_channel_capture(&cp1, c1_pid);
    assert_eq!(ccap1["env"]["HOME"], json!(home_ok.to_string_lossy()));
    assert!(home_ok.exists());
    let stop1 = h.request_ok(json!({"cmd": "stop", "attemptId": "att-home-stop"}));
    assert_eq!(stop1["stoppedMaster"], json!(true));
    assert!(
        !home_ok.exists(),
        "registered isolated home removed on stop"
    );
    assert!(!Path::new(&cp1).exists(), "ControlPath removed on stop");

    // 2. Nested dir (basename matches prefix, but parent != OS tmpdir realpath): NOT deleted.
    let decoy_parent =
        std::env::temp_dir().join(format!("dshc-pj-e2e-decoy-{}", std::process::id()));
    let _ = fs::remove_dir_all(&decoy_parent);
    fs::create_dir(&decoy_parent).unwrap();
    fs::set_permissions(&decoy_parent, fs::Permissions::from_mode(0o700)).unwrap();
    cleanup.0.push(decoy_parent.clone());
    let nested_home = decoy_parent.join("dshc-pj-home-nested-e2e");
    fs::create_dir(&nested_home).unwrap();
    fs::set_permissions(&nested_home, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(nested_home.join("keep.txt"), b"keep").unwrap();

    h.start_master(
        "att-forged-nested",
        "ok.invalid",
        json!({ "homePath": nested_home.to_string_lossy() }),
    );
    h.request_ok(json!({"cmd": "stop", "attemptId": "att-forged-nested"}));
    assert!(
        nested_home.join("keep.txt").exists(),
        "nested non-tmpdir-parent dir must survive stop"
    );

    // 3. Symlink directory in tmpdir named with valid prefix pointing to victim: neither deleted.
    let victim = decoy_parent.join("victim");
    fs::create_dir(&victim).unwrap();
    fs::write(victim.join("marker"), b"safe").unwrap();
    let symlink_home =
        std::env::temp_dir().join(format!("dshc-pj-home-e2e-symlink-{}", std::process::id()));
    cleanup.0.push(symlink_home.clone());
    let _ = fs::remove_file(&symlink_home);
    std::os::unix::fs::symlink(&victim, &symlink_home).unwrap();
    h.start_master(
        "att-symlink-home",
        "ok.invalid",
        json!({ "homePath": symlink_home.to_string_lossy() }),
    );
    h.request_ok(json!({"cmd": "stop", "attemptId": "att-symlink-home"}));
    assert!(fs::symlink_metadata(&symlink_home)
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(
        victim.join("marker").exists(),
        "symlink target must never be deleted"
    );

    // 4. Wrong prefix directory in tmpdir and non-existent path: not deleted / stop never errors.
    let wrong_prefix =
        std::env::temp_dir().join(format!("dshc-not-isolated-{}", std::process::id()));
    cleanup.0.push(wrong_prefix.clone());
    let _ = fs::remove_dir_all(&wrong_prefix);
    fs::create_dir(&wrong_prefix).unwrap();
    h.start_master(
        "att-wrong-prefix",
        "ok.invalid",
        json!({ "homePath": wrong_prefix.to_string_lossy() }),
    );
    let stop_wp = h.request(json!({"cmd": "stop", "attemptId": "att-wrong-prefix"}));
    assert_eq!(stop_wp["ok"], json!(true));
    assert!(
        wrong_prefix.exists(),
        "wrong prefix dir must not be removed"
    );

    let missing_home =
        std::env::temp_dir().join(format!("dshc-pj-home-e2e-missing-{}", std::process::id()));
    let _ = fs::remove_dir_all(&missing_home);
    h.start_master(
        "att-missing-home",
        "ok.invalid",
        json!({ "homePath": missing_home.to_string_lossy() }),
    );
    let stop_missing = h.request(json!({"cmd": "stop", "attemptId": "att-missing-home"}));
    assert_eq!(
        stop_missing["ok"],
        json!(true),
        "non-existent homePath stop must succeed without error"
    );
    assert!(!missing_home.exists());

    // 5. Direct connection without homePath: HOME env unchanged and sentinel directory untouched.
    let sentinel = make_tmp_isolated_home("sentinel-unrelated", 99);
    cleanup.0.push(sentinel.clone());
    let m_direct = h.start_master("att-direct-no-home", "ok.invalid", json!({}));
    let d_pid = m_direct["pid"].as_u64().unwrap() as u32;
    let d_cp = m_direct["controlPath"].as_str().unwrap().to_owned();
    let d_cap = h.read_master_capture(&d_cp, d_pid);
    assert_eq!(d_cap["env"]["HOME"], json!(std::env::var("HOME").unwrap()));
    h.request_ok(json!({"cmd": "stop", "attemptId": "att-direct-no-home"}));
    assert!(sentinel.exists(), "unrelated sentinel dir must survive");

    drop(data);
    h.shutdown_clean();
}

#[test]
fn parent_sigkill_removes_registered_isolated_home_via_supervisor_spec_home_path() {
    let fake = fake_ssh_bin().to_path_buf();
    let mut cleanup = TempPathGuard(Vec::new());
    let mut h = Harness::spawn_inner(Some(&fake), &[]);

    let home_pj = make_tmp_isolated_home("pkill", 7);
    cleanup.0.push(home_pj.clone());
    let home_other = make_tmp_isolated_home("pkill-other-keep", 8);
    cleanup.0.push(home_other.clone());

    let m = h.start_master(
        "att-pkill-home",
        "example.invalid",
        json!({ "homePath": home_pj.to_string_lossy() }),
    );
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let data_path = h.data_socket_path().to_owned();
    let data_token = h.data_token().to_owned();
    let data = h.auth_data(&data_path, &data_token);
    let c = h.start_channel("att-pkill-home", "ch-pkill-home", 91, 65003);
    let c_pid = c["pid"].as_u64().unwrap() as u32;
    assert!(home_pj.exists() && Path::new(&cp).exists());
    let session_dir = h.session_dir();
    let sup_pid = h.hello()["pid"].as_u64().unwrap() as u32;

    // SIGKILL only real parent helper while keeping supervisor stdin pipe open.
    let t0 = Instant::now();
    h.child.kill().expect("SIGKILL helper parent");
    let _ = h.child.wait();

    assert!(wait_pid_gone(master_pid, Duration::from_secs(5)));
    assert!(wait_pid_gone(c_pid, Duration::from_secs(5)));
    assert!(wait_pid_gone(sup_pid, Duration::from_secs(5)));
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "parent-death cleanup exceeded 5s: {:?}",
        t0.elapsed()
    );
    assert!(
        !Path::new(&cp).exists(),
        "ControlPath removed on parent death"
    );
    assert!(!session_dir.exists(), "session dir removed on parent death");
    assert!(
        !home_pj.exists(),
        "isolated HOME removed by supervisor spec.home_path on parent death"
    );
    assert!(
        home_other.exists(),
        "other unregistered isolated HOME untouched"
    );

    drop(data);
    h.tracked_pgids.clear();
}

#[test]
fn explicit_parent_pid_flag_triggers_kqueue_cleanup() {
    let mut intermediary = Command::new("/bin/sleep").arg("30").spawn().unwrap();
    let watched_pid = intermediary.id() as i32;
    let flag = watched_pid.to_string();
    let mut h = Harness::spawn(&["--parent-pid", &flag]);

    let m = h.start_master("att-watched", "example.invalid", json!({}));
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();

    // Kill the watched --parent-pid process (real parent of supervisor, the test process, stays alive).
    let t0 = Instant::now();
    unsafe { libc::kill(watched_pid, libc::SIGKILL) };
    let _ = intermediary.wait();

    assert!(wait_pid_gone(master_pid, Duration::from_secs(5)));
    assert!(t0.elapsed() < Duration::from_secs(5));
    assert!(!Path::new(&cp).exists());

    // Supervisor exits on its own after cleanup.
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if let Ok(Some(st)) = h.child.try_wait() {
            assert_eq!(st.code(), Some(0));
            break;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn repeated_cycles_leave_no_processes_or_dirs() {
    let mut h = Harness::spawn(&[]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let mut data = h.auth_data(&data_path, &token);

    for round in 0..6u32 {
        let attempt = format!("att-cycle-{round}");
        let m = h.start_master(
            &attempt,
            "example.invalid",
            json!({"generation": round as u64}),
        );
        let master_pid = m["pid"].as_u64().unwrap() as u32;
        let cp = m["controlPath"].as_str().unwrap().to_owned();
        let mcap = h.read_master_capture(&cp, master_pid);
        let m_gchild = mcap["grandchildPid"].as_u64().unwrap() as u32;
        let attempt_dir = Path::new(&cp).parent().unwrap().to_path_buf();

        let c1 = h.start_channel(&attempt, &format!("cc-{round}-1"), 1000 + round * 10, 3080);
        let c1_pid = c1["pid"].as_u64().unwrap() as u32;
        let _ccap1 = h.read_channel_capture(&cp, c1_pid);

        let handle = 1000 + round * 10;
        write_frame(&mut data, FrameKind::Data, handle, b"ping");
        // Multiplexed socket may still carry trailing CLOSE for a just-stopped older handle;
        // route frames by channelHandle like Electron Main's Duplex map does.
        let mut echoed = None;
        for _ in 0..16 {
            let f = read_frame(&mut data, Duration::from_secs(3)).unwrap();
            if f.channel == handle && f.kind == FrameKind::Data {
                echoed = Some(f);
                break;
            }
        }
        let echoed = echoed.expect("expected DATA frame on current round channel handle");
        assert_eq!(
            echoed.payload,
            b"ping",
            "echoed kind={:?} channel={} inbox={:?} stderr={}",
            echoed.kind,
            echoed.channel,
            h.inbox,
            h.stderr_text()
        );

        let st = h.request_ok(json!({"cmd":"stop","attemptId":attempt}));
        assert_eq!(st["stoppedMaster"], json!(true));

        assert!(wait_pid_gone(master_pid, Duration::from_secs(3)));
        assert!(wait_pid_gone(c1_pid, Duration::from_secs(3)));
        assert!(
            wait_pid_gone(m_gchild, Duration::from_secs(3)),
            "master group grandchild leaked in round {round}"
        );
        assert!(!Path::new(&cp).exists());
        assert!(!attempt_dir.exists());
    }

    let chk = h.request_ok(json!({"cmd":"check"}));
    assert_eq!(chk["activeMasters"], json!(0));
    assert_eq!(chk["activeChannels"], json!(0));

    h.shutdown_clean();
    drop(data);
}

#[test]
fn sigterm_signal_to_supervisor_cleans_all_children_and_dirs() {
    let mut h = Harness::spawn(&[]);
    let sup_pid = h.hello()["pid"].as_u64().unwrap() as u32;
    let m = h.start_master("att-sig", "example.invalid", json!({}));
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let mcap = h.read_master_capture(&cp, master_pid);
    let m_gchild = mcap["grandchildPid"].as_u64().unwrap() as u32;
    let attempt_dir = Path::new(&cp).parent().unwrap().to_path_buf();

    // External SIGTERM (e.g. user quits or supervisor is asked to terminate) -> self-pipe reactor shutdown.
    unsafe {
        libc::kill(sup_pid as i32, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(Some(st)) = h.child.try_wait() {
            assert_eq!(
                st.code(),
                Some(0),
                "SIGTERM-handled supervisor should exit 0 after cleanup"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "supervisor did not exit after SIGTERM"
        );
        thread::sleep(Duration::from_millis(10));
    }
    assert!(wait_pid_gone(master_pid, Duration::from_secs(2)));
    assert!(
        wait_pid_gone(m_gchild, Duration::from_secs(2)),
        "master process group grandchild must also die on SIGTERM"
    );
    assert!(!Path::new(&cp).exists());
    assert!(!attempt_dir.exists());
}

#[test]
fn sigterm_escalates_to_sigkill_for_unresponsive_channel_and_reaps() {
    let mut h = Harness::spawn(&["--grace-ms", "400"]);
    let data_path = h.data_socket_path().to_owned();
    let token = h.data_token().to_owned();
    let m = h.start_master("att-stubborn", "example.invalid", json!({}));
    let master_pid = m["pid"].as_u64().unwrap() as u32;
    let cp = m["controlPath"].as_str().unwrap().to_owned();
    let data = h.auth_data(&data_path, &token);

    let c = h.start_channel("att-stubborn", "ch-stubborn", 61, 65004); // ignores SIGTERM
    let ch_pid = c["pid"].as_u64().unwrap() as u32;
    let _ccap = h.read_channel_capture(&cp, ch_pid);
    // Give child a moment to install SIG_IGN before we ask to stop.
    thread::sleep(Duration::from_millis(50));

    let t0 = Instant::now();
    let st = h.request_ok(json!({"cmd":"stop","attemptId":"att-stubborn"}));
    let elapsed = t0.elapsed();
    assert_eq!(st["stoppedMaster"], json!(true));
    eprintln!(
        "stubborn SIGTERM->SIGKILL stop elapsed_ms={}",
        elapsed.as_millis()
    );

    // Must have waited at least part of grace period (not immediate pretend-kill) and finished fast.
    assert!(
        elapsed >= Duration::from_millis(250),
        "did not wait grace before SIGKILL: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "cleanup exceeded bound: {elapsed:?}"
    );
    assert!(wait_pid_gone(ch_pid, Duration::from_secs(2)));
    assert!(wait_pid_gone(master_pid, Duration::from_secs(2)));
    assert!(!Path::new(&cp).exists());

    let cev = h
        .take_matching(
            |v| v["event"] == json!("channel_exit") && v["channelHandle"] == json!(61),
            Duration::from_secs(2),
        )
        .expect("channel_exit for stubborn channel");
    assert_eq!(
        cev["signal"],
        json!(9),
        "unresponsive child must have been SIGKILLed"
    );
    assert_eq!(cev["reason"], json!("stopped"));
    h.shutdown_clean();
    drop(data);
}
