use std::{path::PathBuf, process::ExitCode, sync::Arc, time::Duration};

use clap::Parser;
use dsh_connect_adapter::{
    access_policy::admin_access_policy_router,
    admin::{admin_device_router, admin_mobile_device_router, admin_router},
    admin_access::admin_access_router,
    admin_interactions::admin_interaction_router,
    admin_operations::{AdminOperationsParts, AdminOperationsService},
    admin_preview_worker_metrics::admin_preview_worker_metrics_router,
    admin_sessions::admin_session_router,
    admin_settings::{AdminSettingsConfig, AdminSettingsLimits, admin_settings_router_with_limits},
    admin_system_metrics::admin_system_metrics_router,
    admin_users::admin_user_router,
    attachment_preview::{
        OfficePreviewError as AdapterPreviewError, OfficePreviewOutcome as AdapterPreviewOutcome,
        OfficePreviewPort, PreviewService as AttachmentPreviewService,
    },
    attachments::AttachmentService,
    bootstrap::{bootstrap_device_router, bootstrap_pairing_router_with_audit},
    bootstrap_sessions::bootstrap_rest_router_with_audit,
    connector::{
        ConnectorDeviceRevoker, ConnectorHub, connector_router_with_interactions_and_audit,
    },
    event_hub::EventHub,
    events::FollowService,
    http,
    interactions::InteractionService,
    invitation::invitation_router,
    mobile::mobile_router_with_attachments_and_audit,
    mobile_feedback::MobileFeedbackService,
    mobile_session_controls::MobileSessionControlsService,
    personal::{
        personal_desktop_device_router, personal_mobile_device_router, personal_pairing_router,
    },
    sessions::{MobileSessionService, bootstrap_session_router},
    source_ip::insert_source_ip_resolver,
    speech::SpeechService,
};
use dsh_connect_app::{
    AccessPolicyService, AdminService, CommandTransportProvider, DesktopGrantService,
    DurableCommandService, HealthService, InvitationService, MobileAuthService, PairingService,
    PromptService, RevocationRegistry, admin_access::AdminAccessService,
};
use dsh_connect_infrastructure::{
    access_policy::PgAccessPolicyStore,
    admin::PgAdminStore,
    admin_operations::PgAdminOperationsStore,
    attachments::PgAttachmentStore,
    config::AppConfig,
    devices::PgDeviceStore,
    durable_state::PgDurableStateStore,
    idempotency::PgIdempotencyStore,
    invitation::PgInvitationStore,
    invitation_email::SmtpInvitationEmailSender,
    mobile_auth::{PgMobileAuthStore, PgMobileSessionRevoker},
    pairing::PgPairingStore,
    postgres::{PgDatabase, PgPoolConfig},
    preview::{
        OfficePreview as CoreOfficePreview, PreviewConfig as CorePreviewConfig,
        PreviewError as CorePreviewError, PreviewService as CorePreviewService,
    },
    process_metrics::{ProcessMetricsSamplerHandle, spawn_process_metrics_sampler},
    prompt::{PgPromptAuthorizer, PgPromptRevoker},
    telemetry::init_tracing,
};
use dsh_connect_server::{
    shutdown::{install_signal_handler, next_signal, reserve_tail, run_bounded},
    transport::{self, TransportConfig, serve_mux_clean},
};
use secrecy::ExposeSecret;
use tokio::{net::TcpListener, time::Instant};
use tokio_util::sync::CancellationToken;

/// Single absolute shutdown budget from first SIGINT/SIGTERM to process exit.
/// Compose sets `stop_grace_period: 60s`; 45s leaves a 15s margin before SIGKILL
/// and prevents the previous 8+ sequential 10s timeouts from accumulating.
const SHUTDOWN_BUDGET: Duration = Duration::from_secs(45);
/// Portion of the single budget reserved at the tail for final DB pool close.
const DB_CLOSE_RESERVE: Duration = Duration::from_secs(5);

#[derive(Debug, Parser)]
#[command(name = "dsh-connect-server")]
struct Arguments {
    /// Path to the TOML configuration file.
    #[arg(long, default_value = "config.toml")]
    config: PathBuf,
}

