use std::{
    collections::{HashMap, HashSet},
    error::Error,
    sync::Arc,
};

use async_trait::async_trait;
use dsh_connect_domain::UserId;
use thiserror::Error;
use time::OffsetDateTime;

use crate::{AccessPolicy, AdminDevice, CommandTransportProvider, Workspace};

const CANONICAL_SCOPES: [&str; 5] = ["read", "prompt", "approve", "cancel", "speech"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessPreview {
    pub user_id: String,
    pub policy_ids: Vec<String>,
    pub desktops: Vec<AccessPreviewDesktop>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessPreviewDesktop {
    pub device_id: String,
    pub device_name: String,
    pub online: bool,
    pub workspaces: Vec<AccessPreviewWorkspace>,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessPreviewWorkspace {
    pub id: String,
    pub name: String,
    pub scopes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpertReleaseStatus {
    Submitted,
    Published,
    Rejected,
    Withdrawn,
}

impl ExpertReleaseStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Published => "published",
            Self::Rejected => "rejected",
            Self::Withdrawn => "withdrawn",
        }
    }

    pub fn parse_filter(value: &str) -> Result<Option<Self>, AdminAccessError> {
        match value {
            "" => Ok(None),
            "submitted" => Ok(Some(Self::Submitted)),
            "published" => Ok(Some(Self::Published)),
            "rejected" => Ok(Some(Self::Rejected)),
            "withdrawn" => Ok(Some(Self::Withdrawn)),
            _ => Err(AdminAccessError::InvalidRequest(
                "invalid expert submission status",
            )),
        }
    }
}

/// Exact stored expert release and lifecycle metadata; no manifest rewriting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpertRelease {
    pub release_id: String,
    pub expert_id: String,
    pub version: String,
    pub sha256: String,
    pub status: String,
    pub revision: i64,
    pub manifest_json: String,
    pub created_at: OffsetDateTime,
    pub updated_at: OffsetDateTime,
    pub submitted_by_device_id: String,
    pub submission_request_id: String,
    pub reviewed_by: String,
    pub reviewed_at: Option<OffsetDateTime>,
    pub review_reason: String,
    pub withdrawn_by: String,
    pub withdrawn_at: Option<OffsetDateTime>,
    pub withdraw_reason: String,
}

#[async_trait]
pub trait AdminAccessStore: Send + Sync {
    async fn user_exists(&self, user_id: &UserId) -> Result<bool, AdminAccessError>;
    async fn enabled_policies(&self) -> Result<Vec<AccessPolicy>, AdminAccessError>;
    async fn devices(&self) -> Result<Vec<AdminDevice>, AdminAccessError>;
    /// `(device_id, workspace_id)` pairs explicitly hidden by this user.
    async fn hidden_workspaces(
        &self,
        user_id: &UserId,
    ) -> Result<Vec<(String, String)>, AdminAccessError>;
    async fn expert_releases(
        &self,
        status: Option<ExpertReleaseStatus>,
    ) -> Result<Vec<ExpertRelease>, AdminAccessError>;
    async fn expert_release(
        &self,
        release_id: &str,
    ) -> Result<Option<ExpertRelease>, AdminAccessError>;
}

#[derive(Clone)]
pub struct AdminAccessService {
    store: Arc<dyn AdminAccessStore>,
    transports: Arc<dyn CommandTransportProvider>,
}

impl AdminAccessService {
    pub fn new(
        store: Arc<dyn AdminAccessStore>,
        transports: Arc<dyn CommandTransportProvider>,
    ) -> Self {
        Self { store, transports }
    }

