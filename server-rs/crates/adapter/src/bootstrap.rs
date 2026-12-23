use axum::{
    Router,
    extract::State,
    http::{
        HeaderMap, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL},
    },
    response::{IntoResponse, Response},
    routing::post,
};
use dsh_connect_app::PairingService;
use dsh_connect_protocol::DesktopCodeResponse;
use secrecy::{ExposeSecret, SecretString};
use time::format_description::well_known::Rfc3339;

#[derive(Clone)]
struct BootstrapState {
    pairing: PairingService,
    token: SecretString,
    server_url: String,
}

pub fn bootstrap_pairing_router(
    pairing: PairingService,
    token: SecretString,
    server_url: String,
) -> Router {
    Router::new()
        .route("/v1/pairing/desktop-codes", post(create_pairing_code))
        .with_state(BootstrapState {
            pairing,
            token,
            server_url,
        })
}

async fn create_pairing_code(State(state): State<BootstrapState>, headers: HeaderMap) -> Response {
    if bearer_token(&headers) != Some(state.token.expose_secret()) {
        return (StatusCode::UNAUTHORIZED, "bootstrap token required").into_response();
    }
    match state.pairing.create_code().await {
        Ok(code) => {
            let expires_at = code.expires_at.format(&Rfc3339).expect("timestamp");
            let response = DesktopCodeResponse {
                code: code.code,
                expires_at,
                server_url: state.server_url,
            };
            let mut response = (StatusCode::CREATED, axum::Json(response)).into_response();
            response
                .headers_mut()
                .insert(CACHE_CONTROL, "no-store".parse().expect("header"));
            response
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not create pairing code",
        )
            .into_response(),
    }
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let mut parts = value.split_whitespace();
    let scheme = parts.next()?;
    let token = parts.next()?;
    if !scheme.eq_ignore_ascii_case("Bearer") || token.is_empty() || parts.next().is_some() {
        return None;
    }
    Some(token)
}
