//! `ssh-supervisor` binary entry point.
//!
//! CLI flags (all optional, fixed names — never shell commands):
//!   --ssh-path <abs path>            OpenSSH executable (default /usr/bin/ssh)
//!   --runtime-dir <abs dir>          Private session parent dir override
//!   --parent-pid <pid>               Monitor this parent PID instead of getppid()
//!   --max-channels <n>               Global active channel cap (default 256)
//!   --max-channels-per-master <n>    Per-master active channel cap (default 64)
//!   --max-channel-rate <n>           Global new channels/sec cap (default 120)
//!   --grace-ms <ms>                  SIGTERM->SIGKILL grace (50..=4000, default 1000)

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use ssh_supervisor::error::SupervisorError;
use ssh_supervisor::protocol::{error_response, serialize_line};
use ssh_supervisor::sys::install_panic_hook;
use ssh_supervisor::{Supervisor, SupervisorOptions};

fn write_startup_error(msg: &'static str, code: &'static str) {
    let v = error_response(None, &SupervisorError::new(code, msg));
    let bytes = serialize_line(&v);
    use std::io::Write;
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(&bytes);
    let _ = stdout.flush();
}

fn next_arg(args: &[String], i: &mut usize, _flag: &str) -> Result<String, SupervisorError> {
    *i += 1;
    args.get(*i).cloned().ok_or(SupervisorError::new(
        "protocol_error",
        "missing CLI flag value",
    ))
}

fn parse_positive_u64(s: &str, max: u64) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok().filter(|v| *v >= 1 && *v <= max)
}

fn main() -> ExitCode {
    unsafe {
        libc::umask(0o077);
    }
    install_panic_hook();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut opts = SupervisorOptions::default();
    let mut explicit_parent_pid = false;
    let mut i = 0usize;

    while i < args.len() {
        let flag = args[i].as_str();
        match flag {
            "--ssh-path" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                opts.ssh_path = PathBuf::from(val);
            }
            "--runtime-dir" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                opts.runtime_dir = Some(PathBuf::from(val));
            }
            "--parent-pid" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                match parse_positive_u64(&val, i32::MAX as u64) {
                    Some(pid) => {
                        opts.parent_pid = pid as i32;
                        explicit_parent_pid = true;
                    }
                    None => {
                        write_startup_error("invalid --parent-pid", "protocol_error");
                        return ExitCode::from(2);
                    }
                }
            }
            "--max-channels" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                match parse_positive_u64(&val, 4096) {
                    Some(n) => opts.max_channels = n as usize,
                    None => {
                        write_startup_error("invalid --max-channels", "protocol_error");
                        return ExitCode::from(2);
                    }
                }
            }
            "--max-channels-per-master" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                match parse_positive_u64(&val, 4096) {
                    Some(n) => opts.max_channels_per_master = n as usize,
                    None => {
                        write_startup_error("invalid --max-channels-per-master", "protocol_error");
                        return ExitCode::from(2);
                    }
                }
            }
            "--max-channel-rate" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                match parse_positive_u64(&val, 100_000) {
                    Some(n) => opts.max_channel_rate_per_sec = n as usize,
                    None => {
                        write_startup_error("invalid --max-channel-rate", "protocol_error");
                        return ExitCode::from(2);
                    }
                }
            }
            "--grace-ms" => {
                let val = match next_arg(&args, &mut i, flag) {
                    Ok(v) => v,
                    Err(e) => {
                        write_startup_error(e.message, e.code);
                        return ExitCode::from(2);
                    }
                };
                match parse_positive_u64(&val, 4000) {
                    Some(ms) => opts.sigterm_grace = Duration::from_millis(ms),
                    None => {
                        write_startup_error("invalid --grace-ms", "protocol_error");
                        return ExitCode::from(2);
                    }
                }
            }
            _ => {
                write_startup_error("unknown CLI flag", "protocol_error");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }

    if explicit_parent_pid {
        opts.check_getppid = false;
    }

    match Supervisor::new(opts) {
        Ok(sup) => {
            let code = sup.run();
            ExitCode::from((code & 0xff) as u8)
        }
        Err(e) => {
            write_startup_error(e.message, e.code);
            ExitCode::from(2)
        }
    }
}
