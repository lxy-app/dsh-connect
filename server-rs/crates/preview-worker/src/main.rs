use std::time::Duration;

use anyhow::Context;
use dsh_connect_preview_worker::{Worker, WorkerConfig};
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing()?;
    let config = WorkerConfig::from_env()?;
    let listen_addr = config.listen_addr().to_owned();
    let bind_addr = normalize_bind_address(&listen_addr);
    let listener = TcpListener::bind(&bind_addr)
        .await
        .with_context(|| format!("could not bind preview Worker at {bind_addr}"))?;
    let worker = Worker::new(config);
    let (shutdown_sender, shutdown_receiver) = tokio::sync::oneshot::channel::<()>();
    let server = axum::serve(listener, worker.router())
        .with_graceful_shutdown(async {
            let _ = shutdown_receiver.await;
        })
        .into_future();
    tokio::pin!(server);
    tracing::info!(%listen_addr, "DSH Connect Rust preview Worker listening");

    let serve_result = tokio::select! {
        result = &mut server => result,
        signal = shutdown_signal() => {
            signal?;
            let _ = shutdown_sender.send(());
            match tokio::time::timeout(SHUTDOWN_TIMEOUT, &mut server).await {
                Ok(result) => result,
                Err(_) => {
                    tracing::warn!("preview Worker graceful shutdown exceeded 10 seconds");
                    Ok(())
                }
            }
        }
    };
    serve_result.context("preview Worker HTTP server failed")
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

async fn shutdown_signal() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};

        let mut terminate = signal(SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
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
