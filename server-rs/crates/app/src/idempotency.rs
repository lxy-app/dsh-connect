use std::collections::BTreeMap;

use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

/// Hashes the exact Go-compatible command params used by the v1 durable idempotency record.
pub fn request_hash(method: DurableMethod, device_id: &DeviceId, params: &[u8]) -> String {
    let params = if params == b"null" { b"{}" } else { params };
    let mut digest = Sha256::new();
    digest.update(method.as_str().as_bytes());
    digest.update([0]);
    digest.update(device_id.as_str().as_bytes());
    digest.update([0]);
    digest.update(params);
    hex::encode(digest.finalize())
}

/// Keeps bootstrap request ids unchanged and isolates Mobile actors at Connector/Host boundaries.
pub fn mobile_wire_request_id(actor: Option<&UserId>, request_id: &RequestId) -> String {
    let Some(actor) = actor else {
        return request_id.as_str().to_owned();
    };
    let mut digest = Sha256::new();
    digest.update(actor.as_str().as_bytes());
    digest.update([0]);
    digest.update(request_id.as_str().as_bytes());
    let digest = digest.finalize();
    format!("mob_{}", hex::encode(&digest[..16]))
}

pub fn restore_mobile_request_id(
    result: Vec<u8>,
    actor: Option<&UserId>,
    request_id: &RequestId,
) -> Vec<u8> {
    let Some(actor) = actor else {
        return result;
    };
    let Ok(mut fields) = serde_json::from_slice::<BTreeMap<String, Box<RawValue>>>(&result) else {
        return result;
    };
    let expected = mobile_wire_request_id(Some(actor), request_id);
    let matches = fields
        .get("requestId")
        .and_then(|value| serde_json::from_str::<String>(value.get()).ok())
        .is_some_and(|current| current == expected);
    if !matches {
        return result;
    }
    let Ok(request_id) = serde_json::to_string(request_id.as_str()) else {
        return result;
    };
    let Ok(request_id) = RawValue::from_string(request_id) else {
        return result;
    };
    fields.insert("requestId".to_owned(), request_id);
    match serde_json::to_string(&fields) {
        Ok(encoded) => encoded
            .replace('&', "\\u0026")
            .replace('<', "\\u003c")
            .replace('>', "\\u003e")
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029")
            .into_bytes(),
        Err(_) => result,
    }
}

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use dsh_connect_domain::{DeviceId, DurableMethod, RequestId, UserId};
    use serde::Deserialize;

    use super::{mobile_wire_request_id, request_hash};

    const FIXTURE: &str = include_str!("../../../../protocol/fixtures/v1/server_compat.json");

    #[derive(Deserialize)]
    struct Fixture {
        version: u32,
        #[serde(rename = "requestHash")]
        request_hash: Vec<RequestHashCase>,
        #[serde(rename = "mobileWireRequestIds")]
        mobile_wire_request_ids: Vec<MobileWireCase>,
        #[serde(rename = "restoreMobileRequestId")]
        restore_mobile_request_id: Vec<RestoreCase>,
    }

    #[derive(Deserialize)]
    struct RequestHashCase {
        name: String,
        method: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "paramsJson")]
        params_json: String,
        sha256: String,
    }

    #[derive(Deserialize)]
    struct MobileWireCase {
        name: String,
        #[serde(rename = "actorUserId")]
        actor_user_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "wireRequestId")]
        wire_request_id: String,
    }

    #[derive(Deserialize)]
    struct RestoreCase {
        name: String,
        #[serde(rename = "actorUserId")]
        actor_user_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        result: String,
        restored: String,
    }

    fn fixture() -> Fixture {
        let fixture: Fixture = serde_json::from_str(FIXTURE).expect("valid compatibility fixture");
        assert_eq!(fixture.version, 1);
        fixture
    }

    #[test]
    fn request_hash_matches_go_golden() {
        for case in fixture().request_hash {
            let method = DurableMethod::from_str(&case.method).expect("durable method");
            let device_id = DeviceId::new(case.device_id).expect("device id");
            assert_eq!(
                request_hash(method, &device_id, case.params_json.as_bytes()),
                case.sha256,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn mobile_wire_request_id_matches_go_golden() {
        for case in fixture().mobile_wire_request_ids {
            let actor = if case.actor_user_id.is_empty() {
                None
            } else {
                Some(UserId::new(case.actor_user_id).expect("actor id"))
            };
            let request_id = RequestId::new(case.request_id).expect("request id");
            assert_eq!(
                mobile_wire_request_id(actor.as_ref(), &request_id),
                case.wire_request_id,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn restore_mobile_request_id_matches_go_golden() {
        for case in fixture().restore_mobile_request_id {
            let actor = if case.actor_user_id.is_empty() {
                None
            } else {
                Some(UserId::new(case.actor_user_id).expect("actor"))
            };
            let request_id = RequestId::new(case.request_id).expect("request");
            assert_eq!(
                super::restore_mobile_request_id(
                    case.result.into_bytes(),
                    actor.as_ref(),
                    &request_id
                ),
                case.restored.into_bytes(),
                "{}",
                case.name
            );
        }
    }
}
