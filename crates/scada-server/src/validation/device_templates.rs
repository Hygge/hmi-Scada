use super::{Config, HashMap, HashSet, Report, ScadaError, Value, inspect_node, items, text};
use scada_core::{Screen, TagDataType};

const DEVICE: &str = "${Device}";

pub(crate) fn validate_templates(
    settings: &Value,
    screens: &[Screen],
    cfg: &Config,
) -> Result<(), ScadaError> {
    let mut report = Report::default();
    scan_templates(&mut report, settings, screens, cfg);
    if let Some(issue) = report.issues.iter().find(|i| i.level == "error") {
        return Err(ScadaError::Validation(format!(
            "{}：{}",
            issue.location, issue.message
        )));
    }
    Ok(())
}

struct Master<'a> {
    name: &'a str,
    fields: &'a [Value],
    writes: HashSet<String>,
}

pub(super) fn scan_templates(r: &mut Report, settings: &Value, screens: &[Screen], cfg: &Config) {
    let list = &settings["deviceTemplates"];
    if settings.get("deviceTemplates").is_some() && !list.is_array() {
        r.add(true, "设备模板", "模板列表必须为数组");
    }
    let screen_ids = screens.iter().map(|s| s.id.to_string()).collect();
    let mut masters = HashMap::new();
    for t in items(list) {
        let id = text(&t["id"]);
        let name = text(&t["name"]);
        let loc = format!("设备模板 / {name}");
        if id.trim().is_empty()
            || name.trim().is_empty()
            || masters.contains_key(id)
            || t["version"].as_u64().unwrap_or(0) == 0
            || ["width", "height"]
                .iter()
                .any(|k| t[*k].as_f64().unwrap_or(0.) <= 0.)
            || items(&t["nodes"]).is_empty()
            || !t["fields"].is_array()
        {
            r.add(true, &loc, "模板 ID 重复、版本、尺寸或内容无效");
            continue;
        }
        let fields = items(&t["fields"]);
        let mut patterns = HashSet::new();
        let mut writes = HashSet::new();
        for f in fields {
            let pattern = text(&f["pattern"]);
            let role = text(&f["role"]);
            if pattern.trim().is_empty()
                || pattern.replace(DEVICE, "").contains("${")
                || !patterns.insert(pattern)
                || text(&f["label"]).trim().is_empty()
                || !matches!(role, "monitor" | "switch" | "setpoint" | "command")
            {
                r.add(true, &loc, format!("参数重复或定义无效：{pattern}"));
            }
            if role != "monitor" {
                writes.insert(pattern.to_owned());
            }
        }
        let mut nodes = HashSet::new();
        for n in items(&t["nodes"]) {
            if [
                &n["tagId"],
                &n["props"]["faultTagId"],
                &n["props"]["panelControlTagId"],
                &n["props"]["panelStopTagId"],
                &n["props"]["panelPermitTagId"],
                &n["animation"]["tagId"],
                &n["animation"]["visibleTagId"],
                &n["animation"]["blinkTagId"],
            ]
            .iter()
            .any(|id| !id.is_null() && !id.is_string())
            {
                r.add(true, &loc, "图元测点参数必须是字符串");
            }
            if n["type"] == "component" {
                r.add(true, &loc, "模板内不能嵌套设备实例");
            }
            inspect_node(
                r,
                n,
                &mut nodes,
                &loc,
                settings,
                &screen_ids,
                |r, path, pattern, write| {
                    if !patterns.contains(pattern) {
                        r.add(true, path, format!("图元绑定未在模板中声明：{pattern}"));
                    }
                    if write {
                        writes.insert(pattern.to_owned());
                    }
                },
            );
        }
        // 固定引用在尚未放置实例的母版中同样需要保护。
        for f in fields {
            let pattern = text(&f["pattern"]);
            if !pattern.contains(DEVICE) {
                check_field(r, cfg, &loc, f, pattern, writes.contains(pattern));
            }
        }
        masters.insert(
            id,
            Master {
                name,
                fields,
                writes,
            },
        );
    }

    for screen in screens {
        for n in items(&screen.content["nodes"])
            .iter()
            .filter(|n| n["type"] == "component")
        {
            let props = &n["props"];
            let loc = format!(
                "画面 / {} / {} ({})",
                screen.name,
                text(&n["name"]),
                text(&n["id"])
            );
            let Some(master) = masters.get(text(&props["templateId"])) else {
                r.add(true, &loc, "设备模板不存在或已被删除");
                continue;
            };
            let device = text(&props["device"]);
            let overrides = &props["overrides"];
            if device.trim().is_empty()
                || device.contains("${")
                || (!overrides.is_null() && !overrides.is_object())
            {
                r.add(true, &loc, "设备前缀或映射无效");
            }
            if let Some(map) = overrides.as_object() {
                for (key, value) in map {
                    if text(value).trim().is_empty()
                        || !master.fields.iter().any(|f| f["pattern"] == *key)
                    {
                        r.add(true, &loc, format!("无效的实例映射：{key}"));
                    }
                }
            }
            for f in master.fields {
                let pattern = text(&f["pattern"]);
                let tag = overrides
                    .get(pattern)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| pattern.replace(DEVICE, device));
                let location = format!("{} / {} / {}", loc, master.name, text(&f["label"]));
                check_field(r, cfg, &location, f, &tag, master.writes.contains(pattern));
            }
        }
    }
}

fn check_field(r: &mut Report, cfg: &Config, loc: &str, field: &Value, id: &str, write: bool) {
    r.tag(cfg, loc, id, write);
    if let Some(tag) = cfg.tags.get(id) {
        let valid = match text(&field["role"]) {
            "switch" | "command" => tag.data_type == TagDataType::Bool,
            "setpoint" => !matches!(
                tag.data_type,
                TagDataType::Bool
                    | TagDataType::String
                    | TagDataType::Datetime
                    | TagDataType::Struct
            ),
            _ => true,
        };
        if !valid {
            r.add(true, loc, format!("面板控制与测点类型不符：{id}"));
        }
    }
}
