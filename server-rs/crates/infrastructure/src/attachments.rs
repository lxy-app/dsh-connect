use async_trait::async_trait;
use dsh_connect_app::{
    AttachmentBlob, AttachmentDeclaration, AttachmentError, AttachmentRecord, AttachmentStore,
};
use dsh_connect_domain::{DeviceId, MobileDeviceId, SessionId, WorkspaceId};
use sqlx::Row;
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

#[derive(Debug, Clone)]
pub struct PgAttachmentStore {
    database: PgDatabase,
}

impl PgAttachmentStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl AttachmentStore for PgAttachmentStore {
    async fn put_blob(&self, blob: &AttachmentBlob) -> Result<(), AttachmentError> {
        sqlx::query(
            "INSERT INTO attachment_blobs (id, mime, bytes, storage_path, created_at, last_used_at)
             VALUES ($1, $2, $3, $4, $5, $5)
             ON CONFLICT (id) DO UPDATE SET last_used_at = $5",
        )
        .bind(&blob.sha256)
        .bind(&blob.mime)
        .bind(blob.bytes)
        .bind(&blob.storage_path)
        .bind(blob.created_at)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        Ok(())
    }

    async fn touch_blob(&self, sha256: &str, now: OffsetDateTime) -> Result<(), AttachmentError> {
        sqlx::query("UPDATE attachment_blobs SET last_used_at = $2 WHERE id = $1")
            .bind(sha256)
            .bind(now)
            .execute(self.database.pool())
            .await
            .map_err(AttachmentError::storage)?;
        Ok(())
    }

    async fn create_upload(
        &self,
        record: &AttachmentRecord,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        sqlx::query(
            "INSERT INTO session_attachments
             (id, device_id, mobile_device_id, session_id, workspace_id, source,
              source_seq, source_index, kind, display_name, mime, bytes, sha256,
              description, state, error_code, created_at, updated_at, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16)",
        )
        .bind(&record.id)
        .bind(record.device_id.as_str())
        .bind(record.mobile_device_id.as_ref().map(|id| id.as_str()))
        .bind(record.session_id.as_str())
        .bind(record.workspace_id.as_str())
        .bind(&record.source)
        .bind(&record.kind)
        .bind(&record.display_name)
        .bind(&record.mime)
        .bind(record.bytes)
        .bind(&record.sha256)
        .bind(&record.description)
        .bind(&record.state)
        .bind(&record.error_code)
        .bind(now)
        .bind(record.expires_at)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        Ok(())
    }

