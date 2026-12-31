//! Integration tests spawning the real `ssh-askpass` binary against real UDS
//! test servers (never a real sshd, never a shell, dummy secrets only).

use std::fs::{self, DirBuilder};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const CAP: &str = "fedcba9876543210fedcba9876543210";
const PROMPT: &str = "devuser@host.example's password: ";
const DUMMY_SECRET: &str = "dummy-s3cr3t-value-9f8e7d6c5b4a";

const STATIC_STDERRS: [&str; 8] = [
    "ssh-askpass: cancelled\n",
    "ssh-askpass: invalid arguments\n",
    "ssh-askpass: invalid environment\n",
    "ssh-askpass: socket verification failed\n",
    "ssh-askpass: connection failed\n",
    "ssh-askpass: request timed out\n",
    "ssh-askpass: protocol error\n",
    "ssh-askpass: transport failed\n",
];

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = PathBuf::from(format!("/tmp/dsh-askpass-it-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Self(dir)
    }

    fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn bind_private(path: &Path) -> UnixListener {
    if let Some(parent) = path.parent() {
        DirBuilder::new()
            .mode(0o700)
            .recursive(true)
            .create(parent)
            .unwrap();
    }
    let listener = UnixListener::bind(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    listener
}

fn run_helper(args: &[&str], envs: &[(&str, &str)]) -> Output {
    run_helper_inner(args, envs, Duration::from_secs(6))
}

fn run_helper_inner(args: &[&str], envs: &[(&str, &str)], max_wait: Duration) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_ssh-askpass"));
    cmd.env_remove("DSH_SSH_ASKPASS_SOCKET")
        .env_remove("DSH_SSH_ASKPASS_CAPABILITY")
        .env_remove("DSH_SSH_ASKPASS_TIMEOUT_MS")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().expect("spawn ssh-askpass binary");
    let deadline = Instant::now() + max_wait;
    loop {
        match child.try_wait().expect("try_wait ssh-askpass") {
            Some(_) => break,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("ssh-askpass did not exit within {max_wait:?}");
            }
            None => thread::sleep(Duration::from_millis(5)),
        }
    }
    child
        .wait_with_output()
        .expect("collect ssh-askpass output")
}

fn assert_failure_static(out: &Output, forbidden: &[&str]) {
    assert!(!out.status.success(), "expected non-zero exit, got {out:?}");
    assert!(
        out.stdout.is_empty(),
        "failure must write zero stdout bytes, got {} bytes",
        out.stdout.len()
    );
    let stderr = String::from_utf8(out.stderr.clone()).expect("stderr is valid UTF-8");
    assert!(
        STATIC_STDERRS.contains(&stderr.as_str()),
        "stderr must be one fixed static line, got {stderr:?}"
    );
    for needle in forbidden {
        if !needle.is_empty() {
            assert!(!stderr.contains(needle), "stderr leaked forbidden marker");
        }
    }
}

fn read_request_line(conn: &mut UnixStream) -> io::Result<(Vec<u8>, serde_json::Value)> {
    let mut reader = BufReader::new(conn.try_clone()?);
    let mut raw = Vec::new();
    let n = reader.read_until(b'\n', &mut raw)?;
    if n == 0 || !raw.ends_with(b"\n") {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "no full line"));
    }
    let v: serde_json::Value = serde_json::from_slice(&raw)?;
    Ok((raw, v))
}

fn standard_env(sock: &Path) -> Vec<(&'static str, String)> {
    vec![
        (
            "DSH_SSH_ASKPASS_SOCKET",
            sock.to_string_lossy().into_owned(),
        ),
        ("DSH_SSH_ASKPASS_CAPABILITY", CAP.to_owned()),
    ]
}