#[tokio::main]
async fn main() -> ExitCode {
    let arguments = Arguments::parse();
    let config = match AppConfig::from_file(&arguments.config) {
        Ok(config) => config,
        Err(_) => {
            eprintln!("could not load or validate Server configuration; check --config");
            return ExitCode::FAILURE;
        }
    };
    if init_tracing(config.log_format()).is_err() {
        eprintln!("could not initialize Server tracing");
        return ExitCode::FAILURE;
    }
    match run(config).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(%error, "DSH Connect Rust Server terminated with an internal error");
            ExitCode::FAILURE
        }
    }
}

async fn run(config: AppConfig) -> anyhow::Result<()> {
    let listen_addr = config.listen_addr();
    let listener = TcpListener::bind(listen_addr).await?;
    let bound_addr = listener.local_addr()?;
    let shutdown = CancellationToken::new();
    let force_close = CancellationToken::new();
    let (router, runtime) = build_runtime(&config, shutdown.clone()).await?;
    // Layer order (inner -> outer): route error fallbacks are inside business
    // layers; `serve_mux_clean` canonicalizes paths; CORS is outermost so all
    // OPTIONS requests return 204 before path cleaning, routing, or auth.
    let router = http::with_cors(
        http::with_route_error_fallbacks(router)
            .layer(axum::middleware::from_fn_with_state(
                config.source_ip_resolver(),
                insert_source_ip_resolver,
            ))
            .layer(axum::middleware::from_fn(http::log_requests))
            .layer(axum::middleware::from_fn(serve_mux_clean)),
        http::CorsPolicy::new(config.admin_origin()),
    );

    // Register signal handlers before entering the accept loop; the second signal
    // at any point during shutdown triggers immediate `std::process::exit`.
    let mut signals = install_signal_handler(|code| std::process::exit(code))?;
    let mut server = transport::serve(
        listener,
        router,
        TransportConfig::default(),
        shutdown.clone(),
        force_close.clone(),
    );
    tracing::info!(listen_addr = %bound_addr, api_enabled = config.api_enabled(), "DSH Connect Rust Server listening");

    let mut serve_error: Option<anyhow::Error> = None;
    let mut server_finished = false;
    tokio::select! {
        signal = next_signal(&mut signals) => {
            match signal {
                Ok(signo) => tracing::info!(signal = signo, "shutdown signal received; stopping admission"),
                Err(error) => tracing::error!(%error, "signal handling failed; shutting down"),
            }
        }
        result = &mut server.join => {
            server_finished = true;
            serve_error = Some(match result {
                Ok(Ok(())) => anyhow::anyhow!("HTTP server exited before shutdown signal"),
                Ok(Err(error)) => anyhow::Error::new(error).context("HTTP server failed"),
                Err(error) => anyhow::Error::new(error).context("HTTP server task failed"),
            });
        }
    }

    // 1. Stop new admission and mark readiness not-ready immediately (`/readyz`
    //    shares this token; `/healthz` stays pure liveness). Close the listening
    //    socket before cleaning up any service. All later stages share one deadline.
    shutdown.cancel();
    let deadline = Instant::now() + SHUTDOWN_BUDGET;
    let components_deadline = reserve_tail(deadline, DB_CLOSE_RESERVE);
    run_bounded(
        components_deadline,
        "listener close",
        server.wait_listener_closed(),
    )
    .await;

    // 2. Clean up business services in the existing safe order.
    if let Some(runtime) = runtime.as_ref() {
        shutdown_components(runtime, components_deadline).await;
    }

    // 3. Drain HTTP connections within the shared component/drain deadline; abort
    //    stragglers rather than letting them extend total shutdown past budget.
    if !server_finished
        && tokio::time::timeout_at(components_deadline, &mut server.join)
            .await
            .is_err()
    {
        tracing::warn!(
            "HTTP graceful drain exceeded shared shutdown budget; aborting remaining connections"
        );
        force_close.cancel();
        server.join.abort();
        let _ = tokio::time::timeout(Duration::from_millis(500), &mut server.join).await;
    }
    force_close.cancel();

    // 4. Close PostgreSQL last, bounded by the same absolute deadline (reserved tail).
    if let Some(runtime) = runtime.as_ref() {
        run_bounded(deadline, "PostgreSQL close", runtime.database.close()).await;
    }

    match serve_error {
        Some(error) => Err(error),
        None => {
            tracing::info!("DSH Connect Rust Server shutdown complete");
            Ok(())
        }
    }
}

