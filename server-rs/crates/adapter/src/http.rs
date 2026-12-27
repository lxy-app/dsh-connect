use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::Body,
    extract::{MatchedPath, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{Next, from_fn, from_fn_with_state},
    response::{IntoResponse, Json, Response},
    routing::get,
};
use dsh_connect_app::HealthService;
use dsh_connect_protocol::HealthResponse;
use tokio_util::sync::CancellationToken;
use tracing::Instrument;

/// Hard upper bound for `/readyz` dependency checks (`SELECT 1` in API mode).
pub const READINESS_TIMEOUT: Duration = Duration::from_secs(2);

const DEFAULT_LOOPBACK_ORIGIN_PREFIXES: [&str; 4] = [
    "http://127.0.0.1:",
    "http://localhost:",
    "https://127.0.0.1:",
    "https://localhost:",
];

/// Go `serveMethodNotAllowed` method iteration order (alphabetical) joined with `", "`.
const GO_ALLOW_ORDER: [&str; 9] = [
    "CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE",
];

/// Go `corsMiddleware` origin policy backed by the TOML `admin_origin` setting.
///
/// An empty `admin_origin` allows loopback development origins; a non-empty value
/// is split on commas, each entry is trimmed, and origins are matched exactly
/// (case-insensitive, never prefix or wildcard) with credentials enabled.
#[derive(Clone, Debug)]
pub struct CorsPolicy {
    admin_origin: String,
}

impl CorsPolicy {
    pub fn new(admin_origin: impl Into<String>) -> Self {
        Self {
            admin_origin: admin_origin.into(),
        }
    }

    pub fn origin_allowed(&self, origin: &str) -> bool {
        if origin.is_empty() {
            return false;
        }
        if !self.admin_origin.is_empty() {
            return self
                .admin_origin
                .split(',')
                .any(|allowed| allowed.trim().eq_ignore_ascii_case(origin));
        }
        DEFAULT_LOOPBACK_ORIGIN_PREFIXES
            .iter()
            .any(|prefix| origin.starts_with(prefix))
    }
}

/// Go `corsMiddleware` for Axum. Mount outermost, ahead of path cleaning and auth.
///
/// Allowed origins receive exact ACAO/`Vary: Origin`/credentials/allow headers and
/// methods/max-age; disallowed or absent origins receive no CORS headers at all.
/// Every `OPTIONS` request (including unknown paths and `*`, with or without an
/// `Origin`) is answered with an empty `204` before routing or authentication.
pub async fn cors_middleware(
    State(policy): State<CorsPolicy>,
    request: Request,
    next: Next,
) -> Response {
    let allowed_origin = request.headers().get(header::ORIGIN).and_then(|value| {
        let origin = value.to_str().ok()?;
        if policy.origin_allowed(origin) {
            Some(value.clone())
        } else {
            None
        }
    });

    if request.method() == Method::OPTIONS {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NO_CONTENT;
        if let Some(origin) = allowed_origin {
            insert_cors_headers(response.headers_mut(), origin);
        }
        return response;
    }

    let mut response = next.run(request).await;
    if let Some(origin) = allowed_origin {
        insert_cors_headers(response.headers_mut(), origin);
    }
    response
}

/// Applies `cors_middleware` as the outermost layer of `router`.
pub fn with_cors(router: Router, policy: CorsPolicy) -> Router {
    router.layer(from_fn_with_state(policy, cors_middleware))
}

fn insert_cors_headers(headers: &mut HeaderMap, origin: HeaderValue) {
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
        HeaderValue::from_static("true"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PATCH, PUT, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("600"),
    );
}

type ReadinessFuture = Pin<Box<dyn Future<Output = bool> + Send>>;
type ReadinessChecker = Arc<dyn Fn() -> ReadinessFuture + Send + Sync>;

/// Readiness probe shared by `/readyz` handlers.
///
/// `check` is `None` in health-only mode (no database). Once `shutdown` is
/// cancelled (on SIGINT/SIGTERM in `main`), readiness is immediately false even if
/// a database probe is concurrently in flight, while `/healthz` stays independent.
#[derive(Clone)]
pub struct ReadinessState {
    check: Option<ReadinessChecker>,
    shutdown: CancellationToken,
}

impl ReadinessState {
    /// Health-only mode: process is ready unless shutdown has been requested.
    pub fn health_mode(shutdown: CancellationToken) -> Self {
        Self {
            check: None,
            shutdown,
        }
    }

    /// Dependency-backed readiness (API mode wires PostgreSQL `SELECT 1`).
    pub fn with_check<F, Fut>(check: F, shutdown: CancellationToken) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        Self {
            check: Some(Arc::new(move || Box::pin(check()))),
            shutdown,
        }
    }

    pub async fn is_ready(&self) -> bool {
        self.check_within(READINESS_TIMEOUT).await
    }

    async fn check_within(&self, timeout: Duration) -> bool {
        if self.shutdown.is_cancelled() {
            return false;
        }
        let Some(check) = &self.check else {
            return true;
        };
        match tokio::time::timeout(timeout, check()).await {
            Ok(true) => !self.shutdown.is_cancelled(),
            Ok(false) | Err(_) => false,
        }
    }
}

#[derive(Clone)]
struct HealthState {
    health: HealthService,
    readiness: ReadinessState,
}

/// Builds the bootstrap HTTP surface with process-local (no-DB) readiness.
///
/// Mount [`with_route_error_fallbacks`] after merging business routers and wrap
/// with [`with_cors`] outermost for the full Go production HTTP surface.
pub fn router(health_service: HealthService) -> Router {
    router_with_readiness(
        health_service,
        ReadinessState::health_mode(CancellationToken::new()),
    )
}

/// Builds `/healthz` (pure liveness) and `/readyz` (liveness-independent readiness).
pub fn router_with_readiness(health_service: HealthService, readiness: ReadinessState) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .route("/readyz", get(ready))
        .with_state(HealthState {
            health: health_service,
            readiness,
        })
}

async fn health(State(state): State<HealthState>) -> Json<HealthResponse> {
    let report = state.health.check();
    Json(HealthResponse::new(report.status().as_str()))
}

async fn ready(State(state): State<HealthState>) -> Response {
    if state.readiness.is_ready().await {
        readiness_json(StatusCode::OK, "ready")
    } else {
        readiness_json(StatusCode::SERVICE_UNAVAILABLE, "not_ready")
    }
}

