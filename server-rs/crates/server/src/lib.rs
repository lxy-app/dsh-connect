//! Transport and shutdown infrastructure shared by the Server binary and its tests.
//!
//! Business use cases remain in COLA layers (`adapter`/`app`/`domain`) and are
//! composed only in `main.rs`.

pub mod shutdown;
pub mod transport;