    /// Effective owner/policy access intersected with current desktop grants and
    /// visibility. Revoked/waiting desktops, hidden workspaces and workspaces or
    /// desktops left with no effective scopes are omitted; Hub decides `online`.
    pub async fn access_preview(
        &self,
        user_id: &UserId,
    ) -> Result<AccessPreview, AdminAccessError> {
        if !self.store.user_exists(user_id).await? {
            return Err(AdminAccessError::UserNotFound);
        }
        let policies = self.store.enabled_policies().await?;
        let devices = self.store.devices().await?;
        let hidden: HashSet<(String, String)> = self
            .store
            .hidden_workspaces(user_id)
            .await?
            .into_iter()
            .collect();

        let mut policy_ids = Vec::new();
        let mut allowed: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
        for policy in policies.iter().filter(|policy| {
            policy.enabled
                && policy
                    .member_ids
                    .iter()
                    .any(|member| member == user_id.as_str())
        }) {
            policy_ids.push(policy.policy_id.clone());
            for rule in &policy.rules {
                for workspace_id in &rule.workspace_ids {
                    for scope in &rule.scopes {
                        insert_allowed(&mut allowed, &rule.device_id, workspace_id, scope);
                    }
                }
            }
        }
        for device in &devices {
            if device.owner_user_id.as_deref() != Some(user_id.as_str()) || !device_active(device) {
                continue;
            }
            for workspace in &device.workspaces {
                if workspace.id.as_str().is_empty() {
                    continue;
                }
                for scope in &device.scopes {
                    insert_allowed(
                        &mut allowed,
                        device.device_id.as_str(),
                        workspace.id.as_str(),
                        scope,
                    );
                }
            }
        }
        policy_ids.sort();
        policy_ids.dedup();

        let mut desktops = Vec::new();
        for device in &devices {
            if !device_active(device) {
                continue;
            }
            let device_id = device.device_id.as_str();
            let Some(allowed_workspaces) = allowed.get(device_id) else {
                continue;
            };
            let device_scopes: Vec<&str> = device.scopes.iter().map(String::as_str).collect();
            let mut seen_workspaces = HashSet::new();
            let mut workspaces = Vec::new();
            let mut desktop_scopes = Vec::new();
            for workspace in &device.workspaces {
                let workspace_id = workspace.id.as_str();
                if workspace_id.is_empty() || !seen_workspaces.insert(workspace_id) {
                    continue;
                }
                let Some(allowed_scopes) = allowed_workspaces.get(workspace_id) else {
                    continue;
                };
                if hidden.contains(&(device_id.to_owned(), workspace_id.to_owned())) {
                    continue;
                }
                let effective = order_scopes(
                    &allowed_scopes
                        .iter()
                        .filter(|scope| device_scopes.contains(&scope.as_str()))
                        .cloned()
                        .collect::<Vec<_>>(),
                );
                if effective.is_empty() {
                    continue;
                }
                for scope in &effective {
                    if !desktop_scopes.contains(scope) {
                        desktop_scopes.push(scope.clone());
                    }
                }
                let name = workspace_summary_name(workspace);
                workspaces.push(AccessPreviewWorkspace {
                    id: workspace_id.to_owned(),
                    name,
                    scopes: effective,
                });
            }
            if workspaces.is_empty() {
                continue;
            }
            let online = self.transports.transport_for(&device.device_id).is_some();
            desktops.push(AccessPreviewDesktop {
                device_id: device_id.to_owned(),
                device_name: device.device_name.clone(),
                online,
                workspaces,
                scopes: order_scopes(&desktop_scopes),
            });
        }

        Ok(AccessPreview {
            user_id: user_id.as_str().to_owned(),
            policy_ids,
            desktops,
        })
    }

    pub async fn expert_submissions(
        &self,
        status: Option<&str>,
    ) -> Result<Vec<ExpertRelease>, AdminAccessError> {
        let status = ExpertReleaseStatus::parse_filter(status.unwrap_or(""))?;
        self.store.expert_releases(status).await
    }

    pub async fn expert_release(
        &self,
        release_id: &str,
    ) -> Result<ExpertRelease, AdminAccessError> {
        if !valid_id(release_id) {
            return Err(AdminAccessError::InvalidRequest("valid releaseId required"));
        }
        self.store
            .expert_release(release_id)
            .await?
            .ok_or(AdminAccessError::ExpertReleaseNotFound)
    }
}

fn insert_allowed(
    allowed: &mut HashMap<String, HashMap<String, Vec<String>>>,
    device_id: &str,
    workspace_id: &str,
    scope: &str,
) {
    let scopes = allowed
        .entry(device_id.to_owned())
        .or_default()
        .entry(workspace_id.to_owned())
        .or_default();
    if !scopes.iter().any(|existing| existing == scope) {
        scopes.push(scope.to_owned());
    }
}

fn device_active(device: &AdminDevice) -> bool {
    !matches!(
        device.status.as_str(),
        "revoked" | "waiting_desktop_authorization"
    )
}

fn workspace_summary_name(workspace: &Workspace) -> String {
    if workspace.name.is_empty() {
        workspace.id.as_str().to_owned()
    } else {
        workspace.name.clone()
    }
}

