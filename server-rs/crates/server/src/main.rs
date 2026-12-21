use dsh_connect_adapter::http;
use dsh_connect_app::HealthService;
use dsh_connect_infrastructure::{
    config::AppConfig, runtime::TaskSupervisor, telemetry::init_tracing,
};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let config = AppConfig::from_env()?;
    init_tracing()?;

    let listen_addr = config.listen_addr();
    let listener = TcpListener::bind(listen_addr).await?;
    let tasks = TaskSupervisor::new();
    tracing::info!(%listen_addr, "DSH Connect Rust bootstrap listening");

    let serve_result = axum::serve(listener, http::router(HealthService::new()))
        .with_graceful_shutdown(async {
            if let Err(error) = shutdown_signal().await {
                tracing::error!(%error, "signal handling failed; shutting down");
            }
        })
        .await;
    tasks.shutdown().await;
    serve_result?;
    Ok(())
}

#[cfg(unix)]
async fn shutdown_signal() -> std::io::Result<()> {
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        result = tokio::signal::ctrl_c() => result,
        _ = terminate.recv() => Ok(()),
    }
}

#[cfg(not(unix))]
async fn shutdown_signal() -> std::io::Result<()> {
    tokio::signal::ctrl_c().await
}
