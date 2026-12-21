use axum::{Router, extract::State, response::Json, routing::get};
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

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use dsh_connect_app::HealthService;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::router;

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
}
