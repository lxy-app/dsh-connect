use std::{
    fmt,
    future::Future,
    net::{IpAddr, SocketAddr},
};

use axum::{
    extract::{ConnectInfo, FromRequestParts, OptionalFromRequestParts, Request, State},
    http::{StatusCode, request::Parts},
    middleware::Next,
    response::Response,
};
use dsh_connect_domain::SourceIpResolver;

/// Effective client IP resolved from `ConnectInfo` and the configured
/// `SourceIpResolver`. Limiters and domain audit handlers use this same type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientIp(pub IpAddr);

impl fmt::Display for ClientIp {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

/// Middleware that publishes the configured `SourceIpResolver` to `ClientIp`
/// extractors without exposing raw forwarding headers to handlers.
pub async fn insert_source_ip_resolver(
    State(resolver): State<SourceIpResolver>,
    mut request: Request,
    next: Next,
) -> Response {
    request.extensions_mut().insert(resolver);
    next.run(request).await
}

impl<S> FromRequestParts<S> for ClientIp
where
    S: Send + Sync,
{
    type Rejection = StatusCode;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        let result = resolve_client_ip(parts).ok_or(StatusCode::INTERNAL_SERVER_ERROR);
        std::future::ready(result)
    }
}

/// `Option<ClientIp>` never fails the request: handlers that did not previously
/// require `ConnectInfo` keep their exact auth/validation error behavior when an
/// embedding test omits `ConnectInfo` extensions.
impl<S> OptionalFromRequestParts<S> for ClientIp
where
    S: Send + Sync,
{
    type Rejection = StatusCode;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> impl Future<Output = Result<Option<Self>, Self::Rejection>> + Send {
        std::future::ready(Ok(resolve_client_ip(parts)))
    }
}

fn resolve_client_ip(parts: &Parts) -> Option<ClientIp> {
    let peer = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip())
        .or_else(|| {
            parts
                .extensions
                .get::<axum::extract::connect_info::MockConnectInfo<SocketAddr>>()
                .map(|info| info.0.ip())
        })?;
    let resolver = parts
        .extensions
        .get::<SourceIpResolver>()
        .cloned()
        .unwrap_or_default();
    let mut values = Vec::new();
    let mut invalid_utf8 = false;
    for value in parts.headers.get_all("x-forwarded-for") {
        match value.to_str() {
            Ok(text) => values.push(text),
            Err(_) => invalid_utf8 = true,
        }
    }
    let resolved = if invalid_utf8 {
        resolver.resolve(peer, &[])
    } else {
        resolver.resolve(peer, &values)
    };
    Some(ClientIp(resolved))
}

#[cfg(test)]
mod tests {
    use std::net::SocketAddr;

    use axum::{
        Router,
        body::Body,
        http::{Request, StatusCode},
        middleware,
        routing::get,
    };
    use dsh_connect_domain::{IpCidr, SourceIpResolver};
    use std::str::FromStr;
    use tower::ServiceExt;

    use super::ClientIp;

    async fn handler(ip: ClientIp) -> String {
        ip.to_string()
    }

    async fn call(router: Router, peer: &str, xff: Option<&str>) -> String {
        let mut builder = Request::builder().uri("/ip");
        if let Some(xff) = xff {
            builder = builder.header("X-Forwarded-For", xff);
        }
        let mut request = builder.body(Body::empty()).expect("request");
        request
            .extensions_mut()
            .insert(axum::extract::ConnectInfo::<SocketAddr>(
                peer.parse().expect("socket"),
            ));
        let response = router.oneshot(request).await.expect("response");
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .expect("body");
        String::from_utf8(bytes.to_vec()).expect("utf8")
    }

    #[tokio::test]
    async fn extractor_defaults_to_direct_peer_and_honors_configured_proxies() {
        let direct = Router::new().route("/ip", get(handler));
        assert_eq!(
            call(direct.clone(), "198.51.100.4:1234", Some("6.6.6.6")).await,
            "198.51.100.4"
        );

        let resolver = SourceIpResolver::new(vec![IpCidr::from_str("127.0.0.1/32").expect("cidr")]);
        let proxied = direct.layer(middleware::from_fn_with_state(
            resolver,
            super::insert_source_ip_resolver,
        ));
        assert_eq!(
            call(
                proxied.clone(),
                "127.0.0.1:1234",
                Some("6.6.6.6, 198.51.100.8")
            )
            .await,
            "198.51.100.8"
        );
        assert_eq!(
            call(proxied, "198.51.100.4:1234", Some("6.6.6.6")).await,
            "198.51.100.4"
        );
    }
}
