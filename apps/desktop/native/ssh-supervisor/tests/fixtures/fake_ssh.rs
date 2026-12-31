//! Test-only fake OpenSSH binary (never shipped, never touches real sshd).
//!
//! Compiled on demand by `tests/supervisor_e2e.rs` via `rustc` into a temp path.
//! Also provides `__parent_helper <supervisor> [args...]` to spawn supervisor as a
//! real child while passing stdin/stdout straight through, so tests can SIGKILL
//! the real parent while keeping the control pipe open.

use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::thread;
use std::time::Duration;

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in s.as_bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn json_array(items: &[String]) -> String {
    let parts: Vec<String> = items
        .iter()
        .map(|s| format!("\"{}\"", json_escape(s)))
        .collect();
    format!("[{}]", parts.join(","))
}

fn arg_after(args: &[String], flag: &str) -> Option<String> {
    for i in 0..args.len().saturating_sub(1) {
        if args[i] == flag {
            return Some(args[i + 1].clone());
        }
    }
    None
}

fn capture_dir(control_path: &str) -> PathBuf {
    env::temp_dir().join(format!("dshc-fakecap-{:016x}", fnv1a(control_path)))
}

fn write_capture(control_path: &str, name: &str, json: &str) -> io::Result<()> {
    let dir = capture_dir(control_path);
    fs::create_dir_all(&dir)?;
    let tmp = dir.join(format!(".tmp-{name}"));
    fs::write(&tmp, json)?;
    fs::rename(tmp, dir.join(name))
}

fn env_json() -> String {
    let keys = [
        "PATH",
        "HOME",
        "SSH_AUTH_SOCK",
        "SSH_ASKPASS",
        "SSH_ASKPASS_REQUIRE",
        "DSH_SSH_ASKPASS_CAPABILITY",
        "DSH_SSH_ASKPASS_SOCKET",
        "DSH_TOKEN",
        "DEEPSEEK_API_KEY",
        "USER",
        "LANG",
    ];
    let mut entries = Vec::new();
    for k in keys {
        let v = match env::var(k) {
            Ok(val) => format!("\"{}\"", json_escape(&val)),
            Err(_) => "null".to_owned(),
        };
        entries.push(format!("\"{k}\":{v}"));
    }
    format!("{{{}}}", entries.join(","))
}

fn spawn_grandchild() -> Option<u32> {
    Command::new("/bin/sleep")
        .arg("30")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
        .map(|c| c.id())
}

fn target_arg(args: &[String]) -> String {
    args.last().cloned().unwrap_or_default()
}

fn run_check(args: &[String], control_path: &str) -> ! {
    let target = target_arg(args);
    let my_pid = process::id();
    let cap_dir = capture_dir(control_path);
    let _ = fs::create_dir_all(&cap_dir);
    let _ = fs::write(
        cap_dir.join(format!("check-{my_pid}.json")),
        format!(
            "{{\"pid\":{my_pid},\"mode\":\"check\",\"args\":{},\"env\":{}}}",
            json_array(args),
            env_json()
        ),
    );

    if target == "check-hang.invalid" {
        thread::sleep(Duration::from_secs(10));
        process::exit(1);
    }

    if UnixStream::connect(control_path).is_err() {
        eprintln!("connect to {control_path} failed: No such file or directory");
        process::exit(255);
    }

    let pid_str = fs::read_to_string(cap_dir.join("master.pid")).unwrap_or_default();
    let mut real_pid: u32 = pid_str.trim().parse().unwrap_or(0);
    if target == "wrong-pid.invalid" {
        real_pid += 1000;
    }
    if target == "check-fail.invalid" {
        process::exit(1);
    }
    if target.ends_with("stdout.invalid") {
        println!("Master running (pid={real_pid})");
    } else {
        // Real OpenSSH mux client writes `Master running (pid=N)` to stderr.
        eprintln!("Master running (pid={real_pid})\r");
    }
    process::exit(0);
}

fn run_master(args: &[String], control_path: &str) -> ! {
    let target = target_arg(args);
    match target.as_str() {
        "fail-auth.invalid" => {
            eprintln!("Permission denied (publickey,password).");
            process::exit(255);
        }
        "host-key-changed.invalid" => {
            eprintln!(
                "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed."
            );
            process::exit(255);
        }
        "host-key-unknown.invalid" => {
            eprintln!(
                "The authenticity of host can't be established.\nHost key verification failed."
            );
            process::exit(255);
        }
        "dns-fail.invalid" => {
            eprintln!("ssh: Could not resolve hostname host: nodename nor servname provided");
            process::exit(255);
        }
        "unknown-failure-alias.invalid" => {
            eprintln!("unclassified failure detail-secret=xyz");
            process::exit(255);
        }
        _ => {}
    }

    let listener = match UnixListener::bind(control_path) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("failed to bind control socket: {e}");
            process::exit(1);
        }
    };
    let _ = listener.set_nonblocking(true);

    let my_pid = process::id();
    let cap_dir = capture_dir(control_path);
    let _ = fs::create_dir_all(&cap_dir);
    let _ = fs::write(cap_dir.join("master.pid"), my_pid.to_string());

    let grandchild = spawn_grandchild();
    let gcpid = grandchild
        .map(|v| v.to_string())
        .unwrap_or_else(|| "null".into());
    let json = format!(
        "{{\"pid\":{my_pid},\"grandchildPid\":{gcpid},\"mode\":\"master\",\"args\":{},\"env\":{}}}",
        json_array(args),
        env_json()
    );
    let _ = write_capture(control_path, &format!("master-{my_pid}.json"), &json);

    loop {
        while let Ok((conn, _)) = listener.accept() {
            drop(conn);
        }
        thread::sleep(Duration::from_millis(10));
    }
}