struct ApiRuntime {
    database: PgDatabase,
    process_metrics: ProcessMetricsSamplerHandle,
    hub: ConnectorHub,
    attachments: AttachmentService,
    preview: CorePreviewService,
    prompts: PromptService,
    follow: FollowService,
    interactions: InteractionService,
    speech: SpeechService,
    events: RevocationRegistry,
}

async fn shutdown_components(runtime: &ApiRuntime, deadline: Instant) {
    run_bounded(
        deadline,
        "process metrics sampler",
        runtime.process_metrics.shutdown(),
    )
    .await;
    run_bounded(deadline, "preview conversion", runtime.preview.shutdown()).await;
    run_bounded(deadline, "attachment fetch", runtime.attachments.shutdown()).await;
    run_bounded(deadline, "follow/event", runtime.follow.shutdown()).await;
    run_bounded(deadline, "interaction", runtime.interactions.shutdown()).await;
    // Stop new durable command admission before closing the Connector Hub.
    run_bounded(
        deadline,
        "prompt admission before Hub close",
        runtime.prompts.shutdown(),
    )
    .await;
    run_bounded(
        deadline,
        "speech before Hub close",
        runtime.speech.shutdown(),
    )
    .await;
    run_bounded(deadline, "Connector Hub close_all", runtime.hub.close_all()).await;
    // Settle command outcomes once the Hub is closed.
    run_bounded(
        deadline,
        "prompt outcome persistence after Hub close",
        runtime.prompts.shutdown(),
    )
    .await;
    runtime.events.close_all();
}

