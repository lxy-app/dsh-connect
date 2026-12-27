use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use dsh_connect_app::{
    AdminService, AuditEntry, PairingError, PairingService, Workspace, device_token_hash,
};
use dsh_connect_domain::{DeviceId, Scope, WorkspaceId};
use dsh_connect_protocol::{
    ApiError, ConnectorHeader, EventErrorFrame, PairAuthorize, PairChallenge, PairStart,
};
use serde::Serialize;
use time::format_description::well_known::Rfc3339;

pub(crate) struct PairingSuccess {
    pub device_id: DeviceId,
    pub token_hash: String,
    pub request_id: String,
    pub device_token: String,
    pub fingerprint: String,
}

pub(crate) async fn pair_handshake(
    socket: &mut WebSocket,
    pairing: PairingService,
    audit: Option<AdminService>,
) -> Option<PairingSuccess> {
    let start = loop {
        let text = next_text(socket, Duration::from_secs(30)).await?;
        match serde_json::from_str::<PairStart>(&text) {
            Ok(start) if start.v == 1 && start.kind == "pair.start" => break start,
            _ => send_unexpected_frame(socket, &text).await,
        }
    };
    let challenge = match pairing
        .start(
            &start.pairing_code,
            &start.device_name,
            &start.connector_version,
        )
        .await
    {
        Ok(challenge) => challenge,
        Err(error) => {
            let (code, _) = pairing_error_parts(&error);
            send_error(socket, &start.request_id, &error).await;
            audit_pairing_event(
                &audit,
                "pair.start",
                &start.request_id,
                None,
                "error",
                Some(code),
            )
            .await;
            return None;
        }
    };
    let start_request_id = start.request_id.clone();
    let expires_at = challenge.expires_at.format(&Rfc3339).ok()?;
    let frame = PairChallenge::new(
        start_request_id.clone(),
        challenge.device_id.as_str().to_owned(),
        challenge.fingerprint,
        challenge.owner_account,
        challenge.pairing_token.clone(),
        expires_at,
    );
    if send_json(socket, &frame).await.is_err() {
        return None;
    }
    audit_pairing_event(
        &audit,
        "pair.start",
        &start_request_id,
        Some(challenge.device_id.as_str()),
        "waiting_desktop_authorization",
        None,
    )
    .await;
    let authorize = loop {
        let text = next_text(socket, Duration::from_secs(300)).await?;
        match serde_json::from_str::<PairAuthorize>(&text) {
            Ok(authorize) if authorize.v == 1 && authorize.kind == "pair.authorize" => {
                break authorize;
            }
            _ => send_unexpected_frame(socket, &text).await,
        }
    };
    let workspaces = match authorize
        .workspaces
        .into_iter()
        .map(|workspace| {
            Ok(Workspace {
                id: WorkspaceId::new(workspace.id).map_err(|_| PairingError::InvalidGrants)?,
                name: workspace.name,
                path: workspace.path,
                mobile_visible: workspace.mobile_visible,
            })
        })
        .collect::<Result<Vec<_>, PairingError>>()
    {
        Ok(workspaces) => workspaces,
        Err(error) => {
            let (code, _) = pairing_error_parts(&error);
            send_error(socket, &authorize.request_id, &error).await;
            audit_pairing_event(
                &audit,
                "pair.authorize",
                &authorize.request_id,
                Some(challenge.device_id.as_str()),
                "error",
                Some(code),
            )
            .await;
            return None;
        }
    };
    let scopes = match authorize
        .scopes
        .into_iter()
        .map(|scope| {
            scope
                .parse::<Scope>()
                .map_err(|_| PairingError::InvalidGrants)
        })
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(scopes) => scopes,
        Err(error) => {
            let (code, _) = pairing_error_parts(&error);
            send_error(socket, &authorize.request_id, &error).await;
            audit_pairing_event(
                &audit,
                "pair.authorize",
                &authorize.request_id,
                Some(challenge.device_id.as_str()),
                "error",
                Some(code),
            )
            .await;
            return None;
        }
    };
    let complete = match pairing
        .authorize(
            &challenge.device_id,
            &authorize.pairing_token,
            workspaces,
            scopes,
        )
        .await
    {
        Ok(complete) => complete,
        Err(error) => {
            let (code, _) = pairing_error_parts(&error);
            send_error(socket, &authorize.request_id, &error).await;
            audit_pairing_event(
                &audit,
                "pair.authorize",
                &authorize.request_id,
                Some(challenge.device_id.as_str()),
                "error",
                Some(code),
            )
            .await;
            return None;
        }
    };
    let token_hash = device_token_hash(&complete.device_token);
    Some(PairingSuccess {
        device_id: challenge.device_id,
        token_hash,
        request_id: authorize.request_id,
        device_token: complete.device_token,
        fingerprint: complete.fingerprint,
    })
}