fn readiness_json(status: StatusCode, value: &str) -> Response {
    let mut response = (status, Json(HealthResponse::new(value))).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Clone, Copy)]
struct RouteMethodNotAllowedMarker;

/// Applies Go production-baseline route-level 404/405 responses.
///
/// Must be applied once on the final merged `Router` because Axum's
/// `method_not_allowed_fallback` only configures `MethodRouter`s already present.
/// Matched business handlers' own JSON 404s are never touched.
///
/// Also installs the inner half of two-stage access logging after `.fallback` /
/// `.method_not_allowed_fallback` and before `fallback_service(inner)`, where Axum
/// has already populated `MatchedPath` for matched paths. Pair it with
/// [`log_requests`] mounted outside this wrapper (as in `main.rs`).
pub fn with_route_error_fallbacks(router: Router) -> Router {
    let inner = router
        .fallback(route_not_found)
        .method_not_allowed_fallback(route_method_not_allowed)
        .layer(from_fn(record_matched_route));
    // Wrapping `inner` as a service places `normalize_route_allow` outside Axum's
    // MethodRouter `RouteFuture`, where Axum has already populated its comma-only
    // `Allow` value (e.g. `GET,HEAD`) and emptied bodies for HEAD requests.
    Router::new()
        .fallback_service(inner)
        .layer(from_fn(normalize_route_allow))
}

async fn route_not_found() -> Response {
    plain_route_error(StatusCode::NOT_FOUND, "404 page not found\n")
}

async fn route_method_not_allowed() -> Response {
    let mut response = plain_route_error(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n");
    response
        .extensions_mut()
        .insert(RouteMethodNotAllowedMarker);
    response
}

fn plain_route_error(status: StatusCode, body: &'static str) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(
        header::HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    response
}

async fn normalize_route_allow(request: Request, next: Next) -> Response {
    let is_head = request.method() == Method::HEAD;
    let mut response = next.run(request).await;
    if response
        .extensions_mut()
        .remove::<RouteMethodNotAllowedMarker>()
        .is_none()
    {
        return response;
    }

    let allowed: Vec<&'static str> = GO_ALLOW_ORDER
        .into_iter()
        .filter(|method| allow_header_contains(response.headers(), method))
        .collect();

    if allowed.is_empty() {
        // Mirrors Go `serveMethodNotAllowed` falling back to `http.NotFound` when
        // none of the standard methods match the path.
        let mut not_found = plain_route_error(StatusCode::NOT_FOUND, "404 page not found\n");
        if is_head {
            *not_found.body_mut() = Body::empty();
        }
        return not_found;
    }

    if let Ok(value) = HeaderValue::from_str(&allowed.join(", ")) {
        response.headers_mut().insert(header::ALLOW, value);
    }
    response
}

fn allow_header_contains(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get_all(header::ALLOW)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|method| method.trim().eq_ignore_ascii_case(expected))
}

const HTTP_REQUEST_ID_BYTES: usize = 16;

fn new_http_request_id() -> String {
    let mut bytes = [0u8; HTTP_REQUEST_ID_BYTES];
    // Access logging must never fail a business request on entropy source errors;
    // the zero-initialized fallback still encodes as 32 lowercase hex characters.
    let _ = getrandom::fill(&mut bytes);
    hex::encode(bytes)
}

fn is_health_probe(path: &str) -> bool {
    matches!(path, "/healthz" | "/readyz")
}

/// Inner half of two-stage access logging: records only `route` (`MatchedPath`
/// template, or `"unmatched"` when no route matched) on the current span and never
/// modifies request or response.
async fn record_matched_route(request: Request, next: Next) -> Response {
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("unmatched", |matched| matched.as_str());
    tracing::Span::current().record("route", tracing::field::display(route));
    next.run(request).await
}

/// Logs completed requests without recording raw paths, query strings, headers,
/// bodies, or WebSocket frames; emits only whitelisted metadata (`event`,
/// `http_request_id`, `method`, `route` on span, `kind`, `status`, `class`,
/// `duration_ms`).
///
/// Two-stage composition (ADR 4.6): mount `log_requests` outside
/// [`with_route_error_fallbacks`] (in `main.rs`, also inside `serve_mux_clean` and
/// `with_cors`). This outer layer creates `info_span!("http_request")` with
/// `http_request_id`, `method` and an initial empty `route`, instruments
/// `next.run(request)` so inner logs and `record_matched_route` share the span,
/// and emits the access event inside that span after completion. Probes
/// (`/healthz`, `/readyz`) log their access event at `DEBUG`; others log at `INFO`.
///
/// `http_request_id` is a fresh 16-byte lowercase hex random ID per HTTP request:
/// inbound `X-Request-Id` is ignored and never logged. It is not the persistent
/// command `requestId` and carries no idempotency semantics. CORS `OPTIONS` 204 and
/// pre-clean `*` 400 / `307` short-circuit ahead of this layer and emit no access
/// event; WS upgrade durations cover the handshake only.
pub async fn log_requests(request: Request, next: Next) -> Response {
    let started = Instant::now();
    let http_request_id = new_http_request_id();
    let method = request.method().clone();
    let kind = if is_websocket_upgrade(&request) {
        "ws_upgrade"
    } else {
        "http"
    };
    let is_probe = is_health_probe(request.uri().path());
    let span = tracing::info_span!(
        "http_request",
        http_request_id = %http_request_id,
        method = %method,
        route = ""
    );

    let response = next.run(request).instrument(span.clone()).await;
    let status = response.status();
    let class = http_status_class(status);
    let duration_ms = started.elapsed().as_secs_f64() * 1000.0;

    span.in_scope(|| {
        if is_probe {
            tracing::debug!(
                event = %"http_request",
                http_request_id = %http_request_id,
                method = %method,
                kind = %kind,
                status = status.as_u16(),
                class = %class,
                duration_ms = duration_ms,
                "HTTP request"
            );
        } else {
            tracing::info!(
                event = %"http_request",
                http_request_id = %http_request_id,
                method = %method,
                kind = %kind,
                status = status.as_u16(),
                class = %class,
                duration_ms = duration_ms,
                "HTTP request"
            );
        }
    });
    response
}

fn is_websocket_upgrade(request: &Request) -> bool {
    request.headers().get(header::UPGRADE).is_some_and(|value| {
        value
            .to_str()
            .is_ok_and(|upgrade| upgrade.eq_ignore_ascii_case("websocket"))
    })
}