fn to_refs<'a>(pairs: &'a [(&'static str, String)]) -> Vec<(&'static str, &'a str)> {
    pairs.iter().map(|(k, v)| (*k, v.as_str())).collect()
}

#[test]
fn valid_secret_written_exactly_once_and_no_shell_expansion() {
    let dir = TempDir::new();
    let sock = dir.join("a.sock");
    let listener = bind_private(&sock);
    // Shell metacharacters in prompt and secret must be treated as opaque data.
    let marker = dir.join("must-not-exist-pwned");
    let prompt = format!("user's \"pw\": $(touch {}) `id` ; ", marker.display());
    let secret = "dummy-p@ss\"word\\$(touch pwned)`id`秘密".to_owned();
    let expected_secret = secret.clone();
    let prompt_for_env = prompt.clone();
    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().unwrap();
        conn.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let (_, v) = read_request_line(&mut conn).unwrap();
        assert_eq!(v["version"], serde_json::json!(1));
        assert_eq!(v["type"], serde_json::json!("request"));
        assert_eq!(v["capability"], serde_json::json!(CAP));
        assert_eq!(v["prompt"], serde_json::json!(prompt));
        let reply = serde_json::json!({
            "version": 1,
            "type": "secret",
            "secret": expected_secret,
        });
        let mut bytes = serde_json::to_vec(&reply).unwrap();
        bytes.push(b'\n');
        conn.write_all(&bytes).unwrap();
        conn.flush().unwrap();
    });
    let mut envs = standard_env(&sock);
    envs.push(("DSH_SSH_ASKPASS_TIMEOUT_MS", "3000".to_owned()));
    let out = run_helper(&[&prompt_for_env], &to_refs(&envs));
    server.join().unwrap();

    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {:?}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.stdout, format!("{secret}\n").into_bytes());
    assert!(out.stderr.is_empty(), "stderr must be empty on success");
    assert!(!marker.exists(), "prompt must never reach a shell");
}

#[test]
fn missing_prompt_argument_sends_empty_prompt_string() {
    let dir = TempDir::new();
    let sock = dir.join("empty-prompt.sock");
    let listener = bind_private(&sock);
    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().unwrap();
        let (_, v) = read_request_line(&mut conn).unwrap();
        assert_eq!(v["prompt"], serde_json::json!(""));
        conn.write_all(
            format!("{{\"version\":1,\"type\":\"secret\",\"secret\":\"{DUMMY_SECRET}\"}}\n")
                .as_bytes(),
        )
        .unwrap();
    });
    let out = run_helper(&[], &to_refs(&standard_env(&sock)));
    server.join().unwrap();
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(out.stdout, format!("{DUMMY_SECRET}\n").into_bytes());
}

#[test]
fn cancel_returns_nonzero_no_stdout_static_stderr_without_leaks() {
    let dir = TempDir::new();
    let sock = dir.join("cancel.sock");
    let listener = bind_private(&sock);
    let server = thread::spawn(move || {
        let (mut conn, _) = listener.accept().unwrap();
        let (_, v) = read_request_line(&mut conn).unwrap();
        assert_eq!(v["capability"], serde_json::json!(CAP));
        conn.write_all(b"{\"version\":1,\"type\":\"cancel\"}\n")
            .unwrap();
    });
    let out = run_helper(&[PROMPT], &to_refs(&standard_env(&sock)));
    server.join().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_failure_static(&out, &[DUMMY_SECRET, PROMPT, CAP, sock.to_str().unwrap()]);
}