    async fn get(&self, attachment_id: &str) -> Result<Option<AttachmentRecord>, AttachmentError> {
        let row = sqlx::query(
            "SELECT id, device_id, mobile_device_id, session_id, workspace_id, source,
                    kind, display_name, mime, bytes, sha256, description, state, error_code,
                    expires_at
             FROM session_attachments WHERE id = $1",
        )
        .bind(attachment_id)
        .fetch_optional(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        let Some(row) = row else {
            return Ok(None);
        };
        Ok(Some(AttachmentRecord {
            id: row.get(0),
            device_id: DeviceId::new(row.get::<String, _>(1))
                .map_err(|error| AttachmentError::invalid_data(error.to_string()))?,
            mobile_device_id: row
                .get::<Option<String>, _>(2)
                .map(MobileDeviceId::new)
                .transpose()
                .map_err(|error| AttachmentError::invalid_data(error.to_string()))?,
            session_id: SessionId::new(row.get::<String, _>(3))
                .map_err(|error| AttachmentError::invalid_data(error.to_string()))?,
            workspace_id: WorkspaceId::new(row.get::<String, _>(4))
                .map_err(|error| AttachmentError::invalid_data(error.to_string()))?,
            source: row.get(5),
            kind: row.get(6),
            display_name: row.get(7),
            mime: row.get(8),
            bytes: row.get(9),
            sha256: row.get(10),
            description: row.get(11),
            state: row.get(12),
            error_code: row.get(13),
            expires_at: row.get(14),
        }))
    }

    async fn learn_declarations(
        &self,
        declarations: &[AttachmentDeclaration],
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        for declaration in declarations {
            if declaration.source == "upload" {
                continue;
            }
            let description = declaration
                .description
                .as_deref()
                .filter(|value| !value.is_empty());
            let error_code = declaration
                .error_code
                .as_deref()
                .filter(|value| !value.is_empty());
            sqlx::query(
                "INSERT INTO session_attachments
                 (id, device_id, mobile_device_id, session_id, workspace_id, source,
                  source_seq, source_index, kind, display_name, mime, bytes, sha256,
                  description, state, error_code, created_at, updated_at, expires_at)
                 VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,$12,
                         CASE WHEN $13 = 'failed' THEN 'failed'
                              WHEN $13 = 'unavailable' THEN 'unavailable'
                              ELSE 'known' END,
                         $14,$15,$15,$16)
                 ON CONFLICT (id) DO UPDATE SET
                     device_id = EXCLUDED.device_id,
                     session_id = EXCLUDED.session_id,
                     workspace_id = EXCLUDED.workspace_id,
                     source = EXCLUDED.source,
                     source_seq = EXCLUDED.source_seq,
                     source_index = EXCLUDED.source_index,
                     kind = EXCLUDED.kind,
                     display_name = EXCLUDED.display_name,
                     mime = EXCLUDED.mime,
                     description = EXCLUDED.description,
                     expires_at = EXCLUDED.expires_at,
                     updated_at = EXCLUDED.updated_at,
                     state = CASE
                         WHEN session_attachments.state IN ('ready', 'fetching')
                             THEN session_attachments.state
                         WHEN $13 = '' THEN session_attachments.state
                         WHEN session_attachments.state = 'failed'
                              AND EXCLUDED.state = 'known'
                             THEN session_attachments.state
                         ELSE EXCLUDED.state
                     END,
                     error_code = CASE
                         WHEN session_attachments.state IN ('ready', 'fetching')
                             THEN session_attachments.error_code
                         WHEN $13 = '' THEN session_attachments.error_code
                         WHEN session_attachments.state = 'failed'
                              AND EXCLUDED.state = 'known'
                             THEN session_attachments.error_code
                         ELSE EXCLUDED.error_code
                     END,
                     bytes = CASE
                         WHEN session_attachments.sha256 IS NULL
                              OR session_attachments.sha256 = ''
                             THEN EXCLUDED.bytes
                         ELSE COALESCE(
                             (SELECT blob.bytes FROM attachment_blobs blob
                              WHERE blob.id = session_attachments.sha256),
                             session_attachments.bytes
                         )
                     END
                 WHERE session_attachments.source <> 'upload'",
            )
            .bind(&declaration.id)
            .bind(declaration.device_id.as_str())
            .bind(declaration.session_id.as_str())
            .bind(declaration.workspace_id.as_str())
            .bind(&declaration.source)
            .bind(declaration.source_seq)
            .bind(declaration.source_index)
            .bind(&declaration.kind)
            .bind(&declaration.display_name)
            .bind(&declaration.mime)
            .bind(declaration.bytes)
            .bind(description)
            .bind(&declaration.state)
            .bind(error_code)
            .bind(now)
            .bind(declaration.expires_at)
            .execute(self.database.pool())
            .await
            .map_err(AttachmentError::storage)?;
        }
        Ok(())
    }

    async fn begin_fetch(
        &self,
        attachment_id: &str,
        now: OffsetDateTime,
    ) -> Result<bool, AttachmentError> {
        let result = sqlx::query(
            "UPDATE session_attachments
             SET state = 'fetching', error_code = NULL, updated_at = $2
             WHERE id = $1 AND state IN ('known', 'failed', 'unavailable')",
        )
        .bind(attachment_id)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        Ok(result.rows_affected() == 1)
    }

