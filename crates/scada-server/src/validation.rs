mod device_templates;
pub(crate) use device_templates::validate_templates;

use crate::{alarms::validate_rule, runtime::Config};
use scada_core::{ScadaError, history::HistoryPolicy};
use scada_storage::ProjectPackage;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Serialize)]
struct Issue {
    level: &'static str,
    location: String,
    message: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    pub tag_id: String,
    pub location: String,
    pub write: bool,
    pub script: bool,
}

#[derive(Serialize, Default)]
pub struct Report {
    #[serde(skip)]
    filter: HashSet<String>,
    #[serde(skip)]
    refs: Vec<Reference>,
    pub revision: String,
    screens: usize,
    devices: usize,
    tags: usize,
    rules: usize,
    pub errors: usize,
    pub warnings: usize,
    issues: Vec<Issue>,
}
impl Report {
    fn add(&mut self, error: bool, location: &str, message: impl Into<String>) {
        if error {
            self.errors += 1;
        } else {
            self.warnings += 1;
        }
        // A long list of warnings must never hide the error blocking a release.
        if error
            && self.errors <= 500
            && self.issues.len() == 500
            && let Some(i) = self.issues.iter().rposition(|item| item.level == "warning")
        {
            self.issues.remove(i);
        }
        if self.issues.len() < 500 {
            self.issues.push(Issue {
                level: if error { "error" } else { "warning" },
                location: location.into(),
                message: message.into(),
            });
        }
    }
    pub fn ensure_valid(&self) -> Result<(), ScadaError> {
        if self.errors == 0 {
            return Ok(());
        }
        let detail = self
            .issues
            .iter()
            .find(|i| i.level == "error")
            .map(|i| format!("{} · {}", i.location, i.message))
            .unwrap_or_default();
        Err(ScadaError::Validation(format!(
            "工程校验发现 {} 处错误，请修正后重试。{}",
            self.errors, detail
        )))
    }
    fn record(&mut self, loc: &str, id: &str, write: bool, script: bool) {
        if self.filter.contains(id) {
            self.refs.push(Reference {
                tag_id: id.into(),
                location: loc.into(),
                write,
                script,
            });
        }
    }
    fn tag(&mut self, cfg: &Config, loc: &str, id: &str, write: bool) {
        self.record(loc, id, write, false);
        match cfg.tags.get(id) {
            None => self.add(true, loc, format!("测点不存在或未绑定：{id}")),
            Some(t) if write && (!t.writable || t.scope == "system") => {
                self.add(true, loc, format!("测点只读，不能写入：{id}"))
            }
            _ => {}
        }
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

pub(crate) fn supports_panel_control(kind: &str) -> bool {
    matches!(
        kind,
        "pump" | "valve" | "fan" | "motor" | "compressor" | "conveyor"
            | "mixer" | "heat_exchanger" | "breaker" | "transformer"
    )
}

pub fn references(d: &ProjectPackage, cfg: &Config, filter: HashSet<String>) -> Vec<Reference> {
    scan(d, cfg, filter).refs
}

pub fn check(d: &ProjectPackage, cfg: &Config) -> Report {
    scan(d, cfg, HashSet::new())
}

fn scan(d: &ProjectPackage, cfg: &Config, filter: HashSet<String>) -> Report {
    let p = &d.project;
    let settings = &p.settings;
    let mut r = Report {
        revision: if filter.is_empty() {
            crate::packages::revision(d)
        } else {
            String::new()
        },
        filter,
        screens: d.screens.len(),
        devices: d.devices.len(),
        tags: d.tags.len(),
        rules: d.alarm_rules.len(),
        ..Default::default()
    };
    if r.filter.is_empty()
        && let Err(e) = crate::automation::parse(settings, cfg)
    {
        r.add(true, "自动化", e.to_string());
    }
    if d.format_version != 1 {
        r.add(true, "工程包", "不支持此工程包版本，需要 formatVersion = 1");
    }
    if p.name.trim().is_empty() || !settings.is_object() || !p.i18n.is_object() {
        r.add(true, "工程", "缺少工程名称、设置或多语言配置");
    }
    for (loc, value) in [
        ("多语言词条", &p.i18n["entries"]),
        ("语种", &p.i18n["languages"]),
        ("图片分组", &settings["imageGroups"]),
    ] {
        if !value.is_null() && !value.is_array() {
            r.add(true, loc, "配置应为列表");
        }
    }
    if items(&p.i18n["entries"])
        .iter()
        .any(|entry| !entry["key"].is_string())
    {
        r.add(true, "多语言词条", "缺少词条键名");
    }
    if let Err(e) = crate::engineering::alarm_tags(settings, cfg, None) {
        r.add(true, "报警组", e.to_string());
    }
    if let Err(e) = crate::engineering::structures(settings, cfg) {
        r.add(true, "结构体", e.to_string());
    }
    if let Err(e) = crate::recipes::validate_history(settings) {
        r.add(true, "配方版本", e.to_string());
    }
    if let Err(e) = HistoryPolicy::parse(settings)
        .and_then(|_| HistoryPolicy::validate_conditions(settings, &cfg.tags))
    {
        r.add(true, "历史库", e.to_string());
    }
    if let Err(e) = cfg.validate() {
        r.add(true, "采集配置", e.to_string());
    }
    if r.filter.is_empty() {
        for hit in scada_driver::address_conflicts(&cfg.devices, &cfg.tags) {
            r.add(
                false,
                &format!("变量 / {}", hit.id),
                format!(
                    "与 {} {}{}",
                    hit.other,
                    hit.reason,
                    if hit.writable { "，涉及写入" } else { "" }
                ),
            );
        }
    }
    let mut inputs: HashMap<&str, Vec<_>> = HashMap::new();
    let mut seen = HashSet::new();
    for t in &d.tags {
        let loc = format!("变量 / {}", t.id);
        if let Some(a) = &t.acquisition {
            for (name, id) in [
                ("采集条件", &a.condition_tag_id),
                ("写入条件", &a.write_when),
            ] {
                if !id.is_empty() {
                    r.tag(cfg, &format!("{loc} / {name}"), id, false);
                }
            }
            if let Some(f) = &a.feedback
                && !f.tag_id.is_empty()
                && f.tag_id != t.id
            {
                r.tag(cfg, &format!("{loc} / 写入反馈"), &f.tag_id, false);
            }
        }
        if t.name.trim().is_empty() || t.id.trim().is_empty() || t.id.contains('/') {
            r.add(true, &loc, "变量名称或 ID 无效");
        }
        if t.deadband < 0. || t.min_value.zip(t.max_value).is_some_and(|(lo, hi)| lo > hi) {
            r.add(true, &loc, "死区必须非负，最小值不能大于最大值");
        }
        if t.scope == "system" && t.writable {
            r.add(true, &loc, "系统变量不能设为可写");
        }
        if !seen.insert(&t.id) || t.project_id != Some(p.id) {
            r.add(true, &loc, "变量 ID 重复或工程归属错误");
        }
        if t.data_type.as_str() == "struct"
            && !items(&settings["udts"])
                .iter()
                .any(|u| u["name"].as_str() == t.udt_name.as_deref())
        {
            r.add(true, &loc, "结构体类型不存在");
        }
        if t.scope == "calculated"
            && let Ok(refs) =
                scada_rtdb::calculation::dependencies(t.expression.as_deref().unwrap_or(""))
        {
            for id in refs {
                r.record(&format!("计算变量 / {}", t.id), &id, false, false);
            }
        }
        if t.scope == "external" {
            inputs.entry(&t.device_id).or_default().push(t.clone());
            if !cfg.devices.contains_key(&t.device_id) {
                r.add(true, &loc, format!("设备不存在：{}", t.device_id));
            }
            if t.address.trim().is_empty() {
                r.add(true, &loc, "外部变量地址为空");
            }
        }
    }
    seen.clear();
    for v in &d.devices {
        let loc = format!("设备 / {}", v.id);
        if !seen.insert(&v.id)
            || v.id.trim().is_empty()
            || v.id.contains('/')
            || v.name.trim().is_empty()
            || v.project_id != Some(p.id)
            || !v.config.is_object()
        {
            r.add(true, &loc, "设备 ID 重复、归属错误或配置无效");
        }
        if !v.enabled {
            let mut active = v.clone();
            active.enabled = true;
            if let Err(e) = scada_driver::validate(
                &active,
                inputs.get(v.id.as_str()).map_or(&[], Vec::as_slice),
            ) {
                r.add(false, &loc, format!("启用前请修正：{e}"));
            }
        }
    }
    seen.clear();
    for a in &d.alarm_rules {
        let loc = format!("报警 / {} / {}", a.name, a.tag_id);
        r.record(&loc, &a.tag_id, false, false);
        if let Some(id) = &a.logic.threshold_tag_id {
            r.record(&format!("{loc} / 动态阈值"), id, false, false);
        }
        if let Some(id) = &a.logic.inhibit_tag_id {
            r.record(&format!("{loc} / 条件抑制"), id, false, false);
        }
        if !seen.insert(&a.id) || a.project_id != Some(p.id) {
            r.add(true, &loc, "规则 ID 重复或工程归属错误");
        }
        if let Err(e) = validate_rule(&mut a.clone(), cfg) {
            r.add(true, &loc, e.0.to_string());
        }
    }
    let screens: HashSet<_> = d.screens.iter().map(|s| s.id.to_string()).collect();
    if screens.len() != d.screens.len() {
        r.add(true, "画面", "画面 ID 重复");
    }
    if screens.is_empty() {
        r.add(false, "画面", "工程尚无画面");
    }
    let start = text(&settings["startPageId"]);
    if !start.is_empty() && !screens.contains(start) {
        r.add(true, "工程首页", format!("画面不存在：{start}"));
    }
    for s in &d.screens {
        let loc = format!("画面 / {}", s.name);
        if s.name.trim().is_empty()
            || s.project_id != p.id
            || s.width <= 0
            || s.height <= 0
            || s.schema_version != 1
            || !s.content["nodes"].is_array()
        {
            r.add(true, &loc, "画面名称、归属、尺寸、格式版本或图元列表无效");
        }
        let mut nodes = HashSet::new();
        for n in items(&s.content["nodes"]) {
            let command = text(&n["props"]["panelControlTagId"]);
            if !command.is_empty() {
                let props = &n["props"];
                for key in ["panelStopTagId", "panelPermitTagId", "faultTagId", "tagId"] {
                    let id = text(if key=="tagId" {&n[key]} else {&props[key]});
                    if cfg.tags.get(id).is_some_and(|t| t.data_type != scada_core::TagDataType::Bool) {
                        r.add(true, &loc, format!("启停面板信号必须是布尔测点：{id}"));
                    }
                }
                let pulse = matches!(props["panelMode"].as_str(), Some("pulse" | "split"));
                for id in [command, text(&props["panelStopTagId"])] {
                    if let Some(tag) = cfg.tags.get(id) {
                        let acq = tag.acquisition.as_ref();
                        if pulse && (tag.retain || acq.is_some_and(|a| !a.write_when.is_empty())) {
                            r.add(true, &loc, format!("脉冲命令点不能保持或配置变量写入条件：{id}"));
                        }
                        if (pulse || props["panelFeedbackMs"].as_u64().unwrap_or(0)>0)
                            && acq.is_some_and(|a| a.feedback.is_some()) {
                            r.add(true, &loc, format!("面板脉冲或反馈与变量回读冲突：{id}"));
                        }
                    }
                }
            }
            if !command.is_empty()
                && cfg.tags.get(command).is_some_and(|t| t.data_type != scada_core::TagDataType::Bool)
            {
                r.add(true, &loc, format!("设备启停命令必须是布尔测点：{command}"));
            }
            inspect_node(
                &mut r,
                n,
                &mut nodes,
                &loc,
                settings,
                &screens,
                |r, path, id, write| r.tag(cfg, path, id, write),
            );
        }
    }
    device_templates::scan_templates(&mut r, settings, &d.screens, cfg);
    let mut archived = HashSet::new();
    for (key, title, child) in [
        ("historyGroups", "历史组", "tagIds"),
        ("recipes", "配方", "params"),
        ("dataTables", "数据表", "columns"),
        ("peripherals", "外设", ""),
        ("scripts", "脚本", ""),
        ("udts", "结构体", "fields"),
        ("imageAssets", "图库", ""),
        ("alarmGroups", "报警组", ""),
    ] {
        if settings.get(key).is_some() && !settings[key].is_array() {
            r.add(true, title, "配置应为数组");
        }
        let mut ids = HashSet::new();
        for entry in items(&settings[key]) {
            let loc = format!("{} / {}", title, text(&entry["name"]));
            if text(&entry["id"]).is_empty()
                || !ids.insert(text(&entry["id"]))
                || !entry["name"].is_string()
                || (!child.is_empty() && !entry[child].is_array())
            {
                r.add(true, &loc, "配置项结构无效或 ID 重复");
            }
            if key == "dataTables" && !entry["records"].is_array() {
                r.add(true, &loc, "缺少数据表记录数组");
            }
            if key == "imageAssets" && !entry["dataUrl"].is_string() {
                r.add(true, &loc, "缺少图片内容");
            }
            match key {
                "historyGroups" if !text(&entry["conditionTagId"]).is_empty() => {
                    r.tag(
                        cfg,
                        &format!("{loc} / 归档条件"),
                        text(&entry["conditionTagId"]),
                        false,
                    );
                }
                "alarmGroups" => {
                    for tag in items(&entry["tagIds"]) {
                        r.tag(cfg, &loc, text(tag), false);
                    }
                }
                "peripherals" if !text(&entry["boundTagId"]).is_empty() => {
                    r.tag(cfg, &loc, text(&entry["boundTagId"]), true)
                }
                "recipes" => {
                    if let Err(e) = crate::recipes::validate(entry, cfg) {
                        r.add(true, &loc, e.to_string());
                    }
                }
                "scripts" => {
                    if entry["enabled"] == true {
                        if entry["trigger"] == "change" {
                            r.tag(cfg, &loc, text(&entry["tagId"]), false);
                        }
                        if entry["trigger"] == "alarm"
                            && !text(&entry["ruleId"]).is_empty()
                            && !d.alarm_rules.iter().any(|rule| rule.id == entry["ruleId"])
                        {
                            r.add(true, &loc, "报警触发规则不存在");
                        }
                        for field in ["readTags", "writeTags"] {
                            for id in items(&entry[field]) {
                                r.tag(cfg, &loc, text(id), field == "writeTags");
                            }
                        }
                    }
                    if !entry["code"].is_string() {
                        r.add(true, &loc, "缺少脚本内容");
                    }
                    if entry["enabled"] != true {
                        if entry["trigger"] == "change" {
                            r.record(&loc, text(&entry["tagId"]), false, false);
                        }
                        for field in ["readTags", "writeTags"] {
                            for id in items(&entry[field]) {
                                r.record(&loc, text(id), field == "writeTags", false);
                            }
                        }
                    }
                    for hit in crate::script_refs::bindings(text(&entry["code"])) {
                        let path = format!("{loc} / 第 {} 行 · {}", hit.line, hit.method);
                        r.record(&path, hit.id, hit.method.starts_with("write"), true);
                        if !cfg.tags.contains_key(hit.id) {
                            r.add(false, &path, format!("请检查脚本中的测点：{}", hit.id));
                        }
                    }
                }
                _ => {}
            }
            let mut recipe_ids = HashSet::new();
            for item in items(&entry[child]) {
                if key != "historyGroups" && !item.is_object() {
                    r.add(true, &loc, "配置项内容无效");
                    continue;
                }
                let id = text(&item["tagId"]);
                match key {
                    "historyGroups" => {
                        r.tag(cfg, &loc, text(item), false);
                        if !archived.insert(text(item)) {
                            r.add(false, &loc, format!("重复归档：{}", text(item)));
                        }
                        if cfg.tags.get(text(item)).is_some_and(|t| !t.archive) {
                            r.add(false, &loc, format!("未开启归档：{}", text(item)));
                        }
                    }
                    "recipes" => {
                        let param = format!("{loc} / {}", text(&item["label"]));
                        r.tag(cfg, &param, id, true);
                        if !recipe_ids.insert(id) {
                            r.add(true, &param, format!("配方内重复写入测点：{id}"));
                        }
                        let feedback = text(&item["readbackTagId"]);
                        if !feedback.is_empty() && feedback != id {
                            r.tag(cfg, &param, feedback, false);
                        }
                    }
                    "dataTables" if !id.is_empty() => {
                        r.tag(cfg, &format!("{loc} / {}", text(&item["label"])), id, false)
                    }
                    _ => {}
                }
            }
        }
    }
    r.issues.sort_by_key(|issue| issue.level != "error");
    r
}

fn inspect_node(
    r: &mut Report,
    n: &Value,
    nodes: &mut HashSet<String>,
    loc: &str,
    settings: &Value,
    screens: &HashSet<String>,
    mut tag: impl FnMut(&mut Report, &str, &str, bool),
) {
    let id = text(&n["id"]);
    let path = format!("{} / {} ({})", loc, text(&n["name"]), id);
    if id.is_empty()
        || !nodes.insert(id.to_owned())
        || !n["props"].is_object()
        || !n["type"].is_string()
        || !n["name"].is_string()
        || ["x", "y", "width", "height"]
            .iter()
            .any(|k| !n[*k].is_number())
    {
        r.add(true, &path, "图元 ID 重复或图元结构无效");
    }
    let props = &n["props"];
    let kind = text(&n["type"]);
    if !props["tagIds"].is_null() && !props["tagIds"].is_array() {
        r.add(true, &path, "绑定测点列表必须为数组");
    }
    if n["width"].as_f64().is_some_and(|v| v < 0.) || n["height"].as_f64().is_some_and(|v| v < 0.) {
        r.add(true, &path, "图元宽度与高度不能为负数");
    }
    let command = text(&props["panelControlTagId"]);
    let write = matches!(kind, "control_button" | "numeric_input" | "dropdown")
        || (props["clickable"] == true && command.is_empty());
    if !command.is_empty() {
        if !supports_panel_control(kind) || text(&n["tagId"]).is_empty()
            || command == text(&props["faultTagId"])
        {
            r.add(true, &path, "设备控制需要有效的状态反馈，命令不能绑定故障信号");
        }
        tag(r, &format!("{path} / 设备控制"), command, true);
        let stop=text(&props["panelStopTagId"]);
        let permit=text(&props["panelPermitTagId"]);
        let mode=props["panelMode"].as_str().unwrap_or("hold");
        let timeout=if props["panelFeedbackMs"].is_null(){0}else{props["panelFeedbackMs"].as_u64().unwrap_or(u64::MAX)};
        if !matches!(mode,"hold"|"pulse"|"split") || (mode=="split")==stop.is_empty()
            || (mode!="hold" && !props["panelPulseMs"].as_u64().is_some_and(|v|(100..=5000).contains(&v)))
            || (timeout!=0 && !(100..=30000).contains(&timeout)) {
            r.add(true, &path, "请检查控制方式、独立停止点、脉冲宽度和反馈超时");
        }
        if command==stop || [command,stop].iter().any(|&id| !id.is_empty() && (id==permit || id==text(&props["faultTagId"]) ||
            ((timeout>0 || mode!="hold") && id==text(&n["tagId"])))) {
            r.add(true, &path, "设备命令与联锁、故障或反馈点冲突");
        }
        if !stop.is_empty(){tag(r,&format!("{path} / 停止命令"),stop,true);}
        if !permit.is_empty(){tag(r,&format!("{path} / 启动联锁"),permit,false);}
    }
    if !n["events"].is_null()
        && (!n["events"].is_array() || items(&n["events"]).iter().any(|e| !e["action"].is_string()))
    {
        r.add(true, &path, "图元事件配置无效");
    }
    if matches!(
        kind,
        "pump" | "valve" | "tank" | "gauge" | "value_card" | "indicator" | "trend" | "bar_chart"
            | "metric" | "stat_card" | "status_grid" | "ranking"
            | "fan" | "motor" | "compressor" | "conveyor" | "mixer" | "heat_exchanger"
            | "transformer" | "breaker"
    ) && !write
        && text(&n["tagId"]).is_empty()
        && items(&props["tagIds"]).is_empty()
    {
        r.add(false, &path, "图元尚未绑定测点");
    }
    if write || !text(&n["tagId"]).is_empty() {
        tag(r, &path, text(&n["tagId"]), write);
    }
    for (key, val) in [
        ("故障", &props["faultTagId"]),
        ("动态效果", &n["animation"]["tagId"]),
        ("显示", &n["animation"]["visibleTagId"]),
        ("闪烁", &n["animation"]["blinkTagId"]),
    ] {
        if !text(val).is_empty() {
            tag(r, &format!("{path} / {key}"), text(val), false);
        }
    }
    for t in items(&props["tagIds"]) {
        tag(r, &path, text(t), false);
    }
    if matches!(kind, "nav_button" | "popup_button") || !text(&props["targetScreenId"]).is_empty() {
        let target = text(&props["targetScreenId"]);
        if !screens.contains(target) {
            r.add(true, &path, format!("跳转目标不存在：{target}"));
        }
    }
    for event in items(&n["events"]) {
        match text(&event["action"]) {
            "write_tag" => tag(
                r,
                &format!("{path} / 写入事件"),
                text(&event["tagId"]),
                true,
            ),
            "open_popup" | "navigate_screen"
                if !screens.contains(text(&event["targetScreenId"])) =>
            {
                r.add(true, &path, "事件目标画面不存在")
            }
            "run_script"
                if !items(&settings["scripts"])
                    .iter()
                    .any(|s| s["id"] == event["scriptId"]) =>
            {
                r.add(true, &path, "事件目标脚本不存在")
            }
            _ => {}
        }
    }
}
