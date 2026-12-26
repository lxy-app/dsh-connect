use std::sync::Arc;

use dsh_connect_adapter::admin_settings::{AdminSettingsConfig, admin_settings_router};
use dsh_connect_app::AdminService;
use dsh_connect_infrastructure::admin::PgAdminStore;
use secrecy::SecretString;
use serde_json::Value;
use tokio::net::TcpListener;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn runtime_settings_use_real_database_probe_and_current_configuration() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    let store = Arc::new(PgAdminStore::new(database.clone()));
    let admin =
        AdminService::new_with_bootstrap(store.clone(), SecretString::from("settings-bootstrap"));
    let app = admin_settings_router(
        admin,
        AdminSettingsConfig {
            server_url: "https://connect.example.test".to_owned(),
            attachments_mode: "readwrite".to_owned(),
        },
        store,
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("server");
    });
    let http = reqwest::Client::new();
    let response = http
        .get(format!("http://{address}/v1/admin/settings"))
        .bearer_auth("settings-bootstrap")
        .send()
        .await
        .expect("runtime settings");
    assert_eq!(response.status(), 200);
    let settings = response.json::<Value>().await.expect("settings JSON");
    assert_eq!(settings["serverUrl"], "https://connect.example.test");
    assert_eq!(settings["pairingCodeTTLSeconds"], 600);
    assert_eq!(settings["mobileAccessTokenTTLSeconds"], 900);
    assert_eq!(settings["adminSessionTTLSeconds"], 43200);
    assert_eq!(settings["commandTimeoutSeconds"], 15);
    assert_eq!(settings["attachmentsMode"], "readwrite");
    assert_eq!(settings["maxAttachmentBytes"], 20 * 1024 * 1024);
    assert_eq!(settings["attachmentTTLSeconds"], 604800);
    assert_eq!(settings["goVersion"], "rustc 1.100.1");
    assert_eq!(settings["databaseDialect"], "postgres");
    assert_eq!(settings["databaseConnected"], true);
    assert!(settings["generatedAt"].is_string());

    let rejected = http
        .get(format!("http://{address}/v1/admin/settings"))
        .bearer_auth("wrong")
        .send()
        .await
        .expect("invalid settings token");
    assert_eq!(rejected.status(), 401);

    server.abort();
    database.close().await;
    test.cleanup().await;
}