    async fn complete_fetch(
        &self,
        attachment_id: &str,
        sha256: &str,
        bytes: i64,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        let result = sqlx::query(
            "UPDATE session_attachments
             SET state = 'ready', sha256 = $2, bytes = $3, error_code = NULL, updated_at = $4
             WHERE id = $1",
        )
        .bind(attachment_id)
        .bind(sha256)
        .bind(bytes)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        if result.rows_affected() != 1 {
            return Err(AttachmentError::NotFound);
        }
        Ok(())
    }

    async fn fail_fetch(
        &self,
        attachment_id: &str,
        error_code: &str,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        let result = sqlx::query(
            "UPDATE session_attachments
             SET state = 'failed', error_code = $2, updated_at = $3
             WHERE id = $1",
        )
        .bind(attachment_id)
        .bind(error_code)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        if result.rows_affected() != 1 {
            return Err(AttachmentError::NotFound);
        }
        Ok(())
    }

    async fn fail_fetch_if_fetching(
        &self,
        attachment_id: &str,
        error_code: &str,
        now: OffsetDateTime,
    ) -> Result<(), AttachmentError> {
        sqlx::query(
            "UPDATE session_attachments
             SET state = 'failed', error_code = $2, updated_at = $3
             WHERE id = $1 AND state = 'fetching'",
        )
        .bind(attachment_id)
        .bind(error_code)
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        Ok(())
    }

    async fn recover_fetches(&self, now: OffsetDateTime) -> Result<(), AttachmentError> {
        sqlx::query(
            "UPDATE session_attachments
             SET state = 'known', error_code = NULL, updated_at = $1
             WHERE state = 'fetching'",
        )
        .bind(now)
        .execute(self.database.pool())
        .await
        .map_err(AttachmentError::storage)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::Future,
        panic::{AssertUnwindSafe, resume_unwind},
        str::FromStr,
        sync::atomic::{AtomicU64, Ordering},
    };

    use futures_util::FutureExt;
    use sqlx::{
        PgPool,
        postgres::{PgConnectOptions, PgPoolOptions},
    };
    use time::Duration;

    use super::*;

    static NEXT_DATABASE: AtomicU64 = AtomicU64::new(1);

    struct IsolatedDatabase {
        admin: PgPool,
        name: String,
        options: PgConnectOptions,
    }

    impl IsolatedDatabase {
        async fn create(base: PgConnectOptions) -> Self {
            let admin = PgPoolOptions::new()
                .max_connections(2)
                .connect_with(base.clone().database("postgres"))
                .await
                .expect("connect to PostgreSQL administration database");
            let sequence = NEXT_DATABASE.fetch_add(1, Ordering::Relaxed);
            let name = format!("dshc_rs_att_store_{}_{}", std::process::id(), sequence);
            sqlx::query(&format!("CREATE DATABASE {name}"))
                .execute(&admin)
                .await
                .expect("create isolated attachment test database");
            let options = base.database(&name);
            Self {
                admin,
                name,
                options,
            }
        }

        async fn store(&self) -> PgAttachmentStore {
            let database = PgDatabase::connect_with(self.options.clone())
                .await
                .expect("connect to isolated attachment test database");
            database.migrate().await.expect("migrate test database");
            PgAttachmentStore::new(database)
        }

        async fn cleanup(self) {
            sqlx::query(&format!("DROP DATABASE {} WITH (FORCE)", self.name))
                .execute(&self.admin)
                .await
                .expect("drop isolated attachment test database");
            self.admin.close().await;
        }
    }

    fn base_options() -> Option<PgConnectOptions> {
        match std::env::var("DSH_CONNECT_TEST_DATABASE_URL") {
            Ok(url) if url.trim().is_empty() => {
                if std::env::var("DSH_CONNECT_REQUIRE_PG").as_deref() == Ok("1") {
                    panic!(
                        "DSH_CONNECT_TEST_DATABASE_URL must not be empty when DSH_CONNECT_REQUIRE_PG=1"
                    );
                }
                None
            }
            Ok(url) => Some(
                PgConnectOptions::from_str(&url).expect("DSH_CONNECT_TEST_DATABASE_URL is valid"),
            ),
            Err(_) if std::env::var("DSH_CONNECT_REQUIRE_PG").as_deref() == Ok("1") => {
                panic!("DSH_CONNECT_TEST_DATABASE_URL is required when DSH_CONNECT_REQUIRE_PG=1");
            }
            Err(_) => None,
        }
    }

