//! Parent process monitoring: macOS `kqueue` `EVFILT_PROC`/`NOTE_EXIT` plus
//! reparenting (`getppid`) and ESRCH liveness checks as defense-in-depth.

use std::io;

use crate::sys::process_exists;
#[cfg(target_os = "macos")]
use crate::sys::set_cloexec;

pub struct ParentWatcher {
    expected_pid: i32,
    check_getppid: bool,
    dead: bool,
    #[cfg(target_os = "macos")]
    kq_fd: Option<libc::c_int>,
}

impl ParentWatcher {
    /// Creates a watcher for `expected_pid`. When `check_getppid` is true, any
    /// change of `getppid()` away from `expected_pid` is also treated as parent death.
    pub fn new(expected_pid: i32, check_getppid: bool) -> io::Result<Self> {
        #[cfg(target_os = "macos")]
        let mut kq_fd = None;
        #[cfg(target_os = "macos")]
        let mut dead = false;
        #[cfg(not(target_os = "macos"))]
        let dead = false;

        #[cfg(target_os = "macos")]
        unsafe {
            let kq = libc::kqueue();
            if kq >= 0 {
                if set_cloexec(kq).is_err() {
                    libc::close(kq);
                } else {
                    let change = libc::kevent {
                        ident: expected_pid as libc::uintptr_t,
                        filter: libc::EVFILT_PROC,
                        flags: libc::EV_ADD | libc::EV_CLEAR,
                        fflags: libc::NOTE_EXIT,
                        data: 0,
                        udata: std::ptr::null_mut(),
                    };
                    let ts = libc::timespec {
                        tv_sec: 0,
                        tv_nsec: 0,
                    };
                    let rc = libc::kevent(kq, &change, 1, std::ptr::null_mut(), 0, &ts);
                    if rc != 0 {
                        let err = io::Error::last_os_error();
                        // ESRCH means parent already exited before registration.
                        if err.raw_os_error() == Some(libc::ESRCH) {
                            dead = true;
                        }
                        // Keep kq open for other events or drop if registration failed hard.
                        kq_fd = Some(kq);
                    } else {
                        kq_fd = Some(kq);
                    }
                }
            }
        }

        Ok(Self {
            expected_pid,
            check_getppid,
            dead,
            #[cfg(target_os = "macos")]
            kq_fd,
        })
    }

    pub fn expected_pid(&self) -> i32 {
        self.expected_pid
    }

    pub fn kqueue_fd(&self) -> Option<libc::c_int> {
        #[cfg(target_os = "macos")]
        {
            self.kq_fd
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }

    /// Drains pending kqueue events. Call when the kqueue fd is readable in poll().
    pub fn on_kqueue_readable(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(kq) = self.kq_fd {
            unsafe {
                loop {
                    let mut events = [libc::kevent {
                        ident: 0,
                        filter: 0,
                        flags: 0,
                        fflags: 0,
                        data: 0,
                        udata: std::ptr::null_mut(),
                    }; 16];
                    let ts = libc::timespec {
                        tv_sec: 0,
                        tv_nsec: 0,
                    };
                    let n = libc::kevent(
                        kq,
                        std::ptr::null(),
                        0,
                        events.as_mut_ptr(),
                        events.len() as libc::c_int,
                        &ts,
                    );
                    if n <= 0 {
                        break;
                    }
                    for ev in events.iter().take(n as usize) {
                        if ev.filter == libc::EVFILT_PROC
                            && ev.ident as i32 == self.expected_pid
                            && (ev.fflags & libc::NOTE_EXIT != 0 || ev.flags & libc::EV_EOF != 0)
                        {
                            self.dead = true;
                        }
                    }
                    if n < events.len() as libc::c_int {
                        break;
                    }
                }
            }
        }
    }

    /// Fast non-blocking liveness check (also runs every reactor tick).
    pub fn is_parent_dead(&mut self) -> bool {
        if self.dead {
            return true;
        }
        if self.check_getppid {
            let current = unsafe { libc::getppid() };
            if current != self.expected_pid {
                self.dead = true;
                return true;
            }
        }
        if !process_exists(self.expected_pid) {
            // `kill(pid, 0)` returns ESRCH only once the PID no longer exists in
            // the process table (kqueue NOTE_EXIT already caught zombie stage).
            self.dead = true;
            return true;
        }
        false
    }
}

impl Drop for ParentWatcher {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(kq) = self.kq_fd.take() {
            unsafe {
                libc::close(kq);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[cfg(target_os = "macos")]
    #[test]
    fn kqueue_note_exit_detects_parent_death_even_when_stdin_stays_open() {
        // Spawn a short-lived sleeper as monitored parent.
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let mut watcher = ParentWatcher::new(pid, false).unwrap();
        assert!(watcher.kqueue_fd().is_some(), "macOS kqueue fd expected");
        assert!(!watcher.is_parent_dead());

        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
        // Poll kqueue fd with a 2s deadline waiting for NOTE_EXIT.
        let kq = watcher.kqueue_fd().unwrap();
        let mut pfd = libc::pollfd {
            fd: kq,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, 2000) };
        assert!(rc > 0, "kqueue must become readable on NOTE_EXIT");
        watcher.on_kqueue_readable();
        assert!(watcher.is_parent_dead(), "NOTE_EXIT must mark parent dead");
        let _ = child.wait();
    }

    #[test]
    fn already_dead_parent_is_detected() {
        // Fork+exec a process that exits immediately; kill(pid,0) eventually ESRCH.
        let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let pid = child.id() as i32;
        child.wait().unwrap(); // Reaped -> PID no longer exists.
        let mut watcher = ParentWatcher::new(pid, false).unwrap();
        assert!(watcher.is_parent_dead());
    }

    #[test]
    fn live_parent_is_not_reported_dead() {
        let me = std::process::id() as i32;
        let mut watcher = ParentWatcher::new(me, false).unwrap();
        std::thread::sleep(Duration::from_millis(10));
        assert!(!watcher.is_parent_dead());
    }
}
