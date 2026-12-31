pub mod archive;
pub mod maintenance;
pub mod memory;
pub mod sqlite;
pub mod trends;
pub use archive::{Archive, HistoryBatch};
pub mod postgres;

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use scada_core::{
    AlarmEvent, AlarmRule, AuditLogEntry, AuditLogRecord, DeviceConfig, HistoryPoint, Project,
    ScadaError, Screen, TagDefinition,
};

use tracing::info;
use uuid::Uuid;

#[derive(serde::Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct HistoryUsage {
    pub tag_id: String,
    pub points: i64,
    pub bytes: i64,
}

fn conflict(pt: &scada_core::TagPoint) -> ScadaError {
    ScadaError::Validation(format!(
        "{} 在 {} 已有历史记录，整批未写入",
        pt.tag_id, pt.ts
    ))
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditFilter {
    pub device_id: Option<String>,
    pub version_id: Option<Uuid>,
    pub before_id: Option<i64>,
    pub start: Option<DateTime<Utc>>,
    pub end: Option<DateTime<Utc>>,
    pub operator: Option<String>,
    pub action: Option<String>,
    pub success: Option<bool>,
    pub target: Option<String>,
    pub limit: Option<i64>,
    pub rule_id: Option<String>,
    pub event_id: Option<Uuid>,
}

pub type AlarmStream<'a> = futures_util::stream::BoxStream<'a, Result<AlarmEvent, ScadaError>>;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPackage {
    pub format_version: u32,
    pub project: Project,
    pub screens: Vec<Screen>,
    pub devices: Vec<DeviceConfig>,
    pub tags: Vec<TagDefinition>,
    pub alarm_rules: Vec<AlarmRule>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    #[serde(default)]
    pub release_no: Option<u64>,
    #[serde(default)]
    pub revision: Option<String>,
    pub id: Uuid,
    pub kind: String,
    pub note: String,
    pub author: String,
    pub created_at: DateTime<Utc>,
}

#[async_trait]
pub trait Storage: Send + Sync {
    /// Replace configuration only. Caller holds the project write lock.
    /// Apply a validated point rename together with all changed bindings and retained value.
    async fn rename_tag(
        &self,
        data: &ProjectPackage,
        old: &str,
        new: &str,
    ) -> Result<(), ScadaError>;
    async fn install_package(&self, data: &ProjectPackage) -> Result<(), ScadaError>;
    async fn save_version(
        &self,
        meta: &VersionInfo,
        data: &ProjectPackage,
    ) -> Result<(), ScadaError>;
    async fn versions(&self, project: Uuid) -> Result<Vec<VersionInfo>, ScadaError>;
    async fn version(&self, project: Uuid, version: Uuid) -> Result<ProjectPackage, ScadaError>;
    async fn accounts(&self) -> Result<Vec<serde_json::Value>, ScadaError>;
    async fn store_account(
        &self,
        name: &str,
        account: Option<serde_json::Value>,
    ) -> Result<(), ScadaError>;
    fn backend_name(&self) -> &'static str;

    async fn list_projects(&self) -> Result<Vec<Project>, ScadaError>;
    async fn get_project(&self, id: Uuid) -> Result<Project, ScadaError>;
    async fn save_project(&self, project: Project) -> Result<Project, ScadaError>;
    async fn delete_project(&self, id: Uuid) -> Result<(), ScadaError>;

    async fn list_screens(&self, project: Uuid) -> Result<Vec<Screen>, ScadaError>;
    async fn get_screen(&self, id: Uuid) -> Result<Screen, ScadaError>;
    async fn save_screen(&self, screen: Screen) -> Result<Screen, ScadaError>;
    async fn delete_screen(&self, id: Uuid) -> Result<(), ScadaError>;

    async fn list_devices(&self) -> Result<Vec<DeviceConfig>, ScadaError>;
    async fn save_device(&self, device: DeviceConfig) -> Result<DeviceConfig, ScadaError>;
    async fn delete_device(&self, project: Uuid, id: &str) -> Result<(), ScadaError>;
    async fn retained(
        &self,
        project: Uuid,
    ) -> Result<std::collections::HashMap<String, scada_core::TagValue>, ScadaError>;
    async fn retain_value(
        &self,
        project: Uuid,
        id: &str,
        value: &scada_core::TagValue,
    ) -> Result<(), ScadaError>;
    async fn commit_structure(
        &self,
        project: &Project,
        tags: &[TagDefinition],
        rules: &[AlarmRule],
        removed: &[String],
    ) -> Result<(), ScadaError>;
    async fn edit_tags(
        &self,
        project: Uuid,
        tags: &[TagDefinition],
        removed: &[String],
    ) -> Result<(), ScadaError>;
    async fn list_tags(&self) -> Result<Vec<TagDefinition>, ScadaError>;
    async fn save_tag(&self, tag: TagDefinition) -> Result<TagDefinition, ScadaError>;
    async fn save_tags(&self, tags: &[TagDefinition]) -> Result<(), ScadaError>;
    fn alarm_history(
        &self,
        project: Uuid,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> AlarmStream<'_>;
    async fn load_open_alarms(&self, project: Uuid) -> Result<Vec<AlarmEvent>, ScadaError>;
    async fn delete_tag(&self, project: Uuid, id: &str) -> Result<(), ScadaError>;

    async fn backfill(
        &self,
        project: Uuid,
        points: &[scada_core::TagPoint],
    ) -> Result<(), ScadaError>;
    async fn history_usage(&self, project: Uuid) -> Result<Vec<HistoryUsage>, ScadaError>;
    fn archive_id(&self) -> Option<Uuid>;
    async fn append_history_batch(&self, batch: &HistoryBatch) -> Result<(), ScadaError>;
    /// Delete one bounded page of expired, already committed history.
    async fn prune_history(
        &self,
        project: Uuid,
        policy: &scada_core::history::Retention,
        now: DateTime<Utc>,
    ) -> Result<u64, ScadaError>;
    /// Ordered, uncapped range scan for trend reduction and CSV export.
    fn scan_history(
        &self,
        project: Uuid,
        id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> trends::HistoryStream<'_>;

    async fn query_history(
        &self,
        project: Uuid,
        tag_id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<HistoryPoint>, ScadaError>;

    async fn record_audit(&self, entry: AuditLogEntry) -> Result<(), ScadaError>;
    async fn list_audits(
        &self,
        project: Option<Uuid>,
        filter: &AuditFilter,
    ) -> Result<Vec<AuditLogRecord>, ScadaError>;

    async fn list_alarm_rules(&self) -> Result<Vec<AlarmRule>, ScadaError>;
    async fn save_alarm_rule(&self, rule: AlarmRule) -> Result<AlarmRule, ScadaError>;
    async fn delete_alarm_rule(&self, project: Uuid, id: &str) -> Result<(), ScadaError>;
    async fn save_alarm_event(&self, project: Uuid, event: AlarmEvent) -> Result<(), ScadaError>;
}

// Keep demo startup values in the portable configuration, including copies of the project.
fn demo_tags() -> Vec<TagDefinition> {
    let mut tags = scada_core::seed::default_tags();
    for t in &mut tags {
        t.initial_value = match t.id.as_str() {
            "MEM.AUTO_MODE" => Some(scada_core::TagValue::Bool(true)),
            "SHARED.PLANT_SETPOINT" => Some(scada_core::TagValue::Float(0.65)),
            _ => None,
        };
    }
    tags
}

pub fn history_key(project: Uuid, tag: &str) -> String {
    format!("{project}/{tag}")
}

fn storage_error(e: impl std::fmt::Display) -> ScadaError {
    ScadaError::Storage(e.to_string())
}

pub async fn init_storage(
    mode: &str,
    database_url: Option<&str>,
    dir: &Path,
) -> Result<Arc<dyn Storage>, ScadaError> {
    use postgres::PgTimescaleStorage;
    match (mode, database_url) {
        ("memory", _) => Ok(Arc::new(memory::MemoryStorage::new_with_seed())),
        ("sqlite", _) | ("auto", None) => {
            let db = sqlite::SqliteStorage::open(&dir.join("scada.sqlite3")).await?;
            info!("connected to local SQLite storage");
            Ok(Arc::new(db))
        }
        ("postgres" | "auto", Some(url)) => {
            let pool = PgTimescaleStorage::connect(url).await?;
            let db = PgTimescaleStorage::migrate(pool).await?;
            info!("connected to PostgreSQL + TimescaleDB storage");
            Ok(Arc::new(db))
        }
        ("postgres", None) => Err(storage_error("DATABASE_URL is required in postgres mode")),
        _ => Err(storage_error("invalid SCADA_STORAGE_MODE")),
    }
}
