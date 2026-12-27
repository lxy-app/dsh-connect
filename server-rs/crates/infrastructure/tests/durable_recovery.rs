//! Real PostgreSQL 18 + real Server binary durable recovery acceptance tests.
//!
//! All scenarios use explicit Unix signals (`SIGKILL` = 9, `SIGTERM` = 15 on both
//! macOS and Linux) against `dsh-connect-server` (and Go Server for cross-binary
//! takeover). Key chains are also executed by `go_differential.rs` so the existing
//! CI Cross-component E2E job covers them.

#![cfg(unix)]

mod support;

use support::durable_recovery;

#[tokio::test]
async fn sigkill_in_flight_prompt_recovers_to_outcome_unknown_without_transport_replay() {
    durable_recovery::sigkill_unknown_prompt_replays_502_without_transport_reexecution().await;
}

#[tokio::test]
async fn startup_sweep_settles_orphans_and_repairs_completed_sidecars_without_transport() {
    durable_recovery::startup_sweep_settles_orphans_and_repairs_completed_sidecars().await;
}

#[tokio::test]
async fn sigterm_stops_accept_settles_in_flight_and_replays_after_restart() {
    durable_recovery::sigterm_stops_accept_settles_in_flight_and_replays_on_restart().await;
}

#[tokio::test]
async fn rust_outcome_unknown_go_takeover_then_back_to_rust_replays_terminals() {
    durable_recovery::rust_unknown_go_takeover_then_back_to_rust_replays_terminals().await;
}