    async fn with_store<F, Fut>(body: F)
    where
        F: FnOnce(PgAttachmentStore) -> Fut,
        Fut: Future<Output = ()>,
    {
        let Some(base) = base_options() else {
            eprintln!(
                "PostgreSQL 18 integration test skipped; set DSH_CONNECT_TEST_DATABASE_URL to run it"
            );
            return;
        };
        let database = IsolatedDatabase::create(base).await;
        let store = database.store().await;
        let outcome = AssertUnwindSafe(body(store)).catch_unwind().await;
        database.cleanup().await;
        if let Err(payload) = outcome {
            resume_unwind(payload);
        }
    }

    fn declaration(id: &str, now: OffsetDateTime) -> AttachmentDeclaration {
        AttachmentDeclaration {
            id: id.to_owned(),
            device_id: DeviceId::new("dev-1").expect("device id"),
            session_id: SessionId::new("sess-1").expect("session id"),
            workspace_id: WorkspaceId::new("ws-1").expect("workspace id"),
            source: "message".to_owned(),
            source_seq: 7,
            source_index: 0,
            kind: "image".to_owned(),
            display_name: "image.png".to_owned(),
            mime: "image/png".to_owned(),
            bytes: 128,
            description: None,
            state: "known".to_owned(),
            error_code: None,
            expires_at: now + Duration::hours(1),
        }
    }

    #[tokio::test]
    async fn declarations_insert_sanitized_state_and_refresh_descriptions() {
        with_store(|store| async move {
            // PostgreSQL timestamps are microsecond-precision. Force finer input so
            // this test also covers the truncation on hosts with nanosecond clocks.
            let now = OffsetDateTime::now_utc()
                .replace_nanosecond(123_456_789)
                .expect("valid test timestamp");
            let mut first = declaration("att_learn_first", now);
            first.state = "ready".to_owned(); // Desktop cannot self-declare ready bytes.
            store
                .learn_declarations(std::slice::from_ref(&first), now)
                .await
                .expect("learn first declaration");

            let learned = store
                .get(&first.id)
                .await
                .expect("load learned row")
                .expect("row exists");
            assert_eq!(learned.state, "known");
            assert!(learned.sha256.is_none());
            assert!(learned.mobile_device_id.is_none());
            assert_eq!(learned.kind, "image");

            let mut refresh = first.clone();
            refresh.display_name = "renamed.png".to_owned();
            refresh.kind = "file".to_owned();
            refresh.description = Some("new description".to_owned());
            refresh.source_seq = 9;
            refresh.source_index = 2;
            refresh.bytes = 256;
            refresh.expires_at = now + Duration::hours(2);
            store
                .learn_declarations(std::slice::from_ref(&refresh), now)
                .await
                .expect("refresh declaration");

            let updated = store
                .get(&first.id)
                .await
                .expect("load refreshed row")
                .expect("row exists");
            assert_eq!(updated.display_name, "renamed.png");
            assert_eq!(updated.kind, "file");
            assert_eq!(updated.description.as_deref(), Some("new description"));
            assert_eq!(updated.bytes, 256);
            let expected_expires_at = refresh
                .expires_at
                .replace_nanosecond((refresh.expires_at.nanosecond() / 1_000) * 1_000)
                .expect("microsecond timestamp");
            assert_eq!(updated.expires_at, expected_expires_at);
            assert_eq!(updated.state, "known");

            let (source_seq, source_index): (i64, i64) = sqlx::query_as(
                "SELECT source_seq, source_index FROM session_attachments WHERE id = $1",
            )
            .bind(&first.id)
            .fetch_one(store.database.pool())
            .await
            .expect("source coordinates");
            assert_eq!((source_seq, source_index), (9, 2));

            store
                .learn_declarations(&[], now)
                .await
                .expect("empty batch is a no-op");
        })
        .await;
    }

