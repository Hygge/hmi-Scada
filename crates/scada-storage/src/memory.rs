use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use dashmap::DashMap;
use scada_core::seed::{
    default_alarm_rules, default_devices, default_projects, default_screen, detail_screen,
};
use scada_core::{
    AlarmEvent, AlarmRule, AuditLogEntry, AuditLogRecord, DeviceConfig, HistoryPoint, Project,
    ScadaError, Screen, TagDefinition,
};
use uuid::Uuid;

use crate::Storage;

const MAX_POINTS_PER_TAG: usize = 3600;

/// 仅用于显式选择的临时演示和测试。
pub struct MemoryStorage {
    retained: DashMap<(Uuid, String), scada_core::TagValue>,
    versions: Mutex<Vec<(crate::VersionInfo, crate::ProjectPackage)>>,
    projects: DashMap<Uuid, Project>,
    screens: DashMap<Uuid, Screen>,
    devices: DashMap<(Uuid, String), DeviceConfig>,
    tags: DashMap<(Uuid, String), TagDefinition>,
    alarm_rules: DashMap<(Uuid, String), AlarmRule>,
    alarm_events: DashMap<(Uuid, Uuid), AlarmEvent>,
    history_lock: Mutex<()>,
    history: DashMap<String, VecDeque<HistoryPoint>>,
    accounts: DashMap<String, serde_json::Value>,
    audits: Mutex<VecDeque<AuditLogRecord>>,
    audit_seq: AtomicI64,
}

impl MemoryStorage {
    pub fn new_with_seed() -> Self {
        let storage = Self {
            retained: Default::default(),
            versions: Default::default(),
            projects: DashMap::new(),
            screens: DashMap::new(),
            devices: DashMap::new(),
            tags: DashMap::new(),
            alarm_rules: DashMap::new(),
            alarm_events: DashMap::new(),
            history_lock: Default::default(),
            history: DashMap::new(),
            accounts: DashMap::new(),
            audits: Mutex::new(VecDeque::with_capacity(500)),
            audit_seq: AtomicI64::new(1),
        };

        for p in default_projects() {
            storage.projects.insert(p.id, p);
        }
        let screen = default_screen();
        storage.screens.insert(screen.id, screen);
        let detail = detail_screen();
        storage.screens.insert(detail.id, detail);
        for d in default_devices() {
            storage
                .devices
                .insert((d.project_id.expect("project owner"), d.id.clone()), d);
        }
        for t in crate::demo_tags() {
            storage
                .tags
                .insert((t.project_id.expect("project owner"), t.id.clone()), t);
        }
        for r in default_alarm_rules() {
            storage
                .alarm_rules
                .insert((r.project_id.expect("project owner"), r.id.clone()), r);
        }
        storage
    }
}

