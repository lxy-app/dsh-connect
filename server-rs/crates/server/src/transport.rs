//! HTTP/1.1 transport hardening and Go `http.ServeMux` path canonicalization.
//!
//! Both composition roots (`dsh-connect-server` and `dsh-connect-preview-worker`)
//! use this module instead of bare `axum::serve` so transport invariants live
//! below business routing and above raw TCP:
//!
//! - `hyper::server::conn::http1` only (no `hyper_util` auto HTTP/2 detection, so
//!   neither h2c prior-knowledge prefaces nor h2c upgrades are served).
//! - Header read deadline enforced by hyper's timer (`TokioTimer`), default 10s.
//! - Header byte ceiling (`max_header_size`) default 16 KiB -> HTTP 431 + close.
//! - Keep-alive enabled, bounded by the header read timer on every request head.
//!
//! # Keep-alive idle reclamation gap (10s vs Go's 60s target)
//!
//! Go sets `IdleTimeout: 60s` separately from `ReadHeaderTimeout: 10s`. Hyper's
//! `http1` server has no independent keep-alive idle timer: when a response
//! finishes and the connection waits for the next request head, hyper sets
//! `notify_read` specifically so `poll_read_head` starts `header_read_timeout`
//! immediately, even if zero bytes of the next request have arrived.
//!
//! Because of that hyper limitation, using the required 10s `header_read_timeout`
//! to protect reused connections from slow headers also reclaims *idle* keep-alive
//! connections after **10s** rather than 60s. This is strictly more conservative
//! than the 60s target (`10s < 60s`): idle sockets close earlier, slow headers on
//! reused connections still never exceed 10s, and normal keep-alive reuse works
//! for requests arriving within the 10s window. Setting `header_read_timeout` to
//! 60s to reach a 60s idle window would instead weaken header-read protection to
//! 60s, which is not acceptable.

use std::{
    future::Future,
    net::SocketAddr,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};

