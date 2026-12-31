//! Project-scoped engineering metadata. Instances are expanded once into scalar
//! points so the ordinary driver validation, backup and transaction remain authoritative.
use crate::runtime::Config;
use scada_core::{Project, ScadaError, TagDataType as Kind, TagDefinition, TagValue};
use serde::{Deserialize, Serialize};

pub mod linkage;
mod members;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

fn bad(message: impl Into<String>) -> ScadaError {
    ScadaError::Validation(message.into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    #[serde(default)]
    policy: scada_core::AlarmGroupPolicy,
    id: String,
    name: String,
    parent_id: Option<String>,
    #[serde(default)]
    tag_ids: Vec<String>,
}

pub fn alarm_tags(
    settings: &Value,
    config: &Config,
    selected: Option<&str>,
) -> Result<HashSet<String>, ScadaError> {
    let mut plans = alarm_plans(settings, config)?;
    match selected {
        Some(id) => plans
            .remove(id)
            .map(|p| p.tags)
            .ok_or_else(|| bad("报警组不存在，请刷新工程")),
        None => Ok(HashSet::new()),
    }
}

pub type GroupHolds = std::collections::BTreeMap<String, scada_core::AlarmSuppression>;
pub fn group_holds(settings: &Value) -> GroupHolds {
    serde_json::from_value::<GroupHolds>(settings["alarmGroupHolds"].clone())
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, s)| s.until > chrono::Utc::now())
        .collect()
}

pub fn alarm_plans(
    settings: &Value,
    config: &Config,
) -> Result<std::collections::BTreeMap<String, scada_alarm::GroupPlan>, ScadaError> {
    let groups: Vec<Group> = match settings.get("alarmGroups") {
        None => vec![],
        Some(v) => {
            serde_json::from_value(v.clone()).map_err(|_| bad("报警组或通知策略格式无效"))?
        }
    };
    let holds = group_holds(settings);
    let mut plans = std::collections::BTreeMap::new();
    let mut index = HashMap::new();
    let mut names = HashSet::new();
    for g in &groups {
        let policy = &g.policy;
        if !(1..=3600).contains(&policy.window_secs)
            || !(2..=10000).contains(&policy.storm_count)
            || !(0..=3600).contains(&policy.cooldown_secs)
        {
            return Err(bad("风暴窗口 1–3600 秒，次数 2–10000，通知间隔 0–3600 秒"));
        }
        plans.insert(
            g.id.clone(),
            scada_alarm::GroupPlan {
                tags: HashSet::new(),
                policy: policy.clone(),
                until: holds.get(&g.id).map(|s| s.until),
            },
        );
        if g.id.trim().is_empty()
            || g.id == "all"
            || g.name.trim().is_empty()
            || index.insert(g.id.as_str(), g).is_some()
            || !names.insert((&g.parent_id, g.name.trim()))
        {
            return Err(bad("报警组 ID 或同级名称为空或重复"));
        }
    }
    for g in &groups {
        let mut current = Some(g.id.as_str());
        let mut seen = HashSet::new();

        while let Some(id) = current {
            if !seen.insert(id) || seen.len() > 16 {
                return Err(bad("报警组存在循环或层级超过 16 层"));
            }
            plans
                .get_mut(id)
                .ok_or_else(|| bad("报警组的父组不存在"))?
                .tags
                .extend(g.tag_ids.iter().cloned());
            current = index
                .get(id)
                .ok_or_else(|| bad("报警组的父组不存在"))?
                .parent_id
                .as_deref();
        }
        let mut direct = HashSet::new();
        for id in &g.tag_ids {
            if !config.tags.contains_key(id) || !direct.insert(id) {
                return Err(bad(format!("报警组「{}」的变量 {id} 不存在或重复", g.name)));
            }
        }
    }
    Ok(plans)
}

#[derive(Deserialize)]
pub struct Structure {
    id: String,
    name: String,
    fields: Vec<Field>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Field {
    type_id: Option<String>,
    array_len: Option<u32>,
    stride: Option<u32>,
    name: String,
    data_type: Kind,
    #[serde(default)]
    offset: String,
    #[serde(default)]
    unit: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    archive: bool,
    #[serde(default)]
    alarm_templates: Vec<linkage::AlarmTemplate>,
    archive_template: Option<linkage::ArchiveTemplate>,
}

fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.chars().count() <= 64 && s.chars().all(|c| c.is_alphanumeric() || c == '_')
}