#[async_trait]
impl Storage for MemoryStorage {
    async fn rename_tag(
        &self,
        d: &crate::ProjectPackage,
        old: &str,
        new: &str,
    ) -> std::result::Result<(), ScadaError> {
        let id = d.project.id;
        self.retained.remove(&(id, new.into()));
        if let Some((_, value)) = self.retained.remove(&(id, old.into())) {
            self.retained.insert((id, new.into()), value);
        }
        self.tags.remove(&(id, old.into()));
        for s in &d.screens {
            self.screens.insert(s.id, s.clone());
        }
        for t in &d.tags {
            self.tags.insert((id, t.id.clone()), t.clone());
        }
        for r in &d.alarm_rules {
            self.alarm_rules.insert((id, r.id.clone()), r.clone());
        }
        self.projects.insert(id, d.project.clone());
        Ok(())
    }
    async fn install_package(&self, d: &crate::ProjectPackage) -> Result<(), ScadaError> {
        let id = d.project.id;
        self.screens.retain(|_, s| s.project_id != id);
        self.devices.retain(|(p, _), _| *p != id);
        self.retained.retain(|(p, _), _| *p != id);
        self.tags.retain(|(p, _), _| *p != id);
        self.alarm_rules.retain(|(p, _), _| *p != id);
        for s in &d.screens {
            self.screens.insert(s.id, s.clone());
        }
        for v in &d.devices {
            self.devices.insert((id, v.id.clone()), v.clone());
        }
        for t in &d.tags {
            self.tags.insert((id, t.id.clone()), t.clone());
        }
        for r in &d.alarm_rules {
            self.alarm_rules.insert((id, r.id.clone()), r.clone());
        }
        self.projects.insert(id, d.project.clone());
        Ok(())
    }
    async fn save_version(
        &self,
        meta: &crate::VersionInfo,
        d: &crate::ProjectPackage,
    ) -> Result<(), ScadaError> {
        let mut versions = self.versions.lock().unwrap();
        versions.insert(0, (meta.clone(), d.clone()));
        let mut seen = 0;
        versions.retain(|(v, data)| {
            if data.project.id == d.project.id && v.kind == "auto" {
                seen += 1;
                return seen <= 10;
            }
            true
        });
        Ok(())
    }
    async fn versions(&self, p: Uuid) -> Result<Vec<crate::VersionInfo>, ScadaError> {
        Ok(self
            .versions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, d)| d.project.id == p)
            .map(|(v, _)| v.clone())
            .collect())
    }
    async fn version(&self, p: Uuid, id: Uuid) -> Result<crate::ProjectPackage, ScadaError> {
        self.versions
            .lock()
            .unwrap()
            .iter()
            .find(|(v, d)| d.project.id == p && v.id == id)
            .map(|(_, d)| d.clone())
            .ok_or_else(|| ScadaError::NotFound("版本不存在".into()))
    }
    async fn accounts(&self) -> Result<Vec<serde_json::Value>, ScadaError> {
        Ok(self.accounts.iter().map(|a| a.value().clone()).collect())
    }
    async fn store_account(
        &self,
        name: &str,
        account: Option<serde_json::Value>,
    ) -> Result<(), ScadaError> {
        if let Some(body) = account {
            self.accounts.insert(name.into(), body);
        } else {
            self.accounts.remove(name);
        }
        Ok(())
    }
    fn backend_name(&self) -> &'static str {
        "memory"
    }

    async fn list_projects(&self) -> Result<Vec<Project>, ScadaError> {
        let mut items: Vec<_> = self.projects.iter().map(|e| e.value().clone()).collect();
        items.sort_by(|a, b| a.group_name.cmp(&b.group_name).then(a.name.cmp(&b.name)));
        Ok(items)
    }

    async fn get_project(&self, id: Uuid) -> Result<Project, ScadaError> {
        self.projects
            .get(&id)
            .map(|e| e.value().clone())
            .ok_or_else(|| ScadaError::NotFound(format!("project {id}")))
    }

    async fn save_project(&self, mut project: Project) -> Result<Project, ScadaError> {
        project.updated_at = Utc::now();
        self.projects.insert(project.id, project.clone());
        Ok(project)
    }

    async fn delete_project(&self, id: Uuid) -> Result<(), ScadaError> {
        self.projects
            .remove(&id)
            .map(|_| ())
            .ok_or_else(|| ScadaError::NotFound(format!("project {id}")))?;
        self.versions
            .lock()
            .unwrap()
            .retain(|(_, d)| d.project.id != id);
        self.retained.retain(|(p, _), _| *p != id);
        self.tags.retain(|(p, _), _| *p != id);
        self.devices.retain(|(p, _), _| *p != id);
        self.alarm_rules.retain(|(p, _), _| *p != id);
        self.screens.retain(|_, s| s.project_id != id);
        Ok(())
    }

    async fn list_screens(&self, project: Uuid) -> Result<Vec<Screen>, ScadaError> {
        let mut items: Vec<_> = self
            .screens
            .iter()
            .filter(|e| e.project_id == project)
            .map(|e| e.value().clone())
            .collect();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(items)
    }

    async fn get_screen(&self, id: Uuid) -> Result<Screen, ScadaError> {
        self.screens
            .get(&id)
            .map(|e| e.value().clone())
            .ok_or_else(|| ScadaError::NotFound(format!("screen {id}")))
    }

    async fn save_screen(&self, mut screen: Screen) -> Result<Screen, ScadaError> {
        screen.updated_at = Utc::now();
        self.screens.insert(screen.id, screen.clone());
        Ok(screen)
    }

    async fn delete_screen(&self, id: Uuid) -> Result<(), ScadaError> {
        self.screens
            .remove(&id)
            .map(|_| ())
            .ok_or_else(|| ScadaError::NotFound(format!("screen {id}")))
    }

    async fn list_devices(&self) -> Result<Vec<DeviceConfig>, ScadaError> {
        let mut items: Vec<_> = self.devices.iter().map(|e| e.value().clone()).collect();
        items.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(items)
    }

    async fn save_device(&self, device: DeviceConfig) -> Result<DeviceConfig, ScadaError> {
        self.devices.insert(
            (
                device
                    .project_id
                    .ok_or_else(|| ScadaError::Validation("projectId required".into()))?,
                device.id.clone(),
            ),
            device.clone(),
        );
        Ok(device)
    }

    async fn delete_device(&self, project: Uuid, id: &str) -> Result<(), ScadaError> {
        self.devices
            .remove(&(project, id.to_owned()))
            .map(|_| ())
            .ok_or_else(|| ScadaError::NotFound(format!("device '{id}'")))?;
        self.tags
            .retain(|(p, _), t| *p != project || t.scope != "external" || t.device_id != id);
        Ok(())
    }

    async fn list_tags(&self) -> Result<Vec<TagDefinition>, ScadaError> {
        let mut items: Vec<_> = self.tags.iter().map(|e| e.value().clone()).collect();
        items.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(items)
    }

    async fn retained(
        &self,
        p: Uuid,
    ) -> Result<std::collections::HashMap<String, scada_core::TagValue>, ScadaError> {
        Ok(self
            .retained
            .iter()
            .filter(|v| v.key().0 == p)
            .map(|v| (v.key().1.clone(), v.value().clone()))
            .collect())
    }
    async fn retain_value(
        &self,
        p: Uuid,
        id: &str,
        value: &scada_core::TagValue,
    ) -> Result<(), ScadaError> {
        self.retained.insert((p, id.into()), value.clone());
        Ok(())
    }
    async fn commit_structure(
        &self,
        project: &Project,
        tags: &[TagDefinition],
        rules: &[AlarmRule],
        removed: &[String],
    ) -> std::result::Result<(), ScadaError> {
        if tags.iter().any(|t| t.project_id != Some(project.id))
            || rules.iter().any(|r| r.project_id != Some(project.id))
        {
            return Err(ScadaError::Validation("工程归属错误".into()));
        }
        for t in tags {
            self.save_tag(t.clone()).await?;
        }
        for r in rules {
            self.alarm_rules
                .insert((project.id, r.id.clone()), r.clone());
        }
        for id in removed {
            self.alarm_rules.remove(&(project.id, id.clone()));
        }
        self.projects.insert(project.id, project.clone());
        Ok(())
    }
    async fn edit_tags(
        &self,
        p: Uuid,
        tags: &[TagDefinition],
        removed: &[String],
    ) -> Result<(), ScadaError> {
        for id in removed {
            self.delete_tag(p, id).await?;
        }
        self.save_tags(tags).await
    }
    async fn save_tag(&self, tag: TagDefinition) -> Result<TagDefinition, ScadaError> {
        if let Some(p) = tag.project_id {
            let k = (p, tag.id.clone());
            if !tag.retain
                || self
                    .tags
                    .get(&k)
                    .is_some_and(|old| old.data_type != tag.data_type || old.scope != tag.scope)
            {
                self.retained.remove(&k);
            }
        }
        self.tags.insert(
            (
                tag.project_id
                    .ok_or_else(|| ScadaError::Validation("projectId required".into()))?,
                tag.id.clone(),
            ),
            tag.clone(),
        );
        Ok(tag)
    }

    async fn save_tags(&self, tags: &[TagDefinition]) -> Result<(), ScadaError> {
        for tag in tags {
            self.save_tag(tag.clone()).await?;
        }
        Ok(())
    }

    fn alarm_history(
        &self,
        project: Uuid,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> crate::AlarmStream<'_> {
        use futures_util::{StreamExt, stream};
        let mut events: Vec<_> = self
            .alarm_events
            .iter()
            .filter(|e| e.key().0 == project && e.triggered_at >= start && e.triggered_at <= end)
            .map(|e| e.value().clone())
            .collect();
        events.sort_by_key(|e| std::cmp::Reverse((e.triggered_at, e.id)));
        stream::iter(events.into_iter().map(Ok)).boxed()
    }

    async fn load_open_alarms(&self, project: Uuid) -> Result<Vec<AlarmEvent>, ScadaError> {
        Ok(self
            .alarm_events
            .iter()
            .filter(|e| e.key().0 == project && e.state != scada_core::AlarmState::ClearedAcked)
            .map(|e| e.value().clone())
            .collect())
    }

    async fn delete_tag(&self, project: Uuid, id: &str) -> Result<(), ScadaError> {
        self.retained.remove(&(project, id.to_owned()));
        self.tags
            .remove(&(project, id.to_owned()))
            .map(|_| ())
            .ok_or_else(|| ScadaError::NotFound(format!("tag '{id}'")))
    }

    async fn history_usage(&self, project: Uuid) -> Result<Vec<crate::HistoryUsage>, ScadaError> {
        let prefix = crate::history_key(project, "");
        Ok(self
            .history
            .iter()
            .filter_map(|ring| {
                Some(crate::HistoryUsage {
                    tag_id: ring.key().strip_prefix(&prefix)?.to_owned(),
                    points: ring.len() as i64,
                    bytes: serde_json::to_vec(ring.value()).ok()?.len() as i64,
                })
            })
            .collect())
    }

    async fn backfill(
        &self,
        project: Uuid,
        points: &[scada_core::TagPoint],
    ) -> Result<(), ScadaError> {
        let _lock = self.history_lock.lock().unwrap();
        let mut additions =
            std::collections::BTreeMap::<String, std::collections::BTreeSet<_>>::new();
        for pt in points {
            let key = crate::history_key(project, &pt.tag_id);
            let times = additions.entry(key.clone()).or_default();
            let ring = self.history.get(&key);
            if !times.insert(pt.ts)
                || ring
                    .as_ref()
                    .is_some_and(|r| r.iter().any(|p| p.ts == pt.ts))
            {
                return Err(crate::conflict(pt));
            }
            if times.len() + ring.map_or(0, |r| r.len()) > MAX_POINTS_PER_TAG {
                return Err(ScadaError::Validation("内存归档已达上限".into()));
            }
        }
        for pt in points {
            let mut ring = self
                .history
                .entry(crate::history_key(project, &pt.tag_id))
                .or_default();
            let i = ring.partition_point(|p| p.ts < pt.ts);
            ring.insert(
                i,
                HistoryPoint {
                    ts: pt.ts,
                    value: pt.value.clone(),
                    quality: pt.quality,
                },
            );
        }
        Ok(())
    }

    fn archive_id(&self) -> Option<Uuid> {
        None
    }
    async fn append_history_batch(&self, batch: &crate::HistoryBatch) -> Result<(), ScadaError> {
        let _lock = self.history_lock.lock().unwrap();
        for mut pt in batch.newer_than(0).cloned() {
            pt.tag_id = crate::history_key(batch.project, &pt.tag_id);
            let mut ring = self
                .history
                .entry(pt.tag_id)
                .or_insert_with(|| VecDeque::with_capacity(256));
            if ring.len() >= MAX_POINTS_PER_TAG {
                ring.pop_front();
            }
            ring.push_back(HistoryPoint {
                ts: pt.ts,
                value: pt.value,
                quality: pt.quality,
            });
        }
        Ok(())
    }

    async fn prune_history(
        &self,
        project: Uuid,
        policy: &scada_core::history::Retention,
        now: DateTime<Utc>,
    ) -> Result<u64, ScadaError> {
        let _lock = self.history_lock.lock().unwrap();
        let prefix = format!("{project}/");
        let mut removed = 0;
        for mut entry in self.history.iter_mut() {
            let Some(id) = entry.key().strip_prefix(&prefix) else {
                continue;
            };
            let days = policy.days.get(id).copied().unwrap_or(policy.default_days);
            if days == 0 {
                continue;
            }
            let cutoff = now - chrono::Duration::days(days as i64);
            entry.retain(|pt| {
                if pt.ts < cutoff && removed < crate::maintenance::PAGE {
                    removed += 1;
                    false
                } else {
                    true
                }
            });
            if removed == crate::maintenance::PAGE {
                break;
            }
        }
        Ok(removed)
    }

    fn scan_history(
        &self,
        project: Uuid,
        id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
    ) -> crate::trends::HistoryStream<'_> {
        use futures_util::{StreamExt, stream};
        // Release the ring lock before returning a stream to a slow reader.
        let mut points: Vec<_> = self
            .history
            .get(&crate::history_key(project, id))
            .map(|ring| {
                ring.iter()
                    .filter(|pt| pt.ts >= start && pt.ts <= end)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        points.sort_by_key(|p| p.ts);
        stream::iter(points.into_iter().map(Ok)).boxed()
    }

    async fn query_history(
        &self,
        project: Uuid,
        tag_id: &str,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<HistoryPoint>, ScadaError> {
        let Some(ring) = self.history.get(&crate::history_key(project, tag_id)) else {
            return Ok(Vec::new());
        };
        let mut res: Vec<_> = ring
            .iter()
            .filter(|p| p.ts >= start && p.ts <= end)
            .cloned()
            .collect();
        let max_len = limit.max(1) as usize;
        if res.len() > max_len {
            let step = (res.len() as f64 / max_len as f64).ceil() as usize;
            res = res.into_iter().step_by(step.max(1)).collect();
        }
        Ok(res)
    }

    async fn record_audit(&self, entry: AuditLogEntry) -> Result<(), ScadaError> {
        if let Ok(mut guard) = self.audits.lock() {
            if guard.len() >= 500 {
                guard.pop_front();
            }
            let id = self.audit_seq.fetch_add(1, Ordering::Relaxed);
            guard.push_back(AuditLogRecord {
                id,
                ts: Utc::now(),
                operator: entry.operator,
                action: entry.action,
                target: entry.target,
                payload: entry.payload,
                success: entry.success,
                message: entry.message,
            });
        }
        Ok(())
    }

    async fn list_audits(
        &self,
        project: Option<Uuid>,
        filter: &crate::AuditFilter,
    ) -> Result<Vec<AuditLogRecord>, ScadaError> {
        let project = project.map(|id| id.to_string());
        let version = filter.version_id.map(|id| id.to_string());
        let event = filter.event_id.map(|v| v.to_string());
        let max_len = filter.limit.unwrap_or(100).clamp(1, 500) as usize;
        if let Ok(guard) = self.audits.lock() {
            let items: Vec<_> = guard
                .iter()
                .rev()
                .filter(|a| {
                    a.payload["projectId"].as_str() == project.as_deref()
                        && version.as_deref().is_none_or(|id| {
                            a.payload["versionId"] == id || a.payload["backupVersionId"] == id
                        })
                        && filter.before_id.is_none_or(|v| a.id < v)
                        && filter.start.is_none_or(|v| a.ts >= v)
                        && filter.end.is_none_or(|v| a.ts <= v)
                        && filter.operator.as_ref().is_none_or(|v| &a.operator == v)
                        && filter
                            .device_id
                            .as_ref()
                            .is_none_or(|id| a.payload["deviceId"] == id.as_str())
                        && filter.action.as_ref().is_none_or(|v| &a.action == v)
                        && filter.success.is_none_or(|v| a.success == v)
                        && filter.target.as_ref().is_none_or(|v| a.target.contains(v))
                })
                .filter(|a| match (event.as_deref(), filter.rule_id.as_deref()) {
                    (None, None) => true,
                    (id, rule) => {
                        id.is_some_and(|v| a.payload["eventId"] == v)
                            || (rule.is_some_and(|v| a.payload["ruleId"] == v)
                                && (id.is_none() || a.payload["eventId"].is_null()))
                    }
                })
                .take(max_len)
                .cloned()
                .collect();
            return Ok(items);
        }
        Ok(Vec::new())
    }

    async fn list_alarm_rules(&self) -> Result<Vec<AlarmRule>, ScadaError> {
        let mut items: Vec<_> = self.alarm_rules.iter().map(|e| e.value().clone()).collect();
        items.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(items)
    }

    async fn save_alarm_rule(&self, rule: AlarmRule) -> Result<AlarmRule, ScadaError> {
        self.alarm_rules.insert(
            (
                rule.project_id
                    .ok_or_else(|| ScadaError::Validation("projectId required".into()))?,
                rule.id.clone(),
            ),
            rule.clone(),
        );
        Ok(rule)
    }

    async fn delete_alarm_rule(&self, project: Uuid, id: &str) -> Result<(), ScadaError> {
        self.alarm_rules
            .remove(&(project, id.to_owned()))
            .map(|_| ())
            .ok_or_else(|| ScadaError::NotFound(format!("alarm rule '{id}'")))
    }

    async fn save_alarm_event(&self, project: Uuid, event: AlarmEvent) -> Result<(), ScadaError> {
        self.alarm_events.insert((project, event.id), event);
        Ok(())
    }
}