use axum::{
    Router,
    body::Body,
    extract::{Request, connect_info::IntoMakeServiceWithConnectInfo},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::Next,
    response::Response,
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{Semaphore, watch},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tower::{Service, ServiceExt};

/// Default time allowed to read one complete request header block.
pub const DEFAULT_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Default maximum header block size (including request line), matching Go 16 KiB.
pub const DEFAULT_MAX_HEADER_SIZE: usize = 16 * 1024;
/// Default cap on concurrent accepted connections and connection tasks.
pub const DEFAULT_MAX_CONNECTIONS: usize = 1024;

#[derive(Clone, Copy, Debug)]
pub struct TransportConfig {
    pub header_read_timeout: Duration,
    pub max_header_size: usize,
    pub max_connections: usize,
}

impl Default for TransportConfig {
    fn default() -> Self {
        Self {
            header_read_timeout: DEFAULT_HEADER_READ_TIMEOUT,
            max_header_size: DEFAULT_MAX_HEADER_SIZE,
            max_connections: DEFAULT_MAX_CONNECTIONS,
        }
    }
}

/// Owns the spawned accept loop and its tracked connection tasks.
pub struct RunningServer {
    pub join: tokio::task::JoinHandle<std::io::Result<()>>,
    listener_closed: watch::Receiver<bool>,
    shutdown: CancellationToken,
    force_close: CancellationToken,
}

impl RunningServer {
    /// Resolves once the listening socket has been dropped and can no longer accept.
    pub async fn wait_listener_closed(&self) {
        let mut rx = self.listener_closed.clone();
        if *rx.borrow_and_update() {
            return;
        }
        let _ = rx.wait_for(|closed| *closed).await;
    }

    /// Immediately stops new admission and closes/aborts outstanding connection tasks.
    pub fn abort(&self) {
        self.force_close.cancel();
        self.shutdown.cancel();
        self.join.abort();
    }
}

/// Starts the HTTP/1.1 accept loop and returns a handle to it.
///
/// Shutdown protocol:
/// 1. Cancelling `shutdown` breaks the accept loop with `biased` priority and drops
///    `TcpListener` immediately (closing the listening socket, so new TCP connects
///    are refused rather than queued in the kernel backlog). It also closes
///    `listener_closed` before waiting on any connection task.
/// 2. Live connections receive `graceful_shutdown()`: idle and not-yet-dispatched
///    connections close immediately, in-flight requests finish their response.
/// 3. Cancelling `force_close` drops remaining connection futures/sockets at once
///    and reaps all tracked tasks.
pub fn serve(
    listener: TcpListener,
    router: Router,
    config: TransportConfig,
    shutdown: CancellationToken,
    force_close: CancellationToken,
) -> RunningServer {
    let (closed_tx, closed_rx) = watch::channel(false);
    let task_shutdown = shutdown.clone();
    let task_force_close = force_close.clone();

    let join = tokio::spawn(async move {
        run_accept_loop(
            listener,
            router,
            config,
            task_shutdown,
            task_force_close,
            closed_tx,
        )
        .await
    });

    RunningServer {
        join,
        listener_closed: closed_rx,
        shutdown,
        force_close,
    }
}

async fn run_accept_loop(
    listener: TcpListener,
    router: Router,
    config: TransportConfig,
    shutdown: CancellationToken,
    force_close: CancellationToken,
    closed_tx: watch::Sender<bool>,
) -> std::io::Result<()> {
    let make_service = router.into_make_service_with_connect_info::<SocketAddr>();
    let tracker = TaskTracker::new();
    let limiter = std::sync::Arc::new(Semaphore::new(config.max_connections.max(1)));

    loop {
        let permit = tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            _ = force_close.cancelled() => break,
            permit = std::sync::Arc::clone(&limiter).acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => break,
            },
        };

        let accepted = tokio::select! {
            biased;
            _ = shutdown.cancelled() => {
                drop(permit);
                break;
            }
            _ = force_close.cancelled() => {
                drop(permit);
                break;
            }
            result = listener.accept() => result,
        };

        let (stream, peer_addr) = match accepted {
            Ok(pair) => pair,
            Err(error) => {
                drop(permit);
                tracing::warn!(%error, "HTTP accept failed; retrying after backoff");
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = force_close.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                }
                continue;
            }
        };

        if let Err(error) = stream.set_nodelay(true) {
            tracing::debug!(%peer_addr, %error, "could not set TCP_NODELAY on accepted socket");
        }

        let mut connection_service = make_service.clone();
        let shutdown_conn = shutdown.clone();
        let force_close_conn = force_close.clone();
        tracker.spawn(async move {
            let _permit = permit;
            serve_connection(
                stream,
                peer_addr,
                &mut connection_service,
                config,
                shutdown_conn,
                force_close_conn,
            )
            .await;
        });
    }

    // Close the listening socket synchronously before touching connection tasks.
    drop(listener);
    let _ = closed_tx.send(true);

    tracker.close();
    // On `force_close`, every connection task selects on `force_close.cancelled()`
    // with priority and drops its hyper connection/socket immediately.
    tracker.wait().await;

    Ok(())
}

