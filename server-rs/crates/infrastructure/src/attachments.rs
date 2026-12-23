use async_trait::async_trait;
use dsh_connect_app::{AttachmentBlob, AttachmentError, AttachmentRecord, AttachmentStore};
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
}