#[test]
fn wrong_capability_judged_by_server_and_repeated_capability_rejected() {
    let dir = TempDir::new();
    let sock = dir.join("onetime.sock");
    let listener = bind_private(&sock);
    let server = thread::spawn(move || {
        // One-time capability store owned by test server: wrong or reused cap -> cancel/close.
        let mut used = std::collections::HashSet::new();
        let mut attempts = 0;
        let mut rejections = 0;
        for _ in 0..4 {
            let Ok((mut conn, _)) = listener.accept() else {
                break;
            };
            attempts += 1;
            conn.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let Ok((_, v)) = read_request_line(&mut conn) else {
                continue;
            };
            let cap = v["capability"].as_str().unwrap_or("");
            // Server-side policy: only exact capability, exactly once.
            let valid = cap == CAP && used.insert(cap.to_owned());
            if !valid {
                rejections += 1;
                // Deterministic mix: 1st rejection = cancel, 2nd = abrupt close, ...
                if rejections % 2 == 1 {
                    let _ = conn.write_all(b"{\"version\":1,\"type\":\"cancel\"}\n");
                }
                drop(conn);
            } else {
                let line = format!(
                    "{{\"version\":1,\"type\":\"secret\",\"secret\":\"{DUMMY_SECRET}\"}}\n"
                );
                conn.write_all(line.as_bytes()).unwrap();
                drop(conn);
            }
        }
        attempts
    });

    // 1) Wrong capability (not CAP) -> server rejects via cancel.
    let mut wrong_env = standard_env(&sock);
    wrong_env[1].1 = "0000000000000000000000000000dead".to_owned();
    let out_wrong = run_helper(&[PROMPT], &to_refs(&wrong_env));
    assert!(!out_wrong.status.success());
    assert_failure_static(
        &out_wrong,
        &[DUMMY_SECRET, PROMPT, "0000000000000000000000000000dead"],
    );

    // 2) Correct one-time capability -> server accepts once.
    let out_first = run_helper(&[PROMPT], &to_refs(&standard_env(&sock)));
    assert_eq!(out_first.status.code(), Some(0));
    assert_eq!(out_first.stdout, format!("{DUMMY_SECRET}\n").into_bytes());

    // 3) Repeated request with SAME capability (fresh helper process) -> server rejects via abrupt close.
    let out_second = run_helper(&[PROMPT], &to_refs(&standard_env(&sock)));
    assert!(!out_second.status.success());
    assert_failure_static(&out_second, &[DUMMY_SECRET, PROMPT, CAP]);

    // 4) Repeat again -> rejected again.
    let out_third = run_helper(&[PROMPT], &to_refs(&standard_env(&sock)));
    assert!(!out_third.status.success());
    assert_failure_static(&out_third, &[DUMMY_SECRET, PROMPT, CAP]);

    let attempts = server.join().unwrap();
    assert_eq!(
        attempts, 4,
        "helper must make exactly one connection per run"
    );
}

#[test]
fn duplicate_or_trailing_response_lines_never_emit_second_or_late_secret() {
    let dir = TempDir::new();

    // (a) Two valid secret lines back-to-back: helper emits ONLY the first, once.
    let sock_a = dir.join("dup-a.sock");
    let la = bind_private(&sock_a);
    let sa = thread::spawn(move || {
        let (mut conn, _) = la.accept().unwrap();
        let _ = read_request_line(&mut conn).unwrap();
        let first =
            format!("{{\"version\":1,\"type\":\"secret\",\"secret\":\"{DUMMY_SECRET}\"}}\n");
        let second =
            "{\"version\":1,\"type\":\"secret\",\"secret\":\"dummy-second-must-not-appear\"}\n";
        let _ = conn.write_all(first.as_bytes());
        let _ = conn.write_all(second.as_bytes());
        thread::sleep(Duration::from_millis(100));
    });
    let out_a = run_helper(&[PROMPT], &to_refs(&standard_env(&sock_a)));
    sa.join().unwrap();
    assert_eq!(out_a.status.code(), Some(0));
    assert_eq!(out_a.stdout, format!("{DUMMY_SECRET}\n").into_bytes());
    let stdout_text = String::from_utf8_lossy(&out_a.stdout);
    assert_eq!(stdout_text.matches(DUMMY_SECRET).count(), 1);
    assert!(!stdout_text.contains("dummy-second-must-not-appear"));

    // (b) Cancel followed by secret line: cancel wins, no secret emitted.
    let sock_b = dir.join("dup-b.sock");
    let lb = bind_private(&sock_b);
    let sb = thread::spawn(move || {
        let (mut conn, _) = lb.accept().unwrap();
        let _ = read_request_line(&mut conn).unwrap();
        let _ = conn.write_all(b"{\"version\":1,\"type\":\"cancel\"}\n");
        let _ = conn.write_all(
            format!("{{\"version\":1,\"type\":\"secret\",\"secret\":\"{DUMMY_SECRET}\"}}\n")
                .as_bytes(),
        );
        thread::sleep(Duration::from_millis(100));
    });
    let out_b = run_helper(&[PROMPT], &to_refs(&standard_env(&sock_b)));
    sb.join().unwrap();
    assert_eq!(out_b.status.code(), Some(1));
    assert_failure_static(&out_b, &[DUMMY_SECRET, PROMPT, CAP]);
}

