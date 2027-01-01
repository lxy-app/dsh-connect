//! JSON Lines control protocol DTOs, validation and bounded line framing.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::argv::{AuthMethod, ConnectionSpec, MasterAuth, MasterAuthMode};
use crate::error::{SupervisorError, CODE_PROTOCOL_ERROR};
use crate::validate::{
    validate_abs_path, validate_askpass_capability, validate_attempt_id, validate_channel_handle,
    validate_channel_id, validate_opaque_id, validate_port, validate_remote_host,
};

pub const MAX_CONTROL_LINE_BYTES: usize = 64 * 1024;
pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RequestId {
    Str(String),
    Num(u64),
}

impl RequestId {
    pub fn to_value(&self) -> Value {
        match self {
            RequestId::Str(s) => Value::String(s.clone()),
            RequestId::Num(n) => Value::Number((*n).into()),
        }
    }
}

fn valid_request_id(id: &RequestId) -> bool {
    match id {
        RequestId::Str(s) => !s.is_empty() && s.len() <= 128 && !s.contains('\0'),
        RequestId::Num(_) => true,
    }
}

fn extract_id(v: Option<&Value>) -> Option<RequestId> {
    let v = v?;
    let id: RequestId = serde_json::from_value(v.clone()).ok()?;
    if valid_request_id(&id) {
        Some(id)
    } else {
        None
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartMasterParams {
    pub id: RequestId,
    #[serde(rename = "attemptId")]
    pub attempt_id: String,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(default, rename = "connectionId")]
    pub connection_id: Option<String>,
    pub target: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u64>,
    #[serde(default, rename = "privateKeyPath")]
    pub private_key_path: Option<String>,
    #[serde(default, rename = "configPath")]
    pub config_path: Option<String>,
    #[serde(default, rename = "homePath")]
    pub home_path: Option<String>,
    #[serde(default, rename = "authMethod")]
    pub auth_method: Option<String>,
    #[serde(default, rename = "authMode")]
    pub auth_mode: Option<String>,
    #[serde(default, rename = "askpassPath")]
    pub askpass_path: Option<String>,
    #[serde(default, rename = "askpassCapability")]
    pub askpass_capability: Option<String>,
    #[serde(default, rename = "systemKnownHostsPath")]
    pub system_known_hosts_path: Option<String>,
    #[serde(default, rename = "appKnownHostsPath")]
    pub app_known_hosts_path: Option<String>,
    #[serde(default, rename = "globalKnownHostsPath")]
    pub global_known_hosts_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ValidatedMaster {
    pub id: RequestId,
    pub attempt_id: String,
    pub generation: Option<u64>,
    pub connection_id: Option<String>,
    pub spec: ConnectionSpec,
    pub auth: MasterAuth,
}

impl StartMasterParams {
    pub fn validate(&self, home: Option<&str>) -> Result<ValidatedMaster, SupervisorError> {
        validate_attempt_id(&self.attempt_id)?;
        if let Some(cid) = &self.connection_id {
            validate_opaque_id(cid, "connectionId")?;
        }
        if let Some(key) = &self.private_key_path {
            validate_abs_path(key)?;
        }
        if let Some(config) = &self.config_path {
            validate_abs_path(config)?;
        }
        if let Some(home) = &self.home_path {
            validate_abs_path(home)?;
            if home == "/" {
                return Err(SupervisorError::profile(
                    "homePath must not be filesystem root",
                ));
            }
        }
        if let Some(askpass) = &self.askpass_path {
            validate_abs_path(askpass)?;
        }
        if let Some(cap) = &self.askpass_capability {
            validate_askpass_capability(cap)?;
        }

        let method = match self.auth_method.as_deref() {
            Some("agent") => AuthMethod::Agent,
            Some("private_key") => AuthMethod::PrivateKey,
            Some("password") => AuthMethod::Password,
            Some(_) => return Err(SupervisorError::profile("unknown authMethod")),
            None => {
                if self.private_key_path.is_some() {
                    AuthMethod::PrivateKey
                } else if self.askpass_path.is_some()
                    && self.auth_mode.as_deref() == Some("interactive")
                {
                    AuthMethod::Password
                } else {
                    AuthMethod::Agent
                }
            }
        };

        match method {
            AuthMethod::Agent => {
                if self.private_key_path.is_some() || self.askpass_path.is_some() {
                    return Err(SupervisorError::profile(
                        "agent auth must not include privateKeyPath or askpassPath",
                    ));
                }
                if self.askpass_capability.is_some() {
                    return Err(SupervisorError::profile(
                        "agent auth cannot use askpassCapability",
                    ));
                }
            }
            AuthMethod::PrivateKey => {
                if self.private_key_path.is_none() {
                    return Err(SupervisorError::profile(
                        "private_key auth requires privateKeyPath",
                    ));
                }
            }
            AuthMethod::Password => {
                if self.private_key_path.is_some() || self.askpass_path.is_none() {
                    return Err(SupervisorError::profile(
                        "password auth requires askpassPath and no privateKeyPath",
                    ));
                }
            }
        }

        let mode = match self.auth_mode.as_deref() {
            Some("batch") => {
                if method == AuthMethod::Password {
                    return Err(SupervisorError::profile(
                        "password auth cannot use batch authMode",
                    ));
                }
                MasterAuthMode::Batch
            }
            Some("interactive") => {
                if method == AuthMethod::Agent || self.askpass_path.is_none() {
                    return Err(SupervisorError::profile(
                        "interactive authMode requires non-agent auth and askpassPath",
                    ));
                }
                MasterAuthMode::Interactive
            }
            Some(_) => return Err(SupervisorError::profile("unknown authMode")),
            None => match method {
                AuthMethod::Agent => MasterAuthMode::Batch,
                AuthMethod::Password => MasterAuthMode::Interactive,
                AuthMethod::PrivateKey => {
                    if self.askpass_path.is_some() {
                        MasterAuthMode::Interactive
                    } else {
                        MasterAuthMode::Batch
                    }
                }
            },
        };

        if mode == MasterAuthMode::Interactive && self.askpass_path.is_none() {
            return Err(SupervisorError::profile(
                "interactive master requires askpassPath",
            ));
        }
        if self.askpass_capability.is_some() && mode != MasterAuthMode::Interactive {
            return Err(SupervisorError::profile(
                "askpassCapability requires interactive master",
            ));
        }

        let system_kh = match &self.system_known_hosts_path {
            Some(p) => p.clone(),
            None => {
                let home = home.ok_or_else(|| {
                    SupervisorError::profile("HOME unavailable; systemKnownHostsPath required")
                })?;
                if home.is_empty() || !home.starts_with('/') {
                    return Err(SupervisorError::profile(
                        "HOME invalid for known_hosts default",
                    ));
                }
                format!("{}/.ssh/known_hosts", home.trim_end_matches('/'))
            }
        };
        let global_kh = self
            .global_known_hosts_path
            .as_deref()
            .unwrap_or("/etc/ssh/ssh_known_hosts");
        let port = validate_port(self.port.unwrap_or(22))?;
        let spec = ConnectionSpec::validated(
            &self.target,
            self.user.as_deref(),
            u64::from(port),
            self.private_key_path.as_deref(),
            self.config_path.as_deref(),
            self.home_path.as_deref(),
            &system_kh,
            self.app_known_hosts_path.as_deref(),
            global_kh,
            method == AuthMethod::PrivateKey,
        )?;

        Ok(ValidatedMaster {
            id: self.id.clone(),
            attempt_id: self.attempt_id.clone(),
            generation: self.generation,
            connection_id: self.connection_id.clone(),
            spec,
            auth: MasterAuth {
                method,
                mode,
                askpass_path: self.askpass_path.clone(),
                askpass_capability: self.askpass_capability.clone(),
            },
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartChannelParams {
    pub id: RequestId,
    #[serde(rename = "attemptId")]
    pub attempt_id: String,
    #[serde(rename = "channelId")]
    pub channel_id: String,
    #[serde(rename = "channelHandle")]
    pub channel_handle: u32,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(rename = "remoteHost")]
    pub remote_host: String,
    #[serde(rename = "remotePort")]
    pub remote_port: u64,
}

impl StartChannelParams {
    pub fn validate(&self) -> Result<(), SupervisorError> {
        validate_attempt_id(&self.attempt_id)?;
        validate_channel_id(&self.channel_id)?;
        validate_channel_handle(self.channel_handle)?;
        validate_remote_host(&self.remote_host)?;
        validate_port(self.remote_port)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StopParams {
    pub id: RequestId,
    #[serde(default, rename = "attemptId")]
    pub attempt_id: Option<String>,
    #[serde(default, rename = "channelId")]
    pub channel_id: Option<String>,
    #[serde(default, rename = "channelHandle")]
    pub channel_handle: Option<u32>,
    #[serde(default)]
    pub generation: Option<u64>,
}

impl StopParams {
    pub fn validate(&self) -> Result<(), SupervisorError> {
        if self.attempt_id.is_none() && self.channel_id.is_none() && self.channel_handle.is_none() {
            return Err(SupervisorError::profile(
                "stop requires attemptId, channelId or channelHandle",
            ));
        }
        if let Some(a) = &self.attempt_id {
            validate_attempt_id(a)?;
        }
        if let Some(c) = &self.channel_id {
            validate_channel_id(c)?;
        }
        if let Some(h) = self.channel_handle {
            validate_channel_handle(h)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckParams {
    pub id: RequestId,
    #[serde(default, rename = "attemptId")]
    pub attempt_id: Option<String>,
    #[serde(default, rename = "channelId")]
    pub channel_id: Option<String>,
    #[serde(default, rename = "channelHandle")]
    pub channel_handle: Option<u32>,
    #[serde(default)]
    pub generation: Option<u64>,
    #[serde(default, rename = "runOwnershipCheck")]
    pub run_ownership_check: Option<bool>,
}

impl CheckParams {
    pub fn validate(&self) -> Result<(), SupervisorError> {
        if let Some(a) = &self.attempt_id {
            validate_attempt_id(a)?;
        }
        if let Some(c) = &self.channel_id {
            validate_channel_id(c)?;
        }
        if let Some(h) = self.channel_handle {
            validate_channel_handle(h)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShutdownParams {
    pub id: RequestId,
}

#[derive(Debug, Clone)]
pub enum ControlRequest {
    StartMaster(Box<ValidatedMaster>),
    StartChannel(StartChannelParams),
    Stop(StopParams),
    Check(CheckParams),
    Shutdown(ShutdownParams),
}

impl ControlRequest {
    pub fn id(&self) -> &RequestId {
        match self {
            ControlRequest::StartMaster(p) => &p.id,
            ControlRequest::StartChannel(p) => &p.id,
            ControlRequest::Stop(p) => &p.id,
            ControlRequest::Check(p) => &p.id,
            ControlRequest::Shutdown(p) => &p.id,
        }
    }
}

#[derive(Debug)]
pub struct RequestFailure {
    pub id: Option<RequestId>,
    pub error: SupervisorError,
}

fn bad_fields(id: &RequestId, cmd: &str) -> RequestFailure {
    let _ = cmd;
    RequestFailure {
        id: Some(id.clone()),
        error: SupervisorError::protocol("unknown, missing, or mistyped request field"),
    }
}

pub fn parse_request_line(
    line: &[u8],
    home: Option<&str>,
) -> Result<ControlRequest, RequestFailure> {
    let value: Value = serde_json::from_slice(line).map_err(|_| RequestFailure {
        id: None,
        error: SupervisorError::protocol("invalid JSON line"),
    })?;
    let mut map: Map<String, Value> = match value {
        Value::Object(m) => m,
        _ => {
            return Err(RequestFailure {
                id: None,
                error: SupervisorError::protocol("request must be a JSON object"),
            })
        }
    };
    let id = match extract_id(map.get("id")) {
        Some(id) => id,
        None => {
            return Err(RequestFailure {
                id: None,
                error: SupervisorError::protocol("id must be non-empty string (<=128B) or u64"),
            })
        }
    };
    let cmd = match map
        .remove("cmd")
        .and_then(|v| v.as_str().map(str::to_owned))
    {
        Some(c) => c,
        None => {
            return Err(RequestFailure {
                id: Some(id),
                error: SupervisorError::protocol("cmd must be a string"),
            })
        }
    };
    let rest = Value::Object(map);
    match cmd.as_str() {
        "start_master" => {
            let p: StartMasterParams =
                serde_json::from_value(rest).map_err(|_| bad_fields(&id, &cmd))?;
            if !valid_request_id(&p.id) {
                return Err(RequestFailure {
                    id: None,
                    error: SupervisorError::protocol("invalid id"),
                });
            }
            match p.validate(home) {
                Ok(v) => Ok(ControlRequest::StartMaster(Box::new(v))),
                Err(e) => Err(RequestFailure {
                    id: Some(id),
                    error: e,
                }),
            }
        }
        "start_channel" => {
            let p: StartChannelParams =
                serde_json::from_value(rest).map_err(|_| bad_fields(&id, &cmd))?;
            p.validate().map_err(|e| RequestFailure {
                id: Some(id.clone()),
                error: e,
            })?;
            Ok(ControlRequest::StartChannel(p))
        }
        "stop" => {
            let p: StopParams = serde_json::from_value(rest).map_err(|_| bad_fields(&id, &cmd))?;
            p.validate().map_err(|e| RequestFailure {
                id: Some(id.clone()),
                error: e,
            })?;
            Ok(ControlRequest::Stop(p))
        }
        "check" => {
            let p: CheckParams = serde_json::from_value(rest).map_err(|_| bad_fields(&id, &cmd))?;
            p.validate().map_err(|e| RequestFailure {
                id: Some(id.clone()),
                error: e,
            })?;
            Ok(ControlRequest::Check(p))
        }
        "shutdown" => {
            let p: ShutdownParams =
                serde_json::from_value(rest).map_err(|_| bad_fields(&id, &cmd))?;
            Ok(ControlRequest::Shutdown(p))
        }
        _ => Err(RequestFailure {
            id: Some(id),
            error: SupervisorError::protocol("unknown cmd"),
        }),
    }
}

pub fn success_response(id: &RequestId, result: Value) -> Value {
    serde_json::json!({
        "type": "response",
        "id": id.to_value(),
        "ok": true,
        "result": result,
    })
}

pub fn error_response(id: Option<&RequestId>, error: &SupervisorError) -> Value {
    serde_json::json!({
        "type": "response",
        "id": id.map(RequestId::to_value).unwrap_or(Value::Null),
        "ok": false,
        "error": error.to_json(),
    })
}

pub fn serialize_line(value: &Value) -> Vec<u8> {
    let mut out = serde_json::to_vec(value).unwrap_or_else(|_| {
        b"{\"type\":\"response\",\"id\":null,\"ok\":false,\"error\":{\"code\":\"protocol_error\",\"message\":\"serialization failure\"}}"
            .to_vec()
    });
    out.push(b'\n');
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FramedLine {
    Line(Vec<u8>),
    Overlong,
}

/// Bounded incremental newline splitter. Never retains more than
/// `MAX_CONTROL_LINE_BYTES` of an unterminated line; after an oversized line it
/// discards until the next `\n` and resyncs cleanly.
#[derive(Debug, Default)]
pub struct LineFramer {
    buf: Vec<u8>,
    discarding: bool,
}

impl LineFramer {
    pub fn new() -> Self {
        Self {
            buf: Vec::with_capacity(4096),
            discarding: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<FramedLine> {
        let mut out = Vec::new();
        let mut offset = 0;
        while offset < chunk.len() {
            let slice = &chunk[offset..];
            match slice.iter().position(|b| *b == b'\n') {
                Some(nl_idx) => {
                    let part = &slice[..nl_idx];
                    offset += nl_idx + 1;
                    if self.discarding {
                        self.discarding = false;
                        self.buf.clear();
                        continue;
                    }
                    if self.buf.len() + part.len() > MAX_CONTROL_LINE_BYTES {
                        self.buf.clear();
                        out.push(FramedLine::Overlong);
                        continue;
                    }
                    self.buf.extend_from_slice(part);
                    let mut line = std::mem::take(&mut self.buf);
                    self.buf = Vec::with_capacity(4096);
                    if line.last() == Some(&b'\r') {
                        line.pop();
                    }
                    out.push(FramedLine::Line(line));
                }
                None => {
                    if !self.discarding {
                        if self.buf.len() + slice.len() > MAX_CONTROL_LINE_BYTES {
                            self.buf.clear();
                            self.discarding = true;
                            out.push(FramedLine::Overlong);
                        } else {
                            self.buf.extend_from_slice(slice);
                        }
                    }
                    break;
                }
            }
        }
        out
    }
}

pub fn protocol_error_for_overlong() -> SupervisorError {
    SupervisorError::new(CODE_PROTOCOL_ERROR, "control line exceeds 65536-byte limit")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(v: Value) -> Result<ControlRequest, RequestFailure> {
        let bytes = serde_json::to_vec(&v).unwrap();
        parse_request_line(&bytes, Some("/Users/test"))
    }

    #[test]
    fn rejects_unknown_fields_unknown_cmd_and_bad_json() {
        let mut m = json!({
            "id": "r1", "cmd": "start_master", "attemptId": "a1", "target": "dev.example.com",
            "extra": true
        });
        assert_eq!(
            parse(m.clone()).unwrap_err().error.code,
            CODE_PROTOCOL_ERROR
        );

        m = json!({"id":"r2","cmd":"exec_shell","command":"rm -rf /"});
        let err = parse(m).unwrap_err();
        assert_eq!(err.error.code, CODE_PROTOCOL_ERROR);
        assert_eq!(err.id, Some(RequestId::Str("r2".into())));

        let err = parse_request_line(b"{not json", Some("/Users/test")).unwrap_err();
        assert_eq!(err.error.code, CODE_PROTOCOL_ERROR);
        assert_eq!(err.id, None);

        // Rejects trailing JSON garbage on the same line.
        let err = parse_request_line(
            b"{\"id\":1,\"cmd\":\"check\"}{\"id\":2}",
            Some("/Users/test"),
        )
        .unwrap_err();
        assert_eq!(err.error.code, CODE_PROTOCOL_ERROR);
    }

    #[test]
    fn validates_master_params_and_askpass_rules() {
        let ok = parse(json!({
            "id": "m1", "cmd": "start_master", "attemptId": "a1", "target": "example.invalid",
            "user": "dev", "port": 2222, "authMethod": "agent"
        }))
        .unwrap();
        match ok {
            ControlRequest::StartMaster(m) => {
                assert_eq!(m.spec.port, 2222);
                assert_eq!(m.auth.mode, MasterAuthMode::Batch);
                assert_eq!(m.spec.system_known_hosts, "/Users/test/.ssh/known_hosts");
            }
            _ => panic!("expected StartMaster"),
        }

        // Password without askpass must fail closed.
        let err = parse(json!({
            "id": "m2", "cmd": "start_master", "attemptId": "a2", "target": "example.invalid",
            "authMethod": "password"
        }))
        .unwrap_err();
        assert_eq!(err.error.code, "profile_invalid");

        // Agent with private key must fail closed.
        assert!(parse(json!({
            "id": "m3", "cmd": "start_master", "attemptId": "a3", "target": "example.invalid",
            "authMethod": "agent", "privateKeyPath": "/tmp/key"
        }))
        .is_err());

        // Interactive requires askpassPath; Askpass never allowed on batch.
        assert!(parse(json!({
            "id": "m4", "cmd": "start_master", "attemptId": "a4", "target": "example.invalid",
            "authMode": "interactive"
        }))
        .is_err());
        assert!(parse(json!({
            "id": "m5", "cmd": "start_master", "attemptId": "a5", "target": "example.invalid",
            "authMode": "batch", "askpassPath": "/app/askpass"
        }))
        .is_err());

        // Option injection target is rejected before supervisor sees it.
        let inj = parse(json!({
            "id": "m6", "cmd": "start_master", "attemptId": "a6",
            "target": "-oProxyCommand=touch /tmp/pwn"
        }))
        .unwrap_err();
        assert_eq!(inj.error.code, "profile_invalid");
        assert_eq!(inj.id, Some(RequestId::Str("m6".into())));
    }

    #[test]
    fn validates_and_propagates_config_path_to_spec_and_all_ssh_invocations() {
        let config_path = "/Users/test/Library/Application Support/SSH/custom config";
        let ok = parse(json!({
            "id": "mc1", "cmd": "start_master", "attemptId": "ac1", "target": "custom-alias",
            "user": "dev", "port": 2222, "authMethod": "agent", "configPath": config_path
        }))
        .unwrap();
        match ok {
            ControlRequest::StartMaster(m) => {
                assert_eq!(m.spec.config_path.as_deref(), Some(config_path));
                let master =
                    crate::argv::build_master_args(&m.spec, "/tmp/dshc-test/m.sock", m.auth.mode)
                        .unwrap();
                let channel = crate::argv::build_channel_args(
                    &m.spec,
                    "/tmp/dshc-test/m.sock",
                    "127.0.0.1",
                    3080,
                )
                .unwrap();
                let check =
                    crate::argv::build_master_check_args(&m.spec, "/tmp/dshc-test/m.sock").unwrap();
                for args in [master, channel, check] {
                    assert!(args.windows(2).any(|w| w == ["-F", config_path]));
                    assert_eq!(args.last().map(String::as_str), Some("custom-alias"));
                }
            }
            _ => panic!("expected StartMaster"),
        }

        // Omitted configPath leaves spec without -F.
        let default_master = parse(json!({
            "id": "mc2", "cmd": "start_master", "attemptId": "ac2", "target": "example.invalid"
        }))
        .unwrap();
        match default_master {
            ControlRequest::StartMaster(m) => {
                assert!(m.spec.config_path.is_none());
                assert!(!crate::argv::build_master_args(
                    &m.spec,
                    "/tmp/dshc-test/m.sock",
                    m.auth.mode
                )
                .unwrap()
                .contains(&"-F".to_owned()));
            }
            _ => panic!("expected StartMaster"),
        }

        // Non-absolute, empty, leading-dash, control-char and overlong paths fail closed.
        for bad in [
            "relative.conf",
            "../config",
            "",
            "-F",
            "/tmp/bad\nconf",
            "/tmp/bad\0conf",
        ] {
            let err = parse(json!({
                "id": "mcbad", "cmd": "start_master", "attemptId": "acb", "target": "example.invalid",
                "configPath": bad
            }))
            .unwrap_err();
            assert_eq!(err.error.code, "profile_invalid", "bad configPath {bad:?}");
        }
        let overlong = format!("/{}", "a".repeat(1024));
        assert!(parse(json!({
            "id": "mclong", "cmd": "start_master", "attemptId": "acl", "target": "example.invalid",
            "configPath": overlong
        }))
        .is_err());

        // Non-string configPath fails JSON/schema parsing (deny_unknown_fields/type strictness).
        assert!(parse(json!({
            "id": "mctype", "cmd": "start_master", "attemptId": "act", "target": "example.invalid",
            "configPath": 123
        }))
        .is_err());
    }

    #[test]
    fn validates_home_path_and_keeps_real_home_for_system_known_hosts_default() {
        for bad_home in ["", "relative", "/", "-home", "/tmp/a\nb"] {
            assert!(parse(json!({
                "id": "mh", "cmd": "start_master", "attemptId": "ah", "target": "example.invalid",
                "homePath": bad_home
            }))
            .is_err());
        }
        assert!(parse(json!({
            "id": "mht", "cmd": "start_master", "attemptId": "aht", "target": "example.invalid",
            "homePath": 42
        }))
        .is_err());
        let ok_home = parse(json!({
            "id": "mhok", "cmd": "start_master", "attemptId": "ahok", "target": "example.invalid",
            "homePath": "/tmp/dshc-pj-home-unit/home"
        }))
        .unwrap();
        match ok_home {
            ControlRequest::StartMaster(m) => {
                assert_eq!(
                    m.spec.home_path.as_deref(),
                    Some("/tmp/dshc-pj-home-unit/home")
                );
            }
            _ => panic!("expected StartMaster"),
        }
        // Default home (user real HOME) is used for system known_hosts default, NOT spec.home_path override.
        let ok_no_kh = parse(json!({
            "id": "mhk", "cmd": "start_master", "attemptId": "ahk", "target": "example.invalid",
            "homePath": "/tmp/dshc-pj-home-unit/home2"
        }))
        .unwrap();
        match ok_no_kh {
            ControlRequest::StartMaster(m) => {
                assert_eq!(m.spec.system_known_hosts, "/Users/test/.ssh/known_hosts");
            }
            _ => panic!("expected StartMaster"),
        }
    }

    #[test]
    fn validates_channel_stop_and_shutdown() {
        assert!(parse(json!({
            "id": 1, "cmd": "start_channel", "attemptId": "a", "channelId": "c1",
            "channelHandle": 0, "remoteHost": "127.0.0.1", "remotePort": 3080
        }))
        .is_err());
        assert!(parse(json!({
            "id": 1, "cmd": "start_channel", "attemptId": "a", "channelId": "c1",
            "channelHandle": 1, "remoteHost": "10.0.0.1", "remotePort": 3080
        }))
        .is_err());
        assert!(parse(json!({
            "id": 1, "cmd": "start_channel", "attemptId": "a", "channelId": "c1",
            "channelHandle": 1, "remoteHost": "::1", "remotePort": 3080
        }))
        .is_ok());

        assert!(parse(json!({"id": 1, "cmd": "stop"})).is_err());
        assert!(parse(json!({"id": 1, "cmd": "stop", "attemptId": "a"})).is_ok());
        assert!(parse(json!({"id": 1, "cmd": "shutdown", "extra": 1})).is_err());
        assert!(parse(json!({"id": 1, "cmd": "shutdown"})).is_ok());
    }

    #[test]
    fn line_framer_bounds_memory_and_resyncs_after_overlong_line() {
        let mut f = LineFramer::new();
        let mut input = Vec::new();
        input.extend_from_slice(b"{\"id\":1}\r\n");
        input.extend(std::iter::repeat_n(b'x', MAX_CONTROL_LINE_BYTES + 500));
        input.extend_from_slice(b"\n{\"id\":2}\n");
        let events = f.push(&input);
        assert_eq!(events.len(), 3);
        assert_eq!(events[0], FramedLine::Line(b"{\"id\":1}".to_vec()));
        assert_eq!(events[1], FramedLine::Overlong);
        assert_eq!(events[2], FramedLine::Line(b"{\"id\":2}".to_vec()));

        // Overlong across chunks emits Overlong exactly once.
        let mut f2 = LineFramer::new();
        let big = vec![b'a'; MAX_CONTROL_LINE_BYTES + 10];
        assert_eq!(f2.push(&big), vec![FramedLine::Overlong]);
        assert!(f2.push(&big).is_empty());
        assert_eq!(
            f2.push(b"\nnext\n"),
            vec![FramedLine::Line(b"next".to_vec())]
        );
    }
}
