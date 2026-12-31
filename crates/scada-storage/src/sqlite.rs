use crate::{HistoryBatch, Storage, storage_error as err};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use scada_core::{
    AlarmEvent, AlarmRule, AuditLogEntry, AuditLogRecord, DeviceConfig, HistoryPoint, Project,
    ScadaError, Screen, TagDefinition, TagPoint, seed::*,
};
use serde::{Serialize, de::DeserializeOwned};
use sqlx::{
    QueryBuilder, Sqlite, SqliteConnection, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    types::Json,
};
use std::{path::Path, time::Duration};
use uuid::Uuid;

type Result<T> = std::result::Result<T, ScadaError>;

pub(super) async fn pool(path: &Path) -> Result<SqlitePool> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(err)?;
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .auto_vacuum(sqlx::sqlite::SqliteAutoVacuum::Incremental)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Full)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    SqlitePoolOptions::new()
        .max_connections(4)
        .connect_with(options)
        .await
        .map_err(err)
}

pub(crate) const HISTORY_SCAN: &str = "SELECT body FROM history
             WHERE project_id=? AND tag_id=? AND ts BETWEEN ? AND ?
             ORDER BY ts,id";

pub struct SqliteStorage {
    pub(super) pool: SqlitePool,
    id: Uuid,
}

fn timestamp(ts: DateTime<Utc>) -> i64 {
    ts.timestamp_nanos_opt().unwrap_or(if ts.timestamp() < 0 {
        i64::MIN
    } else {
        i64::MAX
    })
}

fn owner(id: Option<Uuid>) -> Result<Uuid> {
    id.ok_or_else(|| ScadaError::Validation("projectId required".into()))
}

async fn put(
    conn: &mut SqliteConnection,
    kind: &str,
    project: Uuid,
    id: &str,
    body: &impl Serialize,
) -> Result<()> {
    sqlx::query("INSERT INTO objects(kind,project_id,id,body) VALUES(?,?,?,?) ON CONFLICT(kind,project_id,id) DO UPDATE SET body=excluded.body")
    .bind(kind).bind(project.to_string()).bind(id).bind(Json(body)).execute(conn).await.map_err(err)?;
    Ok(())
}

