use async_trait::async_trait;

#[async_trait]
pub trait AdminSettingsStore: Send + Sync {
    async fn database_connected(&self) -> bool;
}
