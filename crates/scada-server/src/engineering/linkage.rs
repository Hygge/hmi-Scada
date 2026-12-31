//! Instance updates are computed twice under the project lock. Clients select
//! change keys, never submit replacement rules or storage objects.
use super::{
    Config, Field, Instance, Kind, Project, ScadaError, TagDefinition, bad, structures, valid_name,
};
use crate::{api::ApiError, packages::BackupContext, runtime::ProjectRuntime};
use axum::{Extension, Json};
use chrono::Utc;
use scada_core::{AlarmCondition, AlarmRule, AlarmSeverity, history::HistoryPolicy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    sync::Arc,
};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AlarmTemplate {
    id: String,
    name: String,
    #[serde(flatten)]
    logic: scada_core::AlarmLogic,
    condition: AlarmCondition,
    threshold: Option<f64>,
    severity: AlarmSeverity,
    deadband: f64,
    delay_secs: i32,
    message: String,
    enabled: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArchiveTemplate {
    trigger_mode: String,
    archive_interval_ms: u64,
    archive_deadband: f64,
    retention_days: u32,
    enabled: bool,
}

impl ArchiveTemplate {
    fn group(&self, tag: &str) -> Value {
        json!({"id":format!("udt:{tag}"),"name":tag,"folder":"结构体归档","tagIds":[tag],
            "enabled":self.enabled,"triggerMode":self.trigger_mode,"archiveIntervalMs":self.archive_interval_ms,
            "archiveDeadband":self.archive_deadband,"retentionDays":self.retention_days,"compressionEnabled":false})
    }
}

pub(super) fn validate(field: &Field) -> Result<(), ScadaError> {
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    if field.alarm_templates.len() > 16 {
        return Err(bad("每个字段最多配置 16 条报警模板"));
    }
    for a in &field.alarm_templates {
        let compatible = match a.condition {
            AlarmCondition::Bit => {
                crate::alarms::valid_bit(field.data_type, a.logic.bit_index, false)
                    && matches!(a.threshold, Some(0.0 | 1.0))
            }
            AlarmCondition::CommBad => true,
            AlarmCondition::EqBool => {
                field.data_type == Kind::Bool && matches!(a.threshold, Some(0.0 | 1.0))
            }
            _ => {
                !matches!(field.data_type, Kind::Bool | Kind::Datetime | Kind::String)
                    && a.threshold.is_some_and(|v| {
                        (v + a.deadband).is_finite() && (v - a.deadband).is_finite()
                    })
            }
        };
        if a.logic.threshold_tag_id.is_some()
            || a.logic.inhibit_tag_id.is_some()
            || (a.condition.is_rate() && a.threshold.is_none_or(|v| v <= a.deadband))
            || !valid_name(&a.id)
            || !ids.insert(&a.id)
            || a.name.trim().is_empty()
            || !names.insert(a.name.trim())
            || !(0..=86400).contains(&a.delay_secs)
            || a.deadband < 0.
            || !compatible
        {
            return Err(bad(format!(
                "字段 {} 的报警模板无效，请检查名称、条件、阈值、死区或延时",
                field.name
            )));
        }
    }
    if let Some(a) = &field.archive_template {
        HistoryPolicy::parse(&json!({"historyGroups":[a.group(&field.name)]}))?;
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    instance: Instance,
    sync: bool,
    #[serde(default)]
    revision: String,
    #[serde(default)]
    selected: BTreeSet<String>,
}

#[derive(Serialize, Deserialize)]
struct Link {
    instance: Instance,
    baseline: BTreeMap<String, Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    key: String,
    tag_id: String,
    kind: &'static str,
    before: Value,
    after: Value,
    conflict: bool,
    locked: bool,
}

#[derive(Serialize)]
pub struct Preview {
    revision: String,
    tags: Vec<TagDefinition>,
    changes: Vec<Change>,
}

struct Plan {
    view: Preview,
    baseline: BTreeMap<String, Value>,
    rules: BTreeMap<String, AlarmRule>,
    groups: BTreeMap<String, Value>,
}

fn member(t: &TagDefinition) -> Value {
    json!({"dataType":t.data_type,"address":t.address,"description":t.description,"unit":t.unit})
}

fn rule_view(r: &AlarmRule) -> Value {
    let mut v = json!(r);
    let obj = v.as_object_mut().unwrap();
    obj.remove("projectId");
    obj.remove("suppression");
    v
}

fn archive_view(enabled: bool, mut groups: Vec<Value>) -> Value {
    // Web settings round trips encode integral deadbands (e.g. 0.0) as integers.
    for group in &mut groups {
        if let Some(value) = group["archiveDeadband"].as_f64() {
            group["archiveDeadband"] = json!(value);
        }
    }
    json!({"archive":enabled,"groups":groups})
}

impl Plan {
    fn record(
        &mut self,
        key: String,
        tag: &str,
        kind: &'static str,
        before: Value,
        after: Value,
        locked: bool,
    ) {
        if before == after && !locked {
            self.baseline.insert(key, after);
            return;
        }
        let conflict = self
            .baseline
            .get(&key)
            .map_or(!before.is_null(), |old| *old != before);
        self.view.changes.push(Change {
            key,
            tag_id: tag.into(),
            kind,
            before,
            after,
            conflict,
            locked,
        });
    }
}

fn plan(
    rt: &ProjectRuntime,
    config: &Config,
    project: &Project,
    req: &Request,
) -> Result<Plan, ApiError> {
    let spec = &req.instance;
    let tags = spec.generate(project, config, req.sync)?;
    let ty = structures(&project.settings, config)?
        .into_iter()
        .find(|t| t.id == spec.type_id)
        .ok_or_else(|| bad("类型不存在"))?;
    let prefix = format!("{}.", spec.name);
    let existing: Vec<_> = config
        .tags
        .values()
        .filter(|t| t.id.starts_with(&prefix) && t.udt_name.as_deref() == Some(&ty.name))
        .collect();
    if req.sync && existing.is_empty() {
        return Err(bad("未找到该类型的实例成员").into());
    }
    let link: Option<Link> =
        serde_json::from_value(project.settings["structureLinks"][&spec.name].clone())
            .map_err(|_| bad("实例关联数据损坏，请检查工程"))?;
    if req.sync && link.as_ref().is_some_and(|l| l.instance != *spec) {
        return Err(bad("实例绑定与保存的参数不符，请刷新工程").into());
    }
    if req.sync
        && link.is_none()
        && existing
            .iter()
            .any(|t| (t.scope == "external").then_some(&t.device_id) != spec.device_id.as_ref())
    {
        return Err(bad("旧实例的设备与所选设备不符").into());
    }
    let mut plan = Plan {
        view: Preview {
            revision: String::new(),
            tags: vec![],
            changes: vec![],
        },
        baseline: if req.sync {
            link.map(|l| l.baseline).unwrap_or_default()
        } else {
            BTreeMap::new()
        },
        rules: BTreeMap::new(),
        groups: BTreeMap::new(),
    };
    let groups = project.settings["historyGroups"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut ownership = BTreeMap::<&str, Vec<Value>>::new();
    for group in groups {
        if let Some(ids) = group["tagIds"].as_array() {
            let mut policy = group.clone();
            policy.as_object_mut().unwrap().remove("tagIds");
            for id in ids
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| id.starts_with(&prefix))
            {
                ownership.entry(id).or_default().push(policy.clone());
            }
        }
    }
    let mut next = config.clone();
    let mut current_rules = BTreeMap::new();
    for (tag, f) in tags.iter().zip(&ty.fields) {
        let id = &tag.id;
        let old = config.tags.get(id);
        if old.is_some_and(|t| {
            t.udt_name.as_deref() != Some(&ty.name)
                || t.device_id != tag.device_id
                || t.scope != tag.scope
        }) {
            return Err(bad(format!("变量 {id} 已由其他绑定占用")).into());
        }
        next.tags.insert(id.clone(), tag.clone());
        let key = format!("tag:{id}");
        plan.record(
            key,
            id,
            "tag",
            old.map(member).unwrap_or_default(),
            member(tag),
            false,
        );
        let archive = if f.archive {
            f.archive_template.as_ref().map(|a| a.group(id))
        } else {
            None
        };
        let before = old
            .map(|t| archive_view(t.archive, ownership.remove(id.as_str()).unwrap_or_default()))
            .unwrap_or_default();
        let mut target = Vec::new();
        if let Some(g) = archive {
            let mut policy = g.clone();
            policy.as_object_mut().unwrap().remove("tagIds");
            target.push(policy);
            plan.groups.insert(id.clone(), g);
        }
        if old.is_none() && !tag.archive {
            plan.baseline
                .insert(format!("archive:{id}"), archive_view(false, vec![]));
        }
        if old.is_some() || tag.archive {
            plan.record(
                format!("archive:{id}"),
                id,
                "archive",
                before,
                archive_view(tag.archive, target),
                false,
            );
        }
        for template in &f.alarm_templates {
            let rule_id = format!("udt:{id}:{}", template.id);
            let format_text = |s: &str| {
                s.replace("{instance}", &spec.name)
                    .replace("{field}", &f.name)
                    .replace("{tag}", id)
            };
            let mut rule = AlarmRule {
                id: rule_id.clone(),
                project_id: Some(project.id),
                tag_id: id.clone(),
                name: format_text(&template.name),
                logic: template.logic.clone(),
                condition: template.condition,
                threshold: template.threshold,
                deadband: template.deadband,
                delay_secs: template.delay_secs,
                severity: template.severity,
                message: format_text(&template.message),
                enabled: template.enabled,
                suppression: None,
            };
            crate::alarms::validate_rule(&mut rule, &next)?;
            let prior = rt.alarms.rule(&rule_id);
            if let Some(old) = &prior {
                if old.tag_id != *id || !plan.baseline.contains_key(&rule_id) {
                    return Err(bad(format!("报警 ID {rule_id} 已被其他规则占用")).into());
                }
                if rule.enabled {
                    rule.suppression = old.suppression.clone();
                }
            }
            plan.record(
                rule_id.clone(),
                id,
                "alarm",
                prior.as_ref().map(rule_view).unwrap_or_default(),
                rule_view(&rule),
                false,
            );
            current_rules.insert(rule_id.clone(), prior);
            plan.rules.insert(rule_id, rule);
        }
    }
    let desired: HashSet<_> = tags.iter().map(|t| t.id.as_str()).collect();
    for old in &existing {
        if !desired.contains(old.id.as_str()) {
            plan.record(
                format!("keep:{}", old.id),
                &old.id,
                "retired",
                member(old),
                Value::Null,
                true,
            );
        }
    }
    let obsolete: Vec<_> = plan
        .baseline
        .keys()
        .filter(|key| key.starts_with("udt:") && !plan.rules.contains_key(*key))
        .cloned()
        .collect();
    for key in obsolete {
        if let Some(old) = rt.alarms.rule(&key) {
            if desired.contains(old.tag_id.as_str())
                && key.starts_with(&format!("udt:{}:", old.tag_id))
            {
                plan.record(
                    key.clone(),
                    &old.tag_id,
                    "alarm",
                    rule_view(&old),
                    Value::Null,
                    false,
                );
                current_rules.insert(key, Some(old));
            }
        } else {
            plan.baseline.remove(&key);
        }
    }
    next.validate()?;
    plan.view.tags = tags;
    let mut snapshot = json!([
        project.settings,
        spec,
        req.sync,
        existing,
        current_rules,
        plan.view,
        spec.device_id
            .as_ref()
            .and_then(|id| config.devices.get(id))
    ]);
    snapshot.sort_all_objects();
    plan.view.revision = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&snapshot).unwrap())
    );
    Ok(plan)
}