async fn next_text(socket: &mut WebSocket, timeout: Duration) -> Option<String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let message = tokio::time::timeout_at(deadline, socket.recv())
            .await
            .ok()??;
        match message.ok()? {
            Message::Text(text) => return Some(text.to_string()),
            Message::Ping(payload) => {
                tokio::time::timeout_at(deadline, socket.send(Message::Pong(payload)))
                    .await
                    .ok()?
                    .ok()?;
            }
            Message::Pong(_) => {}
            Message::Close(_) | Message::Binary(_) => return None,
        }
    }
}

async fn send_unexpected_frame(socket: &mut WebSocket, text: &str) {
    let header = serde_json::from_str::<ConnectorHeader>(text).ok();
    let request_id = header
        .as_ref()
        .and_then(|header| header.request_id.clone())
        .unwrap_or_default();
    let unauthorized = header
        .as_ref()
        .is_some_and(|header| matches!(header.kind.as_str(), "request" | "command"));
    let (code, message) = if unauthorized {
        ("unauthorized", "device token is required")
    } else {
        ("invalid_request", "expected pairing frame")
    };
    let frame = EventErrorFrame::new(
        request_id,
        ApiError {
            code: code.to_owned(),
            message: message.to_owned(),
            retryable: false,
            details: None,
        },
    );
    let _ = send_json(socket, &frame).await;
}

async fn send_error(socket: &mut WebSocket, request_id: &str, error: &PairingError) {
    let (code, retryable) = pairing_error_parts(error);
    let frame = EventErrorFrame::new(
        request_id.to_owned(),
        ApiError {
            code: code.to_owned(),
            message: error.to_string(),
            retryable,
            details: None,
        },
    );
    let _ = send_json(socket, &frame).await;
}

fn pairing_error_parts(error: &PairingError) -> (&'static str, bool) {
    match error {
        PairingError::InvalidRequest | PairingError::InvalidGrants => ("invalid_request", false),
        PairingError::CodeInvalid
        | PairingError::OwnerUnavailable
        | PairingError::AccountDisabled => ("pairing_code_invalid", false),
        PairingError::CodeUsed => ("pairing_code_used", false),
        PairingError::CodeExpired => ("pairing_code_expired", false),
        PairingError::ChallengeInvalid => ("pairing_challenge_invalid", false),
        PairingError::ChallengeExpired => ("pairing_challenge_expired", true),
        PairingError::AlreadyCompleted => ("pairing_already_completed", false),
        PairingError::Storage(_) | PairingError::Internal => ("internal_error", true),
    }
}

async fn audit_pairing_event(
    admin: &Option<AdminService>,
    action: &str,
    request_id: &str,
    device_id: Option<&str>,
    result: &str,
    error_code: Option<&str>,
) {
    let Some(admin) = admin else {
        return;
    };
    let mut entry = AuditEntry::new(action, "connector", result).request_id(request_id);
    if let Some(device_id) = device_id {
        entry = entry.device_id(device_id);
    }
    if let Some(code) = error_code {
        entry = entry.error_code(code);
    }
    admin.record_audit(entry).await;
}

async fn send_json(socket: &mut WebSocket, value: &impl Serialize) -> Result<(), ()> {
    let text = serde_json::to_string(value).map_err(|_| ())?;
    tokio::time::timeout(
        Duration::from_secs(5),
        socket.send(Message::Text(text.into())),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())
}