impl SqliteStorage {
    pub async fn open(path: &Path) -> Result<Self> {
        let pool = pool(path).await?;
        // Reserve the writer before reading the schema. A concurrent sampler can otherwise
        // invalidate the deferred read snapshot during the first migration write.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(err)?;
        sqlx::raw_sql(include_str!("sqlite.sql"))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        let first = sqlx::query("INSERT OR IGNORE INTO target VALUES(1,?)")
            .bind(Uuid::new_v4().to_string())
            .execute(&mut *tx)
            .await
            .map_err(err)?
            .rows_affected()
            == 1;
        if first {
            for p in default_projects() {
                sqlx::query("INSERT INTO projects VALUES(?,?)")
                    .bind(p.id.to_string())
                    .bind(Json(p))
                    .execute(&mut *tx)
                    .await
                    .map_err(err)?;
            }
            for s in [default_screen(), detail_screen()] {
                put(&mut tx, "screen", s.project_id, &s.id.to_string(), &s).await?;
            }
            for d in default_devices() {
                put(&mut tx, "device", owner(d.project_id)?, &d.id, &d).await?;
            }
            for t in crate::demo_tags() {
                put(&mut tx, "tag", owner(t.project_id)?, &t.id, &t).await?;
            }
            for r in default_alarm_rules() {
                put(&mut tx, "rule", owner(r.project_id)?, &r.id, &r).await?;
            }
        }
        // Upgrade the two former runtime defaults once. Clearing a configured initial value is permanent.
        if sqlx::query_scalar::<_, i64>("PRAGMA user_version")
            .fetch_one(&mut *tx)
            .await
            .map_err(err)?
            == 0
        {
            if !first {
                sqlx::query("UPDATE objects SET body=json_set(body,'$.initialValue',json(CASE id WHEN 'MEM.AUTO_MODE' THEN 'true' ELSE '0.65' END))
                    WHERE kind='tag' AND project_id=? AND json_type(body,'$.initialValue') IS NULL AND
                    ((id='MEM.AUTO_MODE' AND json_extract(body,'$.scope')='internal' AND json_extract(body,'$.dataType')='bool')
                    OR (id='SHARED.PLANT_SETPOINT' AND json_extract(body,'$.scope')='shared' AND json_extract(body,'$.dataType')='float'
                    AND coalesce(json_extract(body,'$.minValue'),0)<=0.65 AND coalesce(json_extract(body,'$.maxValue'),1)>=0.65))")
                    .bind(DEFAULT_PROJECT_ID.to_string()).execute(&mut *tx).await.map_err(err)?;
            }
            sqlx::query("PRAGMA user_version=1")
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        let uuid: String = sqlx::query_scalar("SELECT uuid FROM target")
            .fetch_one(&mut *tx)
            .await
            .map_err(err)?;
        tx.commit().await.map_err(err)?;
        Ok(Self {
            pool,
            id: uuid.parse().map_err(err)?,
        })
    }
    async fn list<T: DeserializeOwned + Send + Unpin + 'static>(
        &self,
        kind: &str,
    ) -> Result<Vec<T>> {
        let rows =
            sqlx::query_scalar::<_, Json<T>>("SELECT body FROM objects WHERE kind=? ORDER BY id")
                .bind(kind)
                .fetch_all(&self.pool)
                .await
                .map_err(err)?;
        Ok(rows.into_iter().map(|r| r.0).collect())
    }
    async fn save<T: Serialize + Sync>(
        &self,
        kind: &str,
        p: Uuid,
        id: &str,
        value: &T,
    ) -> Result<()> {
        let mut conn = self.pool.acquire().await.map_err(err)?;
        put(&mut conn, kind, p, id, value).await
    }
    async fn remove(&self, kind: &str, p: Uuid, id: &str) -> Result<()> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let deleted = sqlx::query("DELETE FROM objects WHERE kind=? AND project_id=? AND id=?")
            .bind(kind)
            .bind(p.to_string())
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        if deleted.rows_affected() == 0 {
            return Err(ScadaError::NotFound(format!("{kind} {id}")));
        }
        if kind == "device" {
            sqlx::query("DELETE FROM objects WHERE kind='tag' AND project_id=? AND json_extract(body,'$.deviceId')=? AND json_extract(body,'$.scope')='external'")
             .bind(p.to_string()).bind(id).execute(&mut *tx).await.map_err(err)?;
        }
        tx.commit().await.map_err(err)
    }
}