#[test]
fn timeout_when_server_accepts_and_never_replies() {
    let dir = TempDir::new();
    let sock = dir.join("slow.sock");
    let listener = bind_private(&sock);
    let (tx, rx) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        if let Ok((mut conn, _)) = listener.accept() {
            let got = read_request_line(&mut conn).is_ok();
            let _ = tx.send(got);
            // Hold socket open without replying until client disconnects.
            let mut buf = [0u8; 64];
            let _ = conn.read(&mut buf);
        }
    });
    let mut envs = standard_env(&sock);
    envs.push(("DSH_SSH_ASKPASS_TIMEOUT_MS", "200".to_owned()));
    let start = Instant::now();
    let out = run_helper_inner(&[PROMPT], &to_refs(&envs), Duration::from_secs(3));
    let elapsed = start.elapsed();
    assert!(rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false));
    server.join().unwrap();

    assert_eq!(out.status.code(), Some(2));
    assert_failure_static(&out, &[DUMMY_SECRET, PROMPT, CAP]);
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        "ssh-askpass: request timed out\n"
    );
    assert!(
        elapsed >= Duration::from_millis(150),
        "returned too early: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "timeout too slow: {elapsed:?}"
    );
}

#[test]
fn line_size_limit_enforced_before_newline_and_after_newline() {
    let dir = TempDir::new();
    for (idx, newline_terminated) in [true, false].into_iter().enumerate() {
        let sock = dir.join(&format!("big-{idx}.sock"));
        let listener = bind_private(&sock);
        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let _ = read_request_line(&mut conn).unwrap();
            let mut payload = b"{\"version\":1,\"type\":\"secret\",\"secret\":\"".to_vec();
            payload.resize(payload.len() + 70 * 1024, b'A');
            payload.extend(b"\"}");
            if newline_terminated {
                payload.push(b'\n');
            }
            // Write what fits; client should fail closed and close quickly.
            let _ = conn.write_all(&payload);
            let _ = conn.flush();
            thread::sleep(Duration::from_millis(50));
        });
        let start = Instant::now();
        let mut envs = standard_env(&sock);
        envs.push(("DSH_SSH_ASKPASS_TIMEOUT_MS", "3000".to_owned()));
        let out = run_helper_inner(&[PROMPT], &to_refs(&envs), Duration::from_secs(4));
        assert!(start.elapsed() < Duration::from_secs(3));
        server.join().unwrap();
        assert!(!out.status.success());
        assert_failure_static(&out, &[DUMMY_SECRET, PROMPT, CAP]);
        assert_eq!(
            String::from_utf8_lossy(&out.stderr),
            "ssh-askpass: protocol error\n"
        );
    }
}

#[test]
fn hostile_or_malformed_replies_fail_closed_without_partial_secret_output() {
    let dir = TempDir::new();
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("version2", b"{\"version\":2,\"type\":\"secret\",\"secret\":\"dummy-s1\"}\n".to_vec()),
        ("wrong-shape", format!("{{\"version\":1,\"type\":\"response\",\"ok\":true,\"secret\":\"{DUMMY_SECRET}\"}}\n").into_bytes()),
        ("extra-field", format!("{{\"version\":1,\"type\":\"secret\",\"secret\":\"{DUMMY_SECRET}\",\"ok\":true}}\n").into_bytes()),
        ("cancel-with-secret", format!("{{\"version\":1,\"type\":\"cancel\",\"secret\":\"{DUMMY_SECRET}\"}}\n").into_bytes()),
        ("embedded-newline", b"{\"version\":1,\"type\":\"secret\",\"secret\":\"prefix-dummy-secret\\nsecond\"}\n".to_vec()),
        ("empty-secret", b"{\"version\":1,\"type\":\"secret\",\"secret\":\"\"}\n".to_vec()),
        ("unterminated-eof", format!("{{\"version\":1,\"type\":\"secret\",\"secret\":\"{DUMMY_SECRET}\"}}").into_bytes()),
        ("not-json", b"garbage dummy line\n".to_vec()),
    ];
    for (name, reply) in cases {
        let sock = dir.join(&format!("case-{}.sock", name.replace(':', "-")));
        let listener = bind_private(&sock);
        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let _ = read_request_line(&mut conn).unwrap();
            let _ = conn.write_all(&reply);
            drop(conn);
        });
        let out = run_helper(&[PROMPT], &to_refs(&standard_env(&sock)));
        server.join().unwrap();
        assert_failure_static(
            &out,
            &[DUMMY_SECRET, "dummy-s1", "prefix-dummy-secret", PROMPT, CAP],
        );
    }
}

