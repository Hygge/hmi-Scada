use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum ScadaError {
    #[error("resource not found: {0}")]
    NotFound(String),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("permission denied: {0}")]
    Forbidden(String),
    #[error("driver error: {0}")]
    Driver(String),
    #[error("storage error: {0}")]
    Storage(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TagDataType {
    #[serde(alias = "i16")]
    Int16,
    #[serde(alias = "u16")]
    Uint16,
    #[serde(alias = "i32")]
    Int32,
    #[serde(alias = "u32")]
    Uint32,
    #[serde(alias = "i64")]
    Int64,
    #[serde(alias = "u64")]
    Uint64,
    #[serde(alias = "f32")]
    Float32,
    #[serde(alias = "f64")]
    Float64,
    Float,
    Int,
    Bool,
    String,
    Datetime,
    Struct,
}

impl TagDataType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Int16 => "int16",
            Self::Uint16 => "uint16",
            Self::Int32 => "int32",
            Self::Uint32 => "uint32",
            Self::Int64 => "int64",
            Self::Uint64 => "uint64",
            Self::Float32 => "float32",
            Self::Float64 => "float64",
            Self::Float => "float",
            Self::Int => "int",
            Self::Bool => "bool",
            Self::String => "string",
            Self::Datetime => "datetime",
            Self::Struct => "struct",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "int16" => Self::Int16,
            "uint16" => Self::Uint16,
            "int32" => Self::Int32,
            "uint32" => Self::Uint32,
            "int64" => Self::Int64,
            "uint64" => Self::Uint64,
            "float32" => Self::Float32,
            "float64" => Self::Float64,
            "int" => Self::Int,
            "bool" => Self::Bool,
            "string" => Self::String,
            "datetime" => Self::Datetime,
            "struct" => Self::Struct,
            _ => Self::Float,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TagQuality {
    Good = 0,
    Uncertain = 1,
    Bad = 2,
}

impl TagQuality {
    pub fn to_i16(self) -> i16 {
        self as i16
    }

    pub fn from_i16(v: i16) -> Self {
        match v {
            0 => Self::Good,
            1 => Self::Uncertain,
            _ => Self::Bad,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TagValue {
    Bool(bool),
    Int(i64),
    Float(f64),
    String(String),
    Null,
}

impl TagValue {
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Float(v) => Some(*v),
            Self::Int(v) => Some(*v as f64),
            Self::Bool(v) => Some(if *v { 1.0 } else { 0.0 }),
            Self::String(s) => s.parse::<f64>().ok(),
            Self::Null => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(v) => Some(*v),
            Self::Int(v) => Some(*v != 0),
            Self::Float(v) => Some(*v != 0.0),
            Self::String(s) => match s.to_ascii_lowercase().as_str() {
                "true" | "1" | "on" => Some(true),
                "false" | "0" | "off" => Some(false),
                _ => None,
            },
            Self::Null => None,
        }
    }

    pub fn as_str_val(&self) -> Option<String> {
        match self {
            Self::String(s) => Some(s.clone()),
            _ => None,
        }
    }

    pub fn exceeds_deadband(&self, other: &Self, deadband: f64) -> bool {
        if deadband <= 0.0 {
            return self != other;
        }
        match (self.as_f64(), other.as_f64()) {
            (Some(a), Some(b)) => (a - b).abs() >= deadband,
            _ => self != other,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagPoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_value: Option<TagValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<SampleDetails>>,
    pub tag_id: String,
    pub value: TagValue,
    pub ts: DateTime<Utc>,
    pub quality: TagQuality,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: Uuid,
    pub name: String,
    pub group_name: String,
    pub description: String,
    pub status: String, // "running" | "stopped"
    pub settings: serde_json::Value,
    pub i18n: serde_json::Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectRequest {
    pub name: String,
    pub group_name: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectRequest {
    pub name: String,
    pub group_name: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub settings: Option<serde_json::Value>,
    pub i18n: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceConfig {
    pub id: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    pub name: String,
    pub driver_type: String,
    pub config: serde_json::Value,
    pub enabled: bool,
}

fn default_scope() -> String {
    "external".to_string()
}

fn default_poll_interval() -> i32 {
    500
}

fn default_acq_mode() -> String {
    "service".to_string()
}

fn default_byte_order() -> String {
    "ABCD".to_string()
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextEncoding {
    #[default]
    Utf8,
    Ascii,
    Gbk,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TagFormat {
    pub encoding: TextEncoding,
    pub labels: std::collections::BTreeMap<String, String>,
    pub time_unit: String,
    pub utc: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagDefinition {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub processing: Vec<crate::processing::Step>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<TagFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub numeric: Option<crate::NumericConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acquisition: Option<Acquisition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_value: Option<TagValue>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retain: bool,
    pub id: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    pub device_id: String,
    pub name: String,
    #[serde(default = "default_scope")]
    pub scope: String, // "external" | "internal" | "shared" | "system"
    #[serde(default)]
    pub group_name: String,
    pub data_type: TagDataType,
    #[serde(default)]
    pub udt_name: Option<String>,
    pub unit: String,
    pub address: String,
    pub writable: bool,
    #[serde(default = "default_poll_interval")]
    pub poll_interval_ms: i32,
    #[serde(default = "default_acq_mode")]
    pub acquisition_mode: String, // "service" | "on_demand" | "cov"
    #[serde(default = "default_byte_order")]
    pub byte_order: String, // "ABCD" | "CDAB" | "BADC" | "DCBA"
    pub min_value: Option<f64>,
    pub max_value: Option<f64>,
    pub deadband: f64,
    pub archive: bool,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagWithSnapshot {
    #[serde(flatten)]
    pub definition: TagDefinition,
    pub current: Option<TagPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Screen {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    #[serde(default = "default_folder")]
    pub folder: String,
    pub width: i32,
    pub height: i32,
    pub background: String,
    pub schema_version: i32,
    pub content: serde_json::Value,
    pub updated_at: DateTime<Utc>,
}

fn default_folder() -> String {
    "主画面".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateScreenRequest {
    pub project_id: Option<Uuid>,
    pub name: String,
    pub folder: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub background: Option<String>,
    pub content: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateScreenRequest {
    /// Version seen by the editor. Legacy clients may omit this field.
    pub expected_updated_at: Option<DateTime<Utc>>,
    pub name: String,
    pub folder: Option<String>,
    pub width: i32,
    pub height: i32,
    pub background: String,
    pub schema_version: Option<i32>,
    pub content: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagRequest {
    pub value: TagValue,
    pub operator: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTagResponse {
    pub elapsed_ms: u64,
    pub feedback: Option<TagPoint>,
    pub tag_id: String,
    pub accepted: bool,
    pub value: TagValue,
    pub ts: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPoint {
    pub ts: DateTime<Utc>,
    pub value: TagValue,
    pub quality: TagQuality,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogEntry {
    pub operator: String,
    pub action: String,
    pub target: String,
    pub payload: serde_json::Value,
    pub success: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogRecord {
    pub id: i64,
    pub ts: DateTime<Utc>,
    pub operator: String,
    pub action: String,
    pub target: String,
    pub payload: serde_json::Value,
    pub success: bool,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlarmSeverity {
    Info,
    Warning,
    Critical,
}

impl AlarmSeverity {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warning => "warning",
            Self::Critical => "critical",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "critical" => Self::Critical,
            "info" => Self::Info,
            _ => Self::Warning,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlarmCondition {
    HighHigh,
    High,
    Low,
    LowLow,
    Bit,
    RateRise,
    RateFall,
    RateChange,
    Gt,
    Gte,
    Lt,
    Lte,
    EqBool,
    CommBad,
}

impl AlarmCondition {
    pub fn is_rate(self) -> bool {
        matches!(self, Self::RateRise | Self::RateFall | Self::RateChange)
    }
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::HighHigh => "high_high",
            Self::High => "high",
            Self::Low => "low",
            Self::LowLow => "low_low",
            Self::Bit => "bit",
            Self::RateRise => "rate_rise",
            Self::RateFall => "rate_fall",
            Self::RateChange => "rate_change",
            Self::Gt => "gt",
            Self::Gte => "gte",
            Self::Lt => "lt",
            Self::Lte => "lte",
            Self::EqBool => "eq_bool",
            Self::CommBad => "comm_bad",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "high_high" => Self::HighHigh,
            "high" => Self::High,
            "low" => Self::Low,
            "low_low" => Self::LowLow,
            "bit" => Self::Bit,
            "rate_rise" => Self::RateRise,
            "rate_fall" => Self::RateFall,
            "rate_change" => Self::RateChange,
            "gt" => Self::Gt,
            "gte" => Self::Gte,
            "lt" => Self::Lt,
            "lte" => Self::Lte,
            "eq_bool" => Self::EqBool,
            _ => Self::CommBad,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlarmState {
    ActiveUnacked,
    ActiveAcked,
    ClearedUnacked,
    ClearedAcked,
}

impl AlarmState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ActiveUnacked => "active_unacked",
            Self::ActiveAcked => "active_acked",
            Self::ClearedUnacked => "cleared_unacked",
            Self::ClearedAcked => "cleared_acked",
        }
    }

    pub fn from_db(s: &str) -> Self {
        match s {
            "active_unacked" => Self::ActiveUnacked,
            "active_acked" => Self::ActiveAcked,
            "cleared_unacked" => Self::ClearedUnacked,
            _ => Self::ClearedAcked,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlarmSuppression {
    pub operator: String,
    pub reason: String,
    pub started_at: DateTime<Utc>,
    pub until: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlarmLogic {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold_tag_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inhibit_tag_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bit_index: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlarmRule {
    #[serde(flatten)]
    pub logic: AlarmLogic,
    #[serde(default)]
    pub suppression: Option<AlarmSuppression>,
    pub id: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    pub name: String,
    pub tag_id: String,
    pub condition: AlarmCondition,
    pub threshold: Option<f64>,
    pub severity: AlarmSeverity,
    pub deadband: f64,
    pub delay_secs: i32,
    pub message: String,
    pub enabled: bool,
}

impl AlarmRule {
    pub fn inputs(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.tag_id.as_str())
            .chain(self.logic.threshold_tag_id.as_deref())
            .chain(self.logic.inhibit_tag_id.as_deref())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlarmEvent {
    #[serde(default)]
    pub detail: AlarmDetail,
    pub id: Uuid,
    pub rule_id: String,
    pub rule_name: String,
    pub tag_id: String,
    pub severity: AlarmSeverity,
    pub state: AlarmState,
    pub message: String,
    pub trigger_value: String,
    pub triggered_at: DateTime<Utc>,
    pub acked_at: Option<DateTime<Utc>>,
    pub acked_by: Option<String>,
    pub cleared_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckAlarmRequest {
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlarmDetail {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_notice: Option<GroupNotice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_threshold: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_value: Option<String>,
    pub rule: Option<AlarmRule>,
    pub clear_reason: Option<String>,
    pub clear_value: Option<String>,
    pub ack_note: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GroupNotice {
    pub groups: Vec<String>,
    pub popup: bool,
    pub sound: bool,
    pub storm_starts: Vec<String>,
    pub storm_until: std::collections::BTreeMap<String, DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct AlarmGroupPolicy {
    pub storm_enabled: bool,
    pub window_secs: i64,
    pub storm_count: usize,
    pub min_severity: AlarmSeverity,
    pub popup: bool,
    pub sound: bool,
    pub cooldown_secs: i64,
}
impl Default for AlarmGroupPolicy {
    fn default() -> Self {
        Self {
            storm_enabled: true,
            window_secs: 60,
            storm_count: 10,
            min_severity: AlarmSeverity::Warning,
            popup: false,
            sound: false,
            cooldown_secs: 30,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WsClientMessage {
    Subscribe {
        #[serde(rename = "tagIds")]
        tag_ids: Vec<String>,
    },
    Unsubscribe {
        #[serde(rename = "tagIds")]
        tag_ids: Vec<String>,
    },
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum WsServerMessage {
    Ready,
    Refresh,
    ProjectDeleted,
    Snapshot { points: Vec<TagPoint> },
    Batch { points: Vec<TagPoint> },
    AlarmUpdate { event: AlarmEvent },
    Pong,
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Acquisition {
    pub validity_ms: u64,
    pub keep_last: bool,
    pub condition_tag_id: String,
    pub write_when: String,
    pub feedback: Option<Feedback>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Feedback {
    #[serde(default)]
    pub tag_id: String,
    pub timeout_ms: u64,
    #[serde(default)]
    pub tolerance: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SampleDetails {
    pub reason: String,
    pub source_ts: Option<DateTime<Utc>>,
    pub received_at: Option<DateTime<Utc>>,
    pub last_good_at: Option<DateTime<Utc>>,
    pub changed_at: Option<DateTime<Utc>>,
    pub failures: u32,
}