unsafe extern "C" {
    fn signal(signum: i32, handler: usize) -> usize;
}

fn run_channel(args: &[String], control_path: &str) -> ! {
    let fwd = arg_after(args, "-W").unwrap_or_else(|| "127.0.0.1:0".into());
    let port: u16 = fwd
        .rsplit(':')
        .next()
        .and_then(|p| p.trim_matches(']').parse().ok())
        .unwrap_or(0);
    let my_pid = process::id();

    if port == 1 {
        let _ = write_capture(
            control_path,
            &format!("ch-{my_pid}.json"),
            &format!(
                "{{\"pid\":{my_pid},\"mode\":\"channel\",\"args\":{},\"env\":{}}}",
                json_array(args),
                env_json()
            ),
        );
        eprintln!("channel 0: open failed: connect failed: Connection refused");
        process::exit(1);
    }

    let grandchild = if port == 65003 {
        spawn_grandchild()
    } else {
        None
    };
    let gcpid = grandchild
        .map(|v| v.to_string())
        .unwrap_or_else(|| "null".into());
    let _ = write_capture(
        control_path,
        &format!("ch-{my_pid}.json"),
        &format!(
            "{{\"pid\":{my_pid},\"grandchildPid\":{gcpid},\"mode\":\"channel\",\"args\":{},\"env\":{}}}",
            json_array(args),
            env_json()
        ),
    );

    if port == 65002 {
        // Fast exit immediately after writing a short response without reading stdin.
        let mut out = io::stdout();
        let _ = out.write_all(b"immediate-bye");
        let _ = out.flush();
        process::exit(0);
    }

    if port == 65001 {
        // Write 4 MiB deterministic stream to test backpressure and integrity.
        let mut out = io::stdout();
        let mut chunk = [0u8; 16 * 1024];
        let mut written = 0usize;
        const TOTAL: usize = 4 * 1024 * 1024;
        while written < TOTAL {
            let n = chunk.len().min(TOTAL - written);
            for (i, b) in chunk.iter_mut().take(n).enumerate() {
                *b = (((written + i) * 31) % 251) as u8;
            }
            if out.write_all(&chunk[..n]).is_err() {
                process::exit(0);
            }
            written += n;
        }
        let _ = out.flush();
        process::exit(0);
    }

    if port == 65004 {
        // Simulate an unresponsive ssh that ignores SIGTERM and must be SIGKILLed.
        unsafe {
            signal(15, 1); // SIGTERM -> SIG_IGN (1)
        }
        loop {
            thread::sleep(Duration::from_secs(1));
        }
    }

    // Default: exact binary echo until stdin EOF, then exit 0 (closing stdout).
    let mut input = io::stdin();
    let mut out = io::stdout();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match input.read(&mut buf) {
            Ok(0) => {
                let _ = out.flush();
                process::exit(0);
            }
            Ok(n) => {
                if out.write_all(&buf[..n]).is_err() {
                    process::exit(1);
                }
                if out.flush().is_err() {
                    process::exit(1);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => process::exit(1),
        }
    }
}

fn run_parent_helper(args: &[String]) -> ! {
    if args.len() < 2 {
        process::exit(64);
    }
    let supervisor = &args[1];
    let extra: Vec<String> = args[2..].to_vec();
    let status = Command::new(supervisor)
        .args(&extra)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status();
    match status {
        Ok(s) => process::exit(s.code().unwrap_or(1)),
        Err(_) => process::exit(1),
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("__parent_helper") {
        run_parent_helper(&args);
    }
    let control_path = arg_after(&args, "-S").unwrap_or_default();
    if control_path.is_empty() {
        eprintln!("fake-ssh: missing -S");
        process::exit(64);
    }
    // Only ever connect/bind inside this private attempt dir.
    let cp_path = Path::new(&control_path);
    if cp_path.as_os_str().as_encoded_bytes().len() > 90 {
        eprintln!("fake-ssh: control path too long");
        process::exit(65);
    }

    let is_check = args.windows(2).any(|w| w[0] == "-O" && w[1] == "check");
    if is_check {
        run_check(&args, &control_path);
    }
    let is_master = args.iter().any(|a| a == "-M");
    if is_master {
        run_master(&args, &control_path);
    }
    if args.iter().any(|a| a == "-W") {
        run_channel(&args, &control_path);
    }
    process::exit(64);
}