pub fn structures(settings: &Value, config: &Config) -> Result<Vec<Structure>, ScadaError> {
    if settings
        .get("structureLinks")
        .is_some_and(|v| !v.is_object())
    {
        return Err(bad("实例关联数据格式错误"));
    }
    let types: Vec<Structure> = match settings.get("udts") {
        Some(value) => {
            serde_json::from_value(value.clone()).map_err(|_| bad("结构体字段格式错误"))?
        }
        None => vec![],
    };
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for ty in &types {
        if ty.id.trim().is_empty()
            || !ids.insert(&ty.id)
            || ty.name.trim().is_empty()
            || !names.insert(ty.name.as_str())
            || !(1..=256).contains(&ty.fields.len())
        {
            return Err(bad(
                "结构体名称和 ID 需非空且唯一，每个类型需有 1–256 个字段",
            ));
        }
        let mut fields = HashSet::new();
        for f in &ty.fields {
            linkage::validate(f)?;
            if !valid_name(&f.name) || !fields.insert(&f.name) {
                return Err(bad(format!(
                    "{} 字段名需唯一，仅允许 1–64 位文字、数字和下划线",
                    ty.name
                )));
            }
        }
    }
    for tag in config.tags.values() {
        if let Some(name) = tag.udt_name.as_deref().filter(|s| !s.is_empty())
            && !names.contains(name)
        {
            return Err(bad(format!(
                "变量 {} 仍引用结构体 {name}，不能删除或重命名",
                tag.id
            )));
        }
    }
    members::expand(&types)
}

#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    type_id: String,
    name: String,
    device_id: Option<String>,
    base: String,
    interval: i32,
    writable: bool,
}

fn register(
    name: &str,
    data_type: Kind,
    offset: &str,
    base: &str,
    occupied: &mut HashMap<u32, u16>,
    origin: u32,
) -> Result<String, ScadaError> {
    let invalid = || {
        bad(format!(
            "{} 的寄存器偏移无效，布尔量用 +0.0，数值用 +2，文本用 +4/8",
            name
        ))
    };
    let (area, number) = base.split_once(':').ok_or_else(invalid)?;
    let (_, zone) = scada_driver::modbus_tcp::split_station(area, 1, false).map_err(bad)?;
    if !matches!(zone, "hr" | "ir") {
        return Err(bad("基地址应为 hr:0 或 ir:0"));
    }
    let start: u32 = number.parse().map_err(|_| invalid())?;
    if start < origin {
        return Err(bad("起始寄存器小于设备地址基准"));
    }
    let raw = offset.trim().trim_start_matches('+');
    let (offset, suffix) = raw.split_at(raw.find(['.', '/']).unwrap_or(raw.len()));
    let delta = if offset.is_empty() && suffix.starts_with('.') {
        0
    } else {
        offset.parse::<u32>().map_err(|_| invalid())?
    };
    let address = start.checked_add(delta).ok_or_else(invalid)?;
    let bit = if data_type == Kind::Bool {
        Some(
            suffix
                .strip_prefix('.')
                .and_then(|s| s.parse::<u8>().ok())
                .filter(|b| *b < 16)
                .ok_or_else(invalid)?,
        )
    } else {
        None
    };
    let width = match data_type {
        Kind::String => suffix
            .strip_prefix('/')
            .and_then(|s| s.parse::<u32>().ok())
            .filter(|n| (1..=125).contains(n))
            .ok_or_else(invalid)?,
        Kind::Bool => 1,
        _ if !suffix.is_empty() => return Err(invalid()),
        Kind::Int32 | Kind::Uint32 | Kind::Float | Kind::Float32 => 2,
        Kind::Float64 | Kind::Int64 | Kind::Uint64 => 4,
        Kind::Datetime | Kind::Struct => return Err(bad("当前 Modbus 驱动不支持时间和嵌套类型")),
        _ => 1,
    };
    if address > 65536 + origin - width {
        return Err(bad("寄存器范围越界"));
    }
    for index in address..address + width {
        let mask = bit.map_or(u16::MAX, |n| 1u16 << n);
        let used = occupied.entry(index).or_default();
        if *used & mask != 0 {
            return Err(bad(format!(
                "字段 {} 与其他成员在 {area}:{index} 重叠",
                name
            )));
        }
        *used |= mask;
    }
    Ok(format!("{area}:{address}{suffix}"))
}

fn initial_for(kind: Kind) -> TagValue {
    match kind {
        Kind::Bool => TagValue::Bool(false),
        Kind::Datetime | Kind::String => TagValue::String(String::new()),
        _ => TagValue::Int(0),
    }
}