async fn build_runtime(
    config: &AppConfig,
    shutdown: CancellationToken,
) -> anyhow::Result<(axum::Router, Option<ApiRuntime>)> {
    if !config.api_enabled() {
        return Ok((
            http::router_with_readiness(
                HealthService::new(),
                http::ReadinessState::health_mode(shutdown),
            ),
            None,
        ));
    }
    let process_metrics = spawn_process_metrics_sampler(shutdown.clone());
    let pool_config = PgPoolConfig::new(
        config.pg_max_connections(),
        Duration::from_millis(config.pg_acquire_timeout_ms()),
    )?;
    let database = PgDatabase::connect_with_pool(config.database_url(), pool_config).await?;
    if config.run_migrations() {
        database.migrate().await?;
        tracing::info!("PostgreSQL schema migrations applied by explicit configuration");
    } else {
        database.verify_ready().await?;
    }
    let readiness_db = database.clone();
    let health = http::router_with_readiness(
        HealthService::new(),
        http::ReadinessState::with_check(
            move || {
                let db = readiness_db.clone();
                async move { db.check_readiness(http::READINESS_TIMEOUT).await.is_ok() }
            },
            shutdown,
        ),
    );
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
    let durable_state = Arc::new(PgDurableStateStore::new(database.clone()));
    let commands = DurableCommandService::with_provider_and_durable_state(
        idempotency.clone(),
        durable_state,
        transports.clone(),
    );
    let recovered = tokio::time::timeout(Duration::from_secs(30), async {
        let mut recovered = 0_usize;
        loop {
            let count = commands.recover_non_terminal_batch(100).await?;
            if count == 0 {
                return anyhow::Ok(recovered);
            }
            recovered += count;
        }
    })
    .await
    .map_err(|_| anyhow::anyhow!("durable command startup recovery exceeded 30 seconds"))??;
    if recovered > 0 {
        tracing::info!(
            recovered,
            "recovered non-terminal durable commands before serving"
        );
    }
    let access = Arc::new(PgPromptAuthorizer::new(database.clone()));
    let prompts = PromptService::new(commands.clone(), access.clone());
    let mobile_store = Arc::new(PgMobileAuthStore::new(database.clone()));
    let mobile_auth_config = config.mobile_auth_config();
    let auth = MobileAuthService::with_config(mobile_store.clone(), mobile_auth_config);
    let interactions = InteractionService::new(
        commands.clone(),
        access.clone(),
        device_store.clone(),
        mobile_store.clone(),
        prompts.revocation_gate(),
    )
    .with_audit(admin.clone());
    if let Some(policy) = admin.approval_policy().await? {
        interactions
            .set_policy(policy.remote_enabled, policy.ttl_seconds)
            .await;
    }
    let events = RevocationRegistry::new();
    let visibility = Arc::new(PgPromptRevoker::new(
        database.clone(),
        prompts.revocation_gate(),
        events.clone(),
    ));
    let grants = DesktopGrantService::new(visibility.clone());
    let speech = SpeechService::new(
        transports.clone(),
        access.clone(),
        events.clone(),
        prompts.revocation_gate(),
    )
    .with_audit(admin.clone());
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
    let attachment_store = Arc::new(PgAttachmentStore::new(database.clone()));
    let attachments = AttachmentService::new_with_limits(
        attachment_store.clone(),
        access.clone(),
        access.clone(),
        device_store.clone(),
        transports.clone(),
        follow.event_hub(),
        config.attachment_dir().to_path_buf(),
        config.attachments_mode(),
        config.max_attachment_bytes(),
        config.attachment_ttl(),
    )
    .with_audit(admin.clone());
    attachments.recover_fetches().await?;
    let preview_core = CorePreviewService::new(
        CorePreviewConfig::new(
            config.preview_worker_url().map(str::to_owned),
            config.preview_worker_token().cloned(),
            Duration::from_millis(config.preview_timeout_ms()),
            config.max_preview_bytes(),
            config.attachment_dir().to_path_buf(),
        )
        .with_attachment_store(attachment_store),
    )?;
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
        MobileFeedbackService::new(hub.clone(), access.clone(), prompts.revocation_gate())
            .with_audit_store(Arc::new(PgAdminStore::new(database.clone())));
    let sessions = MobileSessionService::new(
        hub.clone(),
        device_store.clone(),
        access.clone(),
        prompts.clone(),
        attachments.clone(),
        idempotency,
    )
    .with_audit(admin.clone());
    let session_controls = MobileSessionControlsService::new(
        hub.clone(),
        device_store.clone(),
        access.clone(),
        access.clone(),
    )
    .with_revocation_gate(prompts.revocation_gate())
    .with_audit(admin.clone());
    let pairing = PairingService::new(Arc::new(PgPairingStore::new(database.clone())));
    let admin_access = AdminAccessService::new(
        Arc::new(PgAdminStore::new(database.clone())),
        Arc::new(hub.clone()),
    );
    let revoker = Arc::new(PgMobileSessionRevoker::new(
        mobile_store.as_ref().clone(),
        prompts.revocation_gate(),
        events.clone(),
    ));
    let invitation_email_sender: Option<Arc<dyn dsh_connect_app::InvitationEmailSender>> =
        if config.invitation_email_mode() == "smtp" {
            Some(Arc::new(SmtpInvitationEmailSender::new(
                config.invitation_smtp_config(),
            )?))
        } else {
            None
        };
    let invitations = InvitationService::new(Arc::new(PgInvitationStore::new(database.clone())))
        .with_email_delivery(
            config.bootstrap_token().clone(),
            invitation_email_sender,
            config.invitation_code_ttl(),
            config.invitation_activation_ttl(),
        );
    let router = health
        .merge(bootstrap_device_router(
            device_store.clone(),
            config.bootstrap_token().clone(),
        ))
        .merge(bootstrap_pairing_router_with_audit(
            pairing.clone(),
            config.bootstrap_token().clone(),
            config.server_url().to_owned(),
            admin.clone(),
        ))
        .merge(bootstrap_session_router(
            hub.clone(),
            config.bootstrap_token().clone(),
        ))
        .merge(bootstrap_rest_router_with_audit(
            hub.clone(),
            commands.clone(),
            device_store.clone(),
            prompts.revocation_gate(),
            config.bootstrap_token().clone(),
            admin.clone(),
        ))
        .merge(connector_router_with_interactions_and_audit(
            device_store.clone(),
            hub.clone(),
            follow.event_hub(),
            pairing.clone(),
            interactions.clone(),
            grants,
            admin.clone(),
        ))
        .merge(follow.router(auth.clone()))
        .merge(follow.bootstrap_router(device_store.clone(), config.bootstrap_token().clone()))
        .merge(interactions.router(auth.clone()))
        .merge(speech.router(auth.clone()))
        .merge(admin_router(admin.clone(), interactions.clone()))
        .merge(invitation_router(invitations, admin.clone()))
        .merge(admin_settings_router_with_limits(
            admin.clone(),
            AdminSettingsConfig {
                server_url: config.server_url().to_owned(),
                attachments_mode: config.attachments_mode().to_owned(),
                rust_version: env!("DSH_CONNECT_BUILD_RUSTC").to_owned(),
            },
            AdminSettingsLimits {
                mobile_access_token_ttl: mobile_auth_config.access_ttl,
                max_attachment_bytes: attachments.max_attachment_bytes(),
                attachment_ttl: attachments.attachment_ttl(),
            },
            Arc::new(PgAdminStore::new(database.clone())),
        ))
        .merge(admin_system_metrics_router(
            admin.clone(),
            process_metrics.reader(),
        ))
        .merge(admin_preview_worker_metrics_router(
            admin.clone(),
            Arc::new(preview_core.clone()),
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
        .merge(admin_access_router(admin_access.clone(), admin.clone()))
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
        .merge(personal_pairing_router(
            admin.clone(),
            pairing.clone(),
            config.server_url().to_owned(),
            config.bootstrap_token().clone(),
        ))
        .merge(personal_desktop_device_router(
            admin.clone(),
            device_store.clone(),
            admin_access,
            visibility,
            device_revoker.clone(),
            config.bootstrap_token().clone(),
        ))
        .merge(personal_mobile_device_router(
            admin.clone(),
            auth.clone(),
            revoker.clone(),
            config.bootstrap_token().clone(),
        ))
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
        .merge(mobile_router_with_attachments_and_audit(
            auth,
            prompts.clone(),
            revoker,
            attachments.clone(),
            admin.clone(),
        ));
    Ok((
        router,
        Some(ApiRuntime {
            database,
            process_metrics,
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

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use dsh_connect_adapter::http;
    use tokio_util::sync::CancellationToken;
    use tower::ServiceExt;

    use super::{AppConfig, build_runtime};

    #[tokio::test]
    async fn health_only_build_runtime_does_not_mount_worker_or_server_metrics() {
        let tempdir = tempfile::tempdir().expect("config tempdir");
        let config_path = tempdir.path().join("config.toml");
        std::fs::write(
            &config_path,
            r#"
bootstrap_token = "health-only-bootstrap-token"
database_url = "postgres://unused:unused@127.0.0.1:5432/unused?sslmode=disable"
listen_addr = "127.0.0.1:0"
api_enabled = false
run_migrations = false
attachments_mode = "off"
preview_worker_url = "http://127.0.0.1:1"
preview_worker_token = "unused-worker-token"
"#,
        )
        .expect("write config");
        let config = AppConfig::from_file(&config_path).expect("valid config");
        assert!(!config.api_enabled());
        let (router, runtime) = build_runtime(&config, CancellationToken::new())
            .await
            .expect("health-only runtime builds without database");
        assert!(runtime.is_none());
        let router = http::with_route_error_fallbacks(router);

        for path in [
            "/v1/admin/preview-worker/metrics",
            "/v1/admin/system-metrics",
        ] {
            let response = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method("GET")
                        .uri(path)
                        .body(Body::empty())
                        .expect("request"),
                )
                .await
                .expect("response");
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "path {path}");
        }
    }
}
