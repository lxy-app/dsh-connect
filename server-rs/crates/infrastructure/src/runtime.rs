use std::future::Future;

use tokio::task::JoinHandle;
use tokio_util::{sync::CancellationToken, task::TaskTracker};

/// Owns background tasks independently of individual HTTP requests.
#[derive(Debug, Default)]
pub struct TaskSupervisor {
    cancellation: CancellationToken,
    tasks: TaskTracker,
}

impl TaskSupervisor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancellation_token(&self) -> CancellationToken {
        self.cancellation.clone()
    }

    pub fn spawn<F>(&self, future: F) -> JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.tasks.spawn(future)
    }

    /// Stops admission through the token, closes the tracker and waits for owned tasks.
    pub async fn shutdown(&self) {
        self.cancellation.cancel();
        self.tasks.close();
        self.tasks.wait().await;
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::oneshot;

    use super::TaskSupervisor;

    #[tokio::test]
    async fn shutdown_cancels_and_waits_for_owned_tasks() {
        let supervisor = TaskSupervisor::new();
        let cancellation = supervisor.cancellation_token();
        let (finished_tx, finished_rx) = oneshot::channel();
        supervisor.spawn(async move {
            cancellation.cancelled().await;
            let _ = finished_tx.send(());
        });

        supervisor.shutdown().await;
        finished_rx.await.expect("task finished before shutdown");
    }
}
