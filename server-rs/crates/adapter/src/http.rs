use std::time::Instant;

use axum::{
    Router,
    extract::{Request, State},
    middleware::Next,
    response::{Json, Response},
    routing::get,
};
use dsh_connect_app::HealthService;
use dsh_connect_protocol::HealthResponse;

/// Builds the bootstrap HTTP surface. Versioned business routes are added by use case.
pub fn router(health_service: HealthService) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .with_state(health_service)
}

async fn health(State(service): State<HealthService>) -> Json<HealthResponse> {
    let report = service.check();
    Json(HealthResponse::new(report.status().as_str()))
}

/// Logs completed requests without recording query strings, headers, or bodies.
pub async fn log_requests(request: Request, next: Next) -> Response {
    let started = Instant::now();
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let response = next.run(request).await;
    tracing::info!(
        %method,
        path = %path,
        status = response.status().as_u16(),
        duration_ms = started.elapsed().as_secs_f64() * 1000.0,
        "HTTP request"
    );
    response
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
        middleware,
    };
    use dsh_connect_app::HealthService;
    use http_body_util::BodyExt;
    use std::{
        io::Write,
        sync::{Arc, Mutex},
    };
    use tower::ServiceExt;

    use super::{log_requests, router};

    #[derive(Clone, Default)]
    struct LogBuffer(Arc<Mutex<Vec<u8>>>);

    impl Write for LogBuffer {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log buffer").extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn health_endpoint_uses_the_application_service() {
        let response = router(HealthService::new())
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");

        assert_eq!(response.status(), StatusCode::OK);
        let body = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes();
        assert_eq!(body.as_ref(), br#"{"status":"ok"}"#);
    }

    #[tokio::test]
    async fn unknown_business_routes_remain_unimplemented() {
        let response = router(HealthService::new())
            .oneshot(
                Request::builder()
                    .uri("/v1/mobile/me")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn request_logs_include_response_metadata_and_exclude_query_strings() {
        let output = LogBuffer::default();
        let writer = output.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_target(false)
            .without_time()
            .with_max_level(tracing::Level::INFO)
            .with_writer(move || writer.clone())
            .finish();
        let _subscriber = tracing::subscriber::set_default(subscriber);

        let response = router(HealthService::new())
            .layer(middleware::from_fn(log_requests))
            .oneshot(
                Request::builder()
                    .uri("/healthz?accessToken=must-not-be-logged")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::OK);

        let logs =
            String::from_utf8(output.0.lock().expect("log buffer").clone()).expect("UTF-8 logs");
        assert!(logs.contains("HTTP request"), "{logs}");
        assert!(logs.contains("method=GET"), "{logs}");
        assert!(logs.contains("path=/healthz"), "{logs}");
        assert!(logs.contains("status=200"), "{logs}");
        assert!(logs.contains("duration_ms="), "{logs}");
        assert!(!logs.contains("accessToken"), "{logs}");
        assert!(!logs.contains("must-not-be-logged"), "{logs}");
    }
}