pub async fn preview(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Json(req): Json<Request>,
) -> Result<Json<Preview>, ApiError> {
    let state = rt.lock().await?;
    let project = rt.storage.get_project(rt.id).await?;
    Ok(Json(plan(&rt, &state.config, &project, &req)?.view))
}

fn assign_group(
    groups: &mut Vec<Value>,
    tag: &str,
    target: Option<&Value>,
) -> Result<(), ScadaError> {
    let own = format!("udt:{tag}");
    for group in groups.iter_mut() {
        if group["id"] == own && group["tagIds"] != json!([tag]) {
            return Err(bad(format!("归档组 {own} 存在其他绑定，请先调整历史组")));
        }
        if let Some(ids) = group.get_mut("tagIds").and_then(Value::as_array_mut) {
            ids.retain(|id| id != tag);
        }
    }
    groups.retain(|g| g["id"] != own);
    if let Some(g) = target {
        groups.push(g.clone());
    }
    Ok(())
}

pub async fn apply(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Extension(ctx): Extension<BackupContext>,
    Json(req): Json<Request>,
) -> Result<Json<Preview>, ApiError> {
    let mut state = rt.lock().await?;
    let mut project = rt.storage.get_project(rt.id).await?;
    let mut plan = plan(&rt, &state.config, &project, &req)?;
    if req.revision != plan.view.revision {
        return Err(bad("实例、模板或现场配置已更改，请重新预览").into());
    }
    let selected = |c: &Change| !req.sync || req.selected.contains(&c.key);
    if req.sync
        && (req.selected.is_empty()
            || plan
                .view
                .changes
                .iter()
                .filter(|c| selected(c) && !c.locked)
                .count()
                != req.selected.len())
    {
        return Err(bad("请选择有效差异项").into());
    }
    let desired: BTreeMap<_, _> = plan.view.tags.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut next = state.config.clone();
    let mut rules = Vec::new();
    let mut removed = Vec::new();
    let mut groups = project.settings["historyGroups"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut changed_groups = false;
    let mut changed_layout = false;
    let mut skipped_layout = false;
    for c in &plan.view.changes {
        let layout = c.kind == "tag"
            && (c.before["dataType"] != c.after["dataType"]
                || c.before["address"] != c.after["address"]);
        if !selected(c) {
            skipped_layout |= layout;
            continue;
        }
        changed_layout |= layout;
        let expected = desired[c.tag_id.as_str()];
        let key = &c.key;
        match c.kind {
            "tag" => {
                if let Some(old) = next.tags.get_mut(&c.tag_id) {
                    if old.data_type != expected.data_type {
                        if old.retain
                            || old
                                .initial_value
                                .as_ref()
                                .is_some_and(|v| *v != super::initial_for(old.data_type))
                        {
                            return Err(bad(format!(
                                "{} 已有初值或保持值，请先在变量表核对并调整类型",
                                old.id
                            ))
                            .into());
                        }
                        old.data_type = expected.data_type;
                        old.initial_value = expected.initial_value.clone();
                    }
                    old.description = expected.description.clone();
                    old.unit = expected.unit.clone();
                    old.address = expected.address.clone();
                } else {
                    let mut tag = expected.clone();
                    tag.archive = false;
                    next.tags.insert(c.tag_id.clone(), tag);
                }
            }
            "archive" => {
                let tag = next
                    .tags
                    .get_mut(&c.tag_id)
                    .ok_or_else(|| bad("请同时选择新增成员变量"))?;
                tag.archive = expected.archive;
                assign_group(&mut groups, &c.tag_id, plan.groups.get(&c.tag_id))?;
                changed_groups = true;
            }
            "alarm" if c.after.is_null() => {
                if state.scripts.iter().any(|s| s.needs_rule(key)) {
                    return Err(bad("报警仍有自动任务订阅，不能移除").into());
                }
                removed.push(key.clone());
            }
            "alarm" => {
                let tag = next
                    .tags
                    .get(&c.tag_id)
                    .ok_or_else(|| bad("请同时选择新增成员变量"))?;
                if tag.data_type != expected.data_type {
                    return Err(bad("请先同步报警成员的数据类型").into());
                }
                rules.push(plan.rules[key].clone());
            }
            _ => return Err(bad("不支持删除现场成员").into()),
        }
        if c.after.is_null() {
            plan.baseline.remove(key);
        } else {
            plan.baseline.insert(key.clone(), c.after.clone());
        }
    }
    if changed_layout
        && skipped_layout
        && req
            .instance
            .device_id
            .as_ref()
            .and_then(|d| next.devices.get(d))
            .is_some_and(|d| {
                scada_driver::is_modbus(&d.driver_type)
                    || matches!(
                        d.driver_type.as_str(),
                        "siemens_s7" | "mitsubishi_mc" | "omron_fins"
                    )
            })
    {
        return Err(bad("为避免寄存器重叠，地址及类型变更请一起选择").into());
    }
    if changed_layout {
        for rule in rt.alarms.list_rules() {
            if !removed.contains(&rule.id) && !rules.iter().any(|r| r.id == rule.id) {
                crate::alarms::validate_rule(&mut rule.clone(), &next)?;
            }
        }
    }
    if changed_groups {
        project.settings["historyGroups"] = json!(groups);
    }
    let name = req.instance.name.clone();
    project.settings["structureLinks"][&name] = json!(Link {
        instance: req.instance,
        baseline: plan.baseline
    });
    project.updated_at = Utc::now();
    let policy = HistoryPolicy::parse(&project.settings)?;
    next.validate()?;
    for s in state.scripts.iter().filter(|s| s.active()) {
        s.validate(&next, true)?;
    }
    let tags: Vec<_> = next
        .tags
        .values()
        .filter(|t| state.config.tags.get(&t.id) != Some(*t))
        .cloned()
        .collect();
    if req.sync {
        state.last_backup = None;
    }
    rt.backup(&mut state, &ctx).await?;
    rt.storage
        .commit_structure(&project, &tags, &rules, &removed)
        .await?;
    let running = state.running;
    rt.set_policy(&mut state, policy).await;
    if !tags.is_empty() {
        rt.apply(&mut state, next, running, false).await?;
    }
    for id in removed {
        rt.alarms.remove_rule(&id);
    }
    for rule in rules {
        rt.alarms.upsert_rule(rule.clone());
        rt.alarms.refresh_rule(&rule, &rt.db);
    }
    rt.notify();
    rt.flush_alarms().await?;
    plan.view.changes.retain(selected);
    Ok(Json(plan.view))
}
