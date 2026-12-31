use crate::{
    api::{self, ApiError},
    packages::{self, BackupContext},
    runtime::ProjectRuntime,
    validation,
};
use axum::{Extension, Json};
use chrono::Utc;
use scada_core::{ScadaError, TagDefinition, history::HistoryPolicy};
use scada_storage::ProjectPackage;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
type Runtime = Arc<ProjectRuntime>;
pub(crate) fn validate_format(tag: &TagDefinition, driver: Option<&str>) -> Result<(), ScadaError> {
    use scada_core::{TagDataType as T, TextEncoding};
    let Some(fmt) = &tag.format else {
        return Ok(());
    };
    let invalid = |s: &str| ScadaError::Validation(format!("{} · {s}", tag.id));
    if fmt.encoding != TextEncoding::Utf8
        && !(tag.data_type == T::String
            && tag.scope == "external"
            && driver.is_some_and(|p| {
                scada_driver::is_modbus(p)
                    || matches!(p, "siemens_s7" | "mitsubishi_mc" | "omron_fins")
            }))
    {
        return Err(invalid("此点不支持配置 PLC 字符编码"));
    }
    let integer = matches!(
        tag.data_type,
        T::Int | T::Int16 | T::Uint16 | T::Int32 | T::Uint32 | T::Int64 | T::Uint64
    );
    if !fmt.time_unit.is_empty()
        && !(matches!(fmt.time_unit.as_str(), "s" | "ms") && integer
            || fmt.time_unit == "iso" && matches!(tag.data_type, T::String | T::Datetime))
    {
        return Err(invalid("时间格式需要整数秒、毫秒或 ISO 日期文本"));
    }
    if !fmt.labels.is_empty() {
        if !fmt.time_unit.is_empty()
            || (!integer && tag.data_type != T::Bool)
            || fmt.labels.len() > 256
        {
            return Err(invalid(
                "枚举仅支持布尔和整数，最多 256 项，不能与时间格式同时使用",
            ));
        }
        for (k, v) in &fmt.labels {
            let n = k.parse::<i128>().map_err(|_| invalid("枚举键必须为整数"))?;
            let ok = match tag.data_type {
                T::Bool => matches!(n, 0 | 1),
                T::Int16 => i16::try_from(n).is_ok(),
                T::Uint16 => u16::try_from(n).is_ok(),
                T::Int | T::Int32 => i32::try_from(n).is_ok(),
                T::Uint32 => u32::try_from(n).is_ok(),
                T::Int64 => i64::try_from(n).is_ok(),
                T::Uint64 => u64::try_from(n).is_ok(),
                _ => false,
            };
            if !ok || n.to_string() != *k || v.trim().is_empty() || v.chars().count() > 128 {
                return Err(invalid("枚举值越界或状态文本无效"));
            }
        }
    }
    if (!fmt.labels.is_empty() || !fmt.time_unit.is_empty())
        && tag.numeric.as_ref().is_some_and(|n| n.scale.is_some())
    {
        return Err(invalid("枚举和时间格式不能与线性换算共用"));
    }
    Ok(())
}
fn bad(msg: &str) -> ApiError {
    ApiError(ScadaError::Validation(msg.into()))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Inspect {
    tags: Vec<TagDefinition>,
    removed: Vec<String>,
    ids: HashSet<String>,
    deleting: bool,
}
pub async fn inspect(
    Extension(rt): Extension<Runtime>,
    Json(mut q): Json<Inspect>,
) -> Result<Json<Value>, ApiError> {
    let state = rt.lock().await?;
    let mut data = rt.package(&state).await?;
    let rev = packages::revision(&data);
    let mut cfg = state.config.clone();
    api::edit_definitions(&rt, &mut cfg.tags, &mut q.tags, &q.removed)?;
    let mut affected = std::collections::BTreeSet::new();
    if !q.ids.is_empty()
        && let Ok(plan) = scada_rtdb::calculation::Plan::compile(&cfg.tags)
    {
        for id in &q.ids {
            for name in plan.affected(id) {
                if !q.ids.contains(name) {
                    affected.insert(name.to_owned());
                }
            }
        }
    }
    if q.deleting {
        cfg.tags.retain(|id, _| !q.ids.contains(id));
    }
    data.tags = cfg.tags.values().cloned().collect();
    let refs = if q.ids.is_empty() {
        vec![]
    } else {
        validation::references(&data, &cfg, q.ids)
    };
    let problem = if q.deleting {
        None
    } else {
        let check = || -> Result<(), ScadaError> {
            cfg.validate()?;
            for d in cfg.devices.values().filter(|d| !d.enabled) {
                let points: Vec<_> = q
                    .tags
                    .iter()
                    .filter(|t| t.scope == "external" && t.device_id == d.id)
                    .cloned()
                    .collect();
                if !points.is_empty() {
                    let mut active = d.clone();
                    active.enabled = true;
                    scada_driver::validate(&active, &points)?;
                }
            }
            Ok(())
        };
        check().err().map(|e| e.to_string())
    };
    let conflicts = scada_driver::address_conflicts(&cfg.devices, &cfg.tags);
    Ok(Json(
        json!({"revision":rev,"refs":refs,"affected":affected,"conflicts":conflicts,"problem":problem}),
    ))
}
#[derive(Deserialize)]
pub struct Group {
    device: String,
    old: String,
    new: String,
    members: HashSet<String>,
}
pub async fn group(
    Extension(ctx): Extension<BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(q): Json<Group>,
) -> Result<Json<Value>, ApiError> {
    let mut state = rt.lock().await?;
    let mut cfg = state.config.clone();
    let mut project = rt.storage.get_project(rt.id).await?;
    if !cfg.devices.contains_key(&q.device)
        || q.old.trim().is_empty()
        || q.old == "-"
        || q.new.trim() != q.new
        || q.new == "-"
        || q.new == q.old
    {
        return Err(bad("设备或组名无效"));
    }
    let mut groups: Vec<String> =
        serde_json::from_value(project.settings["variableGroups"][&q.device].clone())
            .unwrap_or_default();
    let mut changed = vec![];
    for tag in cfg
        .tags
        .values_mut()
        .filter(|t| t.scope == "external" && t.device_id == q.device)
    {
        if tag.group_name == q.old {
            tag.group_name = q.new.clone();
            changed.push(tag.clone());
        } else if !q.new.is_empty() && tag.group_name == q.new {
            return Err(bad("目标组已存在，请使用批量编辑移动变量"));
        }
    }
    if (changed.is_empty() && !groups.contains(&q.old))
        || changed.iter().map(|t| t.id.clone()).collect::<HashSet<_>>() != q.members
    {
        return Err(bad("变量组已变化，请刷新后重试"));
    }
    if groups.contains(&q.new) {
        return Err(bad("目标组已存在"));
    }
    groups.retain(|s| s != &q.old);
    if !q.new.is_empty() {
        groups.push(q.new);
    }
    if !project.settings["variableGroups"].is_object() {
        project.settings["variableGroups"] = json!({});
    }
    project.settings["variableGroups"][&q.device] = json!(groups);
    project.updated_at = Utc::now();
    cfg.validate()?;
    rt.backup(&mut state, &ctx).await?;
    rt.storage
        .commit_structure(&project, &changed, &[], &[])
        .await?;
    let running = state.running;
    rt.apply(&mut state, cfg, running, false).await?;
    Ok(Json(json!({"count":changed.len()})))
}
fn change(s: &mut String, old: &str, new: &str) {
    if s == old {
        *s = new.to_owned();
    }
}
fn rewrite_fields(v: &mut Value, old: &str, new: &str) {
    match v {
        Value::Array(list) => {
            for child in list {
                rewrite_fields(child, old, new);
            }
        }
        Value::Object(obj) => {
            for (key, val) in obj {
                match key.as_str() {
                    "tagId" | "pattern" | "faultTagId" | "panelControlTagId" | "panelStopTagId" | "panelPermitTagId" | "visibleTagId" | "blinkTagId"
                    | "readbackTagId" | "boundTagId" | "conditionTagId" | "thresholdTagId"
                    | "inhibitTagId" => {
                        if val == old {
                            *val = json!(new);
                        }
                    }
                    "tagIds" | "readTags" | "writeTags" => {
                        if let Some(ids) = val.as_array_mut() {
                            for id in ids {
                                if id == old {
                                    *id = json!(new);
                                }
                            }
                        }
                    }
                    "overrides" | "records" => {}
                    _ => rewrite_fields(val, old, new),
                }
            }
        }
        _ => {}
    }
}
fn rewrite(data: &mut ProjectPackage, old: &str, new: &str) {
    for t in &mut data.tags {
        if t.id == old {
            change(&mut t.name, old, new);
            change(&mut t.id, old, new);
        }
        if let Some(a) = &mut t.acquisition {
            change(&mut a.condition_tag_id, old, new);
            change(&mut a.write_when, old, new);
            if let Some(f) = &mut a.feedback {
                change(&mut f.tag_id, old, new);
            }
        }
        if t.scope == "calculated"
            && let Some(expr) = &mut t.expression
        {
            *expr = scada_rtdb::calculation::rename_input(expr, old, new);
        }
    }
    for rule in &mut data.alarm_rules {
        change(&mut rule.tag_id, old, new);
        for id in [
            &mut rule.logic.threshold_tag_id,
            &mut rule.logic.inhibit_tag_id,
        ]
        .into_iter()
        .flatten()
        {
            change(id, old, new);
        }
    }
    let settings = &mut data.project.settings;
    let mut patterns = HashMap::new();
    for master in settings["deviceTemplates"].as_array().into_iter().flatten() {
        let list: Vec<_> = master["fields"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|f| f["pattern"].as_str().map(str::to_owned))
            .collect();
        patterns.insert(master["id"].as_str().unwrap_or_default().to_string(), list);
    }
    for screen in &mut data.screens {
        let before = screen.content.clone();
        for n in screen
            .content
            .get_mut("nodes")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if n["type"] == "component"
                && let Some(fields) =
                    patterns.get(n["props"]["templateId"].as_str().unwrap_or_default())
            {
                let props = &mut n["props"];
                let device = props["device"].as_str().unwrap_or_default().to_string();
                let mut mapped = json!({});
                for field in fields {
                    let implicit = field.replace("${Device}", &device);
                    let explicit = props["overrides"].get(field);
                    let id = explicit.and_then(Value::as_str).unwrap_or(&implicit);
                    if explicit.is_some() || (id == old && field != old) {
                        mapped[if field == old { new } else { field.as_str() }] =
                            json!(if id == old { new } else { id });
                    }
                }
                if mapped != json!({}) || props.get("overrides").is_some() {
                    props["overrides"] = mapped;
                }
            }
            rewrite_fields(n, old, new);
        }
        if before != screen.content {
            screen.updated_at = Utc::now();
        }
    }
    for key in [
        "deviceTemplates",
        "historyGroups",
        "alarmGroups",
        "dataTables",
        "recipes",
        "peripherals",
        "scripts",
        "udts",
    ] {
        if let Some(v) = settings.get_mut(key) {
            rewrite_fields(v, old, new);
        }
    }
    for script in settings
        .get_mut("scripts")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        if let Some(code) = script["code"].as_str() {
            script["code"] = Value::String(crate::script_refs::rename(code, old, new));
        }
    }
}
#[test]
fn fixed_and_parameterized_bindings_are_distinct() {
    let mut project = scada_core::seed::default_projects().remove(0);
    project.settings = json!({"deviceTemplates":[{"id":"pump","fields":[{"pattern":"${Device}.Run"},{"pattern":"P.Run"}]}],"dataTables":[{"columns":[{"tagId":"P.Run"}],"records":[{"tagId":"P.Run"}]}],"recipes":[{"params":[{"readbackTagId":"P.Run"}]}],"scripts":[{"readTags":["P.Run"],"code":"scada.readTag('P.Run')"}]});
    let mut screen = scada_core::seed::default_screen();
    screen.content = json!({"nodes":[{"type":"component","props":{"device":"P","templateId":"pump","overrides":{"P.Run":"B"}}},{"tagId":"P.Run","name":"P.Run","props":{"tagIds":["P.Run","P.Run2"]}}]});
    let mut data = ProjectPackage {
        format_version: 1,
        project,
        tags: vec![],
        alarm_rules: vec![],
        screens: vec![screen],
        devices: vec![],
    };
    rewrite(&mut data, "P.Run", "R");
    let s = &data.project.settings;
    assert_eq!(s["dataTables"][0]["records"][0]["tagId"], "P.Run");
    assert_eq!(s["dataTables"][0]["columns"][0]["tagId"], "R");
    assert_eq!(s["recipes"][0]["params"][0]["readbackTagId"], "R");
    assert_eq!(s["scripts"][0]["code"], "scada.readTag('R')");
    let n = &data.screens[0].content["nodes"];
    assert_eq!(
        n[0]["props"]["overrides"],
        json!({"${Device}.Run":"R","R":"B"})
    );
    assert_eq!(n[1]["name"], "P.Run");
    assert_eq!(n[1]["props"]["tagIds"], json!(["R", "P.Run2"]));
}
#[derive(Deserialize)]
pub struct Rename {
    old: String,
    new: String,
    revision: String,
}
pub async fn rename(
    Extension(ctx): Extension<BackupContext>,
    Extension(rt): Extension<Runtime>,
    Json(q): Json<Rename>,
) -> Result<(axum::Extension<crate::alarms::Trace>, Json<Value>), ApiError> {
    let mut state = rt.lock().await?;
    let mut data = rt.package(&state).await?;
    if q.revision != packages::revision(&data) {
        return Err(bad("工程已变化，请刷新并重新检查影响"));
    }
    let old = &q.old;
    let new = &q.new;
    let tag = state
        .config
        .tags
        .get(old)
        .ok_or_else(|| bad("变量不存在"))?;
    if tag.scope == "system" || tag.udt_name.as_deref().is_some_and(|s| !s.is_empty()) {
        return Err(bad("系统点或结构体成员不能单独改名"));
    }
    if new.trim() != new
        || new.is_empty()
        || new.len() > 255
        || (new.contains(['[', ']'])
            && scada_rtdb::calculation::dependencies(&format!("[{new}]")).is_err())
        || new
            .chars()
            .any(|c| c.is_control() || "/'\"\\\x60$".contains(c))
        || matches!(
            new.as_str(),
            "__proto__" | "constructor" | "prototype" | "." | ".."
        )
        || state.config.tags.contains_key(new)
    {
        return Err(bad("新 ID 无效或已存在"));
    }
    // A portable snapshot strips maintenance holds. Keep live settings and suppressions here.
    data.project = rt.storage.get_project(rt.id).await?;
    data.alarm_rules = rt.alarms.list_rules();
    data.project.updated_at = Utc::now();
    rewrite(&mut data, old, new);
    let mut cfg = state.config.clone();
    cfg.tags = data
        .tags
        .iter()
        .map(|t| (t.id.clone(), t.clone()))
        .collect();
    validation::check(&data, &cfg).ensure_valid()?;
    if let Some(hit) = validation::references(&data, &cfg, HashSet::from([old.clone()])).first() {
        return Err(bad(&format!("未能更新引用 {}", hit.location)));
    }
    let scripts = Arc::new(crate::automation::parse(&data.project.settings, &cfg)?);
    let policy = HistoryPolicy::parse(&data.project.settings)?;
    let plans = crate::engineering::alarm_plans(&data.project.settings, &cfg)?;
    state.last_backup = None;
    rt.backup(&mut state, &ctx).await?;
    data.tags
        .retain(|t| state.config.tags.get(&t.id) != Some(t));
    data.alarm_rules
        .retain(|r| rt.alarms.rule(&r.id).as_ref() != Some(r));
    rt.storage.rename_tag(&data, old, new).await?;
    let running = state.running;
    rt.alarms.set_groups(plans);
    for rule in data.alarm_rules {
        rt.alarms.upsert_rule(rule);
    }
    rt.set_policy(&mut state, policy).await;
    let changed = scripts != state.scripts;
    state.scripts = scripts;
    rt.apply_change(&mut state, cfg, running, false, Some((old, new)))
        .await?;
    if changed && running {
        rt.schedule(&mut state, false).await;
    }
    rt.refresh_consumers(&state, &data.project.settings);
    rt.notify();
    let result = json!({"old":old,"new":new});
    Ok((
        Extension(crate::alarms::Trace(result.clone())),
        Json(result),
    ))
}
