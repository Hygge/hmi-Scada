use async_trait::async_trait;
use chrono::{DateTime, SubsecRound, Utc};
use scada_core::seed::{
    default_alarm_rules, default_devices, default_projects, default_screen, detail_screen,
};
use scada_core::{
    AlarmCondition, AlarmEvent, AlarmRule, AlarmSeverity, AuditLogEntry, AuditLogRecord,
    DeviceConfig, HistoryPoint, Project, ScadaError, Screen, TagDataType, TagDefinition,
    TagQuality, TagValue,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::{Storage, storage_error as err};
use sqlx::types::Json;

pub struct PgTimescaleStorage {
    pool: PgPool,
    archive_id: Uuid,
}

impl PgTimescaleStorage {
    pub(super) async fn connect(database_url: &str) -> Result<PgPool, ScadaError> {
        PgPoolOptions::new()
            .max_connections(16)
            .acquire_timeout(std::time::Duration::from_secs(3))
            .connect(database_url)
            .await
            .map_err(|e| ScadaError::Storage(format!("pg connect failed: {e}")))
    }

    pub(super) async fn migrate(pool: PgPool) -> Result<Self, ScadaError> {
        sqlx::migrate!("../../migrations")
            .run(&pool)
            .await
            .map_err(|e| ScadaError::Storage(format!("pg migrate failed: {e}")))?;

        let archive_id = sqlx::query_scalar("SELECT id FROM scada_archive_target WHERE singleton")
            .fetch_one(&pool)
            .await
            .map_err(crate::storage_error)?;
        let storage = Self { pool, archive_id };
        storage.seed_if_empty().await?;
        Ok(storage)
    }

    async fn seed_if_empty(&self) -> Result<(), ScadaError> {
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM projects")
            .fetch_one(&self.pool)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;

        if count > 0 {
            return Ok(());
        }

        for proj in default_projects() {
            self.save_project(proj).await?;
        }
        for dev in default_devices() {
            self.save_device(dev).await?;
        }
        for tag in crate::demo_tags() {
            self.save_tag(tag).await?;
        }
        self.save_screen(default_screen()).await?;
        self.save_screen(detail_screen()).await?;
        for rule in default_alarm_rules() {
            self.save_alarm_rule(rule).await?;
        }
        Ok(())
    }
}

#[async_trait]
impl Storage for PgTimescaleStorage {
    async fn rename_tag(
        &self,
        d: &crate::ProjectPackage,
        old: &str,
        new: &str,
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        put_project(&mut *tx, &d.project, d.project.updated_at).await?;
        sqlx::query("UPDATE tags SET id=$1 WHERE project_id=$2 AND id=$3")
            .bind(new)
            .bind(d.project.id)
            .bind(old)
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        for s in &d.screens {
            put_screen(&mut *tx, s, s.updated_at).await?;
        }
        for t in &d.tags {
            put_tags(&mut *tx, t).await?;
        }
        for r in &d.alarm_rules {
            put_alarm_rule(&mut *tx, r).await?;
        }
        tx.commit().await.map_err(err)
    }
    async fn install_package(
        &self,
        d: &crate::ProjectPackage,
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;

        let id = d.project.id;
        put_project(&mut *tx, &d.project, d.project.updated_at).await?;
        for query in [
            "DELETE FROM alarm_rules WHERE project_id=$1",
            "DELETE FROM tags WHERE project_id=$1",
            "DELETE FROM devices WHERE project_id=$1",
            "DELETE FROM screens WHERE project_id=$1",
        ] {
            sqlx::query(query)
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        for s in &d.screens {
            put_screen(&mut *tx, s, s.updated_at).await?;
        }
        for v in &d.devices {
            put_device(&mut *tx, v).await?;
        }
        for t in &d.tags {
            put_tags(&mut *tx, t).await?;
        }
        for r in &d.alarm_rules {
            put_alarm_rule(&mut *tx, r).await?;
        }
        tx.commit().await.map_err(err)
    }
    async fn save_version(
        &self,
        m: &crate::VersionInfo,
        d: &crate::ProjectPackage,
    ) -> std::result::Result<(), ScadaError> {
        let mut tx = self.pool.begin().await.map_err(err)?;
        let p = d.project.id;
        sqlx::query("INSERT INTO project_versions(project_id,id,kind,created_at,metadata,snapshot) VALUES($1,$2,$3,$4,$5,$6)")
            .bind(&p)
            .bind(m.id)
            .bind(&m.kind)
            .bind(m.created_at)
            .bind(Json(m))
            .bind(Json(d))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        if m.kind == "auto" {
            sqlx::query("DELETE FROM project_versions WHERE project_id=$1 AND kind='auto' AND id NOT IN (SELECT id FROM project_versions WHERE project_id=$2 AND kind='auto' ORDER BY created_at DESC LIMIT 10)")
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
            "SELECT metadata FROM project_versions WHERE project_id=$1 ORDER BY created_at DESC",
        )
        .bind(p)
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
            "SELECT snapshot FROM project_versions WHERE project_id=$1 AND id=$2",
        )
        .bind(p)
        .bind(id)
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
            sqlx::query("INSERT INTO security_accounts(name,body) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET body=excluded.body")
                .bind(name).bind(sqlx::types::Json(body)).execute(&self.pool).await.map_err(crate::storage_error)?;
        } else {
            sqlx::query("DELETE FROM security_accounts WHERE name=$1")
                .bind(name)
                .execute(&self.pool)
                .await
                .map_err(crate::storage_error)?;
        }
        Ok(())
    }
    fn backend_name(&self) -> &'static str {
        "postgres+timescaledb"
    }

    async fn list_projects(&self) -> Result<Vec<Project>, ScadaError> {
        let rows = sqlx::query(
            "SELECT id, name, group_name, description, status, settings, i18n, created_at, updated_at
             FROM projects ORDER BY group_name ASC, name ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        Ok(rows
            .into_iter()
            .map(|r| Project {
                id: r.get("id"),
                name: r.get("name"),
                group_name: r.get("group_name"),
                description: r.get("description"),
                status: r.get("status"),
                settings: r.get("settings"),
                i18n: r.get("i18n"),
                created_at: r.get("created_at"),
                updated_at: r.get("updated_at"),
            })
            .collect())
    }

    async fn get_project(&self, id: Uuid) -> Result<Project, ScadaError> {
        let r = sqlx::query(
            "SELECT id, name, group_name, description, status, settings, i18n, created_at, updated_at
             FROM projects WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?
        .ok_or_else(|| ScadaError::NotFound(format!("project {id}")))?;

        Ok(Project {
            id: r.get("id"),
            name: r.get("name"),
            group_name: r.get("group_name"),
            description: r.get("description"),
            status: r.get("status"),
            settings: r.get("settings"),
            i18n: r.get("i18n"),
            created_at: r.get("created_at"),
            updated_at: r.get("updated_at"),
        })
    }

    async fn save_project(&self, project: Project) -> Result<Project, ScadaError> {
        let now = Utc::now();
        put_project(&self.pool, &project, now).await?;

        Ok(Project {
            updated_at: now,
            ..project
        })
    }

    async fn delete_project(&self, id: Uuid) -> Result<(), ScadaError> {
        let res = sqlx::query("DELETE FROM projects WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(ScadaError::NotFound(format!("project {id}")));
        }
        Ok(())
    }

    async fn list_screens(&self, project: Uuid) -> Result<Vec<Screen>, ScadaError> {
        let rows = sqlx::query(
            "SELECT id, project_id, name, folder, width, height, background, schema_version, content, updated_at
             FROM screens WHERE project_id=$1 ORDER BY folder ASC, name ASC",
        ).bind(project)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        Ok(rows
            .into_iter()
            .map(|r| Screen {
                id: r.get("id"),
                project_id: r.get("project_id"),
                name: r.get("name"),
                folder: r.get("folder"),
                width: r.get("width"),
                height: r.get("height"),
                background: r.get("background"),
                schema_version: r.get("schema_version"),
                content: r.get("content"),
                updated_at: r.get("updated_at"),
            })
            .collect())
    }

    async fn get_screen(&self, id: Uuid) -> Result<Screen, ScadaError> {
        let row = sqlx::query(
            "SELECT id, project_id, name, folder, width, height, background, schema_version, content, updated_at
             FROM screens WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?
        .ok_or_else(|| ScadaError::NotFound(format!("screen {id}")))?;

        Ok(Screen {
            id: row.get("id"),
            project_id: row.get("project_id"),
            name: row.get("name"),
            folder: row.get("folder"),
            width: row.get("width"),
            height: row.get("height"),
            background: row.get("background"),
            schema_version: row.get("schema_version"),
            content: row.get("content"),
            updated_at: row.get("updated_at"),
        })
    }

    async fn save_screen(&self, screen: Screen) -> Result<Screen, ScadaError> {
        // Return the same microsecond precision that PostgreSQL stores.
        let now = Utc::now().trunc_subsecs(6);
        put_screen(&self.pool, &screen, now).await?;

        Ok(Screen {
            updated_at: now,
            ..screen
        })
    }

    async fn delete_screen(&self, id: Uuid) -> Result<(), ScadaError> {
        let res = sqlx::query("DELETE FROM screens WHERE id = $1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(ScadaError::NotFound(format!("screen {id}")));
        }
        Ok(())
    }

    async fn list_devices(&self) -> Result<Vec<DeviceConfig>, ScadaError> {
        let rows = sqlx::query(
            "SELECT id, project_id, name, driver_type, config, enabled FROM devices ORDER BY id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        Ok(rows
            .into_iter()
            .map(|r| DeviceConfig {
                id: r.get("id"),
                project_id: r.get("project_id"),
                name: r.get("name"),
                driver_type: r.get("driver_type"),
                config: r.get("config"),
                enabled: r.get("enabled"),
            })
            .collect())
    }

    async fn save_device(&self, dev: DeviceConfig) -> Result<DeviceConfig, ScadaError> {
        put_device(&self.pool, &dev).await?;
        Ok(dev)
    }

    async fn delete_device(&self, project: Uuid, id: &str) -> Result<(), ScadaError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        sqlx::query("DELETE FROM tags WHERE device_id=$1 AND project_id=$2 AND scope='external'")
            .bind(id)
            .bind(project)
            .execute(&mut *tx)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        let res = sqlx::query("DELETE FROM devices WHERE id = $1 AND project_id=$2")
            .bind(id)
            .bind(project)
            .execute(&mut *tx)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(ScadaError::NotFound(format!("device '{id}'")));
        }
        tx.commit()
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        Ok(())
    }

    async fn list_tags(&self) -> Result<Vec<TagDefinition>, ScadaError> {
        let rows = sqlx::query(
            "SELECT id, project_id, device_id, name, scope, group_name, data_type, udt_name, unit, address, writable,
                    poll_interval_ms, acquisition_mode, byte_order, min_value, max_value, deadband, archive, description, expression, initial_value, retain, numeric_config, acquisition_config, format_config, processing_config
             FROM tags ORDER BY id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let dt: String = r.get("data_type");
                TagDefinition {
                    processing: r
                        .get::<Option<Json<Vec<scada_core::processing::Step>>>, _>(
                            "processing_config",
                        )
                        .map(|j| j.0)
                        .unwrap_or_default(),
                    expression: r.get("expression"),
                    retain: r.get("retain"),
                    initial_value: r
                        .get::<Option<Json<TagValue>>, _>("initial_value")
                        .map(|v| v.0),
                    id: r.get("id"),
                    project_id: r.get("project_id"),
                    device_id: r.get("device_id"),
                    name: r.get("name"),
                    scope: r.get("scope"),
                    group_name: r.get("group_name"),
                    data_type: TagDataType::from_db(&dt),
                    udt_name: r.get("udt_name"),
                    unit: r.get("unit"),
                    address: r.get("address"),
                    writable: r.get("writable"),
                    poll_interval_ms: r.get("poll_interval_ms"),
                    acquisition_mode: r.get("acquisition_mode"),
                    byte_order: r.get("byte_order"),
                    format: r
                        .get::<Option<Json<scada_core::TagFormat>>, _>("format_config")
                        .map(|v| v.0),
                    acquisition: r
                        .get::<Option<Json<scada_core::Acquisition>>, _>("acquisition_config")
                        .map(|v| v.0),
                    numeric: r
                        .get::<Option<Json<scada_core::NumericConfig>>, _>("numeric_config")
                        .map(|v| v.0),
                    min_value: r.get("min_value"),
                    max_value: r.get("max_value"),
                    deadband: r.get("deadband"),
                    archive: r.get("archive"),
                    description: r.get("description"),
                }
            })
            .collect())
    }

    async fn save_tag(&self, tag: TagDefinition) -> Result<TagDefinition, ScadaError> {
        self.save_tags(std::slice::from_ref(&tag)).await?;
        Ok(tag)
    }
    async fn retained(
        &self,
        p: Uuid,
    ) -> Result<std::collections::HashMap<String, TagValue>, ScadaError> {
        let rows=sqlx::query_as::<_,(String,Json<TagValue>)>("SELECT id,retained_value FROM tags WHERE project_id=$1 AND retain AND retained_value IS NOT NULL").bind(p).fetch_all(&self.pool).await.map_err(err)?;
        Ok(rows.into_iter().map(|(k, v)| (k, v.0)).collect())
    }
    async fn retain_value(&self, p: Uuid, id: &str, value: &TagValue) -> Result<(), ScadaError> {
        let updated = sqlx::query(
            "UPDATE tags SET retained_value=$1 WHERE project_id=$2 AND id=$3 AND retain",
        )
        .bind(Json(value))
        .bind(p)
        .bind(id)
        .execute(&self.pool)
        .await
        .map_err(err)?;
        if updated.rows_affected() != 1 {
            return Err(err("保持变量不存在"));
        }
        Ok(())
    }
    async fn save_tags(&self, tags: &[TagDefinition]) -> Result<(), ScadaError> {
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
        put_project(&mut *tx, project, project.updated_at).await?;
        for t in tags {
            put_tags(&mut *tx, t).await?;
        }
        for r in rules {
            put_alarm_rule(&mut *tx, r).await?;
        }
        if !removed.is_empty() {
            sqlx::query("DELETE FROM alarm_rules WHERE project_id=$1 AND id=ANY($2)")
                .bind(project.id)
                .bind(removed)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        tx.commit().await.map_err(err)
    }
    async fn edit_tags(
        &self,
        p: Uuid,
        tags: &[TagDefinition],
        removed: &[String],
    ) -> Result<(), ScadaError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        if !removed.is_empty() {
            sqlx::query("DELETE FROM tags WHERE project_id=$1 AND id=ANY($2)")
                .bind(p)
                .bind(removed)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        for tag in tags {
            put_tags(&mut *tx, tag).await?;
        }
        tx.commit()
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        Ok(())
    }

    async fn delete_tag(&self, project: Uuid, id: &str) -> Result<(), ScadaError> {
        let res = sqlx::query("DELETE FROM tags WHERE id = $1 AND project_id=$2")
            .bind(id)
            .bind(project)
            .execute(&self.pool)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(ScadaError::NotFound(format!("tag '{id}'")));
        }
        Ok(())
    }

    async fn history_usage(&self, project: Uuid) -> Result<Vec<crate::HistoryUsage>, ScadaError> {
        sqlx::query_as("SELECT CASE WHEN starts_with(h.tag_id,$1) THEN substr(h.tag_id,length($1)+1) ELSE h.tag_id END AS tag_id,
            count(*) AS points,sum(pg_column_size(h))::bigint AS bytes FROM tag_history h
            WHERE starts_with(h.tag_id,$1) OR EXISTS (SELECT 1 FROM legacy_tag_owners l WHERE l.id=h.tag_id AND l.project_id=$2)
            GROUP BY 1").bind(crate::history_key(project,"")).bind(project).fetch_all(&self.pool).await.map_err(crate::storage_error)
    }

    async fn backfill(
        &self,
        project: Uuid,
        points: &[scada_core::TagPoint],
    ) -> Result<(), ScadaError> {
        use crate::storage_error;
        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        let target: Uuid =
            sqlx::query_scalar("SELECT id FROM scada_archive_target WHERE singleton FOR UPDATE")
                .fetch_one(&mut *tx)
                .await
                .map_err(storage_error)?;
        if target != self.archive_id {
            return Err(storage_error("归档库标识已变更，请重新连接"));
        }
        for pt in points {
            let n=sqlx::query("INSERT INTO tag_history(ts,tag_id,val_num,val_str,quality)
                SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM tag_history WHERE ts=$1 AND
                (tag_id=$2 OR (tag_id=$6 AND EXISTS (SELECT 1 FROM legacy_tag_owners WHERE id=$6 AND project_id=$7))))")
                .bind(pt.ts).bind(crate::history_key(project,&pt.tag_id))
                .bind(pt.value.as_f64()).bind(pt.value.as_str_val()).bind(pt.quality.to_i16())
                .bind(&pt.tag_id).bind(project).execute(&mut *tx).await.map_err(storage_error)?.rows_affected();
            if n != 1 {
                return Err(crate::conflict(pt));
            }
        }
        tx.commit().await.map_err(storage_error)
    }

    fn archive_id(&self) -> Option<Uuid> {
        Some(self.archive_id)
    }

    async fn append_history_batch(&self, batch: &crate::HistoryBatch) -> Result<(), ScadaError> {
        use crate::storage_error;
        let mut tx = self.pool.begin().await.map_err(storage_error)?;
        // A reconnect through the same endpoint can reach a different database.
        let target: Uuid =
            sqlx::query_scalar("SELECT id FROM scada_archive_target WHERE singleton")
                .fetch_one(&mut *tx)
                .await
                .map_err(storage_error)?;
        if target != self.archive_id {
            return Err(storage_error(
                "archive destination changed, restart to select the new database",
            ));
        }
        sqlx::query("INSERT INTO scada_archive_progress(source_id,project_id) VALUES($1,$2) ON CONFLICT DO NOTHING")
            .bind(batch.source).bind(batch.project).execute(&mut *tx).await.map_err(storage_error)?;
        let cursor:i64=sqlx::query_scalar("SELECT last_seq FROM scada_archive_progress WHERE source_id=$1 AND project_id=$2 FOR UPDATE")
            .bind(batch.source).bind(batch.project).fetch_one(&mut *tx).await.map_err(storage_error)?;
        if cursor >= batch.last_seq() {
            return tx.commit().await.map_err(storage_error);
        }
        let len = batch.len();
        let mut ts_list = Vec::with_capacity(len);
        let mut id_list = Vec::with_capacity(len);
        let mut num_list: Vec<Option<f64>> = Vec::with_capacity(len);
        let mut str_list: Vec<Option<String>> = Vec::with_capacity(len);
        let mut q_list = Vec::with_capacity(len);

        for pt in batch.newer_than(cursor) {
            ts_list.push(pt.ts);
            id_list.push(crate::history_key(batch.project, &pt.tag_id));
            num_list.push(pt.value.as_f64());
            str_list.push(pt.value.as_str_val());
            q_list.push(pt.quality.to_i16());
        }

        sqlx::query(
            "INSERT INTO tag_history (ts, tag_id, val_num, val_str, quality)
             SELECT * FROM UNNEST($1::timestamptz[], $2::text[], $3::float8[], $4::text[], $5::int2[])",
        )
        .bind(&ts_list)
        .bind(&id_list)
        .bind(&num_list)
        .bind(&str_list)
        .bind(&q_list)
        .execute(&mut *tx).await.map_err(storage_error)?;
        sqlx::query(
            "UPDATE scada_archive_progress SET last_seq=$3 WHERE source_id=$1 AND project_id=$2",
        )
        .bind(batch.source)
        .bind(batch.project)
        .bind(batch.last_seq())
        .execute(&mut *tx)
        .await
        .map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)
    }

    async fn prune_history(
        &self,
        project: Uuid,
        policy: &scada_core::history::Retention,
        now: DateTime<Utc>,
    ) -> Result<u64, ScadaError> {
        let Some(days) = policy.shortest() else {
            return Ok(0);
        };
        let horizon = now - chrono::Duration::days(days as i64);
        // Identify legacy rows through the migration's frozen ownership map.
        // Match the logical key, since compressed chunks have no stable row id.
        let result=sqlx::query(
            "WITH scoped AS (
                SELECT h.tag_id,h.ts,
                  CASE WHEN h.tag_id LIKE $1 || '%' THEN substr(h.tag_id,length($1)+1)
                       ELSE h.tag_id END AS raw_id
                FROM tag_history h
                WHERE h.ts < $3 AND (h.tag_id LIKE $1 || '%' OR
                  (position('/' in h.tag_id)=0 AND EXISTS (
                    SELECT 1 FROM legacy_tag_owners l WHERE l.project_id=$2 AND l.id=h.tag_id)))
             ), expired AS (
                SELECT tag_id,ts FROM scoped
                WHERE ts < $4::timestamptz - NULLIF(COALESCE(($5::jsonb ->> raw_id)::int,$6),0)*interval '24 hours'
                ORDER BY ts LIMIT $7
             )
             DELETE FROM tag_history h USING expired e
             WHERE h.tag_id=e.tag_id AND h.ts=e.ts AND h.ts<$3
               AND EXISTS (SELECT 1 FROM scada_archive_target WHERE singleton AND id=$8)"
        ).bind(format!("{project}/")).bind(project).bind(horizon).bind(now)
            .bind(sqlx::types::Json(&policy.days)).bind(policy.default_days as i32)
            .bind(crate::maintenance::PAGE as i64).bind(self.archive_id)
            .execute(&self.pool).await.map_err(crate::storage_error)?;
        Ok(result.rows_affected())
    }

    fn scan_history(
        &self,
        project: Uuid,
        id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> crate::trends::HistoryStream<'_> {
        use futures_util::StreamExt;
        sqlx::query(
            "SELECT ts,val_num,val_str,quality FROM tag_history
             WHERE tag_id=$3 AND ts BETWEEN $1 AND $2
             UNION ALL
             SELECT ts,val_num,val_str,quality FROM tag_history
             WHERE tag_id=$4 AND ts BETWEEN $1 AND $2
               AND EXISTS (SELECT 1 FROM legacy_tag_owners WHERE id=$4 AND project_id=$5)
             ORDER BY ts",
        )
        .bind(start)
        .bind(end)
        .bind(crate::history_key(project, id))
        .bind(id.to_owned())
        .bind(project)
        .fetch(&self.pool)
        .map(|row| row.map(history_point).map_err(crate::storage_error))
        .boxed()
    }

    async fn query_history(
        &self,
        project: Uuid,
        tag_id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<HistoryPoint>, ScadaError> {
        let rows = sqlx::query(
            "SELECT ts, val_num, val_str, quality
             FROM tag_history
             WHERE (tag_id = $1 OR (tag_id=$5 AND EXISTS (SELECT 1 FROM legacy_tag_owners WHERE id=$5 AND project_id=$6))) AND ts >= $2 AND ts <= $3
             ORDER BY ts DESC
             LIMIT $4",
        )
        .bind(crate::history_key(project,tag_id))
        .bind(start)
        .bind(end)
        .bind(limit.clamp(1, 5000)).bind(tag_id).bind(project)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        let mut points: Vec<_> = rows.into_iter().map(history_point).collect();
        points.reverse();
        Ok(points)
    }

    async fn record_audit(&self, entry: AuditLogEntry) -> Result<(), ScadaError> {
        sqlx::query(
            "INSERT INTO audit_logs (operator, action, target, payload, success, message)
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(entry.operator)
        .bind(entry.action)
        .bind(entry.target)
        .bind(entry.payload)
        .bind(entry.success)
        .bind(entry.message)
        .execute(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;
        Ok(())
    }

    async fn list_audits(
        &self,
        project: Option<Uuid>,
        filter: &crate::AuditFilter,
    ) -> Result<Vec<AuditLogRecord>, ScadaError> {
        let rows = sqlx::query(
            "SELECT id, ts, operator, action, target, payload, success, message
             FROM audit_logs WHERE payload->>'projectId' IS NOT DISTINCT FROM $2::text
                AND ($13::text IS NULL OR payload->>'deviceId'=$13)
                AND ($5::bigint IS NULL OR id<$5)
                AND ($6::timestamptz IS NULL OR ts>=$6)
                AND ($7::timestamptz IS NULL OR ts<=$7)
                AND ($8::text IS NULL OR operator=$8)
                AND ($9::text IS NULL OR action=$9)
                AND ($10::boolean IS NULL OR success=$10)
                AND ($12::text IS NULL OR payload->>'versionId'=$12 OR payload->>'backupVersionId'=$12)
                AND ($11::text IS NULL OR strpos(target,$11)>0)
                AND (
                ($3::text IS NULL AND $4::text IS NULL)
                OR payload->>'eventId'=$3
                OR (payload->>'ruleId'=$4 AND ($3 IS NULL OR payload->>'eventId' IS NULL))
             ) ORDER BY id DESC LIMIT $1",
        )
        .bind(filter.limit.unwrap_or(100).clamp(1, 500))
        .bind(project.map(|id| id.to_string()))
        .bind(filter.event_id.map(|v| v.to_string()))
        .bind(&filter.rule_id)
        .bind(filter.before_id)
        .bind(filter.start)
        .bind(filter.end)
        .bind(&filter.operator)
        .bind(&filter.action)
        .bind(filter.success)
        .bind(&filter.target)
        .bind(filter.version_id.map(|id|id.to_string()))
        .bind(&filter.device_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        Ok(rows
            .into_iter()
            .map(|r| AuditLogRecord {
                id: r.get("id"),
                ts: r.get("ts"),
                operator: r.get("operator"),
                action: r.get("action"),
                target: r.get("target"),
                payload: r.get("payload"),
                success: r.get("success"),
                message: r.get("message"),
            })
            .collect())
    }

    async fn list_alarm_rules(&self) -> Result<Vec<AlarmRule>, ScadaError> {
        let rows = sqlx::query(
            "SELECT id, project_id, name, tag_id, condition, threshold, severity, deadband, delay_secs, message, enabled, suppression, logic
             FROM alarm_rules ORDER BY id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let cond: String = r.get("condition");
                let sev: String = r.get("severity");
                AlarmRule {
                    logic: r
                        .get::<sqlx::types::Json<scada_core::AlarmLogic>, _>("logic")
                        .0,
                    suppression: r
                        .get::<Option<sqlx::types::Json<scada_core::AlarmSuppression>>, _>(
                            "suppression",
                        )
                        .map(|v| v.0),
                    id: r.get("id"),
                    project_id: r.get("project_id"),
                    name: r.get("name"),
                    tag_id: r.get("tag_id"),
                    condition: AlarmCondition::from_db(&cond),
                    threshold: r.get("threshold"),
                    severity: AlarmSeverity::from_db(&sev),
                    deadband: r.get("deadband"),
                    delay_secs: r.get("delay_secs"),
                    message: r.get("message"),
                    enabled: r.get("enabled"),
                }
            })
            .collect())
    }

    async fn save_alarm_rule(&self, rule: AlarmRule) -> Result<AlarmRule, ScadaError> {
        put_alarm_rule(&self.pool, &rule).await?;
        Ok(rule)
    }

    async fn delete_alarm_rule(&self, project: Uuid, id: &str) -> Result<(), ScadaError> {
        let res = sqlx::query("DELETE FROM alarm_rules WHERE id = $1 AND project_id=$2")
            .bind(id)
            .bind(project)
            .execute(&self.pool)
            .await
            .map_err(|e| ScadaError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(ScadaError::NotFound(format!("alarm rule '{id}'")));
        }
        Ok(())
    }

    fn alarm_history(
        &self,
        project: Uuid,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> crate::AlarmStream<'_> {
        use futures_util::StreamExt;
        sqlx::query("SELECT * FROM alarm_events WHERE project_id=$1 AND triggered_at BETWEEN $2 AND $3 ORDER BY triggered_at DESC,id DESC")
          .bind(project).bind(start).bind(end).fetch(&self.pool).map(|row|row.map(alarm_event).map_err(crate::storage_error)).boxed()
    }

    async fn load_open_alarms(&self, project: Uuid) -> Result<Vec<AlarmEvent>, ScadaError> {
        let rows=sqlx::query("SELECT * FROM alarm_events WHERE project_id=$1 AND state != 'cleared_acked' ORDER BY triggered_at").bind(project).fetch_all(&self.pool).await.map_err(|e|ScadaError::Storage(e.to_string()))?;
        Ok(rows.into_iter().map(alarm_event).collect())
    }

    async fn save_alarm_event(&self, project: Uuid, event: AlarmEvent) -> Result<(), ScadaError> {
        sqlx::query(
            "INSERT INTO alarm_events (id, rule_id, rule_name, tag_id, severity, state, message, trigger_value, triggered_at, acked_at, acked_by, cleared_at, project_id, detail)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             ON CONFLICT (id) DO UPDATE SET
               state = EXCLUDED.state,
               acked_at = EXCLUDED.acked_at,
               acked_by = EXCLUDED.acked_by,
               cleared_at = EXCLUDED.cleared_at, detail=EXCLUDED.detail WHERE alarm_events.project_id=EXCLUDED.project_id",
        )
        .bind(event.id)
        .bind(event.rule_id)
        .bind(event.rule_name)
        .bind(event.tag_id)
        .bind(event.severity.as_str())
        .bind(event.state.as_str())
        .bind(event.message)
        .bind(event.trigger_value)
        .bind(event.triggered_at)
        .bind(event.acked_at)
        .bind(event.acked_by)
        .bind(event.cleared_at).bind(project).bind(sqlx::types::Json(event.detail))
        .execute(&self.pool)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;
        Ok(())
    }
}

fn history_point(row: sqlx::postgres::PgRow) -> HistoryPoint {
    let number: Option<f64> = row.get("val_num");
    let text: Option<String> = row.get("val_str");
    HistoryPoint {
        ts: row.get("ts"),
        value: text
            .map(TagValue::String)
            .or_else(|| number.map(TagValue::Float))
            .unwrap_or(TagValue::Null),
        quality: TagQuality::from_i16(row.get("quality")),
    }
}

fn alarm_event(r: sqlx::postgres::PgRow) -> AlarmEvent {
    AlarmEvent {
        detail: r
            .get::<sqlx::types::Json<scada_core::AlarmDetail>, _>("detail")
            .0,
        id: r.get("id"),
        rule_id: r.get("rule_id"),
        rule_name: r.get("rule_name"),
        tag_id: r.get("tag_id"),
        state: scada_core::AlarmState::from_db(r.get("state")),
        severity: AlarmSeverity::from_db(r.get("severity")),
        trigger_value: r.get("trigger_value"),
        triggered_at: r.get("triggered_at"),
        acked_at: r.get("acked_at"),
        acked_by: r.get("acked_by"),
        cleared_at: r.get("cleared_at"),
        message: r.get("message"),
    }
}

async fn put_project<'a>(
    conn: impl sqlx::Executor<'a, Database = sqlx::Postgres>,
    project: &Project,
    now: DateTime<Utc>,
) -> Result<(), ScadaError> {
    sqlx::query(
            "INSERT INTO projects (id, name, group_name, description, status, settings, i18n, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name,
               group_name = EXCLUDED.group_name,
               description = EXCLUDED.description,
               status = EXCLUDED.status,
               settings = EXCLUDED.settings,
               i18n = EXCLUDED.i18n,
               updated_at = EXCLUDED.updated_at",
        )
        .bind(project.id)
        .bind(&project.name)
        .bind(&project.group_name)
        .bind(&project.description)
        .bind(&project.status)
        .bind(&project.settings)
        .bind(&project.i18n)
        .bind(project.created_at)
        .bind(now)
        .execute(conn)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;
    Ok(())
}
async fn put_screen<'a>(
    conn: impl sqlx::Executor<'a, Database = sqlx::Postgres>,
    screen: &Screen,
    now: DateTime<Utc>,
) -> Result<(), ScadaError> {
    sqlx::query(
            "INSERT INTO screens (id, project_id, name, folder, width, height, background, schema_version, content, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name,
               folder = EXCLUDED.folder,
               width = EXCLUDED.width,
               height = EXCLUDED.height,
               background = EXCLUDED.background,
               schema_version = EXCLUDED.schema_version,
               content = EXCLUDED.content,
               updated_at = EXCLUDED.updated_at",
        )
        .bind(screen.id)
        .bind(screen.project_id)
        .bind(&screen.name)
        .bind(&screen.folder)
        .bind(screen.width)
        .bind(screen.height)
        .bind(&screen.background)
        .bind(screen.schema_version)
        .bind(&screen.content)
        .bind(now)
        .execute(conn)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;
    Ok(())
}
async fn put_device<'a>(
    conn: impl sqlx::Executor<'a, Database = sqlx::Postgres>,
    dev: &DeviceConfig,
) -> Result<(), ScadaError> {
    sqlx::query(
        "INSERT INTO devices (id, project_id, name, driver_type, config, enabled, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, NOW())
             ON CONFLICT (project_id,id) DO UPDATE SET
               name = EXCLUDED.name,
               driver_type = EXCLUDED.driver_type,
               config = EXCLUDED.config,
               enabled = EXCLUDED.enabled,
               updated_at = NOW()",
    )
    .bind(&dev.id)
    .bind(dev.project_id)
    .bind(&dev.name)
    .bind(&dev.driver_type)
    .bind(&dev.config)
    .bind(dev.enabled)
    .execute(conn)
    .await
    .map_err(|e| ScadaError::Storage(e.to_string()))?;
    Ok(())
}
async fn put_tags<'a>(
    conn: impl sqlx::Executor<'a, Database = sqlx::Postgres>,
    tag: &TagDefinition,
) -> Result<(), ScadaError> {
    sqlx::query(
            "INSERT INTO tags (id, project_id, device_id, name, scope, group_name, data_type, udt_name, unit, address, writable,
                               poll_interval_ms, acquisition_mode, byte_order, min_value, max_value, deadband, archive, description, expression, initial_value, retain, numeric_config, acquisition_config, format_config, processing_config, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,NOW())
             ON CONFLICT (project_id,id) DO UPDATE SET
               retained_value = CASE WHEN EXCLUDED.retain AND tags.retain AND tags.data_type=EXCLUDED.data_type AND tags.scope=EXCLUDED.scope THEN tags.retained_value END,
               processing_config=EXCLUDED.processing_config, format_config=EXCLUDED.format_config, numeric_config=EXCLUDED.numeric_config, acquisition_config=EXCLUDED.acquisition_config,
               expression=EXCLUDED.expression, initial_value=EXCLUDED.initial_value, retain=EXCLUDED.retain,
               device_id = EXCLUDED.device_id,
               name = EXCLUDED.name,
               scope = EXCLUDED.scope,
               group_name = EXCLUDED.group_name,
               data_type = EXCLUDED.data_type,
               udt_name = EXCLUDED.udt_name,
               unit = EXCLUDED.unit,
               address = EXCLUDED.address,
               writable = EXCLUDED.writable,
               poll_interval_ms = EXCLUDED.poll_interval_ms,
               acquisition_mode = EXCLUDED.acquisition_mode,
               byte_order = EXCLUDED.byte_order,
               min_value = EXCLUDED.min_value,
               max_value = EXCLUDED.max_value,
               deadband = EXCLUDED.deadband,
               archive = EXCLUDED.archive,
               description = EXCLUDED.description,
               updated_at = NOW()",
        )
        .bind(&tag.id)
        .bind(tag.project_id)
        .bind(&tag.device_id)
        .bind(&tag.name)
        .bind(&tag.scope)
        .bind(&tag.group_name)
        .bind(tag.data_type.as_str())
        .bind(&tag.udt_name)
        .bind(&tag.unit)
        .bind(&tag.address)
        .bind(tag.writable)
        .bind(tag.poll_interval_ms)
        .bind(&tag.acquisition_mode)
        .bind(&tag.byte_order)
        .bind(tag.min_value)
        .bind(tag.max_value)
        .bind(tag.deadband)
        .bind(tag.archive)
        .bind(&tag.description)
        .bind(&tag.expression).bind(tag.initial_value.as_ref().map(Json)).bind(tag.retain).bind(tag.numeric.map(Json)).bind(tag.acquisition.as_ref().map(Json)).bind(tag.format.as_ref().map(Json)).bind(Json(&tag.processing))
        .execute(conn)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;
    Ok(())
}
async fn put_alarm_rule<'a>(
    conn: impl sqlx::Executor<'a, Database = sqlx::Postgres>,
    rule: &AlarmRule,
) -> Result<(), ScadaError> {
    sqlx::query(
            "INSERT INTO alarm_rules (id, project_id, name, tag_id, condition, threshold, severity, deadband, delay_secs, message, enabled, suppression, logic)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             ON CONFLICT (project_id,id) DO UPDATE SET
               name = EXCLUDED.name,
               tag_id = EXCLUDED.tag_id,
               condition = EXCLUDED.condition,
               threshold = EXCLUDED.threshold,
               severity = EXCLUDED.severity,
               deadband = EXCLUDED.deadband,
               delay_secs = EXCLUDED.delay_secs,
               suppression=EXCLUDED.suppression,
               logic=EXCLUDED.logic,
               message = EXCLUDED.message,
               enabled = EXCLUDED.enabled",
        )
        .bind(&rule.id)
        .bind(rule.project_id)
        .bind(&rule.name)
        .bind(&rule.tag_id)
        .bind(rule.condition.as_str())
        .bind(rule.threshold)
        .bind(rule.severity.as_str())
        .bind(rule.deadband)
        .bind(rule.delay_secs)
        .bind(&rule.message)
        .bind(rule.enabled).bind(rule.suppression.as_ref().map(sqlx::types::Json)).bind(sqlx::types::Json(&rule.logic))
        .execute(conn)
        .await
        .map_err(|e| ScadaError::Storage(e.to_string()))?;
    Ok(())
}
