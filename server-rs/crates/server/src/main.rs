use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use anyhow::Context;
use clap::Parser;
use dsh_connect_adapter::{
    access_policy::admin_access_policy_router,
    admin::{admin_device_router, admin_mobile_device_router, admin_router, audit_requests},
    admin_access::admin_access_router,
    admin_interactions::admin_interaction_router,
    admin_operations::{AdminOperationsParts, AdminOperationsService},
    admin_sessions::admin_session_router,
    admin_settings::{AdminSettingsConfig, admin_settings_router},
    admin_users::admin_user_router,
    attachment_preview::{
        OfficePreviewError as AdapterPreviewError, OfficePreviewOutcome as AdapterPreviewOutcome,
        OfficePreviewPort, PreviewService as AttachmentPreviewService,
    },
    attachments::AttachmentService,
    bootstrap::{bootstrap_device_router, bootstrap_pairing_router},
    bootstrap_sessions::bootstrap_rest_router,
    connector::{ConnectorDeviceRevoker, ConnectorHub, connector_router_with_interactions},
    event_hub::EventHub,
    events::FollowService,
    http,
    interactions::InteractionService,
    mobile::mobile_router_with_attachments,
    mobile_feedback::MobileFeedbackService,
    mobile_session_controls::MobileSessionControlsService,
    sessions::{MobileSessionService, bootstrap_session_router},
    speech::SpeechService,
};
use dsh_connect_app::{
    AccessPolicyService, AdminService, CommandTransportProvider, DesktopGrantService,
    DurableCommandService, HealthService, MobileAuthService, PairingService, PromptService,
    RevocationRegistry, admin_access::AdminAccessService,
};
use dsh_connect_infrastructure::{
    access_policy::PgAccessPolicyStore,
    admin::PgAdminStore,
    admin_operations::PgAdminOperationsStore,
    attachments::PgAttachmentStore,
    config::AppConfig,
    devices::PgDeviceStore,
    idempotency::PgIdempotencyStore,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    pairing::PgPairingStore,
    postgres::PgDatabase,
    preview::{
        OfficePreview as CoreOfficePreview, PreviewConfig as CorePreviewConfig,
        PreviewError as CorePreviewError, PreviewService as CorePreviewService,
    },
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
    runtime::TaskSupervisor,
    telemetry::init_tracing,
};
use secrecy::ExposeSecret;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Parser)]
#[command(name = "dsh-connect-server")]
struct Arguments {
    /// Path to the TOML configuration file.
    #[arg(long, default_value = "config.toml")]
    config: PathBuf,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let arguments = Arguments::parse();
    let config = AppConfig::from_file(&arguments.config)?;
    init_tracing()?;
    let listen_addr = config.listen_addr();
    let listener = TcpListener::bind(listen_addr).await?;
    let (router, runtime) = build_runtime(&config).await?;
    let router = router.layer(axum::middleware::from_fn(http::log_requests));
    let mut components_shutdown = false;
    let tasks = TaskSupervisor::new();
    tracing::info!(%listen_addr, api_enabled = config.api_enabled(), "DSH Connect Rust Server listening");

    let serve_result = {
        let cancellation = CancellationToken::new();
        let server = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(cancellation.clone().cancelled_owned())
        .into_future();
        tokio::pin!(server);
        tokio::select! {
            result = &mut server => result,
            signal = shutdown_signal() => {
                if let Err(error) = signal {
                    tracing::error!(%error, "signal handling failed; shutting down");
                }
                cancellation.cancel();
                if let Some(runtime) = runtime.as_ref() {
                    shutdown_components(runtime).await;
                    components_shutdown = true;
                }
                match tokio::time::timeout(SHUTDOWN_TIMEOUT, &mut server).await {
                    Ok(result) => result,
                    Err(_) => {
                        tracing::warn!("HTTP graceful shutdown exceeded 10 seconds");
                        Ok(())
                    }
                }
            }
        }
    };

    if !components_shutdown && let Some(runtime) = runtime.as_ref() {
        shutdown_components(runtime).await;
    }
    let database = runtime.map(|runtime| runtime.database);
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, tasks.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("background task shutdown exceeded 10 seconds");
    }
    if let Some(database) = database
        && tokio::time::timeout(SHUTDOWN_TIMEOUT, database.close())
            .await
            .is_err()
    {
        tracing::warn!("PostgreSQL close exceeded 10 seconds");
    }
    serve_result.context("HTTP server failed")
}

struct ApiRuntime {
    database: PgDatabase,
    hub: ConnectorHub,
    attachments: AttachmentService,
    preview: CorePreviewService,
    prompts: PromptService,
    follow: FollowService,
    interactions: InteractionService,
    speech: SpeechService,
    events: RevocationRegistry,
}