#[async_trait]
impl Storage for SqliteStorage {
    async fn rename_tag(
        &self,
        d: &crate::ProjectPackage,
        old: &str,
        new: &str,
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let id = d.project.id;
        sqlx::query("UPDATE projects SET body=? WHERE id=?")
            .bind(Json(&d.project))
            .bind(id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        sqlx::query("DELETE FROM objects WHERE kind='retained' AND project_id=? AND id=?")
            .bind(id.to_string())
            .bind(new)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        sqlx::query(
            "UPDATE objects SET id=? WHERE project_id=? AND kind IN ('tag','retained') AND id=?",
        )
        .bind(new)
        .bind(id.to_string())
        .bind(old)
        .execute(&mut *tx)
        .await
        .map_err(err)?;
        for s in &d.screens {
            put(&mut tx, "screen", id, &s.id.to_string(), s).await?;
        }
        for t in &d.tags {
            put(&mut tx, "tag", id, &t.id, t).await?;
        }
        for r in &d.alarm_rules {
            put(&mut tx, "rule", id, &r.id, r).await?;
        }
        tx.commit().await.map_err(err)
    }
    async fn install_package(
        &self,
        d: &crate::ProjectPackage,
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let id = d.project.id;
        sqlx::query("INSERT INTO projects(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
            .bind(id.to_string())
            .bind(Json(&d.project))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        sqlx::query(
            "DELETE FROM objects WHERE project_id=? AND kind IN ('screen','device','tag','rule')",
        )
        .bind(id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(err)?;
        for s in &d.screens {
            put(&mut tx, "screen", id, &s.id.to_string(), s).await?;
        }
        for v in &d.devices {
            put(&mut tx, "device", id, &v.id, v).await?;
        }
        for t in &d.tags {
            put(&mut tx, "tag", id, &t.id, t).await?;
        }
        for r in &d.alarm_rules {
            put(&mut tx, "rule", id, &r.id, r).await?;
        }
        tx.commit().await.map_err(err)
    }
    async fn save_version(
        &self,
        m: &crate::VersionInfo,
        d: &crate::ProjectPackage,
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let p = d.project.id.to_string();
        sqlx::query("INSERT INTO project_versions(project_id,id,kind,created_at,metadata,snapshot) VALUES(?,?,?,?,?,?)")
            .bind(&p)
            .bind(m.id.to_string())
            .bind(&m.kind)
            .bind(m.created_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos,true))
            .bind(Json(m))
            .bind(Json(d))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        if m.kind == "auto" {
            sqlx::query("DELETE FROM project_versions WHERE project_id=? AND kind='auto' AND id NOT IN (SELECT id FROM project_versions WHERE project_id=? AND kind='auto' ORDER BY created_at DESC LIMIT 10)")
            .bind(&p)
            .bind(&p)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        }
        tx.commit().await.map_err(err)
    }
    async fn versions(&self, p: Uuid) -> std::result::Result<Vec<crate::VersionInfo>, ScadaError> {
        let rows = sqlx::query_scalar::<_, Json<crate::VersionInfo>>(
            "SELECT metadata FROM project_versions WHERE project_id=? ORDER BY created_at DESC",
        )
        .bind(p.to_string())
        .fetch_all(&self.pool)
        .await
        .map_err(err)?;
        Ok(rows.into_iter().map(|v| v.0).collect())
    }
    async fn version(
        &self,
        p: Uuid,
        id: Uuid,
    ) -> std::result::Result<crate::ProjectPackage, ScadaError> {
        sqlx::query_scalar::<_, Json<crate::ProjectPackage>>(
            "SELECT snapshot FROM project_versions WHERE project_id=? AND id=?",
        )
        .bind(p.to_string())
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(err)?
        .map(|v| v.0)
        .ok_or_else(|| ScadaError::NotFound("版本不存在".into()))
    }

    async fn accounts(&self) -> std::result::Result<Vec<serde_json::Value>, ScadaError> {
        let rows = sqlx::query_scalar::<_, sqlx::types::Json<serde_json::Value>>(
            "SELECT body FROM security_accounts",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(crate::storage_error)?;
        Ok(rows.into_iter().map(|v| v.0).collect())
    }
    async fn store_account(
        &self,
        name: &str,
        account: Option<serde_json::Value>,
    ) -> std::result::Result<(), ScadaError> {
        if let Some(body) = account {
            sqlx::query("INSERT INTO security_accounts(name,body) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body")
                .bind(name).bind(sqlx::types::Json(body)).execute(&self.pool).await.map_err(crate::storage_error)?;
        } else {
            sqlx::query("DELETE FROM security_accounts WHERE name=?")
                .bind(name)
                .execute(&self.pool)
                .await
                .map_err(crate::storage_error)?;
        }
        Ok(())
    }
    fn backend_name(&self) -> &'static str {
        "sqlite"
    }
    fn archive_id(&self) -> Option<Uuid> {
        Some(self.id)
    }
    async fn list_projects(&self) -> Result<Vec<Project>> {
        let rows=sqlx::query_scalar::<_,Json<Project>>("SELECT body FROM projects ORDER BY json_extract(body,'$.groupName'),json_extract(body,'$.name')").fetch_all(&self.pool).await.map_err(err)?;
        Ok(rows.into_iter().map(|r| r.0).collect())
    }
    async fn get_project(&self, id: Uuid) -> Result<Project> {
        sqlx::query_scalar::<_, Json<Project>>("SELECT body FROM projects WHERE id=?")
            .bind(id.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(err)?
            .map(|v| v.0)
            .ok_or_else(|| ScadaError::NotFound(format!("project {id}")))
    }
    async fn save_project(&self, mut p: Project) -> Result<Project> {
        p.updated_at = Utc::now();
        sqlx::query(
            "INSERT INTO projects VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        )
        .bind(p.id.to_string())
        .bind(Json(&p))
        .execute(&self.pool)
        .await
        .map_err(err)?;
        Ok(p)
    }
    async fn delete_project(&self, id: Uuid) -> Result<()> {
        if sqlx::query("DELETE FROM projects WHERE id=?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await
            .map_err(err)?
            .rows_affected()
            == 0
        {
            return Err(ScadaError::NotFound(format!("project {id}")));
        }
        Ok(())
    }
    async fn list_screens(&self, project: Uuid) -> Result<Vec<Screen>> {
        let mut items: Vec<Screen> = sqlx::query_scalar::<_, Json<Screen>>(
            "SELECT body FROM objects WHERE kind='screen' AND project_id=? ORDER BY id",
        )
        .bind(project.to_string())
        .fetch_all(&self.pool)
        .await
        .map_err(err)?
        .into_iter()
        .map(|s| s.0)
        .collect();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(items)
    }
    async fn get_screen(&self, id: Uuid) -> Result<Screen> {
        sqlx::query_scalar::<_, Json<Screen>>(
            "SELECT body FROM objects WHERE kind='screen' AND id=?",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(err)?
        .map(|v| v.0)
        .ok_or_else(|| ScadaError::NotFound(format!("screen {id}")))
    }
    async fn save_screen(&self, mut s: Screen) -> Result<Screen> {
        s.updated_at = Utc::now();
        self.save("screen", s.project_id, &s.id.to_string(), &s)
            .await?;
        Ok(s)
    }
    async fn delete_screen(&self, id: Uuid) -> Result<()> {
        self.remove(
            "screen",
            self.get_screen(id).await?.project_id,
            &id.to_string(),
        )
        .await
    }
    async fn list_devices(&self) -> Result<Vec<DeviceConfig>> {
        self.list("device").await
    }
    async fn save_device(&self, d: DeviceConfig) -> Result<DeviceConfig> {
        self.save("device", owner(d.project_id)?, &d.id, &d).await?;
        Ok(d)
    }
    async fn delete_device(&self, p: Uuid, id: &str) -> Result<()> {
        self.remove("device", p, id).await
    }
    async fn list_tags(&self) -> Result<Vec<TagDefinition>> {
        self.list("tag").await
    }
    async fn save_tag(&self, t: TagDefinition) -> Result<TagDefinition> {
        self.save("tag", owner(t.project_id)?, &t.id, &t).await?;
        Ok(t)
    }
    async fn retained(
        &self,
        p: Uuid,
    ) -> Result<std::collections::HashMap<String, scada_core::TagValue>> {
        let rows = sqlx::query_as::<_, (String, Json<scada_core::TagValue>)>(
            "SELECT id,body FROM objects WHERE project_id=? AND kind='retained'",
        )
        .bind(p.to_string())
        .fetch_all(&self.pool)
        .await
        .map_err(err)?;
        Ok(rows.into_iter().map(|(k, v)| (k, v.0)).collect())
    }
    async fn retain_value(&self, p: Uuid, id: &str, value: &scada_core::TagValue) -> Result<()> {
        self.save("retained", p, id, value).await
    }
    async fn save_tags(&self, tags: &[TagDefinition]) -> Result<()> {
        self.edit_tags(Uuid::nil(), tags, &[]).await
    }
    async fn commit_structure(
        &self,
        project: &Project,
        tags: &[TagDefinition],
        rules: &[AlarmRule],
        removed: &[String],
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let id = project.id;
        sqlx::query("UPDATE projects SET body=? WHERE id=?")
            .bind(Json(project))
            .bind(id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        for t in tags {
            put(&mut tx, "tag", id, &t.id, t).await?;
        }
        for r in rules {
            put(&mut tx, "rule", id, &r.id, r).await?;
        }
        for key in removed {
            sqlx::query("DELETE FROM objects WHERE kind='rule' AND project_id=? AND id=?")
                .bind(id.to_string())
                .bind(key)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        tx.commit().await.map_err(err)
    }
    async fn edit_tags(&self, p: Uuid, tags: &[TagDefinition], removed: &[String]) -> Result<()> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        for id in removed {
            sqlx::query("DELETE FROM objects WHERE kind='tag' AND project_id=? AND id=?")
                .bind(p.to_string())
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        for t in tags {
            put(&mut tx, "tag", owner(t.project_id)?, &t.id, t).await?;
        }
        tx.commit().await.map_err(err)
    }
    async fn delete_tag(&self, p: Uuid, id: &str) -> Result<()> {
        self.remove("tag", p, id).await
    }
    async fn list_alarm_rules(&self) -> Result<Vec<AlarmRule>> {
        self.list("rule").await
    }
    async fn save_alarm_rule(&self, r: AlarmRule) -> Result<AlarmRule> {
        self.save("rule", owner(r.project_id)?, &r.id, &r).await?;
        Ok(r)
    }
    async fn delete_alarm_rule(&self, p: Uuid, id: &str) -> Result<()> {
        self.remove("rule", p, id).await
    }
    async fn save_alarm_event(&self, p: Uuid, e: AlarmEvent) -> Result<()> {
        self.save("event", p, &e.id.to_string(), &e).await
    }
    fn alarm_history(
        &self,
        project: Uuid,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> crate::AlarmStream<'_> {
        use futures_util::StreamExt;
        let key = |ts: DateTime<Utc>| {
            ts.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)
                .trim_end_matches('Z')
                .to_string()
        };
        sqlx::query_scalar::<_, Json<AlarmEvent>>(
            "SELECT body FROM objects WHERE kind='event' AND project_id=?
             AND replace(json_extract(body,'$.triggeredAt'),'Z','') BETWEEN ? AND ?
             ORDER BY replace(json_extract(body,'$.triggeredAt'),'Z','') DESC,id DESC",
        )
        .bind(project.to_string())
        .bind(key(start))
        .bind(key(end))
        .fetch(&self.pool)
        .map(|row| row.map(|Json(e)| e).map_err(err))
        .boxed()
    }

    async fn load_open_alarms(&self, p: Uuid) -> Result<Vec<AlarmEvent>> {
        let rows=sqlx::query_scalar::<_,Json<AlarmEvent>>("SELECT body FROM objects WHERE kind='event' AND project_id=? AND json_extract(body,'$.state')!='cleared_acked' ORDER BY json_extract(body,'$.triggeredAt')")
            .bind(p.to_string()).fetch_all(&self.pool).await.map_err(err)?;
        Ok(rows.into_iter().map(|r| r.0).collect())
    }
    async fn record_audit(&self, e: AuditLogEntry) -> Result<()> {
        sqlx::query("INSERT INTO audit(project_id,ts,body) VALUES(?,?,?)")
            .bind(e.payload["projectId"].as_str())
            .bind(Utc::now())
            .bind(Json(&e))
            .execute(&self.pool)
            .await
            .map_err(err)?;
        Ok(())
    }
    async fn list_audits(
        &self,
        p: Option<Uuid>,
        filter: &crate::AuditFilter,
    ) -> Result<Vec<AuditLogRecord>> {
        let rows = sqlx::query_as::<_, (i64, DateTime<Utc>, Json<AuditLogEntry>)>(
            "SELECT id,ts,body FROM audit WHERE project_id IS ?1
                AND (?13 IS NULL OR json_extract(body,'$.payload.deviceId')=?13)
                AND (?5 IS NULL OR id<?5)
                AND (?6 IS NULL OR ts>=?6)
                AND (?7 IS NULL OR ts<=?7)
                AND (?8 IS NULL OR json_extract(body,'$.operator')=?8)
                AND (?9 IS NULL OR json_extract(body,'$.action')=?9)
                AND (?10 IS NULL OR json_extract(body,'$.success')=?10)
                AND (?12 IS NULL OR json_extract(body,'$.payload.versionId')=?12 OR json_extract(body,'$.payload.backupVersionId')=?12)
                AND (?11 IS NULL OR instr(json_extract(body,'$.target'),?11)>0)
                AND (
                (?2 IS NULL AND ?3 IS NULL)
                OR json_extract(body,'$.payload.eventId')=?2
                OR (json_extract(body,'$.payload.ruleId')=?3 AND (?2 IS NULL OR json_extract(body,'$.payload.eventId') IS NULL))
             ) ORDER BY id DESC LIMIT ?4",
        )
        .bind(p.map(|v|v.to_string())).bind(filter.event_id.map(|v|v.to_string())).bind(&filter.rule_id)
        .bind(filter.limit.unwrap_or(100).clamp(1, 500))
        .bind(filter.before_id).bind(filter.start).bind(filter.end)
        .bind(&filter.operator).bind(&filter.action).bind(filter.success).bind(&filter.target)
        .bind(filter.version_id.map(|id|id.to_string()))
        .bind(&filter.device_id)
        .fetch_all(&self.pool)
        .await
        .map_err(err)?;
        Ok(rows
            .into_iter()
            .map(|(id, ts, Json(e))| AuditLogRecord {
                id,
                ts,
                operator: e.operator,
                action: e.action,
                target: e.target,
                payload: e.payload,
                success: e.success,
                message: e.message,
            })
            .collect())
    }
    async fn history_usage(&self, project: Uuid) -> Result<Vec<crate::HistoryUsage>> {
        sqlx::query_as("SELECT tag_id,count(*) AS points,sum(length(CAST(body AS BLOB))) AS bytes FROM history WHERE project_id=? GROUP BY tag_id")
            .bind(project.to_string()).fetch_all(&self.pool).await.map_err(err)
    }

    async fn backfill(&self, project: Uuid, points: &[TagPoint]) -> Result<()> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let key = project.to_string();
        for pt in points {
            let n=sqlx::query("INSERT INTO history(project_id,tag_id,ts,body) SELECT ?1,?2,?3,?4
                WHERE NOT EXISTS(SELECT 1 FROM history WHERE project_id=?1 AND tag_id=?2 AND ts=?3)")
                .bind(&key).bind(&pt.tag_id).bind(timestamp(pt.ts)).bind(Json(pt))
                .execute(&mut *tx).await.map_err(err)?.rows_affected();
            if n != 1 {
                return Err(crate::conflict(pt));
            }
        }
        tx.commit().await.map_err(err)
    }

    async fn append_history_batch(&self, b: &HistoryBatch) -> Result<()> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let source = b.source.to_string();
        let project = b.project.to_string();
        sqlx::query("INSERT OR IGNORE INTO progress(source_id,project_id) VALUES(?,?)")
            .bind(&source)
            .bind(&project)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        let cursor: i64 =
            sqlx::query_scalar("SELECT last_seq FROM progress WHERE source_id=? AND project_id=?")
                .bind(&source)
                .bind(&project)
                .fetch_one(&mut *tx)
                .await
                .map_err(err)?;
        if cursor < b.last_seq() {
            let mut insert =
                QueryBuilder::<Sqlite>::new("INSERT INTO history(project_id,tag_id,ts,body) ");
            insert.push_values(b.newer_than(cursor), |mut row, pt| {
                row.push_bind(&project)
                    .push_bind(&pt.tag_id)
                    .push_bind(timestamp(pt.ts))
                    .push_bind(Json(pt));
            });
            insert.build().execute(&mut *tx).await.map_err(err)?;
            sqlx::query("UPDATE progress SET last_seq=? WHERE source_id=? AND project_id=?")
                .bind(b.last_seq())
                .bind(source)
                .bind(project)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        tx.commit().await.map_err(err)
    }
    async fn prune_history(
        &self,
        project: Uuid,
        policy: &scada_core::history::Retention,
        now: DateTime<Utc>,
    ) -> Result<u64> {
        let Some(days) = policy.shortest() else {
            return Ok(0);
        };
        let horizon = timestamp(now - chrono::Duration::days(days as i64));
        let deleted = sqlx::query(
            "WITH overrides AS MATERIALIZED (SELECT key,value FROM json_each(?1))
             DELETE FROM history WHERE id IN (
               SELECT h.id FROM history h LEFT JOIN overrides o ON o.key=h.tag_id
               WHERE h.project_id=?2 AND h.ts<?3
                 AND COALESCE(o.value,?4)>0
                 AND h.ts < ?5 - COALESCE(o.value,?4)*86400000000000
               ORDER BY h.ts LIMIT ?6
             )",
        )
        .bind(Json(&policy.days))
        .bind(project.to_string())
        .bind(horizon)
        .bind(policy.default_days as i64)
        .bind(timestamp(now))
        .bind(crate::maintenance::PAGE as i64)
        .execute(&self.pool)
        .await
        .map_err(err)?
        .rows_affected();
        if deleted > 0 {
            // Incremental mode only takes effect in newly created files. Older
            // databases reuse free pages without forcing a full blocking VACUUM.
            sqlx::query("PRAGMA incremental_vacuum(128)")
                .execute(&self.pool)
                .await
                .map_err(err)?;
        }
        Ok(deleted)
    }

    fn scan_history(
        &self,
        project: Uuid,
        id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> crate::trends::HistoryStream<'_> {
        use futures_util::StreamExt;
        sqlx::query_scalar::<_, Json<TagPoint>>(HISTORY_SCAN)
            .bind(project.to_string())
            .bind(id.to_owned())
            .bind(timestamp(start))
            .bind(timestamp(end))
            .fetch(&self.pool)
            .map(|row| {
                row.map(|Json(pt)| HistoryPoint {
                    ts: pt.ts,
                    value: pt.value,
                    quality: pt.quality,
                })
                .map_err(err)
            })
            .boxed()
    }

    async fn query_history(
        &self,
        p: Uuid,
        id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<HistoryPoint>> {
        let rows = sqlx::query_scalar::<_, Json<TagPoint>>(
            "SELECT body FROM history
             WHERE project_id=? AND tag_id=? AND ts BETWEEN ? AND ?
             ORDER BY ts DESC,id DESC LIMIT ?",
        )
        .bind(p.to_string())
        .bind(id)
        .bind(timestamp(start))
        .bind(timestamp(end))
        .bind(limit.clamp(1, 5000))
        .fetch_all(&self.pool)
        .await
        .map_err(err)?;
        Ok(rows
            .into_iter()
            .rev()
            .map(|Json(pt)| HistoryPoint {
                ts: pt.ts,
                value: pt.value,
                quality: pt.quality,
            })
            .collect())
    }
}

#[cfg(test)]
mod version_tests {
    use super::*;

    #[tokio::test]
    async fn interrupted_configuration_install_preserves_entire_previous_project() {
        let path = std::env::temp_dir().join(format!("scada-restore-{}.sqlite3", Uuid::new_v4()));
        let store = SqliteStorage::open(&path).await.unwrap();
        let id = DEFAULT_PROJECT_ID;
        let mut tag = store
            .list_tags()
            .await
            .unwrap()
            .into_iter()
            .find(|t| t.id == "MEM.AUTO_MODE")
            .unwrap();
        tag.retain = true;
        store.save_tag(tag).await.unwrap();
        let original = crate::ProjectPackage {
            format_version: 1,
            project: store.get_project(id).await.unwrap(),
            screens: store.list_screens(id).await.unwrap(),
            tags: store.list_tags().await.unwrap(),
            devices: store.list_devices().await.unwrap(),
            alarm_rules: store.list_alarm_rules().await.unwrap(),
        };
        assert!(!original.alarm_rules.is_empty());
        store
            .retain_value(id, "MEM.AUTO_MODE", &scada_core::TagValue::Bool(false))
            .await
            .unwrap();
        // Fail in the last phase, after deleting the old objects and replacing the point table.
        sqlx::query("CREATE TRIGGER stop_install BEFORE INSERT ON objects WHEN NEW.kind='rule' BEGIN SELECT RAISE(ABORT,'test interruption'); END")
            .execute(&store.pool).await.unwrap();
        let mut replacement = original.clone();
        replacement.project.name = "uncommitted".into();
        replacement.screens.clear();
        replacement.devices.clear();
        replacement.tags[0].name = "uncommitted".into();
        // A failed template alarm must roll back both tag changes and the new project baseline.
        let mut staged = original.project.clone();
        staged.settings["structureLinks"] = serde_json::json!({"P1":{}});
        let mut member = original
            .tags
            .iter()
            .find(|t| t.project_id == Some(id))
            .unwrap()
            .clone();
        member.id = "P1.Run".into();
        let mut rule = original
            .alarm_rules
            .iter()
            .find(|r| r.project_id == Some(id))
            .unwrap()
            .clone();
        rule.id = "udt:P1.Run:on".into();
        rule.tag_id = member.id.clone();
        let err = store
            .commit_structure(&staged, &[member], &[rule], &[])
            .await
            .unwrap_err();
        assert!(err.to_string().contains("test interruption"));
        assert_eq!(
            store.get_project(id).await.unwrap().settings,
            original.project.settings
        );
        assert!(
            !store
                .list_tags()
                .await
                .unwrap()
                .iter()
                .any(|t| t.id == "P1.Run")
        );
        let err = store.install_package(&replacement).await.unwrap_err();
        assert!(err.to_string().contains("test interruption"));
        store.pool.close().await;
        let reopened = SqliteStorage::open(&path).await.unwrap();
        let after = crate::ProjectPackage {
            format_version: 1,
            project: reopened.get_project(id).await.unwrap(),
            screens: reopened.list_screens(id).await.unwrap(),
            tags: reopened.list_tags().await.unwrap(),
            devices: reopened.list_devices().await.unwrap(),
            alarm_rules: reopened.list_alarm_rules().await.unwrap(),
        };
        assert_eq!(serde_json::json!(original), serde_json::json!(after));
        assert_eq!(
            reopened.retained(id).await.unwrap()["MEM.AUTO_MODE"],
            scada_core::TagValue::Bool(false)
        );
        reopened.pool.close().await;
        // SQLite worker threads may briefly hold the final handle on Windows.
        for attempt in 0..=10 {
            match std::fs::remove_file(&path) {
                Ok(()) => break,
                Err(e) if cfg!(windows) && e.raw_os_error() == Some(32) && attempt < 10 => {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
                Err(e) => panic!("cleanup failed: {e}"),
            }
        }
    }
}