fn order_scopes(values: &[String]) -> Vec<String> {
    let mut result = Vec::with_capacity(values.len());
    for canonical in CANONICAL_SCOPES {
        if values.iter().any(|value| value == canonical) {
            result.push(canonical.to_owned());
        }
    }
    for value in values {
        if !result.contains(value) {
            result.push(value.clone());
        }
    }
    result
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.contains(['\0', '\r', '\n'])
}

#[derive(Debug, Error)]
pub enum AdminAccessError {
    #[error("{0}")]
    InvalidRequest(&'static str),
    #[error("user not found")]
    UserNotFound,
    #[error("expert release not found")]
    ExpertReleaseNotFound,
    #[error("admin access storage failed")]
    Storage(#[source] Box<dyn Error + Send + Sync>),
}

impl AdminAccessError {
    pub fn storage<E>(error: E) -> Self
    where
        E: Error + Send + Sync + 'static,
    {
        Self::Storage(Box::new(error))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AdminAccessError, AdminAccessService, AdminAccessStore, ExpertRelease, ExpertReleaseStatus,
        OffsetDateTime,
    };
    use crate::{
        AccessPolicy, AccessPolicyRule, AdminDevice, CommandEnvelope, CommandFailure,
        CommandTransport, CommandTransportProvider, Workspace,
    };
    use async_trait::async_trait;
    use dsh_connect_domain::{DeviceId, UserId, WorkspaceId};

    #[derive(Default)]
    struct FakeAccessStore {
        users: Vec<String>,
        policies: Vec<AccessPolicy>,
        devices: Vec<AdminDevice>,
        hidden: Vec<(String, String, String)>,
        releases: Vec<ExpertRelease>,
    }

    #[async_trait]
    impl AdminAccessStore for FakeAccessStore {
        async fn user_exists(&self, user_id: &UserId) -> Result<bool, AdminAccessError> {
            Ok(self.users.iter().any(|id| id == user_id.as_str()))
        }

        async fn enabled_policies(&self) -> Result<Vec<AccessPolicy>, AdminAccessError> {
            Ok(self.policies.clone())
        }

        async fn devices(&self) -> Result<Vec<AdminDevice>, AdminAccessError> {
            Ok(self.devices.clone())
        }

        async fn hidden_workspaces(
            &self,
            user_id: &UserId,
        ) -> Result<Vec<(String, String)>, AdminAccessError> {
            Ok(self
                .hidden
                .iter()
                .filter(|(id, _, _)| id == user_id.as_str())
                .map(|(_, device, workspace)| (device.clone(), workspace.clone()))
                .collect())
        }

        async fn expert_releases(
            &self,
            status: Option<ExpertReleaseStatus>,
        ) -> Result<Vec<ExpertRelease>, AdminAccessError> {
            Ok(self
                .releases
                .iter()
                .filter(|release| status.is_none_or(|status| release.status == status.as_str()))
                .cloned()
                .collect())
        }

        async fn expert_release(
            &self,
            release_id: &str,
        ) -> Result<Option<ExpertRelease>, AdminAccessError> {
            Ok(self
                .releases
                .iter()
                .find(|release| release.release_id == release_id)
                .cloned())
        }
    }

    struct StubTransport;

    #[async_trait]
    impl CommandTransport for StubTransport {
        async fn execute(&self, _command: CommandEnvelope) -> Result<Vec<u8>, CommandFailure> {
            Ok(Vec::new())
        }
    }

    struct FakeHub {
        online: Vec<String>,
    }

    impl CommandTransportProvider for FakeHub {
        fn transport_for(
            &self,
            device_id: &DeviceId,
        ) -> Option<std::sync::Arc<dyn CommandTransport>> {
            if self.online.iter().any(|id| id == device_id.as_str()) {
                Some(std::sync::Arc::new(StubTransport))
            } else {
                None
            }
        }
    }

    fn user_id(value: &str) -> UserId {
        UserId::new(value).expect("valid user id")
    }

    fn device_id(value: &str) -> DeviceId {
        DeviceId::new(value).expect("valid device id")
    }

    fn device(
        id: &str,
        owner: Option<&str>,
        status: &str,
        workspaces: &[(&str, &str)],
        scopes: &[&str],
    ) -> AdminDevice {
        let now = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("timestamp");
        AdminDevice {
            device_id: device_id(id),
            device_name: format!("Desktop {id}"),
            fingerprint: "f".repeat(32),
            connector_version: "0.4.0".to_owned(),
            owner_user_id: owner.map(str::to_owned),
            status: status.to_owned(),
            workspaces: workspaces
                .iter()
                .map(|(ws_id, name)| Workspace {
                    id: WorkspaceId::new(*ws_id).expect("workspace id"),
                    name: (*name).to_owned(),
                    path: format!("/private/{ws_id}"),
                    mobile_visible: None,
                })
                .collect(),
            scopes: scopes.iter().map(|scope| (*scope).to_owned()).collect(),
            created_at: now,
            updated_at: now,
            last_seen_at: None,
            has_token: true,
        }
    }

    fn policy(
        id: &str,
        enabled: bool,
        members: &[&str],
        rules: Vec<AccessPolicyRule>,
    ) -> AccessPolicy {
        let now = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("timestamp");
        AccessPolicy {
            policy_id: id.to_owned(),
            name: id.to_owned(),
            description: String::new(),
            enabled,
            member_ids: members.iter().map(|m| (*m).to_owned()).collect(),
            rules,
            revision: 1,
            created_at: now,
            updated_at: now,
        }
    }

    fn rule(device: &str, workspaces: &[&str], scopes: &[&str]) -> AccessPolicyRule {
        AccessPolicyRule {
            device_id: device.to_owned(),
            workspace_ids: workspaces.iter().map(|w| (*w).to_owned()).collect(),
            scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    fn service(store: FakeAccessStore, online: &[&str]) -> AdminAccessService {
        AdminAccessService::new(
            std::sync::Arc::new(store),
            std::sync::Arc::new(FakeHub {
                online: online.iter().map(|id| (*id).to_owned()).collect(),
            }),
        )
    }

    #[tokio::test]
    async fn preview_intersects_owner_policy_grants_and_visibility() {
        let store = FakeAccessStore {
            users: vec!["usr_1".to_owned(), "usr_owner".to_owned()],
            policies: vec![
                policy(
                    "ap_b",
                    true,
                    &["usr_1"],
                    vec![rule(
                        "dev_shared",
                        &["ws_1", "ws_2"],
                        &["cancel", "read", "approve"],
                    )],
                ),
                policy(
                    "ap_a",
                    true,
                    &["usr_1"],
                    vec![
                        rule("dev_shared", &["ws_1"], &["read", "prompt"]),
                        rule("dev_offline", &["ws_only_policy"], &["read"]),
                        rule("dev_hidden_all", &["ws_1"], &["read"]),
                    ],
                ),
                policy(
                    "ap_disabled",
                    false,
                    &["usr_1"],
                    vec![rule("dev_shared", &["ws_1"], &["speech"])],
                ),
                policy(
                    "ap_other",
                    true,
                    &["usr_other"],
                    vec![rule("dev_shared", &["ws_1"], &["speech"])],
                ),
            ],
            devices: vec![
                device(
                    "dev_shared",
                    Some("usr_owner"),
                    "offline",
                    &[("ws_1", "One"), ("ws_2", "Two"), ("ws_3", "Unassigned")],
                    &["read", "prompt", "cancel"],
                ),
                device(
                    "dev_offline",
                    None,
                    "offline",
                    &[("ws_only_policy", "Policy only")],
                    &["read"],
                ),
                device(
                    "dev_hidden_all",
                    None,
                    "online",
                    &[("ws_1", "Hidden")],
                    &["read"],
                ),
                device(
                    "dev_revoked",
                    Some("usr_1"),
                    "revoked",
                    &[("ws_1", "Revoked")],
                    &["read"],
                ),
                device(
                    "dev_waiting",
                    Some("usr_1"),
                    "waiting_desktop_authorization",
                    &[("ws_1", "Waiting")],
                    &["read"],
                ),
            ],
            hidden: vec![
                (
                    "usr_1".to_owned(),
                    "dev_shared".to_owned(),
                    "ws_3".to_owned(),
                ),
                (
                    "usr_1".to_owned(),
                    "dev_hidden_all".to_owned(),
                    "ws_1".to_owned(),
                ),
            ],
            releases: Vec::new(),
        };
        let preview = service(store, &["dev_shared"])
            .access_preview(&user_id("usr_1"))
            .await
            .expect("preview");

        assert_eq!(
            preview.policy_ids,
            vec!["ap_a".to_owned(), "ap_b".to_owned()]
        );
        assert_eq!(preview.desktops.len(), 2);

        let shared = &preview.desktops[0];
        assert_eq!(shared.device_id, "dev_shared");
        assert!(shared.online, "online must come from Hub, not DB status");
        assert_eq!(
            shared
                .workspaces
                .iter()
                .map(|ws| ws.id.as_str())
                .collect::<Vec<_>>(),
            vec!["ws_1", "ws_2"]
        );
        assert_eq!(
            shared.workspaces[0].scopes,
            vec!["read".to_owned(), "prompt".to_owned(), "cancel".to_owned()]
        );
        assert_eq!(
            shared.workspaces[1].scopes,
            vec!["read".to_owned(), "cancel".to_owned()]
        );
        assert_eq!(
            shared.scopes,
            vec!["read".to_owned(), "prompt".to_owned(), "cancel".to_owned()]
        );

        let offline = &preview.desktops[1];
        assert_eq!(offline.device_id, "dev_offline");
        assert!(!offline.online);
        assert_eq!(offline.workspaces.len(), 1);

        // Visibility cannot be bypassed and desktops without visible workspaces are omitted.
        assert!(
            !preview
                .desktops
                .iter()
                .any(|desktop| desktop.device_id == "dev_hidden_all")
        );
        assert!(
            !preview
                .desktops
                .iter()
                .any(|desktop| desktop.device_id == "dev_revoked")
        );
    }

    #[tokio::test]
    async fn owner_without_policy_and_missing_user() {
        let store = FakeAccessStore {
            users: vec!["usr_owner".to_owned()],
            policies: vec![policy(
                "ap_disabled",
                false,
                &["usr_owner"],
                vec![rule("dev_owned", &["ws_1"], &["read"])],
            )],
            devices: vec![device(
                "dev_owned",
                Some("usr_owner"),
                "offline",
                &[("ws_1", "Owned")],
                &["read"],
            )],
            ..FakeAccessStore::default()
        };
        let service = service(store, &[]);
        let preview = service
            .access_preview(&user_id("usr_owner"))
            .await
            .expect("owner preview");
        assert!(preview.policy_ids.is_empty());
        assert_eq!(
            preview.desktops.len(),
            1,
            "owner-derived access still applies"
        );
        assert!(!preview.desktops[0].online);

        let error = service
            .access_preview(&user_id("usr_missing"))
            .await
            .expect_err("missing user must fail");
        assert!(matches!(error, AdminAccessError::UserNotFound));
    }

    #[tokio::test]
    async fn expert_status_and_release_id_validation() {
        let store = FakeAccessStore {
            releases: vec![
                sample_release("rel_1", "submitted"),
                sample_release("rel_2", "published"),
                sample_release("rel_3", "withdrawn"),
            ],
            ..FakeAccessStore::default()
        };
        let service = service(store, &[]);

        assert_eq!(
            service.expert_submissions(None).await.expect("all").len(),
            3
        );
        assert_eq!(
            service
                .expert_submissions(Some(""))
                .await
                .expect("empty")
                .len(),
            3
        );
        assert_eq!(
            service
                .expert_submissions(Some("withdrawn"))
                .await
                .expect("withdrawn")
                .len(),
            1
        );
        assert!(matches!(
            service.expert_submissions(Some("pending")).await,
            Err(AdminAccessError::InvalidRequest(_))
        ));
        for bad_id in ["", "bad\nid", &"x".repeat(129)] {
            assert!(matches!(
                service.expert_release(bad_id).await,
                Err(AdminAccessError::InvalidRequest(_))
            ));
        }
        assert!(matches!(
            service.expert_release("rel_missing").await,
            Err(AdminAccessError::ExpertReleaseNotFound)
        ));
        assert_eq!(
            service
                .expert_release("rel_2")
                .await
                .expect("found")
                .manifest_json,
            "{\"exact\":\"json\"}"
        );
    }

    fn sample_release(id: &str, status: &str) -> ExpertRelease {
        let now = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("timestamp");
        ExpertRelease {
            release_id: id.to_owned(),
            expert_id: "exp_1".to_owned(),
            version: "v1".to_owned(),
            sha256: "a".repeat(64),
            status: status.to_owned(),
            revision: 1,
            manifest_json: "{\"exact\":\"json\"}".to_owned(),
            created_at: now,
            updated_at: now,
            submitted_by_device_id: "dev_1".to_owned(),
            submission_request_id: "req_1".to_owned(),
            reviewed_by: String::new(),
            reviewed_at: None,
            review_reason: String::new(),
            withdrawn_by: String::new(),
            withdrawn_at: None,
            withdraw_reason: String::new(),
        }
    }
}
