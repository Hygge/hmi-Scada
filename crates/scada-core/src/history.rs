use crate::ScadaError;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum SampleClock {
    Interval(u64),
    Daily(u32),
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ArchiveFilter {
    pub condition: Option<(String, bool)>,
    pub compression: Option<(f64, u64)>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Trigger {
    Paused,
    Cycle(u64),
    Change(f64),
    Scheduled(Vec<u32>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Retention {
    pub default_days: u32,
    pub days: HashMap<String, u32>,
    pub disk_warning_percent: u8,
}

impl Default for Retention {
    fn default() -> Self {
        Self {
            default_days: 0,
            days: HashMap::new(),
            disk_warning_percent: 85,
        }
    }
}

#[derive(Clone, Default, Debug, PartialEq)]
pub struct HistoryPolicy {
    pub filters: HashMap<String, ArchiveFilter>,
    pub triggers: HashMap<String, Trigger>,
    pub retention: Retention,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    #[serde(default)]
    history_groups: Vec<Group>,
    #[serde(default)]
    retention_days: u32,
    #[serde(rename = "archiveBudgetMiB")]
    archive_budget_mi_b: Option<u32>,
    disk_warning_percent: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    enabled: Option<bool>,
    id: String,
    tag_ids: Vec<String>,
    archive_interval_ms: u64,
    retention_days: u32,
    trigger_mode: String,
    #[serde(default)]
    archive_deadband: f64,
    schedule_times: Option<Vec<String>>,
    condition_tag_id: Option<String>,
    condition_value: Option<bool>,
    compression_enabled: Option<bool>,
    compression_tolerance: Option<f64>,
    compression_max_secs: Option<u64>,
}

impl HistoryPolicy {
    pub fn validate_conditions(
        settings: &serde_json::Value,
        tags: &std::collections::BTreeMap<String, crate::TagDefinition>,
    ) -> Result<(), ScadaError> {
        for group in settings["historyGroups"].as_array().into_iter().flatten() {
            if let Some(id) = group["conditionTagId"].as_str().filter(|s| !s.is_empty())
                && tags
                    .get(id)
                    .is_none_or(|t| t.data_type != crate::TagDataType::Bool)
            {
                return Err(ScadaError::Validation(format!(
                    "归档条件 {id} 必须绑定已存在的布尔变量"
                )));
            }
        }
        Ok(())
    }

    pub fn parse(settings: &serde_json::Value) -> Result<Self, ScadaError> {
        let invalid = |msg: &str| ScadaError::Validation(msg.into());
        let s: Settings = serde_json::from_value(settings.clone())
            .map_err(|e| invalid(&format!("历史配置格式无效 {e}")))?;
        let mut policy = Self::default();
        if s.archive_budget_mi_b.unwrap_or_default() > 1_000_000_000 {
            return Err(invalid("工程容量预算超出范围"));
        }
        let threshold = s.disk_warning_percent.unwrap_or(85);
        if !(1..=100).contains(&threshold) || s.retention_days > 36500 {
            return Err(invalid("磁盘预警范围为 1–100%，保留天数范围为 0–36500"));
        }
        policy.retention.default_days = s.retention_days;
        policy.retention.disk_warning_percent = threshold;
        let mut ids = HashSet::new();
        for g in s.history_groups {
            if g.id.trim().is_empty() || !ids.insert(g.id) {
                return Err(invalid("历史组 ID 不能为空或重复"));
            }
            if g.retention_days > 36500
                || !(100..=86400000).contains(&g.archive_interval_ms)
                || !g.archive_deadband.is_finite()
                || g.archive_deadband < 0.0
            {
                return Err(invalid(
                    "历史组周期应为 100–86400000 ms，死区非负，保留天数为 0–36500",
                ));
            }
            let trigger = match g.trigger_mode.as_str() {
                "cycle" => Trigger::Cycle(g.archive_interval_ms),
                "scheduled" => {
                    let times = g.schedule_times.unwrap_or_default();
                    if !(1..=24).contains(&times.len()) {
                        return Err(invalid("每天应设置 1–24 个归档时刻"));
                    }
                    let mut slots = Vec::new();
                    for time in times {
                        let t = chrono::NaiveTime::parse_from_str(&time, "%H:%M:%S")
                            .or_else(|_| chrono::NaiveTime::parse_from_str(&time, "%H:%M"))
                            .map_err(|_| invalid("归档时刻应为 HH:mm 或 HH:mm:ss"))?;
                        let slot =
                            (chrono::Timelike::num_seconds_from_midnight(&t) + 57600) % 86400;
                        if slots.contains(&slot) || chrono::Timelike::nanosecond(&t) > 0 {
                            return Err(invalid("归档时刻重复或无效"));
                        }
                        slots.push(slot);
                    }
                    Trigger::Scheduled(slots)
                }
                "cov" => Trigger::Change(g.archive_deadband),
                _ => return Err(invalid("未知归档触发模式")),
            };
            let tolerance = g.compression_tolerance.unwrap_or_default();
            let seconds = g.compression_max_secs.unwrap_or(300);
            if tolerance < 0.0 || !tolerance.is_finite() || !(1..=86400).contains(&seconds) {
                return Err(invalid("压缩容差应非负，最大间隔为 1–86400 秒"));
            }
            let filter = ArchiveFilter {
                condition: g
                    .condition_tag_id
                    .filter(|s| !s.is_empty())
                    .map(|id| (id, g.condition_value.unwrap_or(true))),
                compression: (g.compression_enabled == Some(true)
                    && !matches!(trigger, Trigger::Scheduled(_)))
                .then_some((tolerance, seconds)),
            };
            let trigger = if g.enabled == Some(false) {
                Trigger::Paused
            } else {
                trigger
            };
            for id in g.tag_ids {
                if id.trim().is_empty() || id.contains('/') {
                    return Err(invalid("无效的历史变量 ID"));
                }
                // Historical group lists could overlap. The first group owns both policies.
                if policy.triggers.contains_key(&id) {
                    continue;
                }
                if filter != ArchiveFilter::default() {
                    policy.filters.insert(id.clone(), filter.clone());
                }
                policy.triggers.insert(id.clone(), trigger.clone());
                policy.retention.days.entry(id).or_insert(g.retention_days);
            }
        }
        policy
            .retention
            .days
            .retain(|_, days| *days != s.retention_days);
        Ok(policy)
    }
}

impl Retention {
    pub fn shortest(&self) -> Option<u32> {
        self.days
            .values()
            .copied()
            .chain([self.default_days])
            .filter(|n| *n > 0)
            .min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn schedule_is_beijing_time_and_does_not_compress_snapshots() {
        let mut settings = json!({"historyGroups":[{"id":"a","tagIds":["pv"],"archiveIntervalMs":1000,"triggerMode":"scheduled","retentionDays":0,
            "scheduleTimes":["08:00","00:01:01"],"compressionEnabled":true}]});
        let policy = HistoryPolicy::parse(&settings).unwrap();
        assert_eq!(policy.triggers["pv"], Trigger::Scheduled(vec![0, 57661]));
        assert!(policy.filters.is_empty());
        for times in [json!([]), json!(["08:00", "08:00:00"]), json!(["24:00"])] {
            settings["historyGroups"][0]["scheduleTimes"] = times;
            assert!(HistoryPolicy::parse(&settings).is_err());
        }
    }

    #[test]
    fn first_match_owns_both_trigger_and_retention() {
        let policy=HistoryPolicy::parse(&json!({
            "retentionDays":60,"diskWarningPercent":92,
            "historyGroups":[
                {"id":"one","tagIds":["t"],"triggerMode":"cov","archiveDeadband":0.25,"archiveIntervalMs":500,"retentionDays":0},
                {"id":"two","tagIds":["t","u"],"triggerMode":"cycle","archiveIntervalMs":1000,"retentionDays":30}
            ]
        })).unwrap();
        assert_eq!(policy.triggers["t"], Trigger::Change(0.25));
        assert_eq!(policy.triggers["u"], Trigger::Cycle(1000));
        assert_eq!(policy.retention.days["t"], 0);
        assert_eq!(policy.retention.shortest(), Some(30));
        assert_eq!(policy.retention.default_days, 60);
        assert_eq!(policy.retention.disk_warning_percent, 92);
        assert_eq!(
            HistoryPolicy::parse(&json!({}))
                .unwrap()
                .retention
                .shortest(),
            None
        );
    }
}
