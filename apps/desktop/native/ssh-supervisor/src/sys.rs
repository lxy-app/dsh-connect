//! Small, auditable wrappers over Unix / macOS libc primitives.

use std::io;
use std::sync::atomic::{AtomicI32, Ordering};

pub const MAX_PGID_SLOTS: usize = 512;

/// Lock-free registry of process groups owned by live, not-yet-fully-reaped children.
///
/// Used by the panic hook as a last-resort kill switch so an unexpected Rust panic
/// can never leave an authenticated OpenSSH ControlMaster or `-W` behind.
static PGID_SLOTS: [AtomicI32; MAX_PGID_SLOTS] = [const { AtomicI32::new(0) }; MAX_PGID_SLOTS];

static SIGNAL_WRITE_FD: AtomicI32 = AtomicI32::new(-1);
static LAST_SIGNAL: AtomicI32 = AtomicI32::new(0);

pub fn register_pgid(pgid: i32) {
    if pgid <= 1 {
        return;
    }
    for slot in &PGID_SLOTS {
        if slot
            .compare_exchange(0, pgid, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            return;
        }
    }
}

pub fn unregister_pgid(pgid: i32) {
    for slot in &PGID_SLOTS {
        if slot.load(Ordering::Acquire) == pgid {
            let _ = slot.compare_exchange(pgid, 0, Ordering::AcqRel, Ordering::Acquire);
        }
    }
}

/// Sends `sig` to every currently registered process group (never our own group).
pub fn signal_registered_groups(sig: i32) {
    for slot in &PGID_SLOTS {
        let pgid = slot.load(Ordering::Acquire);
        if pgid > 1 {
            unsafe {
                libc::kill(-pgid, sig);
            }
        }
    }
}

/// Panic-hook safety net: SIGKILL all owned groups and clear slots.
pub fn emergency_kill_registered_groups() {
    for slot in &PGID_SLOTS {
        let pgid = slot.swap(0, Ordering::AcqRel);
        if pgid > 1 {
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
}

pub fn install_panic_hook() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            emergency_kill_registered_groups();
            previous(info);
        }));
    });
}

extern "C" fn signal_trampoline(sig: libc::c_int) {
    LAST_SIGNAL.store(sig, Ordering::Relaxed);
    let fd = SIGNAL_WRITE_FD.load(Ordering::Relaxed);
    if fd >= 0 {
        let byte: u8 = 1;
        unsafe {
            libc::write(fd, (&byte as *const u8).cast(), 1);
        };
    }
}

/// Installs non-SA_RESTART handlers writing to `self_pipe_write_fd` and ignores SIGPIPE.
pub fn install_signal_handlers(self_pipe_write_fd: libc::c_int) -> io::Result<()> {
    SIGNAL_WRITE_FD.store(self_pipe_write_fd, Ordering::SeqCst);
    unsafe {
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            let mut sa: libc::sigaction = std::mem::zeroed();
            sa.sa_sigaction = signal_trampoline as *const () as usize;
            sa.sa_flags = 0; // No SA_RESTART so poll() returns EINTR immediately.
            libc::sigemptyset(&mut sa.sa_mask);
            if libc::sigaction(sig, &sa, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        let mut ign: libc::sigaction = std::mem::zeroed();
        ign.sa_sigaction = libc::SIG_IGN;
        libc::sigemptyset(&mut ign.sa_mask);
        if libc::sigaction(libc::SIGPIPE, &ign, std::ptr::null_mut()) != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn take_last_signal() -> i32 {
    LAST_SIGNAL.swap(0, Ordering::SeqCst)
}

/// Pre-exec hook body: isolate into a fresh session/process group and restore SIGPIPE default.
///
/// # Safety
/// Must only be called from `Command::pre_exec` between fork and exec.
pub unsafe fn child_pre_exec_isolate() -> io::Result<()> {
    if libc::setsid() < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut dfl: libc::sigaction = std::mem::zeroed();
    dfl.sa_sigaction = libc::SIG_DFL;
    libc::sigemptyset(&mut dfl.sa_mask);
    if libc::sigaction(libc::SIGPIPE, &dfl, std::ptr::null_mut()) != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn set_nonblock(fd: libc::c_int) -> io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn set_cloexec(fd: libc::c_int) -> io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn configure_fd(fd: libc::c_int) -> io::Result<()> {
    set_nonblock(fd)?;
    set_cloexec(fd)?;
    Ok(())
}

/// Closes an fd exactly once (never retries on EINTR).
pub fn close_fd(fd: libc::c_int) {
    if fd >= 0 {
        unsafe {
            libc::close(fd);
        }
    }
}

pub fn close_opt_fd(slot: &mut Option<libc::c_int>) {
    if let Some(fd) = slot.take() {
        close_fd(fd);
    }
}

pub fn kill_group(pgid: i32, sig: i32) {
    if pgid > 1 {
        unsafe {
            libc::kill(-pgid, sig);
        }
    }
}

pub fn process_exists(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    unsafe {
        if libc::kill(pid, 0) == 0 {
            return true;
        }
        let err = io::Error::last_os_error();
        err.raw_os_error() != Some(libc::ESRCH)
    }
}

pub fn create_nonblocking_pipe() -> io::Result<(libc::c_int, libc::c_int)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if let Err(e) = configure_fd(fds[0]).and_then(|()| configure_fd(fds[1])) {
        close_fd(fds[0]);
        close_fd(fds[1]);
        return Err(e);
    }
    Ok((fds[0], fds[1]))
}

pub fn read_nonblocking(fd: libc::c_int, buf: &mut [u8]) -> io::Result<usize> {
    let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
    if n < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(n as usize)
    }
}

pub fn write_nonblocking(fd: libc::c_int, buf: &[u8]) -> io::Result<usize> {
    let n = unsafe { libc::write(fd, buf.as_ptr().cast(), buf.len()) };
    if n < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(n as usize)
    }
}

pub fn is_would_block(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    )
}

pub fn random_hex_token() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut bytes)?;
    Ok(hex_encode(&bytes))
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}
