//! Isolated Office-to-PDF conversion Worker.
//!
//! The crate exposes the stable internal HTTP surface and environment configuration.
//! LibreOffice is the only process executed by this crate, always without a
//! shell and always with a minimal environment inside a per-request directory.

mod config;
mod converter;
pub mod shutdown;
pub mod transport;
mod worker;

pub use config::{ConfigError, WorkerConfig};
pub use worker::Worker;