    #[tokio::test]
    async fn declarations_never_rebind_upload_rows_or_create_upload_sources() {
        with_store(|store| async move {
            let now = OffsetDateTime::now_utc();
            let sha256 = "ab".repeat(32);
            store
                .put_blob(&AttachmentBlob {
                    sha256: sha256.clone(),
                    mime: "image/png".to_owned(),
                    bytes: 3,
                    storage_path: "/unused/blob".to_owned(),
                    created_at: now,
                })
                .await
                .expect("put upload blob");
            let upload = AttachmentRecord {
                id: "att_staged_upload_row".to_owned(), // Even an att_ id never rebinds an upload row.
                device_id: DeviceId::new("dev-upload").expect("device id"),
                mobile_device_id: Some(MobileDeviceId::new("mob-1").expect("mobile device id")),
                session_id: SessionId::new("sess-upload").expect("session id"),
                workspace_id: WorkspaceId::new("ws-upload").expect("workspace id"),
                source: "upload".to_owned(),
                kind: "image".to_owned(),
                display_name: "upload.png".to_owned(),
                mime: "image/png".to_owned(),
                bytes: 3,
                sha256: Some(sha256.clone()),
                description: None,
                state: "ready".to_owned(),
                error_code: None,
                expires_at: now + Duration::hours(1),
            };
            store
                .create_upload(&upload, now)
                .await
                .expect("create upload row");

            let mut conflicting = declaration(&upload.id, now);
            conflicting.source = "deliverable".to_owned();
            conflicting.description = Some("must not land".to_owned());
            let mut forged_upload = declaration("att_forged_upload_input", now);
            forged_upload.source = "upload".to_owned();
            store
                .learn_declarations(&[conflicting, forged_upload], now + Duration::seconds(5))
                .await
                .expect("learn batch with upload conflicts");

            let untouched = store
                .get(&upload.id)
                .await
                .expect("load upload row")
                .expect("upload row exists");
            assert_eq!(untouched.device_id, upload.device_id);
            assert_eq!(untouched.session_id, upload.session_id);
            assert_eq!(untouched.workspace_id, upload.workspace_id);
            assert_eq!(untouched.mobile_device_id, upload.mobile_device_id);
            assert_eq!(untouched.source, "upload");
            assert_eq!(untouched.state, "ready");
            assert_eq!(untouched.sha256.as_deref(), Some(sha256.as_str()));
            assert_eq!(untouched.display_name, "upload.png");
            assert!(untouched.description.is_none());
            assert!(
                store
                    .get("att_forged_upload_input")
                    .await
                    .expect("load forged upload")
                    .is_none()
            );
        })
        .await;
    }