fn http_status_class(status: StatusCode) -> &'static str {
    match status.as_u16() {
        101 => "upgrade",
        100..=199 => "informational",
        200..=299 => "success",
        300..=399 => "redirect",
        401 | 403 => "auth_error",
        429 => "rate_limited",
        400..=499 => "client_error",
        500..=599 => "server_error",
        _ => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use axum::{
        Json, Router,
        body::{Body, to_bytes},
        http::{Request, StatusCode, header},
        middleware,
        response::{IntoResponse, Response},
        routing::{delete, get, post, put},
    };
    use dsh_connect_app::HealthService;
    use serde_json::json;
    use tokio_util::sync::CancellationToken;
    use tower::ServiceExt;

    use super::{
        CorsPolicy, READINESS_TIMEOUT, ReadinessState, log_requests, router, router_with_readiness,
        with_cors, with_route_error_fallbacks,
    };

    #[derive(Clone, Default)]
    struct LogBuffer(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for LogBuffer {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log buffer").extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn sample_app_router() -> Router {
        Router::new()
            .route("/v1/admin/auth/me", get(|| async { "me" }))
            .route(
                "/v1/admin/users/{userId}",
                delete(|| async { "deleted" }).patch(|| async { "patched" }),
            )
            .route(
                "/v1/multi",
                put(|| async { "put" })
                    .post(|| async { "post" })
                    .get(|| async { "get" })
                    .patch(|| async { "patch" }),
            )
            .route("/v1/admin/auth/login", post(|| async { "login" }))
            .route(
                "/v1/business-missing",
                get(|| async {
                    (
                        StatusCode::NOT_FOUND,
                        Json(json!({"error": {"code": "not_found"}})),
                    )
                }),
            )
    }

    fn standalone_routes_router() -> Router {
        let merged = router(HealthService::new())
            .merge(sample_app_router())
            .merge(Router::new().route("/v1/mobile/me", get(|| async { "mobile" })));
        with_cors(with_route_error_fallbacks(merged), CorsPolicy::new(""))
    }

    fn assert_no_cors_headers(response: &Response) {
        for name in [
            "access-control-allow-origin",
            "vary",
            "access-control-allow-credentials",
            "access-control-allow-headers",
            "access-control-allow-methods",
            "access-control-max-age",
        ] {
            assert!(
                response.headers().get(name).is_none(),
                "unexpected CORS header {name} in {:?}",
                response.headers()
            );
        }
    }

    fn assert_full_cors_headers(response: &Response, expected_origin: &str) {
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some(expected_origin)
        );
        assert_eq!(
            response.headers().get("vary").and_then(|v| v.to_str().ok()),
            Some("Origin")
        );
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-credentials")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-headers")
                .and_then(|v| v.to_str().ok()),
            Some("Authorization, Content-Type")
        );
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-methods")
                .and_then(|v| v.to_str().ok()),
            Some("GET, POST, PATCH, PUT, DELETE, OPTIONS")
        );
        assert_eq!(
            response
                .headers()
                .get("access-control-max-age")
                .and_then(|v| v.to_str().ok()),
            Some("600")
        );
    }

    async fn body_bytes(response: Response) -> Vec<u8> {
        to_bytes(response.into_body(), 64 * 1024)
            .await
            .expect("read body")
            .to_vec()
    }

    async fn send(app: &Router, method: &str, uri: &str, origin: Option<&str>) -> Response {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        app.clone()
            .oneshot(builder.body(Body::empty()).expect("request"))
            .await
            .expect("response")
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
        assert_eq!(body_bytes(response).await, br#"{"status":"ok"}"#);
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

    #[test]
    fn cors_policy_matches_go_defaults_and_explicit_origins() {
        let default = CorsPolicy::new("");
        for origin in [
            "http://127.0.0.1:5173",
            "http://localhost:5173",
            "https://127.0.0.1:5173",
            "https://localhost:5173",
            "http://localhost:65535",
        ] {
            assert!(default.origin_allowed(origin), "expected {origin} allowed");
        }
        for origin in [
            "",
            "http://localhost",
            "http://127.0.0.1",
            "http://127.0.0.2:5173",
            "http://LOCALHOST:5173",
            "HTTP://127.0.0.1:5173",
            "https://example.com",
            "null",
            "*",
        ] {
            assert!(!default.origin_allowed(origin), "expected {origin} denied");
        }

        let configured =
            CorsPolicy::new(" https://admin.example.com , HTTPS://Ops.Example.com ,, ");
        assert!(configured.origin_allowed("https://admin.example.com"));
        assert!(configured.origin_allowed("https://ADMIN.EXAMPLE.COM"));
        assert!(configured.origin_allowed("https://ops.example.com"));
        for origin in [
            "",
            "https://admin.example.com/",
            "https://admin.example.com.evil",
            "https://sub.admin.example.com",
            "http://localhost:5173",
        ] {
            assert!(!configured.origin_allowed(origin), "unexpected {origin}");
        }

        let whitespace_only = CorsPolicy::new("   ,  ");
        assert!(!whitespace_only.origin_allowed("http://localhost:5173"));
        assert!(!whitespace_only.origin_allowed(""));
    }

    #[tokio::test]
    async fn cors_emits_exact_headers_only_for_allowed_origins() {
        let app = standalone_routes_router();

        let ok = send(&app, "GET", "/healthz", Some("http://localhost:5173")).await;
        assert_eq!(ok.status(), StatusCode::OK);
        assert_full_cors_headers(&ok, "http://localhost:5173");

        // Echo request origin verbatim (case preserved) like Go Header().Set("...", origin).
        let policy = CorsPolicy::new("https://admin.example.com");
        assert!(policy.origin_allowed("HTTPS://ADMIN.EXAMPLE.COM"));
        let app = with_cors(sample_app_router(), policy);
        let upper = send(
            &app,
            "GET",
            "/v1/admin/auth/me",
            Some("HTTPS://ADMIN.EXAMPLE.COM"),
        )
        .await;
        assert_full_cors_headers(&upper, "HTTPS://ADMIN.EXAMPLE.COM");

        // Disallowed origin on 200, 404 route, 405, business JSON 404 -> zero CORS headers.
        for (method, uri) in [
            ("GET", "/healthz"),
            ("GET", "/v1/not-a-route"),
            ("PUT", "/v1/admin/auth/me"),
            ("GET", "/v1/business-missing"),
        ] {
            let response = send(&app, method, uri, Some("https://untrusted.example")).await;
            assert_no_cors_headers(&response);
            // Missing Origin also yields zero CORS headers.
            let no_origin = send(&app, method, uri, None).await;
            assert_no_cors_headers(&no_origin);
        }

        // Allowed origin also decorates route 404/405 and business JSON 404.
        for (method, uri, expected_status) in [
            ("GET", "/v1/not-a-route", StatusCode::NOT_FOUND),
            ("PUT", "/v1/admin/auth/me", StatusCode::METHOD_NOT_ALLOWED),
            ("GET", "/v1/business-missing", StatusCode::NOT_FOUND),
        ] {
            let response = send(
                &standalone_routes_router(),
                method,
                uri,
                Some("https://127.0.0.1:5173"),
            )
            .await;
            assert_eq!(response.status(), expected_status);
            assert_full_cors_headers(&response, "https://127.0.0.1:5173");
        }
    }

    #[tokio::test]
    async fn options_returns_204_before_routing_auth_and_path_cleaning() {
        // Inner auth middleware rejects non-OPTIONS requests without credentials;
        // path cleaner rejects // with 307. Outermost CORS must beat both.
        let protected = sample_app_router()
            .route("/v1/devices", get(|| async { "devices" }))
            .layer(middleware::from_fn(
                |request: axum::extract::Request, next: middleware::Next| async move {
                    if request.headers().contains_key("x-test-auth") {
                        next.run(request).await
                    } else {
                        StatusCode::UNAUTHORIZED.into_response()
                    }
                },
            ));
        let inner = with_route_error_fallbacks(router(HealthService::new()).merge(protected));
        let app = with_cors(
            Router::new()
                .fallback_service(inner)
                .layer(middleware::from_fn(
                    |request: axum::extract::Request, next: middleware::Next| async move {
                        if request.uri().path().contains("//") {
                            return StatusCode::TEMPORARY_REDIRECT.into_response();
                        }
                        next.run(request).await
                    },
                )),
            CorsPolicy::new(""),
        );

        // Without Origin: 204, no CORS headers, even on unknown routes.
        for uri in ["/v1/mobile/me", "/v1/not-a-route", "/v1/admin/auth/me"] {
            let response = send(&app, "OPTIONS", uri, None).await;
            assert_eq!(response.status(), StatusCode::NO_CONTENT, "{uri}");
            assert_no_cors_headers(&response);
            assert!(body_bytes(response).await.is_empty());
        }

        // Allowed Origin: 204 with exact headers ahead of auth/unknown paths.
        for uri in ["/v1/mobile/me", "/v1/not-a-route", "/v1/admin/auth/me"] {
            let response = send(&app, "OPTIONS", uri, Some("http://127.0.0.1:5173")).await;
            assert_eq!(response.status(), StatusCode::NO_CONTENT, "{uri}");
            assert_full_cors_headers(&response, "http://127.0.0.1:5173");
            assert!(body_bytes(response).await.is_empty());
        }

        // Disallowed Origin: still 204, with no CORS headers.
        let disallowed = send(
            &app,
            "OPTIONS",
            "/v1/admin/users",
            Some("https://untrusted.example"),
        )
        .await;
        assert_eq!(disallowed.status(), StatusCode::NO_CONTENT);
        assert_no_cors_headers(&disallowed);

        // Ahead of path cleaning: non-canonical `//` and `*` never reach cleaner/router.
        let double_slash = send(
            &app,
            "OPTIONS",
            "//v1//unknown",
            Some("http://localhost:5173"),
        )
        .await;
        assert_eq!(double_slash.status(), StatusCode::NO_CONTENT);
        assert_full_cors_headers(&double_slash, "http://localhost:5173");

        let star = send(&app, "OPTIONS", "*", None).await;
        assert_eq!(star.status(), StatusCode::NO_CONTENT);

        // Sanity: non-OPTIONS actually hits inner auth (401) and cleaner (307).
        assert_eq!(
            send(&app, "GET", "/v1/devices", None).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send(&app, "GET", "//v1//devices", None).await.status(),
            StatusCode::TEMPORARY_REDIRECT
        );
    }

    #[tokio::test]
    async fn route_404_and_405_match_go_plain_text_allow_and_head() {
        let app = standalone_routes_router();

        // Plain 404 on unknown and trailing-slash paths.
        for uri in [
            "/v1/not-a-route",
            "/v1/admin/not-a-route",
            "/v1/devices/",
            "/healthz/",
        ] {
            let response = send(&app, "GET", uri, None).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
            assert_eq!(
                response.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/plain; charset=utf-8"
            );
            assert_eq!(
                response.headers().get("x-content-type-options").unwrap(),
                "nosniff"
            );
            assert!(response.headers().get(header::ALLOW).is_none());
            assert_eq!(
                response.headers().get(header::CONTENT_LENGTH).unwrap(),
                "19"
            );
            assert_eq!(body_bytes(response).await, b"404 page not found\n");
        }

        // 405 fixed order `Allow` and plain text body.
        for (method, uri, expected_allow) in [
            ("PUT", "/v1/admin/auth/me", "GET, HEAD"),
            ("PUT", "/v1/admin/users/usr-1", "DELETE, PATCH"),
            ("DELETE", "/v1/multi", "GET, HEAD, PATCH, POST, PUT"),
            ("PURGE", "/v1/admin/auth/me", "GET, HEAD"),
        ] {
            let response = send(&app, method, uri, None).await;
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {uri}"
            );
            assert_eq!(
                response.headers().get(header::ALLOW).unwrap(),
                expected_allow
            );
            assert_eq!(
                response.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/plain; charset=utf-8"
            );
            assert_eq!(
                response.headers().get("x-content-type-options").unwrap(),
                "nosniff"
            );
            assert_eq!(
                response.headers().get(header::CONTENT_LENGTH).unwrap(),
                "19"
            );
            assert_eq!(body_bytes(response).await, b"Method Not Allowed\n");
        }

        // Unsupported method on an unknown path stays 404 like Go.
        assert_eq!(
            send(&app, "PURGE", "/v1/not-a-route", None).await.status(),
            StatusCode::NOT_FOUND
        );

        // HEAD has no body, with Go-equivalent Content-Length.
        let head_404 = send(&app, "HEAD", "/v1/not-a-route", None).await;
        assert_eq!(head_404.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            head_404.headers().get(header::CONTENT_LENGTH).unwrap(),
            "19"
        );
        assert!(body_bytes(head_404).await.is_empty());

        let head_405 = send(&app, "HEAD", "/v1/admin/auth/login", None).await;
        assert_eq!(head_405.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(head_405.headers().get(header::ALLOW).unwrap(), "POST");
        assert_eq!(
            head_405.headers().get(header::CONTENT_LENGTH).unwrap(),
            "19"
        );
        assert!(body_bytes(head_405).await.is_empty());

        let head_health = send(&app, "HEAD", "/healthz", None).await;
        assert_eq!(head_health.status(), StatusCode::OK);
        assert!(body_bytes(head_health).await.is_empty());

        // Business JSON 404 remains JSON, not plain-text route 404.
        let business = send(&app, "GET", "/v1/business-missing", None).await;
        assert_eq!(business.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            business.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/json"
        );
        assert_eq!(
            body_bytes(business).await,
            br#"{"error":{"code":"not_found"}}"#
        );
    }

    #[tokio::test]
    async fn route_405_allow_includes_all_standard_methods_in_go_order() {
        use axum::routing::connect;
        let app = with_route_error_fallbacks(
            Router::new().route(
                "/v1/all-methods",
                connect(|| async { "connect" })
                    .trace(|| async { "trace" })
                    .post(|| async { "post" })
                    .delete(|| async { "delete" })
                    .options(|| async { "options" })
                    .head(|| async { "head" })
                    .get(|| async { "get" })
                    .put(|| async { "put" })
                    .patch(|| async { "patch" }),
            ),
        );
        // Use PURGE (non-OPTIONS) so routing itself (not OPTIONS shortcut) sees 405.
        let response = send(&app, "PURGE", "/v1/all-methods", None).await;
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            response.headers().get(header::ALLOW).unwrap(),
            "CONNECT, DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT, TRACE"
        );
        assert_eq!(body_bytes(response).await, b"Method Not Allowed\n");

        // Outermost CORS short-circuits OPTIONS even when explicit OPTIONS routes exist.
        let with_cors_app = with_cors(
            with_route_error_fallbacks(Router::new().route("/x", post(|| async { "x" }))),
            CorsPolicy::new(""),
        );
        assert_eq!(
            send(&with_cors_app, "OPTIONS", "/x", None).await.status(),
            StatusCode::NO_CONTENT
        );
    }

    #[tokio::test]
    async fn healthz_is_pure_liveness_and_never_runs_readiness_check() {
        let calls = Arc::new(AtomicUsize::new(0));
        let checker_calls = Arc::clone(&calls);
        let readiness = ReadinessState::with_check(
            move || {
                checker_calls.fetch_add(1, Ordering::SeqCst);
                async { false }
            },
            CancellationToken::new(),
        );
        let app = router_with_readiness(HealthService::new(), readiness);

        for _ in 0..3 {
            let response = send(&app, "GET", "/healthz", None).await;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(body_bytes(response).await, br#"{"status":"ok"}"#);
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "liveness must not check DB"
        );

        let ready_response = send(&app, "GET", "/readyz", None).await;
        assert_eq!(ready_response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            ready_response.headers().get(header::CONTENT_TYPE).unwrap(),
            "application/json"
        );
        assert_eq!(
            ready_response.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert_eq!(
            body_bytes(ready_response).await,
            br#"{"status":"not_ready"}"#
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn readyz_health_mode_and_api_mode_readiness_and_shutdown_semantics() {
        // Health mode (no DB) explicitly ready until shutdown token cancels.
        let health_shutdown = CancellationToken::new();
        let health_app = router_with_readiness(
            HealthService::new(),
            ReadinessState::health_mode(health_shutdown.clone()),
        );
        let ready = send(&health_app, "GET", "/readyz", None).await;
        assert_eq!(ready.status(), StatusCode::OK);
        assert_eq!(
            ready.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        assert_eq!(body_bytes(ready).await, br#"{"status":"ready"}"#);

        health_shutdown.cancel();
        let not_ready = send(&health_app, "GET", "/readyz", None).await;
        assert_eq!(not_ready.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body_bytes(not_ready).await, br#"{"status":"not_ready"}"#);
        let liveness = send(&health_app, "GET", "/healthz", None).await;
        assert_eq!(liveness.status(), StatusCode::OK);
        assert_eq!(body_bytes(liveness).await, br#"{"status":"ok"}"#);

        // API mode with DB check succeeding -> ready; DB check failing -> 503.
        let db_shutdown = CancellationToken::new();
        let db_healthy = Arc::new(AtomicUsize::new(1));
        let db_flag = Arc::clone(&db_healthy);
        let db_app = router_with_readiness(
            HealthService::new(),
            ReadinessState::with_check(
                move || {
                    let ok = db_flag.load(Ordering::SeqCst) == 1;
                    async move { ok }
                },
                db_shutdown.clone(),
            ),
        );
        assert_eq!(
            send(&db_app, "GET", "/readyz", None).await.status(),
            StatusCode::OK
        );
        db_healthy.store(0, Ordering::SeqCst);
        assert_eq!(
            send(&db_app, "GET", "/readyz", None).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        db_healthy.store(1, Ordering::SeqCst);
        assert_eq!(
            send(&db_app, "GET", "/readyz", None).await.status(),
            StatusCode::OK
        );
        db_shutdown.cancel();
        assert_eq!(
            send(&db_app, "GET", "/readyz", None).await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            send(&db_app, "GET", "/healthz", None).await.status(),
            StatusCode::OK
        );

        // Default `router(...)` constructor remains compatible and serves readyz.
        assert_eq!(
            send(&router(HealthService::new()), "GET", "/readyz", None)
                .await
                .status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn readiness_timeout_bounds_and_cancellation_during_probe() {
        assert_eq!(READINESS_TIMEOUT, Duration::from_secs(2));

        let hanging = ReadinessState::with_check(
            || async {
                std::future::pending::<()>().await;
                true
            },
            CancellationToken::new(),
        );
        assert!(!hanging.check_within(Duration::from_millis(25)).await);

        let slow_ok = ReadinessState::with_check(
            || async {
                tokio::time::sleep(Duration::from_millis(150)).await;
                true
            },
            CancellationToken::new(),
        );
        assert!(!slow_ok.check_within(Duration::from_millis(25)).await);
        assert!(slow_ok.check_within(Duration::from_millis(500)).await);

        // Shutdown arriving while DB probe is still running wins over probe result.
        let token = CancellationToken::new();
        let cancel_in_probe = token.clone();
        let racing = ReadinessState::with_check(
            move || {
                let cancel = cancel_in_probe.clone();
                async move {
                    cancel.cancel();
                    true
                }
            },
            token,
        );
        assert!(!racing.is_ready().await);
    }

    /// Mirrors `crates/server/src/main.rs` composition for the layers owned by
    /// `adapter`: `with_route_error_fallbacks` -> `insert_source_ip_resolver` ->
    /// `log_requests` -> `with_cors` (outermost). `serve_mux_clean` belongs to the
    /// `dsh-connect-server` crate and sits outside `log_requests` in `main.rs`;
    /// keeping CORS outside `log_requests` here preserves the same short-circuit
    /// boundary for CORS `OPTIONS` 204 and exercises `normalize_route_allow` and
    /// `MatchedPath` exactly as production wires them.
    fn main_composed_router(merged: Router, policy: CorsPolicy) -> Router {
        with_cors(
            with_route_error_fallbacks(merged)
                .layer(middleware::from_fn_with_state(
                    dsh_connect_domain::SourceIpResolver::new(Vec::new()),
                    crate::source_ip::insert_source_ip_resolver,
                ))
                .layer(middleware::from_fn(log_requests)),
            policy,
        )
    }

    fn text_log_dispatch(filter: &str, output: &LogBuffer) -> tracing::Dispatch {
        let writer = output.clone();
        tracing::Dispatch::new(
            tracing_subscriber::fmt()
                .with_env_filter(
                    tracing_subscriber::EnvFilter::try_new(filter).expect("valid test filter"),
                )
                .with_ansi(false)
                .with_target(true)
                .without_time()
                .with_writer(move || writer.clone())
                .finish(),
        )
    }

    fn json_log_dispatch(filter: &str, output: &LogBuffer) -> tracing::Dispatch {
        let writer = output.clone();
        tracing::Dispatch::new(
            tracing_subscriber::fmt()
                .json()
                .with_env_filter(
                    tracing_subscriber::EnvFilter::try_new(filter).expect("valid test filter"),
                )
                .flatten_event(true)
                .with_target(true)
                .with_current_span(true)
                .with_span_list(false)
                .with_ansi(false)
                .with_writer(move || writer.clone())
                .finish(),
        )
    }

    fn collect_kv<'a>(part: &'a str, map: &mut std::collections::HashMap<&'a str, &'a str>) {
        for token in part.split_whitespace() {
            if let Some((key, value)) = token.split_once('=')
                && !key.is_empty()
            {
                map.insert(key, value);
            }
        }
    }

    /// Parses `k=v` tokens from a text log line. Span fields are wrapped in
    /// `http_request{...}:` so we slice inside the span's matching braces (tracking
    /// nested `{param}` braces in route templates) to avoid trailing `}` on `route`.
    fn kv_pairs(line: &str) -> std::collections::HashMap<&str, &str> {
        let mut map = std::collections::HashMap::new();
        if let Some(marker) = line.find("http_request{") {
            let open = marker + "http_request".len();
            let mut depth = 0usize;
            let mut close = None;
            for (offset, ch) in line[open..].char_indices() {
                match ch {
                    '{' => depth += 1,
                    '}' => {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            close = Some(open + offset);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            if let Some(close) = close {
                collect_kv(&line[open + 1..close], &mut map);
                collect_kv(&line[close + 1..], &mut map);
                return map;
            }
        }
        collect_kv(line, &mut map);
        map
    }

    fn assert_internal_request_id(value: &str) {
        assert_eq!(value.len(), 32, "expected 16-byte hex id, got {value:?}");
        assert!(
            value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
            "expected lowercase hex id, got {value:?}"
        );
    }

    fn captured_logs(output: &LogBuffer) -> String {
        String::from_utf8(output.0.lock().expect("log buffer").clone()).expect("UTF-8 logs")
    }

    #[tokio::test]
    async fn text_request_logs_use_matched_route_and_internal_id_in_main_layers() {
        let output = LogBuffer::default();
        let dispatch = text_log_dispatch("dsh_connect_adapter::http=debug", &output);
        let _guard = tracing::dispatcher::set_default(&dispatch);

        let merged = router(HealthService::new())
            .merge(sample_app_router())
            .merge(Router::new().route(
                "/v1/noisy/{sessionId}",
                get(|| async {
                    tracing::info!("inner handler detail");
                    StatusCode::OK
                }),
            ));
        let app = main_composed_router(merged, CorsPolicy::new(""));

        let health = send(
            &app,
            "GET",
            "/healthz?accessToken=query-secret-canary",
            Some("http://localhost:5173"),
        )
        .await;
        assert_eq!(health.status(), StatusCode::OK);
        assert_full_cors_headers(&health, "http://localhost:5173");

        assert_eq!(
            send(&app, "GET", "/readyz", None).await.status(),
            StatusCode::OK
        );

        let deleted = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(
                        "/v1/admin/users/session-device-secret-id-123?workspaceId=ws-secret-canary",
                    )
                    .header("x-request-id", "forged-request-id-canary-xyz")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("response");
        assert_eq!(deleted.status(), StatusCode::OK);

        let method_not_allowed = send(
            &app,
            "POST",
            "/v1/admin/users/usr-resource-secret-456",
            None,
        )
        .await;
        assert_eq!(method_not_allowed.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(
            method_not_allowed.headers().get(header::ALLOW).unwrap(),
            "DELETE, PATCH"
        );
        assert_eq!(
            body_bytes(method_not_allowed).await,
            b"Method Not Allowed\n"
        );

        let not_found = send(
            &app,
            "GET",
            "/v1/definitely-not-found-secret-id-999",
            Some("http://127.0.0.1:5173"),
        )
        .await;
        assert_eq!(not_found.status(), StatusCode::NOT_FOUND);
        assert_eq!(body_bytes(not_found).await, b"404 page not found\n");

        assert_eq!(
            send(&app, "GET", "/v1/noisy/real-session-id-abcdef", None)
                .await
                .status(),
            StatusCode::OK
        );

        let options = send(
            &app,
            "OPTIONS",
            "/v1/admin/users/usr-cors-secret",
            Some("http://localhost:5173"),
        )
        .await;
        assert_eq!(options.status(), StatusCode::NO_CONTENT);
        assert_full_cors_headers(&options, "http://localhost:5173");
        assert!(body_bytes(options).await.is_empty());

        let logs = captured_logs(&output);
        let lines: Vec<&str> = logs
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        let access_lines: Vec<&str> = lines
            .iter()
            .copied()
            .filter(|line| line.contains("HTTP request"))
            .collect();
        let inner_lines: Vec<&str> = lines
            .iter()
            .copied()
            .filter(|line| line.contains("inner handler detail"))
            .collect();
        assert_eq!(access_lines.len(), 6, "OPTIONS must not log access: {logs}");
        assert_eq!(inner_lines.len(), 1, "{logs}");
        assert_eq!(lines.len(), 7, "only expected log lines emitted: {logs}");

        let mut request_ids = std::collections::HashSet::new();
        let mut noisy_request_id = None;
        for line in &access_lines {
            let level = line.split_whitespace().next().unwrap_or_default();
            assert!(
                level == "INFO" || level == "DEBUG",
                "unexpected level: {line}"
            );
            assert!(
                line.contains("dsh_connect_adapter::http:"),
                "target enabled: {line}"
            );
            let kv = kv_pairs(line);
            assert_eq!(kv.get("event"), Some(&"http_request"), "{line}");
            assert!(!kv.contains_key("path"), "raw path field removed: {line}");
            assert_eq!(kv.get("kind"), Some(&"http"), "{line}");
            assert!(kv.contains_key("duration_ms"), "{line}");
            kv.get("duration_ms")
                .expect("duration_ms")
                .parse::<f64>()
                .expect("numeric duration_ms");

            let request_id = kv.get("http_request_id").copied().expect("http_request_id");
            assert_internal_request_id(request_id);
            assert!(request_ids.insert(request_id), "duplicate id: {request_id}");

            let route = kv.get("route").copied().unwrap_or_default();
            if route == "/healthz" || route == "/readyz" {
                assert_eq!(level, "DEBUG", "probe must be DEBUG: {line}");
            } else {
                assert_eq!(level, "INFO", "normal access INFO: {line}");
            }

            match route {
                "/healthz" => {
                    assert_eq!(kv.get("status"), Some(&"200"));
                    assert_eq!(kv.get("class"), Some(&"success"));
                }
                "/readyz" => assert_eq!(kv.get("status"), Some(&"200")),
                "/v1/admin/users/{userId}" if kv.get("method") == Some(&"DELETE") => {
                    assert_eq!(kv.get("status"), Some(&"200"));
                    assert_eq!(kv.get("method"), Some(&"DELETE"));
                }
                "/v1/admin/users/{userId}" => {
                    assert_eq!(kv.get("status"), Some(&"405"));
                    assert_eq!(kv.get("class"), Some(&"client_error"));
                    assert_eq!(kv.get("method"), Some(&"POST"));
                }
                "unmatched" => {
                    assert_eq!(kv.get("status"), Some(&"404"));
                    assert_eq!(kv.get("class"), Some(&"client_error"));
                }
                "/v1/noisy/{sessionId}" => {
                    assert_eq!(kv.get("status"), Some(&"200"));
                    noisy_request_id = Some(request_id);
                }
                other => panic!("unexpected route {other:?} in {line}"),
            }
        }
        assert_eq!(request_ids.len(), 6);

        let inner_kv = kv_pairs(inner_lines[0]);
        assert_eq!(
            inner_kv.get("http_request_id").copied(),
            noisy_request_id,
            "inner handler log must share the request span http_request_id: {logs}"
        );

        for canary in [
            "accessToken",
            "query-secret-canary",
            "ws-secret-canary",
            "session-device-secret-id-123",
            "usr-resource-secret-456",
            "secret-id-999",
            "forged-request-id-canary-xyz",
            "usr-cors-secret",
            "real-session-id-abcdef",
            "x-request-id",
            "path=",
        ] {
            assert!(!logs.contains(canary), "log leaked {canary}: {logs}");
        }
    }

    #[tokio::test]
    async fn json_request_logs_parse_per_line_classify_and_exclude_secret_canaries() {
        let output = LogBuffer::default();
        let dispatch = json_log_dispatch("dsh_connect_adapter::http=debug", &output);
        let _guard = tracing::dispatcher::set_default(&dispatch);

        let merged = router(HealthService::new())
            .merge(Router::new().route(
                "/v1/admin/users/{userId}",
                get(|| async {
                    (
                        StatusCode::OK,
                        Json(json!({
                            "dbUrl": "postgres://u:db-url-canary-88@db:5432/app",
                            "localPath": "/Users/alice/secrets.txt",
                            "token": "resp-body-token-canary-88",
                        })),
                    )
                }),
            ))
            .route("/v1/events/ws", get(|| async { StatusCode::UNAUTHORIZED }))
            .route(
                "/v1/ws-handshake",
                get(|| async { StatusCode::SWITCHING_PROTOCOLS }),
            )
            .route(
                "/v1/broken/{itemId}",
                get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
            )
            .route(
                "/v1/limited",
                get(|| async { StatusCode::TOO_MANY_REQUESTS }),
            )
            .route(
                "/v1/ws-frame/{sessionId}",
                get(|| async {
                    tracing::info!(marker = "ws-inner-json", "frame handled");
                    StatusCode::OK
                }),
            );
        let app = main_composed_router(merged, CorsPolicy::new("https://admin.example.com"));

        let preflight = send(
            &app,
            "OPTIONS",
            "/v1/admin/users/usr-canary-options",
            Some("https://admin.example.com"),
        )
        .await;
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
        assert_full_cors_headers(&preflight, "https://admin.example.com");

        for (method, uri, ws, auth, cookie, body) in [
            (
                "GET",
                "/healthz?accessToken=query-canary-101",
                false,
                "",
                "session=cookie-canary-101",
                "",
            ),
            ("GET", "/readyz", false, "", "", ""),
            (
                "GET",
                "/v1/admin/users/usr-canary-999?token=query-canary-102",
                false,
                "Bearer auth-canary-102",
                "session=cookie-canary-102",
                "",
            ),
            (
                "GET",
                "/v1/events/ws?accessToken=query-canary-ws",
                true,
                "Bearer auth-canary-ws",
                "",
                "ws-frame-payload-canary-201",
            ),
            (
                "GET",
                "/v1/ws-handshake",
                true,
                "",
                "",
                "ws-handshake-body-canary-202",
            ),
            (
                "GET",
                "/v1/broken/item-secret-canary-7",
                false,
                "Bearer auth-canary-7",
                "",
                "",
            ),
            ("GET", "/v1/limited", false, "", "", ""),
            ("GET", "/v1/not-exists-path-secret-xyz", false, "", "", ""),
            (
                "GET",
                "/v1/ws-frame/real-session-canary-55",
                true,
                "Bearer auth-canary-ws2",
                "",
                "",
            ),
            (
                "PUT",
                "/v1/admin/users/usr-canary-405",
                false,
                "",
                "",
                "body-secret-canary-405",
            ),
        ] {
            let mut builder = Request::builder().method(method).uri(uri);
            builder = builder.header("x-request-id", "forged-x-request-id-canary");
            if ws {
                builder = builder.header(header::UPGRADE, "websocket");
            }
            if !auth.is_empty() {
                builder = builder.header(header::AUTHORIZATION, auth);
            }
            if !cookie.is_empty() {
                builder = builder.header(header::COOKIE, cookie);
            }
            let response = app
                .clone()
                .oneshot(builder.body(Body::from(body.to_owned())).expect("request"))
                .await
                .expect("response");
            if uri == "/v1/not-exists-path-secret-xyz" {
                assert_eq!(response.status(), StatusCode::NOT_FOUND);
                assert_eq!(
                    response.headers().get(header::CONTENT_TYPE).unwrap(),
                    "text/plain; charset=utf-8"
                );
                assert_eq!(body_bytes(response).await, b"404 page not found\n");
            }
        }

        let logs = captured_logs(&output);
        let lines: Vec<&str> = logs
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        assert!(!lines.is_empty(), "expected JSON log lines");
        let values: Vec<serde_json::Value> = lines
            .iter()
            .map(|line| {
                assert!(!line.contains('\u{1b}'), "JSON must disable ANSI: {line}");
                serde_json::from_str(line)
                    .unwrap_or_else(|err| panic!("invalid JSON line ({err}): {line}"))
            })
            .collect();

        let access_events: Vec<&serde_json::Value> = values
            .iter()
            .filter(|value| value.get("event").and_then(|e| e.as_str()) == Some("http_request"))
            .collect();
        assert_eq!(
            access_events.len(),
            10,
            "CORS OPTIONS must not produce access event: {logs}"
        );
        assert_eq!(
            values.len(),
            11,
            "one inner event plus 10 access events expected: {logs}"
        );

        let mut ids = std::collections::HashSet::new();
        let mut ws_session_access_id = None;
        for event in &access_events {
            assert!(event.is_object(), "{event}");
            assert!(event.get("fields").is_none(), "flattened: {event}");
            assert!(event.get("spans").is_none(), "no span_list: {event}");
            assert!(event.get("path").is_none(), "no raw path: {event}");
            assert!(event.get("message").is_some(), "standard message: {event}");
            let timestamp = event["timestamp"].as_str().expect("timestamp");
            assert!(
                timestamp.contains('T') && timestamp.ends_with('Z'),
                "{timestamp}"
            );
            assert_eq!(event["target"], "dsh_connect_adapter::http");

            let id = event["http_request_id"]
                .as_str()
                .expect("http_request_id string");
            assert_internal_request_id(id);
            assert!(ids.insert(id), "unique id: {id}");
            assert_eq!(
                event["span"]["http_request_id"].as_str(),
                Some(id),
                "span carries same id: {event}"
            );

            assert!(event["method"].is_string(), "{event}");
            assert!(event["status"].is_u64(), "{event}");
            assert!(event["class"].is_string(), "{event}");
            assert!(
                event["duration_ms"].as_f64().is_some_and(|d| d >= 0.0),
                "{event}"
            );
            assert!(event["span"]["route"].is_string(), "route on span: {event}");

            let route = event["span"]["route"].as_str().expect("route string");
            let status = event["status"].as_u64().expect("status u64");
            if route == "/healthz" || route == "/readyz" {
                assert_eq!(event["level"], "DEBUG", "probe DEBUG: {event}");
            } else {
                assert_eq!(event["level"], "INFO", "non-probe INFO: {event}");
            }

            match route {
                "/healthz" | "/readyz" => {
                    assert_eq!(status, 200);
                    assert_eq!(event["class"], "success");
                    assert_eq!(event["kind"], "http");
                }
                "/v1/admin/users/{userId}" if event["method"] == "GET" => {
                    assert_eq!(status, 200);
                    assert_eq!(event["class"], "success");
                }
                "/v1/admin/users/{userId}" => {
                    assert_eq!(status, 405);
                    assert_eq!(event["method"], "PUT");
                    assert_eq!(event["class"], "client_error");
                }
                "/v1/events/ws" => {
                    assert_eq!(status, 401);
                    assert_eq!(event["kind"], "ws_upgrade");
                    assert_eq!(event["class"], "auth_error");
                }
                "/v1/ws-handshake" => {
                    assert_eq!(status, 101);
                    assert_eq!(event["kind"], "ws_upgrade");
                    assert_eq!(event["class"], "upgrade");
                }
                "/v1/broken/{itemId}" => {
                    assert_eq!(status, 500);
                    assert_eq!(event["class"], "server_error");
                }
                "/v1/limited" => {
                    assert_eq!(status, 429);
                    assert_eq!(event["class"], "rate_limited");
                }
                "unmatched" => {
                    assert_eq!(status, 404);
                    assert_eq!(event["class"], "client_error");
                }
                "/v1/ws-frame/{sessionId}" => {
                    assert_eq!(status, 200);
                    assert_eq!(event["kind"], "ws_upgrade");
                    ws_session_access_id = Some(id);
                }
                other => panic!("unexpected route {other:?} in {event}"),
            }
        }
        assert_eq!(ids.len(), 10);

        let inner = values
            .iter()
            .find(|value| value.get("marker").and_then(|m| m.as_str()) == Some("ws-inner-json"))
            .expect("inner JSON log emitted");
        assert_eq!(
            inner["span"]["http_request_id"].as_str(),
            ws_session_access_id,
            "inner JSON log shares span http_request_id"
        );
        assert_eq!(
            inner["span"]["route"].as_str(),
            Some("/v1/ws-frame/{sessionId}")
        );

        for canary in [
            "query-canary",
            "auth-canary",
            "cookie-canary",
            "body-secret-canary",
            "ws-frame-payload-canary",
            "ws-handshake-body-canary",
            "forged-x-request-id-canary",
            "usr-canary",
            "item-secret-canary",
            "not-exists-path-secret",
            "real-session-canary",
            "db-url-canary",
            "resp-body-token-canary",
            "/Users/alice/secrets.txt",
            "accessToken",
            "Authorization",
            "Cookie",
            "x-request-id",
            "X-Request-Id",
            "Bearer",
        ] {
            assert!(!logs.contains(canary), "JSON log leaked {canary}: {logs}");
        }
    }
}
