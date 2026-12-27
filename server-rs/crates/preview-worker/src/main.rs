use std::time::Duration;

use anyhow::Context;
use dsh_connect_preview_worker::{
    Worker, WorkerConfig,
    shutdown::{install_signal_handler, next_signal, reserve_tail, run_bounded},
    transport::{self, TransportConfig},
};
use dsh_connect_process_metrics::spawn_process_metrics_sampler;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

/// Single total shutdown budget within the container's 15s `stop_grace_period`.
/// Keeps the HTTP shutdown budget at 10s while leaving a 5s margin before
/// Docker's SIGKILL at 15s. A second SIGINT/SIGTERM force-exits immediately.
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(10);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing()?;
    let config = WorkerConfig::from_env()?;
    let listen_addr = config.listen_addr().to_owned();
    let bind_addr = normalize_bind_address(&listen_addr);
    let listener = TcpListener::bind(&bind_addr)
        .await
        .with_context(|| format!("could not bind preview Worker at {bind_addr}"))?;
    let local_addr = listener.local_addr()?;

    let mut signals = install_signal_handler(|code| std::process::exit(code))?;
    let shutdown = CancellationToken::new();
    let force_close = CancellationToken::new();
    // main owns the sampler handle; Worker only receives a cloneable reader.
    let process_metrics = spawn_process_metrics_sampler(shutdown.clone());
    let worker = Worker::with_process_metrics(config, process_metrics.reader());
    let mut server = transport::serve(
        listener,
        worker.router(),
        TransportConfig::default(),
        shutdown.clone(),
        force_close.clone(),
    );
    tracing::info!(%local_addr, "DSH Connect Rust preview Worker listening");

    let mut serve_error: Option<anyhow::Error> = None;
    let mut server_finished = false;
    tokio::select! {
        signal = next_signal(&mut signals) => {
            match signal {
                Ok(signo) => tracing::info!(signal = signo, "preview Worker shutdown signal received; stopping admission"),
                Err(error) => tracing::error!(%error, "preview Worker signal handling failed; shutting down"),
            }
        }
        result = &mut server.join => {
            server_finished = true;
            serve_error = Some(match result {
                Ok(Ok(())) => anyhow::anyhow!("preview Worker HTTP server exited before shutdown signal"),
                Ok(Err(error)) => anyhow::Error::new(error).context("preview Worker HTTP server failed"),
                Err(error) => anyhow::Error::new(error).context("preview Worker HTTP server task failed"),
            });
        }
    }

    // 1. Stop new admission first: cancel accept and close the listening socket.
    shutdown.cancel();
    let deadline = tokio::time::Instant::now() + SHUTDOWN_BUDGET;
    let drain_deadline = reserve_tail(deadline, Duration::from_millis(250));
    run_bounded(
        drain_deadline,
        "preview Worker listener close",
        server.wait_listener_closed(),
    )
    .await;

    // Stop the sampler within the same drain deadline so readers become
    // unavailable before in-flight HTTP work finishes draining.
    run_bounded(
        drain_deadline,
        "preview Worker process metrics sampler",
        process_metrics.shutdown(),
    )
    .await;

    // 2. Let in-flight conversions/HTTP responses finish within remaining budget;
    //    idle keep-alive and slow-header connections close immediately on graceful
    //    shutdown signal to their hyper connection tasks.
    if !server_finished
        && tokio::time::timeout_at(drain_deadline, &mut server.join)
            .await
            .is_err()
    {
        tracing::warn!(
            "preview Worker graceful shutdown exceeded its 10s budget; aborting remaining HTTP connections"
        );
        force_close.cancel();
        server.join.abort();
        let _ = tokio::time::timeout(Duration::from_millis(200), &mut server.join).await;
    }
    force_close.cancel();
    drop(process_metrics);

    match serve_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn normalize_bind_address(listen_addr: &str) -> String {
    listen_addr.strip_prefix(':').map_or_else(
        || listen_addr.to_owned(),
        |suffix| format!("0.0.0.0:{suffix}"),
    )
}

fn init_tracing() -> anyhow::Result<()> {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init()
        .map_err(|_| anyhow::anyhow!("could not initialize tracing"))
}

#[cfg(test)]
mod tests {
    use super::normalize_bind_address;

    #[test]
    fn go_listen_address_shorthand_is_supported() {
        assert_eq!(normalize_bind_address(":8788"), "0.0.0.0:8788");
        assert_eq!(normalize_bind_address("localhost:8788"), "localhost:8788");
        assert_eq!(normalize_bind_address("127.0.0.1:8788"), "127.0.0.1:8788");
    }
}