async fn serve_connection(
    stream: TcpStream,
    peer_addr: SocketAddr,
    make_service: &mut IntoMakeServiceWithConnectInfo<Router, SocketAddr>,
    config: TransportConfig,
    shutdown: CancellationToken,
    force_close: CancellationToken,
) {
    let io = TokioIo::new(stream);
    let tower_service = match make_service.call(peer_addr).await {
        Ok(service) => service.map_request(into_axum_request),
        Err(never) => match never {},
    };
    // Track whether any business request future is currently running on this
    // connection. Hyper's `graceful_shutdown()` alone does NOT close connections
    // that already buffered partial header bytes (`has_initial_read_write_state`
    // requires an empty read buffer), leaving slow-header sockets open until the
    // 10s header timer fires. With `in_flight == 0` no handler future exists inside
    // hyper's dispatcher, so dropping the connection closes idle/partial-header
    // sockets immediately without touching any business work.
    let activity = Arc::new(ConnectionActivity::default());
    let tracked_service = TrackedService {
        inner: tower_service,
        activity: Arc::clone(&activity),
    };
    let service = TowerToHyperService::new(tracked_service);

    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(config.header_read_timeout)
        .max_header_size(config.max_header_size)
        .keep_alive(true)
        .half_close(false);

    let connection = builder.serve_connection(io, service).with_upgrades();
    tokio::pin!(connection);

    tokio::select! {
        biased;
        _ = force_close.cancelled() => {}
        result = &mut connection => {
            if let Err(error) = result {
                // Expected client aborts (slow header timeout, 431 oversized header,
                // h2c preface rejection, peer EOF) are not server failures.
                tracing::debug!(%peer_addr, error = %error, "HTTP/1.1 connection ended");
            }
        }
        _ = shutdown.cancelled() => {
            if activity.in_flight.load(Ordering::Acquire) == 0 {
                return;
            }
            connection.as_mut().graceful_shutdown();
            tokio::select! {
                biased;
                _ = force_close.cancelled() => {}
                result = &mut connection => {
                    if let Err(error) = result {
                        tracing::debug!(%peer_addr, error = %error, "HTTP/1.1 connection ended during graceful shutdown");
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct ConnectionActivity {
    in_flight: AtomicUsize,
}

#[derive(Clone)]
struct TrackedService<S> {
    inner: S,
    activity: Arc<ConnectionActivity>,
}

impl<S, R> tower::Service<R> for TrackedService<S>
where
    S: tower::Service<R>,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = TrackedFuture<S::Future>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, request: R) -> Self::Future {
        self.activity.in_flight.fetch_add(1, Ordering::AcqRel);
        TrackedFuture {
            inner: Box::pin(self.inner.call(request)),
            activity: Arc::clone(&self.activity),
            completed: false,
        }
    }
}

struct TrackedFuture<F> {
    inner: Pin<Box<F>>,
    activity: Arc<ConnectionActivity>,
    completed: bool,
}

impl<F> TrackedFuture<F> {
    fn finish(&mut self) {
        if !self.completed {
            self.completed = true;
            self.activity.in_flight.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

impl<F: Future> Future for TrackedFuture<F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        // `Pin<Box<F>>` is always Unpin, so TrackedFuture is Unpin without unsafe.
        let this = self.get_mut();
        let result = this.inner.as_mut().poll(cx);
        if result.is_ready() {
            this.finish();
        }
        result
    }
}

impl<F> Drop for TrackedFuture<F> {
    fn drop(&mut self) {
        self.finish();
    }
}

fn into_axum_request(request: hyper::Request<hyper::body::Incoming>) -> Request {
    request.map(Body::new)
}

/// Go `http.ServeMux` outer canonicalization middleware:
/// - `RequestURI == "*"` (including `OPTIONS *`) -> 400 with `Connection: close`
///   and empty body; the socket closes immediately after the response.
/// - Non-CONNECT requests whose *escaped* path contains literal `//`, `.` or `..`
///   segments are redirected with **307** to the cleaned escaped path preserving
///   the query string verbatim.
/// - `%2F` and `%2e` stay percent-encoded during cleaning (`uri.path()` is the raw
///   request-target path), so percent-encoded slashes are never turned into `/`
///   and `%2e%2e` is never treated as `..`.
/// - Trailing slashes are preserved by `clean_path` (e.g. `/a//b/` -> `/a/b/`) and
///   never cause an extra trailing-slash redirect of their own (`/healthz/` is
///   passed straight to the router and yields 404 rather than a redirect).
/// - CONNECT requests are not path-canonicalized (matching Go ServeMux).
pub async fn serve_mux_clean(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let uri = request.uri();

    if uri.path() == "*" {
        return Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .header(header::CONNECTION, "close")
            .body(Body::empty())
            .expect("static asterisk 400 response");
    }

    if method != Method::CONNECT {
        let raw_path = uri.path();
        let cleaned = clean_path(raw_path);
        if cleaned != raw_path {
            let target = match uri.query() {
                Some(query) => format!("{cleaned}?{query}"),
                None => cleaned,
            };
            let Ok(location) = HeaderValue::from_str(&hex_escape_non_ascii(&target)) else {
                return Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .body(Body::empty())
                    .expect("static invalid location 400 response");
            };

            let mut builder = Response::builder()
                .status(StatusCode::TEMPORARY_REDIRECT)
                .header(header::LOCATION, location);
            if method == Method::GET || method == Method::HEAD {
                builder = builder.header(header::CONTENT_TYPE, "text/html; charset=utf-8");
            }
            let body = if method == Method::GET {
                Body::from(format!(
                    "<a href=\"{}\">Temporary Redirect</a>.\n\n",
                    html_escape(&target)
                ))
            } else {
                Body::empty()
            };
            return builder.body(body).expect("valid redirect response builder");
        }
    }

    next.run(request).await
}

/// Exact port of Go's `ServeMux` `cleanPath` (which calls `path.Clean` on the
/// escaped path and restores a single trailing slash when present and non-root).
pub fn clean_path(path: &str) -> String {
    if path.is_empty() {
        return "/".to_owned();
    }
    let mut rooted_input = Vec::with_capacity(path.len() + 1);
    if !path.starts_with('/') {
        rooted_input.push(b'/');
    }
    rooted_input.extend_from_slice(path.as_bytes());

    let mut cleaned = clean_rooted(&rooted_input);
    if path.as_bytes().last() == Some(&b'/') && cleaned.as_slice() != b"/" {
        cleaned.push(b'/');
    }
    // Input is &str and every cut lands on an ASCII '/' boundary.
    String::from_utf8(cleaned).expect("cleaned UTF-8 path remains valid UTF-8")
}

/// Rooted `path.Clean` (Go `path/path.go`): `input` always starts with `/`.
fn clean_rooted(input: &[u8]) -> Vec<u8> {
    let n = input.len();
    let mut out = Vec::with_capacity(n);
    out.push(b'/');
    let dotdot = 1usize;
    let mut r = 1usize;

    while r < n {
        if input[r] == b'/' {
            // Empty path element (repeated slash).
            r += 1;
        } else if input[r] == b'.' && (r + 1 == n || input[r + 1] == b'/') {
            // Single dot element.
            r += 1;
        } else if input[r] == b'.'
            && r + 1 < n
            && input[r + 1] == b'.'
            && (r + 2 == n || input[r + 2] == b'/')
        {
            // Double dot element: backtrack to previous slash, bounded by root.
            r += 2;
            if out.len() > dotdot {
                let mut w = out.len() - 1;
                while w > dotdot && out[w] != b'/' {
                    w -= 1;
                }
                out.truncate(w);
            }
        } else {
            if out.len() != 1 {
                out.push(b'/');
            }
            while r < n && input[r] != b'/' {
                out.push(input[r]);
                r += 1;
            }
        }
    }

    out
}

fn hex_escape_non_ascii(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if *byte >= 0x80 {
            out.push('%');
            out.push(char::from(HEX[usize::from(*byte >> 4)]));
            out.push(char::from(HEX[usize::from(*byte & 0x0f)]));
        } else {
            out.push(char::from(*byte));
        }
    }
    out
}

fn html_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&#34;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::clean_path;

    #[test]
    fn clean_path_matches_go_servemux_cases() {
        let cases = [
            ("", "/"),
            ("/", "/"),
            ("//", "/"),
            ("//a//b", "/a/b"),
            ("/a//b/", "/a/b/"),
            ("/a/./b/../c", "/a/c"),
            ("/a/b/.", "/a/b"),
            ("/a/b/..", "/a"),
            ("/a/b/../", "/a/"),
            ("/../a", "/a"),
            ("/../../", "/"),
            ("/./", "/"),
            ("/a%2Fb//c", "/a%2Fb/c"),
            ("/a%2fb/./c", "/a%2fb/c"),
            ("/%2F%2Fa", "/%2F%2Fa"),
            ("/a/%2e%2e/b", "/a/%2e%2e/b"),
            ("/a/%2E/b", "/a/%2E/b"),
            ("/healthz/", "/healthz/"),
            ("/a/.../b", "/a/.../b"),
            ("/a/..b/c", "/a/..b/c"),
            ("/你好//世界", "/你好/世界"),
        ];
        for (input, expected) in cases {
            assert_eq!(clean_path(input), expected, "input: {input:?}");
        }
    }
}
