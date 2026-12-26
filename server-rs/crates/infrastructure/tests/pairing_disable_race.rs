use std::{sync::Arc, time::Duration};

use dsh_connect_app::{
    AdminStore, CreateUserInput, NewPairingDevice, PairingError, PairingStore, UpdateUserInput,
};
use dsh_connect_domain::{DeviceId, Role, UserId};
use dsh_connect_infrastructure::{admin::PgAdminStore, pairing::PgPairingStore};
use time::OffsetDateTime;

mod support;
use support::{TestDatabase, configured_postgres};

#[tokio::test]
async fn pair_start_and_disable_never_ab_ba_deadlock() {
    let Some(base) = configured_postgres() else {
        return;
    };
    let test = TestDatabase::create(&base).await;
    let database = test.connect().await;
    database.migrate().await.expect("migrate");
    let admin = Arc::new(PgAdminStore::new(database.clone()));
    let pairing = PgPairingStore::new(database.clone());

    for index in 0..8 {
        let user_id = UserId::new(format!("usr-race-{index}")).expect("user id");
        admin
            .create_user(
                &user_id,
                CreateUserInput {
                    email: format!("race-{index}@example.test"),
                    display_name: "Race".to_owned(),
                    password: "race-password".to_owned(),
                    role: Role::Member,
                },
            )
            .await
            .expect("create race user");
        let code_hash = format!("code-race-{index}");
        sqlx::query(
            "INSERT INTO pairing_codes
             (code_hash,created_by_user_id,owner_user_id,created_at,expires_at)
             VALUES ($1,$2,$2,now(),now() + interval '1 hour')",
        )
        .bind(&code_hash)
        .bind(user_id.as_str())
        .execute(database.pool())
        .await
        .expect("pairing code");
        let device = NewPairingDevice {
            device_id: DeviceId::new(format!("dev-race-{index}")).expect("device id"),
            device_name: "Race Device".to_owned(),
            connector_version: "0.3.3".to_owned(),
            fingerprint: "fingerprint".to_owned(),
            pairing_token_hash: format!("pairing-hash-{index}"),
            pairing_expires_at: OffsetDateTime::now_utc() + Duration::from_secs(300),
            created_at: OffsetDateTime::now_utc(),
        };
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let begin = {
            let pairing = pairing.clone();
            let barrier = barrier.clone();
            let device = device.clone();
            let code_hash = code_hash.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                pairing.begin(&code_hash, &device).await
            })
        };
        let disable = {
            let admin = admin.clone();
            let user_id = user_id.clone();
            let barrier = barrier.clone();
            tokio::spawn(async move {
                barrier.wait().await;
                admin
                    .update_user(
                        &user_id,
                        UpdateUserInput {
                            status: Some("disabled".to_owned()),
                            ..UpdateUserInput::default()
                        },
                        false,
                    )
                    .await
            })
        };
        let (begin, disabled) = tokio::time::timeout(Duration::from_secs(5), async move {
            tokio::join!(begin, disable)
        })
        .await
        .expect("pair/disable deadlock timeout");
        match begin.expect("begin task") {
            Ok(_) | Err(PairingError::CodeInvalid | PairingError::OwnerUnavailable) => {}
            Err(other) => panic!("unexpected pair.start result: {other}"),
        }
        disabled.expect("disable task").expect("join");
    }

    database.close().await;
    test.cleanup().await;
}
