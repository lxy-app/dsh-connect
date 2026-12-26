//! Isolated Office-to-PDF conversion Worker.
//!
//! The public HTTP surface and environment configuration match the Go Worker.
//! LibreOffice is the only process executed by this crate, always without a
//! shell and always with a minimal environment inside a per-request directory.

mod config;
mod converter;
mod worker;

pub use config::{ConfigError, WorkerConfig};
pub use worker::Worker;