impl Instance {
    pub fn expand(
        &self,
        project: &Project,
        config: &Config,
    ) -> Result<Vec<TagDefinition>, ScadaError> {
        if structures(&project.settings, config)?.iter().any(|t| {
            t.id == self.type_id
                && t.fields
                    .iter()
                    .any(|f| !f.alarm_templates.is_empty() || f.archive_template.is_some())
        }) {
            return Err(bad("此结构体带有成员模板，请使用新版实例预览和应用接口"));
        }
        self.generate(project, config, false)
    }
    fn generate(
        &self,
        project: &Project,
        config: &Config,
        sync: bool,
    ) -> Result<Vec<TagDefinition>, ScadaError> {
        if !valid_name(&self.name) || !(10..=86400000).contains(&self.interval) {
            return Err(bad(
                "实例名仅允许 1–64 位文字、数字和下划线，采集周期应为 10–86400000 ms",
            ));
        }
        let ty = structures(&project.settings, config)?
            .into_iter()
            .find(|t| t.id == self.type_id)
            .ok_or_else(|| bad("结构体类型不存在"))?;
        let device = self
            .device_id
            .as_ref()
            .map(|id| config.devices.get(id).ok_or_else(|| bad("设备不存在")))
            .transpose()?;
        let prefix = format!("{}.", self.name);
        if !sync
            && config
                .tags
                .keys()
                .any(|id| id == &self.name || id.starts_with(&prefix))
        {
            return Err(bad("此实例名已被使用，请更换名称"));
        }
        let mut layout: Option<Box<dyn scada_driver::MemberLayout>> = match device {
            Some(d) if d.driver_type == "siemens_s7" => Some(Box::new(
                scada_driver::s7::Layout::new(d, &self.base, self.writable)?,
            )),
            Some(d) if d.driver_type == "omron_fins" => Some(Box::new(
                scada_driver::fins::Layout::new(d, &self.base, self.writable)?,
            )),
            Some(d) if d.driver_type == "mitsubishi_mc" => Some(Box::new(
                scada_driver::mc::Layout::new(d, &self.base, self.writable)?,
            )),
            _ => None,
        };
        if let (Some(layout), Some(d)) = (layout.as_mut(), device) {
            if sync {
                for t in config.tags.values().filter(|t| {
                    t.device_id == d.id
                        && t.id.starts_with(&prefix)
                        && t.udt_name.as_ref() == Some(&ty.name)
                        && !ty.fields.iter().any(|f| t.id[prefix.len()..] == f.name)
                }) {
                    layout.reserve(&t.address, t.data_type)?;
                }
            }
        }
        let mut occupied = HashMap::new();
        if sync && let Some(d) = device.filter(|d| scada_driver::is_modbus(&d.driver_type)) {
            let origin = u32::from(d.config["baseAddr"].as_u64() == Some(1));
            let area = self.base.split_once(':').map(|(area, _)| area);
            for old in config.tags.values().filter(|t| {
                t.device_id == d.id
                    && t.id.starts_with(&prefix)
                    && t.udt_name.as_ref() == Some(&ty.name)
            }) {
                if ty.fields.iter().any(|f| old.id[prefix.len()..] == f.name) {
                    continue;
                }
                if let Some((a, offset)) = old.address.split_once(':')
                    && Some(a) == area
                {
                    let end = offset.find(['.', '/']).unwrap_or(offset.len());
                    let base = format!("{a}:{}", &offset[..end]);
                    register(
                        &old.id,
                        old.data_type,
                        &format!("+0{}", &offset[end..]),
                        &base,
                        &mut occupied,
                        origin,
                    )?;
                }
            }
        }
        let mut tags = Vec::new();
        for f in ty.fields {
            let id = format!("{prefix}{}", f.name);
            let addr = match device {
                None => id.clone(),
                Some(_) if layout.is_some() => {
                    layout.as_mut().unwrap().member(f.data_type, &f.offset)?
                }
                Some(d) if scada_driver::is_modbus(&d.driver_type) => {
                    let origin = u32::from(d.config["baseAddr"].as_u64() == Some(1));
                    if self.writable
                        && self
                            .base
                            .rsplit('@')
                            .next()
                            .is_some_and(|s| s.starts_with("ir:"))
                    {
                        return Err(bad("输入寄存器仅可读"));
                    }
                    register(
                        &f.name,
                        f.data_type,
                        &f.offset,
                        &self.base,
                        &mut occupied,
                        origin,
                    )?
                }
                Some(d) if d.driver_type == "mqtt" && !self.writable => {
                    if self.base.trim().is_empty() || self.base.contains(['#', '+', '\0']) {
                        return Err(bad("请填写具体的 MQTT 主题"));
                    }
                    format!("{}#{}", self.base, f.name)
                }
                _ => {
                    return Err(bad(
                        "仅支持内部变量、Modbus、Siemens S7、Mitsubishi MC、Omron FINS 和只读 MQTT 主题",
                    ));
                }
            };
            let initial = device.is_none().then(|| initial_for(f.data_type));
            tags.push(TagDefinition {
                project_id: Some(project.id),
                device_id: device.map_or_else(|| "internal".into(), |d| d.id.clone()),
                name: id.clone(),
                id,
                group_name: self.name.clone(),
                udt_name: Some(ty.name.clone()),
                scope: if device.is_none() {
                    "internal"
                } else {
                    "external"
                }
                .into(),
                data_type: f.data_type,
                address: addr,
                writable: self.writable,
                poll_interval_ms: self.interval,
                acquisition_mode: "service".into(),
                byte_order: "device".into(),
                initial_value: initial,
                retain: false,
                expression: None,
                processing: vec![],
                format: None,
                acquisition: None,
                numeric: None,
                min_value: None,
                max_value: None,
                unit: f.unit,
                archive: f.archive,
                description: f.description,
                deadband: 0.,
            });
        }
        Ok(tags)
    }
}
