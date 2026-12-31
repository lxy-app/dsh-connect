//! DSH desktop OpenSSH supervisor library.
//!
//! Single-process, single-threaded reactor supervising OpenSSH ControlMaster and
//! `ssh -W` channels in isolated process groups (`setsid()`), with:
//! - JSON Lines control on stdin/stdout (strict fields, bounded line length)
//! - Length-prefixed binary frame data bridge on a private `0600` Unix socket
//! - Parent death detection via macOS `kqueue` `EVFILT_PROC`/`NOTE_EXIT` +
//!   reparenting/ESRCH checks + control pipe EOF
//! - SIGTERM -> bounded wait -> SIGKILL -> reap cleanup, self-owned ControlPath
//!   socket and `0700` directory removal.

pub mod argv;
pub mod bridge;
pub mod classify;
pub mod error;
pub mod frames;
pub mod parent_watch;
pub mod protocol;
pub mod supervisor;
pub mod sys;
pub mod validate;

pub use error::SupervisorError;
pub use supervisor::{Supervisor, SupervisorOptions};
