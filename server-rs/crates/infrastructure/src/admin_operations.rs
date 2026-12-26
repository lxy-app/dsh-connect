use std::str::FromStr;

use async_trait::async_trait;
use chrono_tz::Tz;
use dsh_connect_app::{AdminOperationsError, AdminOperationsStore, PromptTrendDay};
use sqlx::Row;
use time::OffsetDateTime;

use crate::postgres::PgDatabase;

const PROMPT_TREND_SQL: &str = r"
WITH bounds AS (
    SELECT
        (date_trunc('day', $1::timestamptz AT TIME ZONE $2::text)::date - 6) AS start_date,
        ((date_trunc('day', $1::timestamptz AT TIME ZONE $2::text)::date - 6)::timestamp AT TIME ZONE $2::text) AS start_utc,
        ((date_trunc('day', $1::timestamptz AT TIME ZONE $2::text)::date + 1)::timestamp AT TIME ZONE $2::text) AS end_utc
),
days AS (
    SELECT (b.start_date + g.day_offset) AS day
    FROM bounds b
    CROSS JOIN generate_series(0, 6) AS g(day_offset)
),
completions AS (
    SELECT DISTINCT ON (COALESCE(r.actor_user_id, ''), r.request_id)
        r.completed_at
    FROM idempotency_records r
    CROSS JOIN bounds b
    WHERE r.method = 'session.prompt'
      AND (r.error_code IS NULL OR r.error_code = '')
      AND r.completed_at >= b.start_utc
      AND r.completed_at < b.end_utc
    ORDER BY COALESCE(r.actor_user_id, ''), r.request_id, r.completed_at ASC
)
SELECT to_char(d.day, 'YYYY-MM-DD') AS date, COUNT(c.completed_at)::bigint AS count
FROM days d
LEFT JOIN completions c
  ON (c.completed_at AT TIME ZONE $2::text)::date = d.day
GROUP BY d.day
ORDER BY d.day ASC
";

/// PostgreSQL 18 and IANA time-zone backed Admin operations queries.
#[derive(Debug, Clone)]
pub struct PgAdminOperationsStore {
    database: PgDatabase,
}

impl PgAdminOperationsStore {
    pub const fn new(database: PgDatabase) -> Self {
        Self { database }
    }
}

#[async_trait]
impl AdminOperationsStore for PgAdminOperationsStore {
    async fn prompt_trend(
        &self,
        timezone: &str,
        now: OffsetDateTime,
    ) -> Result<Vec<PromptTrendDay>, AdminOperationsError> {
        if timezone.is_empty() || timezone == "Local" || Tz::from_str(timezone).is_err() {
            return Err(AdminOperationsError::InvalidTimeZone);
        }
        let rows = sqlx::query(PROMPT_TREND_SQL)
            .bind(now)
            .bind(timezone)
            .fetch_all(self.database.pool())
            .await
            .map_err(AdminOperationsError::storage)?;
        rows.into_iter()
            .map(|row| {
                Ok(PromptTrendDay {
                    date: row.try_get("date").map_err(AdminOperationsError::storage)?,
                    count: row
                        .try_get("count")
                        .map_err(AdminOperationsError::storage)?,
                })
            })
            .collect()
    }
}