async fn shutdown_components(runtime: &ApiRuntime) {
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.preview.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("preview conversion shutdown exceeded 10 seconds");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.attachments.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("attachment fetch shutdown exceeded 10 seconds");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.follow.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("follow/event shutdown exceeded 10 seconds");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.interactions.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("interaction shutdown exceeded 10 seconds");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.prompts.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("prompt shutdown exceeded 10 seconds before Hub close");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.speech.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("speech shutdown exceeded 10 seconds before Hub close");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.hub.close_all())
        .await
        .is_err()
    {
        tracing::warn!("Connector Hub shutdown exceeded 10 seconds");
    }
    if tokio::time::timeout(SHUTDOWN_TIMEOUT, runtime.prompts.shutdown())
        .await
        .is_err()
    {
        tracing::warn!("prompt outcome persistence exceeded its final 10 second budget");
    }
    runtime.events.close_all();
}

async fn build_runtime(config: &AppConfig) -> anyhow::Result<(axum::Router, Option<ApiRuntime>)> {
    let health = http::router(HealthService::new());
    if !config.api_enabled() {
        return Ok((health, None));
    }
    let database = PgDatabase::connect(config.database_url()).await?;
    if config.run_migrations() {
        database.migrate().await?;
        tracing::info!("PostgreSQL baseline migration applied by explicit configuration");
    } else {
        database.verify_ready().await?;
    }
    let admin_store = PgAdminStore::new(database.clone());
    if let Some(email) = config.owner_email() {
        admin_store
            .ensure_owner(
                email,
                config.owner_name(),
                config
                    .owner_password()
                    .expect("owner password")
                    .expose_secret(),
            )
            .await?;
    }
    admin_store.ensure_approval_policy().await?;
    let admin =
        AdminService::new_with_bootstrap(Arc::new(admin_store), config.bootstrap_token().clone());
    let device_store = Arc::new(PgDeviceStore::new(database.clone()));
    device_store
        .reset_all_offline(time::OffsetDateTime::now_utc())
        .await?;
    let hub = ConnectorHub::new();
    let transports: Arc<dyn CommandTransportProvider> = Arc::new(hub.clone());
    let idempotency = Arc::new(PgIdempotencyStore::new(database.clone()));
    let commands = DurableCommandService::with_provider(idempotency.clone(), transports.clone());
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let prompts = PromptService::new(commands.clone(), access.clone());
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let auth = MobileAuthService::new(mobile_store.clone());
    let interactions = InteractionService::new(
        commands.clone(),
        access.clone(),
        device_store.clone(),
        mobile_store.clone(),
        prompts.revocation_gate(),
    );
    if let Some(policy) = admin.approval_policy().await? {
        interactions
            .set_policy(policy.remote_enabled, policy.ttl_seconds)
            .await;
    }
    let events = RevocationRegistry::new();
    let grants = DesktopGrantService::new(Arc::new(PgPromptRevoker::new(
        database.clone(),
        prompts.revocation_gate(),
        events.clone(),
    )));
    let speech = SpeechService::new(
        transports.clone(),
        access.clone(),
        events.clone(),
        prompts.revocation_gate(),
    );
    let access_policies = AccessPolicyService::new(
        Arc::new(PgAccessPolicyStore::new(database.clone())),
        admin.clone(),
        device_store.clone(),
        prompts.revocation_gate(),
        events.clone(),
    );
    let device_revoker = ConnectorDeviceRevoker::new(
        device_store.clone(),
        hub.clone(),
        events.clone(),
        prompts.revocation_gate(),
    );
    let follow = FollowService::new(hub.clone(), EventHub::new(), access.clone(), events.clone());
    let attachments = AttachmentService::new(
        Arc::new(PgAttachmentStore::new(database.clone())),
        access.clone(),
        access.clone(),
        device_store.clone(),
        transports.clone(),
        follow.event_hub(),
        config.attachment_dir().to_path_buf(),
        config.attachments_mode(),
    );
    attachments.recover_fetches().await?;
    let preview_core = CorePreviewService::new(CorePreviewConfig::new(
        config.preview_worker_url().map(str::to_owned),
        config.preview_worker_token().cloned(),
        Duration::from_millis(config.preview_timeout_ms()),
        config.max_preview_bytes(),
        config.attachment_dir().to_path_buf(),
    ))?;
    let office_port = OfficePreviewPort::new(
        preview_core.is_worker_configured(),
        config.max_preview_bytes(),
        {
            let core = preview_core.clone();
            move |original_sha256, extension| {
                let core = core.clone();
                async move {
                    match core.office_preview(&original_sha256, &extension).await {
                        Ok(CoreOfficePreview::Converting) => Ok(AdapterPreviewOutcome::Converting),
                        Ok(CoreOfficePreview::Ready { bytes, key }) => {
                            Ok(AdapterPreviewOutcome::Ready { bytes, key })
                        }
                        Err(CorePreviewError::WorkerNotConfigured) => {
                            Err(AdapterPreviewError::WorkerNotConfigured)
                        }
                        Err(CorePreviewError::Unavailable) => Err(AdapterPreviewError::Unavailable),
                        Err(CorePreviewError::TooLarge) => Err(AdapterPreviewError::TooLarge),
                        Err(CorePreviewError::Failed) => Err(AdapterPreviewError::Failed),
                        Err(CorePreviewError::Internal) => Err(AdapterPreviewError::Internal),
                    }
                }
            }
        },
    );
    let attachment_preview = AttachmentPreviewService::new(attachments.clone(), Some(office_port));
    let feedback =
        MobileFeedbackService::new(hub.clone(), access.clone(), prompts.revocation_gate());
    let sessions = MobileSessionService::new(
        hub.clone(),
        device_store.clone(),
        access.clone(),
        prompts.clone(),
        attachments.clone(),
        idempotency,
    );
    let session_controls = MobileSessionControlsService::new(
        hub.clone(),
        device_store.clone(),
        access.clone(),
        access.clone(),
    )
    .with_revocation_gate(prompts.revocation_gate());
    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
    let revoker = Arc::new(PgMobileSessionRevoker::new(
        mobile_store.as_ref().clone(),
        prompts.revocation_gate(),
        events.clone(),
    ));
    let router = health
        .merge(bootstrap_device_router(
            device_store.clone(),
            config.bootstrap_token().clone(),
        ))
        .merge(bootstrap_pairing_router(
            pairing.clone(),
            config.bootstrap_token().clone(),
            config.server_url().to_owned(),
        ))
        .merge(bootstrap_session_router(
            hub.clone(),
            config.bootstrap_token().clone(),
        ))
        .merge(bootstrap_rest_router(
            hub.clone(),
            commands.clone(),
            device_store.clone(),
            prompts.revocation_gate(),
            config.bootstrap_token().clone(),
        ))
        .merge(connector_router_with_interactions(
            device_store.clone(),
            hub.clone(),
            follow.event_hub(),
            pairing.clone(),
            interactions.clone(),
            grants,
        ))
        .merge(follow.router(auth.clone()))
        .merge(follow.bootstrap_router(device_store.clone(), config.bootstrap_token().clone()))
        .merge(interactions.router(auth.clone()))
        .merge(speech.router(auth.clone()))
        .merge(admin_router(admin.clone(), interactions.clone()))
        .merge(admin_settings_router(
            admin.clone(),
            AdminSettingsConfig {
                server_url: config.server_url().to_owned(),
                attachments_mode: config.attachments_mode().to_owned(),
            },
            Arc::new(PgAdminStore::new(database.clone())),
        ))
        .merge(admin_interaction_router(
            admin.clone(),
            interactions.clone(),
            device_store.clone(),
        ))
        .merge(admin_user_router(
            admin.clone(),
            events.clone(),
            speech.clone(),
            follow.event_hub(),
            hub.clone(),
            prompts.revocation_gate(),
        ))
        .merge(admin_access_policy_router(access_policies, admin.clone()))
        .merge(admin_access_router(
            AdminAccessService::new(
                Arc::new(PgAdminStore::new(database.clone())),
                Arc::new(hub.clone()),
            ),
            admin.clone(),
        ))
        .merge(admin_mobile_device_router(
            admin.clone(),
            auth.clone(),
            revoker.clone(),
        ))
        .merge(admin_session_router(
            admin.clone(),
            device_store.clone(),
            transports,
            config.bootstrap_token().clone(),
        ))
        .merge(
            AdminOperationsService::new(AdminOperationsParts {
                admin: admin.clone(),
                devices: device_store.clone(),
                transports: Arc::new(hub.clone()),
                interactions: interactions.clone(),
                operations: Arc::new(PgAdminOperationsStore::new(database.clone())),
                bootstrap_token: config.bootstrap_token().clone(),
            })
            .router(),
        )
        .merge(admin_device_router(
            admin.clone(),
            device_store,
            pairing,
            device_revoker,
            config.server_url().to_owned(),
        ))
        .merge(sessions.router(auth.clone()))
        .merge(session_controls.router(auth.clone()))
        .merge(feedback.router(auth.clone()))
        .merge(attachments.router(auth.clone()))
        .merge(attachment_preview.router(auth.clone()))
        .merge(mobile_router_with_attachments(
            auth,
            prompts.clone(),
            revoker,
            attachments.clone(),
        ));
    let router = router.layer(axum::middleware::from_fn_with_state(
        admin.clone(),
        audit_requests,
    ));
    Ok((
        router,
        Some(ApiRuntime {
            database,
            hub,
            attachments,
            preview: preview_core,
            prompts,
            follow,
            interactions,
            speech,
            events,
        }),
    ))
}

#[cfg(unix)]
async fn shutdown_signal() -> std::io::Result<()> {
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        result = tokio::signal::ctrl_c() => result,
        _ = terminate.recv() => Ok(()),
    }
}

#[cfg(not(unix))]
async fn shutdown_signal() -> std::io::Result<()> {
    tokio::signal::ctrl_c().await
}