    #[tokio::test]
    async fn fetch_state_machine_preserves_server_progress_and_bytes() {
        with_store(|store| async move {
            let now = OffsetDateTime::now_utc();
            let mut item = declaration("att_fetch_machine", now);
            item.bytes = 8872;
            store
                .learn_declarations(std::slice::from_ref(&item), now)
                .await
                .expect("learn initial row");

            assert!(store.begin_fetch(&item.id, now).await.expect("begin fetch"));
            assert!(
                !store
                    .begin_fetch(&item.id, now)
                    .await
                    .expect("concurrent begin loses")
            );

            // Transcript refresh during fetching must not regress state.
            item.state = "known".to_owned();
            store
                .learn_declarations(std::slice::from_ref(&item), now)
                .await
                .expect("refresh while fetching");
            assert_eq!(
                store
                    .get(&item.id)
                    .await
                    .expect("load fetching")
                    .expect("row")
                    .state,
                "fetching"
            );

            // A late failure only applies while still fetching.
            store
                .fail_fetch_if_fetching(&item.id, "attachment_failed", now)
                .await
                .expect("fail in-flight fetch");
            let failed = store
                .get(&item.id)
                .await
                .expect("load failed")
                .expect("row");
            assert_eq!(failed.state, "failed");
            assert_eq!(failed.error_code.as_deref(), Some("attachment_failed"));

            // Failed rows survive plain `known` refreshes and empty error codes.
            store
                .learn_declarations(std::slice::from_ref(&item), now)
                .await
                .expect("refresh failed row with known");
            let still_failed = store
                .get(&item.id)
                .await
                .expect("load failed")
                .expect("row");
            assert_eq!(still_failed.state, "failed");
            assert_eq!(
                still_failed.error_code.as_deref(),
                Some("attachment_failed")
            );

            // Fresh desktop-side verdicts still update non-ready/non-fetching rows.
            item.state = "unavailable".to_owned();
            item.error_code = Some("attachment_unavailable".to_owned());
            store
                .learn_declarations(std::slice::from_ref(&item), now)
                .await
                .expect("refresh unavailable verdict");
            let unavailable = store
                .get(&item.id)
                .await
                .expect("load unavailable")
                .expect("row");
            assert_eq!(unavailable.state, "unavailable");
            assert_eq!(
                unavailable.error_code.as_deref(),
                Some("attachment_unavailable")
            );

            // Unavailable rows can be retried and completed with stored blob bytes.
            assert!(store.begin_fetch(&item.id, now).await.expect("retry fetch"));
            assert_eq!(
                store
                    .get(&item.id)
                    .await
                    .expect("load fetching")
                    .expect("row")
                    .error_code,
                None,
                "begin_fetch clears the old error code"
            );
            let sha256 = "cd".repeat(32);
            store
                .put_blob(&AttachmentBlob {
                    sha256: sha256.clone(),
                    mime: item.mime.clone(),
                    bytes: 9066,
                    storage_path: "/unused/blob2".to_owned(),
                    created_at: now,
                })
                .await
                .expect("put fetched blob");
            store
                .complete_fetch(&item.id, &sha256, 8872, now)
                .await
                .expect("complete fetch");

            // Late failure after completion cannot overwrite ready bytes.
            store
                .fail_fetch_if_fetching(&item.id, "attachment_failed", now)
                .await
                .expect("late failure ignored");

            // Transcript refresh keeps ready state, sha256, and blob-backed size.
            item.state = "known".to_owned();
            item.error_code = None;
            item.bytes = 8872;
            store
                .learn_declarations(std::slice::from_ref(&item), now)
                .await
                .expect("refresh ready row");
            let ready = store.get(&item.id).await.expect("load ready").expect("row");
            assert_eq!(ready.state, "ready");
            assert_eq!(ready.sha256.as_deref(), Some(sha256.as_str()));
            assert_eq!(ready.bytes, 9066);
            assert_eq!(ready.error_code, None);
        })
        .await;
    }

