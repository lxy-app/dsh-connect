use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechCatalogResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub asr: MobileSpeechAsrCatalog,
    #[serde(default, deserialize_with = "null_default")]
    pub tts: MobileSpeechTtsCatalog,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechAsrCatalog {
    #[serde(default, deserialize_with = "null_default")]
    pub state: String,
    #[serde(rename = "maxPcmBytes", default, deserialize_with = "null_default")]
    pub max_pcm_bytes: i64,
    #[serde(
        rename = "maxDurationSeconds",
        default,
        deserialize_with = "null_default"
    )]
    pub max_duration_seconds: f64,
    #[serde(
        rename = "providerId",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub provider_id: String,
    #[serde(
        rename = "providerName",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub provider_name: String,
    #[serde(
        rename = "providerLocation",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub provider_location: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub language: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechTtsCatalog {
    #[serde(default, deserialize_with = "null_default")]
    pub state: String,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub voices: Vec<String>,
    #[serde(
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "String::is_empty"
    )]
    pub voice: String,
    #[serde(
        rename = "sampleRate",
        default,
        deserialize_with = "null_default",
        skip_serializing_if = "is_zero"
    )]
    pub sample_rate: i64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechAsrStartRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechAsrStartResponse {
    #[serde(rename = "uploadId", default, deserialize_with = "null_default")]
    pub upload_id: String,
    #[serde(rename = "maxChunkBytes", default, deserialize_with = "null_default")]
    pub max_chunk_bytes: i64,
    #[serde(rename = "maxPcmBytes", default, deserialize_with = "null_default")]
    pub max_pcm_bytes: i64,
    #[serde(
        rename = "maxDurationSeconds",
        default,
        deserialize_with = "null_default"
    )]
    pub max_duration_seconds: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechAsrChunkRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "uploadId")]
    pub upload_id: String,
    pub seq: i64,
    #[serde(rename = "audioBase64")]
    pub audio_base64: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechAsrChunkResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub accepted: bool,
    #[serde(rename = "nextSeq", default, deserialize_with = "null_default")]
    pub next_seq: i64,
    #[serde(rename = "bufferedBytes", default, deserialize_with = "null_default")]
    pub buffered_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechAsrFinishRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "uploadId")]
    pub upload_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechAsrTranscript {
    #[serde(rename = "uploadId", default, deserialize_with = "null_default")]
    pub upload_id: String,
    #[serde(default, deserialize_with = "null_default")]
    pub text: String,
    #[serde(rename = "audioSeconds", default, deserialize_with = "null_default")]
    pub audio_seconds: f64,
    #[serde(
        rename = "inferenceSeconds",
        default,
        deserialize_with = "null_default"
    )]
    pub inference_seconds: f64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechAsrCancelRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "uploadId")]
    pub upload_id: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechAsrCancelResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub cancelled: bool,
    #[serde(default, deserialize_with = "null_default")]
    pub absent: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechTtsStartRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechTtsStartResponse {
    #[serde(rename = "playbackId", default, deserialize_with = "null_default")]
    pub playback_id: String,
    #[serde(rename = "sampleRate", default, deserialize_with = "null_default")]
    pub sample_rate: i64,
    #[serde(rename = "segmentCount", default, deserialize_with = "null_default")]
    pub segment_count: i64,
    #[serde(rename = "dispatchBelowMs", default, deserialize_with = "null_default")]
    pub dispatch_below_ms: i64,
    #[serde(default, deserialize_with = "null_default")]
    pub voice: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechTtsNextRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "playbackId")]
    pub playback_id: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "maxFrames", default, skip_serializing_if = "Option::is_none")]
    pub max_frames: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechTtsNextResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub frames: Vec<String>,
    #[serde(default, deserialize_with = "null_default")]
    pub done: bool,
    #[serde(rename = "segmentIndex", default, deserialize_with = "null_default")]
    pub segment_index: i64,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileSpeechTtsStopRequest {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "playbackId")]
    pub playback_id: String,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
pub struct MobileSpeechTtsStopResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub stopped: bool,
    #[serde(default, deserialize_with = "null_default")]
    pub absent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechCatalogParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechAsrStartParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechAsrChunkParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(rename = "uploadId")]
    pub upload_id: String,
    pub seq: i64,
    #[serde(rename = "audioBase64")]
    pub audio_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechAsrFinishParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(rename = "uploadId")]
    pub upload_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechAsrCancelParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(rename = "uploadId")]
    pub upload_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechTtsStartParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "messageId")]
    pub message_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechTtsNextParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(rename = "playbackId")]
    pub playback_id: String,
    #[serde(rename = "maxFrames", default, skip_serializing_if = "Option::is_none")]
    pub max_frames: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SpeechTtsStopParams {
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "ownerId")]
    pub owner_id: String,
    #[serde(rename = "playbackId")]
    pub playback_id: String,
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn is_zero(value: &i64) -> bool {
    *value == 0
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        MobileSpeechAsrCancelRequest, MobileSpeechAsrChunkRequest, MobileSpeechAsrChunkResponse,
        MobileSpeechAsrFinishRequest, MobileSpeechAsrStartRequest, MobileSpeechAsrStartResponse,
        MobileSpeechCatalogResponse, MobileSpeechTtsNextRequest, MobileSpeechTtsNextResponse,
        MobileSpeechTtsStartRequest, MobileSpeechTtsStopRequest, SpeechAsrCancelParams,
        SpeechAsrChunkParams, SpeechAsrFinishParams, SpeechAsrStartParams, SpeechCatalogParams,
        SpeechTtsNextParams, SpeechTtsStartParams, SpeechTtsStopParams,
    };

    #[test]
    fn rest_requests_reject_unknown_and_owner_fields() {
        let base = json!({
            "deviceId": "dev-1",
            "workspaceId": "ws-1",
            "requestId": "req-1"
        });

        let mut with_owner = base.clone();
        with_owner["ownerId"] = json!("forged-owner");
        assert!(serde_json::from_value::<MobileSpeechAsrStartRequest>(with_owner).is_err());

        let missing_request_id = json!({"deviceId": "dev-1", "workspaceId": "ws-1"});
        assert!(serde_json::from_value::<MobileSpeechAsrStartRequest>(missing_request_id).is_err());

        assert!(
            serde_json::from_value::<MobileSpeechAsrStartRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "requestId": "req-1", "extra": 1})
            )
            .is_err()
        );

        assert!(
            serde_json::from_value::<MobileSpeechAsrChunkRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "uploadId": "u-1", "seq": 0, "audioBase64": "AQA=", "requestId": "r"})
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileSpeechAsrFinishRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "uploadId": "u-1", "requestId": "r", "language": "en"})
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileSpeechAsrCancelRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "uploadId": "u-1", "requestId": "r"})
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileSpeechTtsStartRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "sessionId": "s-1", "messageId": "m-1", "requestId": "r", "voice": "x"})
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileSpeechTtsNextRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "playbackId": "p-1", "requestId": "r", "unexpected": true})
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<MobileSpeechTtsStopRequest>(
                json!({"deviceId": "dev-1", "workspaceId": "ws-1", "playbackId": "p-1", "ownerId": "x"})
            )
            .is_err()
        );
    }

    #[test]
    fn optional_request_fields_follow_omitempty_contract() {
        let start: MobileSpeechAsrStartRequest = serde_json::from_value(json!({
            "deviceId": "dev-1",
            "workspaceId": "ws-1",
            "requestId": "req-1"
        }))
        .expect("optional language omitted");
        assert_eq!(start.language, None);
        assert_eq!(
            serde_json::to_value(&start).expect("serialize"),
            json!({"deviceId": "dev-1", "workspaceId": "ws-1", "requestId": "req-1"})
        );

        let next: MobileSpeechTtsNextRequest = serde_json::from_value(json!({
            "deviceId": "dev-1",
            "workspaceId": "ws-1",
            "playbackId": "p-1",
            "requestId": "req-2",
            "maxFrames": 2
        }))
        .expect("maxFrames present");
        assert_eq!(next.max_frames, Some(2));
        assert_eq!(
            serde_json::to_value(&next).expect("serialize")["maxFrames"],
            2
        );

        let next_default: MobileSpeechTtsNextRequest = serde_json::from_value(json!({
            "deviceId": "dev-1",
            "workspaceId": "ws-1",
            "playbackId": "p-1",
            "requestId": "req-3"
        }))
        .expect("maxFrames omitted");
        assert_eq!(next_default.max_frames, None);
        assert!(
            serde_json::to_value(&next_default)
                .expect("serialize")
                .get("maxFrames")
                .is_none()
        );
    }

    #[test]
    fn command_params_carry_owner_and_skip_absent_optionals() {
        let catalog = SpeechCatalogParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&catalog).expect("serialize"),
            json!({"workspaceId": "ws-1", "ownerId": "owner-1"})
        );

        let start = SpeechAsrStartParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            language: None,
        };
        assert_eq!(
            serde_json::to_value(&start).expect("serialize"),
            json!({"workspaceId": "ws-1", "ownerId": "owner-1"})
        );

        let chunk = SpeechAsrChunkParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            upload_id: "asr_1".to_owned(),
            seq: 0,
            audio_base64: "AQA=".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&chunk).expect("serialize"),
            json!({
                "workspaceId": "ws-1",
                "ownerId": "owner-1",
                "uploadId": "asr_1",
                "seq": 0,
                "audioBase64": "AQA="
            })
        );

        let finish = SpeechAsrFinishParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            upload_id: "asr_1".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&finish).expect("serialize"),
            json!({"workspaceId": "ws-1", "ownerId": "owner-1", "uploadId": "asr_1"})
        );

        let cancel = SpeechAsrCancelParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            upload_id: "asr_1".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&cancel).expect("serialize"),
            json!({"workspaceId": "ws-1", "ownerId": "owner-1", "uploadId": "asr_1"})
        );

        let tts_start = SpeechTtsStartParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            session_id: "sess-1".to_owned(),
            message_id: "msg-1".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&tts_start).expect("serialize"),
            json!({
                "workspaceId": "ws-1",
                "ownerId": "owner-1",
                "sessionId": "sess-1",
                "messageId": "msg-1"
            })
        );

        let next = SpeechTtsNextParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            playback_id: "tts_1".to_owned(),
            max_frames: None,
        };
        assert_eq!(
            serde_json::to_value(&next).expect("serialize"),
            json!({"workspaceId": "ws-1", "ownerId": "owner-1", "playbackId": "tts_1"})
        );
        let next_two = SpeechTtsNextParams {
            max_frames: Some(2),
            ..next
        };
        assert_eq!(
            serde_json::to_value(&next_two).expect("serialize"),
            json!({
                "workspaceId": "ws-1",
                "ownerId": "owner-1",
                "playbackId": "tts_1",
                "maxFrames": 2
            })
        );

        let stop = SpeechTtsStopParams {
            workspace_id: "ws-1".to_owned(),
            owner_id: "owner-1".to_owned(),
            playback_id: "tts_1".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&stop).expect("serialize"),
            json!({"workspaceId": "ws-1", "ownerId": "owner-1", "playbackId": "tts_1"})
        );

        assert!(
            serde_json::from_value::<SpeechCatalogParams>(
                json!({"workspaceId": "ws-1", "ownerId": "owner-1", "deviceId": "dev-1"})
            )
            .is_err()
        );
    }

    #[test]
    fn catalog_response_applies_go_defaults_and_omitempty() {
        let minimal = json!({
            "asr": {"state": "unavailable", "maxPcmBytes": 0, "maxDurationSeconds": 0.0},
            "tts": {"state": "unavailable"}
        });
        let catalog: MobileSpeechCatalogResponse =
            serde_json::from_value(minimal.clone()).expect("minimal catalog");
        assert_eq!(catalog.asr.provider_id, "");
        assert_eq!(catalog.tts.sample_rate, 0);
        assert!(catalog.tts.voices.is_empty());
        assert_eq!(serde_json::to_value(&catalog).expect("serialize"), minimal);

        // Omitted or null fields deserialize to type defaults, leaving semantic
        // validation to the caller.
        let defaulted: MobileSpeechCatalogResponse = serde_json::from_value(json!({
            "asr": {"state": null},
            "tts": {"state": "ready", "voices": null, "voice": "stella", "sampleRate": 24000}
        }))
        .expect("default-tolerant deserialization");
        assert_eq!(defaulted.asr.state, "");
        assert_eq!(defaulted.asr.max_pcm_bytes, 0);
        assert_eq!(defaulted.tts.voices, Vec::<String>::new());
        assert_eq!(defaulted.tts.voice, "stella");
        assert_eq!(defaulted.tts.sample_rate, 24000);
        assert_eq!(
            serde_json::to_value(&defaulted).expect("serialize"),
            json!({
                "asr": {"state": "", "maxPcmBytes": 0, "maxDurationSeconds": 0.0},
                "tts": {"state": "ready", "voice": "stella", "sampleRate": 24000}
            })
        );
    }

    #[test]
    fn responses_roundtrip_and_always_serialize_required_fields() {
        let next: MobileSpeechTtsNextResponse =
            serde_json::from_value(json!({"done": false})).expect("defaulted next response");
        assert_eq!(next.frames, Vec::<String>::new());
        assert_eq!(
            serde_json::to_value(&next).expect("serialize"),
            json!({"frames": [], "done": false, "segmentIndex": 0})
        );
        assert_eq!(next.clone(), next);

        let chunk: MobileSpeechAsrChunkResponse =
            serde_json::from_value(json!({"accepted": true, "nextSeq": 1, "bufferedBytes": 2}))
                .expect("chunk response");
        assert!(chunk.accepted);
        assert_eq!(
            serde_json::to_value(&chunk).expect("serialize"),
            json!({"accepted": true, "nextSeq": 1, "bufferedBytes": 2})
        );

        let start: MobileSpeechAsrStartResponse = serde_json::from_value(json!({
            "uploadId": "asr_1",
            "maxChunkBytes": 16384,
            "maxPcmBytes": 4194260,
            "maxDurationSeconds": 120.5
        }))
        .expect("start response");
        assert_eq!(start.max_duration_seconds, 120.5);
        assert_eq!(start.clone(), start);
    }
}
