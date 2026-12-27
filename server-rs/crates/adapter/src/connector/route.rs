use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    extract::{State, WebSocketUpgrade},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE},
    },
    response::{IntoResponse, Json, Response},
    routing::get,
};
use dsh_connect_app::{
    AdminService, AuditEntry, DesktopGrantService, DeviceStore, PairingService, device_token_hash,
};
use dsh_connect_protocol::{ApiError, ApiErrorResponse, EventErrorFrame, PairComplete};
use time::OffsetDateTime;

use super::pairing::pair_handshake;
use super::{ConnectorHub, ConnectorTransport};
use crate::event_hub::EventHub;
use crate::interactions::InteractionService;

// Preserve Go's bounded legacy Expert envelope: 6 * 64 KiB manifest escaping + 64 KiB.
const CONNECTOR_READ_LIMIT: usize = 448 * 1024;
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);

#[derive(Clone)]
struct ConnectorState {
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    config: ConnectorRouteConfig,
    events: EventHub,
    pairing: Option<PairingService>,
    interactions: Option<InteractionService>,
    grants: Option<DesktopGrantService>,
    audit: Option<AdminService>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct ConnectorRouteConfig {
    pub read_limit: usize,
    pub heartbeat: Duration,
}

/// Authenticated device-token route. Pairing frames are intentionally not implemented here.
pub fn connector_router(store: Arc<dyn DeviceStore>, hub: ConnectorHub) -> Router {
    connector_router_with_config(
        store,
        hub,
        ConnectorRouteConfig {
            read_limit: CONNECTOR_READ_LIMIT,
            heartbeat: HEARTBEAT_INTERVAL,
        },
    )
}

pub fn connector_router_with_events(
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    events: EventHub,
) -> Router {
    connector_router_with_config_and_events_and_pairing(
        store,
        hub,
        ConnectorRouteConfig {
            read_limit: CONNECTOR_READ_LIMIT,
            heartbeat: HEARTBEAT_INTERVAL,
        },
        events,
        None,
        None,
        None,
        None,
    )
}

pub fn connector_router_with_pairing(
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    events: EventHub,
    pairing: PairingService,
) -> Router {
    connector_router_with_config_and_events_and_pairing(
        store,
        hub,
        ConnectorRouteConfig {
            read_limit: CONNECTOR_READ_LIMIT,
            heartbeat: HEARTBEAT_INTERVAL,
        },
        events,
        Some(pairing),
        None,
        None,
        None,
    )
}

pub fn connector_router_with_interactions(
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    events: EventHub,
    pairing: PairingService,
    interactions: InteractionService,
    grants: DesktopGrantService,
) -> Router {
    connector_router_with_config_and_events_and_pairing(
        store,
        hub,
        ConnectorRouteConfig {
            read_limit: CONNECTOR_READ_LIMIT,
            heartbeat: HEARTBEAT_INTERVAL,
        },
        events,
        Some(pairing),
        Some(interactions),
        Some(grants),
        None,
    )
}

pub fn connector_router_with_interactions_and_audit(
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    events: EventHub,
    pairing: PairingService,
    interactions: InteractionService,
    grants: DesktopGrantService,
    audit: AdminService,
) -> Router {
    connector_router_with_config_and_events_and_pairing(
        store,
        hub,
        ConnectorRouteConfig {
            read_limit: CONNECTOR_READ_LIMIT,
            heartbeat: HEARTBEAT_INTERVAL,
        },
        events,
        Some(pairing),
        Some(interactions),
        Some(grants),
        Some(audit),
    )
}

pub(crate) fn connector_router_with_config(
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    config: ConnectorRouteConfig,
) -> Router {
    connector_router_with_config_and_events_and_pairing(
        store,
        hub,
        config,
        EventHub::new(),
        None,
        None,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn connector_router_with_config_and_events_and_pairing(
    store: Arc<dyn DeviceStore>,
    hub: ConnectorHub,
    config: ConnectorRouteConfig,
    events: EventHub,
    pairing: Option<PairingService>,
    interactions: Option<InteractionService>,
    grants: Option<DesktopGrantService>,
    audit: Option<AdminService>,
) -> Router {
    Router::new()
        .route("/v1/connector/ws", get(connector_ws))
        .with_state(ConnectorState {
            store,
            hub,
            config,
            events,
            pairing,
            interactions,
            grants,
            audit,
        })
}

async fn connector_ws(
    State(state): State<ConnectorState>,
    headers: HeaderMap,
    websocket: WebSocketUpgrade,
) -> Response {
    let Some(token) = bearer_token(&headers) else {
        if let Some(pairing) = state.pairing {
            let store = state.store;
            let hub = state.hub;
            let config = state.config;
            let events = state.events;
            let interactions = state.interactions;
            let grants = state.grants;
            let audit = state.audit;
            return websocket
                .max_message_size(config.read_limit)
                .max_frame_size(config.read_limit)
                .on_upgrade(move |mut socket| async move {
                    let Some(success) = pair_handshake(&mut socket, pairing, audit.clone()).await
                    else {
                        return;
                    };
                    let device_id = success.device_id.clone();
                    let token_hash = success.token_hash.clone();
                    let transition = hub.lock_transition().await;
                    let (transport, driver) = match &interactions {
                        Some(interactions) => ConnectorTransport::new_with_interactions(
                            socket,
                            device_id.clone(),
                            events.clone(),
                            interactions.clone(),
                            grants.clone().expect("grant service with interactions"),
                        ),
                        None => ConnectorTransport::new_with_event_hub(
                            socket,
                            device_id.clone(),
                            events.clone(),
                        ),
                    };
                    let driver = match &audit {
                        Some(admin) => driver.with_control_audit(admin.clone()),
                        None => driver,
                    };
                    if let Some(interactions) = &interactions {
                        interactions.drop_device(&device_id);
                    }
                    events.close_device(&device_id);
                    let registration = match hub.register(transport.clone()).await {
                        Ok(registration) => registration,
                        Err(_) => {
                            let _ = store.mark_offline(&device_id, now_utc_millis()).await;
                            audit_pair_authorize(
                                &audit,
                                &success.request_id,
                                device_id.as_str(),
                                "error",
                                Some("internal_error"),
                            )
                            .await;
                            send_pairing_error(
                                &transport,
                                &success.request_id,
                                "internal_error",
                                "Connector Hub is shutting down",
                                true,
                            )
                            .await;
                            transport.close().await;
                            return;
                        }
                    };
                    let valid =
                        matches!(store.revalidate(&device_id, &token_hash).await, Ok(Some(_)));
                    if !valid {
                        let current = hub.unregister(&registration);
                        if current {
                            if let Some(interactions) = &interactions {
                                interactions.drop_device(&device_id);
                            }
                            events.close_device(&device_id);
                            let _ = store.mark_offline(&device_id, now_utc_millis()).await;
                        }
                        send_pairing_error(
                            &transport,
                            &success.request_id,
                            "pairing_challenge_invalid",
                            "pairing token does not match this connection",
                            false,
                        )
                        .await;
                        audit_pair_authorize(
                            &audit,
                            &success.request_id,
                            device_id.as_str(),
                            "error",
                            Some("pairing_challenge_invalid"),
                        )
                        .await;
                        transport.close().await;
                        return;
                    }
                    let pair_request_id = success.request_id.clone();
                    let complete = PairComplete::new(
                        pair_request_id.clone(),
                        device_id.as_str().to_owned(),
                        success.device_token,
                        success.fingerprint,
                    );
                    let complete = serde_json::to_string(&complete).expect("pair.complete");
                    if !transport.send_text(complete).await {
                        let current = hub.unregister(&registration);
                        transport.close().await;
                        if current {
                            if let Some(interactions) = &interactions {
                                interactions.drop_device(&device_id);
                            }
                            events.close_device(&device_id);
                            let _ = store.mark_offline(&device_id, now_utc_millis()).await;
                        }
                        return;
                    }
                    audit_pair_authorize(
                        &audit,
                        &pair_request_id,
                        device_id.as_str(),
                        "success",
                        None,
                    )
                    .await;
                    drop(transition);
                    driver.run_with_heartbeat(config.heartbeat).await;
                    let _transition = hub.lock_transition().await;
                    if hub.unregister(&registration) {
                        if let Some(interactions) = &interactions {
                            interactions.drop_device(&device_id);
                        }
                        events.close_device(&device_id);
                        let _ = store.mark_offline(&device_id, now_utc_millis()).await;
                    }
                });
        }
        return unauthorized("valid device bearer token required");
    };
    let token_hash = device_token_hash(token);
    let transition = state.hub.lock_transition().await;
    let identity = match state
        .store
        .authenticate(&token_hash, now_utc_millis())
        .await
    {
        Ok(Some(identity)) => identity,
        _ => return unauthorized("device token is invalid or device is not authorized"),
    };
    let store = state.store;
    let hub = state.hub;
    let config = state.config;
    let events = state.events;
    let interactions = state.interactions;
    let grants = state.grants;
    let audit = state.audit;
    websocket
        .max_message_size(config.read_limit)
        .max_frame_size(config.read_limit)
        .on_upgrade(move |socket| async move {
            let transition = transition;
            let device_id = identity.device_id;
            let (transport, driver) = match &interactions {
                Some(interactions) => ConnectorTransport::new_with_interactions(
                    socket,
                    device_id.clone(),
                    events.clone(),
                    interactions.clone(),
                    grants.clone().expect("grant service with interactions"),
                ),
                None => ConnectorTransport::new_with_event_hub(
                    socket,
                    device_id.clone(),
                    events.clone(),
                ),
            };
            let driver = match &audit {
                Some(admin) => driver.with_control_audit(admin.clone()),
                None => driver,
            };
            if let Some(interactions) = &interactions {
                interactions.drop_device(&device_id);
            }
            // Close A's subscriptions while transition prevents a new App stream
            // from selecting a Connector between generations.
            events.close_device(&device_id);
            let registration = match hub.register(transport.clone()).await {
                Ok(registration) => registration,
                Err(_) => {
                    transport.close().await;
                    return;
                }
            };
            let valid = matches!(store.revalidate(&device_id, &token_hash).await, Ok(Some(_)));
            if !valid {
                let current = hub.unregister(&registration);
                transport.close().await;
                if current {
                    if let Some(interactions) = &interactions {
                        interactions.drop_device(&device_id);
                    }
                    events.close_device(&device_id);
                    let _ = store.mark_offline(&device_id, now_utc_millis()).await;
                }
                return;
            }
            drop(transition);
            driver.run_with_heartbeat(config.heartbeat).await;
            let _transition = hub.lock_transition().await;
            if hub.unregister(&registration) {
                if let Some(interactions) = &interactions {
                    interactions.drop_device(&device_id);
                }
                events.close_device(&device_id);
                let _ = store.mark_offline(&device_id, now_utc_millis()).await;
            }
        })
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

fn unauthorized(message: &str) -> Response {
    let mut response = (
        StatusCode::UNAUTHORIZED,
        Json(ApiErrorResponse::new("unauthorized", message, false)),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

async fn send_pairing_error(
    transport: &ConnectorTransport,
    request_id: &str,
    code: &str,
    message: &str,
    retryable: bool,
) {
    let frame = EventErrorFrame::new(
        request_id.to_owned(),
        ApiError {
            code: code.to_owned(),
            message: message.to_owned(),
            retryable,
            details: None,
        },
    );
    if let Ok(text) = serde_json::to_string(&frame) {
        let _ = transport.send_text(text).await;
    }
}

async fn audit_pair_authorize(
    admin: &Option<AdminService>,
    request_id: &str,
    device_id: &str,
    result: &str,
    error_code: Option<&str>,
) {
    let Some(admin) = admin else {
        return;
    };
    let mut entry = AuditEntry::new("pair.authorize", "connector", result)
        .request_id(request_id)
        .device_id(device_id);
    if let Some(code) = error_code {
        entry = entry.error_code(code);
    }
    admin.record_audit(entry).await;
}

fn now_utc_millis() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    let milliseconds = now.nanosecond() / 1_000_000;
    now.replace_nanosecond(milliseconds * 1_000_000)
        .unwrap_or(now)
}