    #[tokio::test]
    async fn fail_recover_and_missing_row_semantics_match_go_store() {
        with_store(|store| async move {
            let now = OffsetDateTime::now_utc();
            assert!(
                !store
                    .begin_fetch("att_missing", now)
                    .await
                    .expect("missing begin")
            );
            assert!(matches!(
                store
                    .complete_fetch("att_missing", &"ab".repeat(32), 1, now)
                    .await,
                Err(AttachmentError::NotFound)
            ));
            assert!(matches!(
                store
                    .fail_fetch("att_missing", "attachment_failed", now)
                    .await,
                Err(AttachmentError::NotFound)
            ));
            store
                .fail_fetch_if_fetching("att_missing", "attachment_failed", now)
                .await
                .expect("missing fail_if_fetching is a no-op");

            let fetching = declaration("att_recover_fetching", now);
            let mut ready = declaration("att_recover_ready", now);
            ready.id = "att_recover_ready".to_owned();
            let mut failed = declaration("att_recover_failed", now);
            failed.id = "att_recover_failed".to_owned();
            store
                .learn_declarations(&[fetching.clone(), ready.clone(), failed.clone()], now)
                .await
                .expect("learn recover fixtures");
            assert!(
                store
                    .begin_fetch(&fetching.id, now)
                    .await
                    .expect("begin fetch")
            );
            assert!(
                store
                    .begin_fetch(&ready.id, now)
                    .await
                    .expect("begin ready")
            );
            store
                .complete_fetch(&ready.id, &"ef".repeat(32), 10, now)
                .await
                .expect("complete ready row");
            store
                .fail_fetch(&failed.id, "attachment_denied", now)
                .await
                .expect("fail non-fetching row unconditionally");
            assert_eq!(
                store
                    .get(&failed.id)
                    .await
                    .expect("load failed")
                    .expect("row")
                    .state,
                "failed"
            );

            let recovered_at = now + Duration::seconds(10);
            store
                .recover_fetches(recovered_at)
                .await
                .expect("recover interrupted fetches");

            let recovered = store.get(&fetching.id).await.expect("load").expect("row");
            assert_eq!(recovered.state, "known");
            assert_eq!(recovered.error_code, None);
            assert_eq!(
                store
                    .get(&ready.id)
                    .await
                    .expect("load ready")
                    .expect("row")
                    .state,
                "ready"
            );
            let untouched_failed = store.get(&failed.id).await.expect("load").expect("row");
            assert_eq!(untouched_failed.state, "failed");
            assert_eq!(
                untouched_failed.error_code.as_deref(),
                Some("attachment_denied")
            );
        })
        .await;
    }

    #[tokio::test]
    async fn touch_blob_updates_only_last_used_at_for_indexed_blobs() {
        with_store(|store| async move {
            let created_at = OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("time");
            let touched_at = created_at + Duration::hours(1);
            let sha256 = "cd".repeat(32);
            store
                .put_blob(&AttachmentBlob {
                    sha256: sha256.clone(),
                    mime: "image/png".to_owned(),
                    bytes: 3,
                    storage_path: "/original/blob".to_owned(),
                    created_at,
                })
                .await
                .expect("put blob");
            store
                .touch_blob(&sha256, touched_at)
                .await
                .expect("touch blob");
            let row: (OffsetDateTime, OffsetDateTime, String, i64, String) = sqlx::query_as(
                "SELECT created_at,last_used_at,mime,bytes,storage_path
                 FROM attachment_blobs WHERE id = $1",
            )
            .bind(&sha256)
            .fetch_one(store.database.pool())
            .await
            .expect("blob row");
            assert_eq!(row.0, created_at);
            assert_eq!(row.1, touched_at);
            assert_eq!(row.2, "image/png");
            assert_eq!(row.3, 3);
            assert_eq!(row.4, "/original/blob");

            let replaced_at = created_at + Duration::hours(2);
            store
                .put_blob(&AttachmentBlob {
                    sha256: sha256.clone(),
                    mime: "text/plain".to_owned(),
                    bytes: 99,
                    storage_path: "/replacement/blob".to_owned(),
                    created_at: replaced_at,
                })
                .await
                .expect("put existing blob");
            let row: (OffsetDateTime, OffsetDateTime, String, i64, String) = sqlx::query_as(
                "SELECT created_at,last_used_at,mime,bytes,storage_path
                 FROM attachment_blobs WHERE id = $1",
            )
            .bind(&sha256)
            .fetch_one(store.database.pool())
            .await
            .expect("existing blob row");
            assert_eq!(row.0, created_at);
            assert_eq!(row.1, replaced_at);
            assert_eq!(row.2, "image/png");
            assert_eq!(row.3, 3);
            assert_eq!(row.4, "/original/blob");

            store
                .touch_blob("missing", touched_at)
                .await
                .expect("missing touch is a no-op");
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM attachment_blobs")
                .fetch_one(store.database.pool())
                .await
                .expect("blob count");
            assert_eq!(count, 1);
        })
        .await;
    }
}
