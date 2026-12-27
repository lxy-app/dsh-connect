//! Shutdown signal coordination and shared absolute-budget stage helpers.

use std::future::Future;

use tokio::sync::{mpsc, watch};

/// Installs SIGINT and SIGTERM listeners immediately (before any shutdown work).
///
/// Returns a `watch::Receiver<Option<i32>>` that transitions from `None` to
/// `Some(signal_number)` (2 for SIGINT, 15 for SIGTERM on Unix) on the first
/// shutdown signal. If a second SIGINT/SIGTERM arrives before shutdown completes,
/// `force_exit` is invoked with `128 + signal_number` (pass `std::process::exit`
/// in binaries). Keeping both streams continuously drained by one task ensures
/// there is no unmonitored window between first and second signal.
///
/// Dropping the returned receiver stops force-exit monitoring without exiting
/// the process.
pub fn install_signal_handler<F>(force_exit: F) -> std::io::Result<watch::Receiver<Option<i32>>>
where
    F: Fn(i32) + Send + 'static,
{
    let (state_tx, state_rx) = watch::channel(None);
    let (events_tx, mut events_rx) = mpsc::channel::<i32>(8);

    #[cfg(unix)]
    {
        let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::spawn(async move {
            let feeder = tokio::spawn(async move {
                loop {
                    let signal = tokio::select! {
                        maybe = sigint.recv() => match maybe { Some(()) => 2, None => break },
                        maybe = sigterm.recv() => match maybe { Some(()) => 15, None => break },
                    };
                    if events_tx.send(signal).await.is_err() {
                        break;
                    }
                }
            });
            run_signal_coordinator(&mut events_rx, state_tx, force_exit).await;
            feeder.abort();
        });
    }

    #[cfg(not(unix))]
    {
        tokio::spawn(async move {
            let feeder = tokio::spawn(async move {
                loop {
                    if tokio::signal::ctrl_c().await.is_err() {
                        break;
                    }
                    if events_tx.send(2).await.is_err() {
                        break;
                    }
                }
            });
            run_signal_coordinator(&mut events_rx, state_tx, force_exit).await;
            feeder.abort();
        });
    }

    Ok(state_rx)
}

/// Waits for the first shutdown signal code. Returns an error if the OS signal
/// listener ended unexpectedly so callers still initiate shutdown.
pub async fn next_signal(signals: &mut watch::Receiver<Option<i32>>) -> std::io::Result<i32> {
    loop {
        if let Some(code) = *signals.borrow_and_update() {
            return Ok(code);
        }
        if signals.changed().await.is_err() {
            return Err(std::io::Error::other("shutdown signal listener closed"));
        }
    }
}

/// Pure coordinator behind `install_signal_handler`, separated for unit tests
/// so tests never send OS signals to the test process or call `std::process::exit`.
pub async fn run_signal_coordinator<F>(
    events: &mut mpsc::Receiver<i32>,
    state: watch::Sender<Option<i32>>,
    force_exit: F,
) where
    F: Fn(i32),
{
    let Some(first) = events.recv().await else {
        return;
    };
    if state.send(Some(first)).is_err() {
        // Main loop already left; do not force-exit from a stale signal task.
        return;
    }
    if let Some(second) = events.recv().await {
        force_exit(128 + second);
    }
}

/// Runs a shutdown stage bounded by a shared absolute `deadline` rather than a
/// fresh per-stage timeout. Every stage observes the same wall-clock ceiling,
/// so stages cannot accumulate into N * per_stage_timeout.
///
/// Returns `true` if the stage completed within budget, `false` on timeout.
pub async fn run_bounded<F, T>(
    deadline: tokio::time::Instant,
    label: &'static str,
    future: F,
) -> bool
where
    F: Future<Output = T>,
{
    match tokio::time::timeout_at(deadline, future).await {
        Ok(_) => true,
        Err(_) => {
            tracing::warn!(
                stage = label,
                "shutdown stage exceeded shared shutdown budget"
            );
            false
        }
    }
}

/// Returns the deadline for non-DB shutdown work, reserving `reserve` at the tail
/// of `deadline` for final PostgreSQL pool close while keeping one absolute
/// `deadline` ceiling for the whole shutdown.
pub fn reserve_tail(
    deadline: tokio::time::Instant,
    reserve: std::time::Duration,
) -> tokio::time::Instant {
    deadline.checked_sub(reserve).unwrap_or(deadline)
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{Arc, Mutex},
        time::Duration,
    };

    use super::{install_signal_handler, run_bounded, run_signal_coordinator};
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn first_signal_publishes_and_second_signal_forces_exit() {
        let (events_tx, mut events_rx) = mpsc::channel(4);
        let (state_tx, mut state_rx) = tokio::sync::watch::channel(None);
        let exited = Arc::new(Mutex::new(Vec::new()));
        let exited_task = Arc::clone(&exited);

        let handle = tokio::spawn(async move {
            run_signal_coordinator(&mut events_rx, state_tx, move |code| {
                exited_task.lock().expect("exit codes").push(code);
            })
            .await;
        });

        events_tx.send(2).await.expect("send first signal");
        tokio::time::timeout(Duration::from_secs(1), state_rx.changed())
            .await
            .expect("state notified")
            .expect("watch sender alive");
        assert_eq!(*state_rx.borrow(), Some(2));
        assert!(exited.lock().expect("exit codes").is_empty());

        events_tx.send(15).await.expect("send second signal");
        tokio::time::timeout(Duration::from_secs(1), handle)
            .await
            .expect("coordinator finished")
            .expect("coordinator task");
        assert_eq!(exited.lock().expect("exit codes").as_slice(), &[143]);
    }

    #[tokio::test]
    async fn dropped_receiver_never_triggers_force_exit() {
        let (events_tx, mut events_rx) = mpsc::channel(4);
        let (state_tx, state_rx) = tokio::sync::watch::channel(None);
        drop(state_rx);
        let exited = Arc::new(Mutex::new(Vec::new()));
        let exited_task = Arc::clone(&exited);

        events_tx.send(15).await.expect("send first signal");
        drop(events_tx);
        run_signal_coordinator(&mut events_rx, state_tx, move |code| {
            exited_task.lock().expect("exit codes").push(code);
        })
        .await;
        assert!(exited.lock().expect("exit codes").is_empty());
    }

    #[tokio::test]
    async fn sequential_stages_share_one_absolute_deadline() {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(60);
        let started = std::time::Instant::now();

        for index in 0..4 {
            let label = match index {
                0 => "stage-0",
                1 => "stage-1",
                2 => "stage-2",
                _ => "stage-3",
            };
            let completed =
                run_bounded(deadline, label, tokio::time::sleep(Duration::from_secs(30))).await;
            assert!(
                !completed,
                "{label} must not complete 30s sleep in 60ms budget"
            );
        }

        assert!(
            started.elapsed() < Duration::from_millis(500),
            "four stages must share one deadline instead of accumulating: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn signal_handler_registers_streams() {
        // Dropping the receiver immediately detaches no OS signal streams: the
        // feeder and coordinator abort themselves once the channel closes.
        let signals = install_signal_handler(|_| {}).expect("install signal handler");
        drop(signals);
    }
}
