//! Thin process entry point: only `main` touches stdout/stderr/process exit.

use std::io::Write;

fn main() {
    // Never let a closed peer socket kill the helper via SIGPIPE before it can
    // exit cleanly with a non-zero status and static stderr.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }

    match ssh_askpass::run_from_process() {
        Ok(secret) => {
            let mut out = std::io::stdout().lock();
            let written = out
                .write_all(secret.as_bytes())
                .and_then(|()| out.write_all(b"\n"))
                .and_then(|()| out.flush());
            if written.is_err() {
                let f = ssh_askpass::Failure::IoFailed;
                let _ = std::io::stderr()
                    .lock()
                    .write_all(f.stderr_message().as_bytes());
                std::process::exit(f.exit_code());
            }
        }
        Err(failure) => {
            let _ = std::io::stderr()
                .lock()
                .write_all(failure.stderr_message().as_bytes());
            std::process::exit(failure.exit_code());
        }
    }
}