#[test]
fn env_and_socket_permission_failures_close_before_revealing_anything() {
    let dir = TempDir::new();
    let (l_open, open_sock) = {
        let p = dir.join("open.sock");
        (bind_private(&p), p)
    };
    fs::set_permissions(&open_sock, fs::Permissions::from_mode(0o666)).unwrap();
    l_open.set_nonblocking(true).unwrap();

    // 0666 socket is rejected without connecting (server sees zero accepts).
    let out_open = run_helper(&[PROMPT], &to_refs(&standard_env(&open_sock)));
    assert_failure_static(&out_open, &[PROMPT, CAP, open_sock.to_str().unwrap()]);
    assert!(
        l_open.accept().is_err(),
        "must not connect to group/world-accessible socket"
    );

    // Symlink to a 0600 socket is rejected (no symlink following).
    let real_dir = TempDir::new();
    let real_sock = real_dir.join("real.sock");
    let _l_real = bind_private(&real_sock);
    let link_sock = dir.join("link.sock");
    symlink(&real_sock, &link_sock).unwrap();
    let out_link = run_helper(&[PROMPT], &to_refs(&standard_env(&link_sock)));
    assert_failure_static(&out_link, &[PROMPT, CAP, link_sock.to_str().unwrap()]);

    // Regular file at socket path.
    let reg = dir.join("regular.sock");
    fs::write(&reg, b"not a socket").unwrap();
    fs::set_permissions(&reg, fs::Permissions::from_mode(0o600)).unwrap();
    let out_reg = run_helper(&[PROMPT], &to_refs(&standard_env(&reg)));
    assert_failure_static(&out_reg, &[PROMPT, CAP, reg.to_str().unwrap()]);

    // Missing socket env.
    let out_no_sock = run_helper(&[PROMPT], &[("DSH_SSH_ASKPASS_CAPABILITY", CAP)]);
    assert_failure_static(&out_no_sock, &[PROMPT, CAP]);

    // Missing capability env.
    let out_no_cap = run_helper(
        &[PROMPT],
        &[("DSH_SSH_ASKPASS_SOCKET", "/tmp/nonexistent-dsh.sock")],
    );
    assert_failure_static(&out_no_cap, &[PROMPT]);

    // Invalid capability strings (fail closed locally, before any connection).
    for bad_cap in [
        "",
        "bad cap with spaces",
        "bad\nnewline",
        "x".repeat(200).as_str(),
    ] {
        let out_bad_cap = run_helper(
            &[PROMPT],
            &[
                ("DSH_SSH_ASKPASS_SOCKET", open_sock.to_str().unwrap()),
                ("DSH_SSH_ASKPASS_CAPABILITY", bad_cap),
            ],
        );
        assert_failure_static(&out_bad_cap, &[PROMPT, bad_cap, "bad cap with spaces"]);
    }

    // Relative socket path rejected.
    let out_rel = run_helper(
        &[PROMPT],
        &[
            ("DSH_SSH_ASKPASS_SOCKET", "relative.sock"),
            ("DSH_SSH_ASKPASS_CAPABILITY", CAP),
        ],
    );
    assert_failure_static(&out_rel, &[PROMPT, CAP]);

    // Too many argv args rejected without logging either prompt.
    let out_args = run_helper(
        &["prompt-secret-one", "prompt-secret-two"],
        &to_refs(&standard_env(&open_sock)),
    );
    assert_failure_static(&out_args, &["prompt-secret-one", "prompt-secret-two", CAP]);
}

#[test]
fn binary_name_is_ssh_askpass_and_closed_stdout_does_not_panic_or_leak() {
    let bin = Path::new(env!("CARGO_BIN_EXE_ssh-askpass"));
    assert_eq!(bin.file_name().unwrap(), "ssh-askpass");

    // Peer closes immediately after accept (before/while helper writes): no SIGPIPE crash, no stdout secret.
    let dir = TempDir::new();
    let sock = dir.join("early-close.sock");
    let listener = bind_private(&sock);
    let server = thread::spawn(move || {
        if let Ok((conn, _)) = listener.accept() {
            drop(conn);
        }
    });
    let out = run_helper(&[PROMPT], &to_refs(&standard_env(&sock)));
    server.join().unwrap();
    assert_failure_static(&out, &[DUMMY_SECRET, PROMPT, CAP]);
}
