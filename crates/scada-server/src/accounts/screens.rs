use super::{User, invalid};
use crate::{AppState, api::ApiError, runtime::ProjectRuntime};
use scada_core::{ScadaError, Screen, TagValue};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Access {
    Hidden,
    View,
    Operate,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    default_access: Access,
    #[serde(default)]
    nodes: BTreeMap<String, Access>,
}
impl Grant {
    fn access(&self, id: &str) -> Access {
        self.nodes.get(id).copied().unwrap_or(self.default_access)
    }
    // Evaluate both defaults before merging exceptions. A per-node restriction in one
    // role cannot remove access explicitly granted by another role.
    fn union(&mut self, other: &Self) {
        let default_access = self.default_access.max(other.default_access);
        let nodes = self
            .nodes
            .keys()
            .chain(other.nodes.keys())
            .filter_map(|id| {
                let level = self.access(id).max(other.access(id));
                (level != default_access).then(|| (id.clone(), level))
            })
            .collect();
        *self = Self {
            default_access,
            nodes,
        };
    }
}

pub type Policies = BTreeMap<Uuid, BTreeMap<Uuid, Grant>>;
pub fn project_ids<S: Serializer>(policies: &Policies, s: S) -> Result<S::Ok, S::Error> {
    policies.keys().collect::<Vec<_>>().serialize(s)
}
pub fn merge(target: &mut Policies, add: &Policies) {
    for (project, screens) in add {
        let entries = target.entry(*project).or_default();
        for (id, grant) in screens {
            entries
                .entry(*id)
                .and_modify(|g| g.union(grant))
                .or_insert_with(|| grant.clone());
        }
    }
}
pub async fn validate(app: &AppState, policies: &Policies) -> Result<(), ApiError> {
    for (project, screens) in policies {
        app.manager.get(*project).await?;
        let all = app.storage.list_screens(*project).await?;
        for (id, grant) in screens {
            let screen = all
                .iter()
                .find(|s| s.id == *id && s.project_id == *project)
                .ok_or_else(|| invalid("画面不存在或不属于所选工程，请刷新权限配置"))?;
            let mut ids = HashSet::new();
            for node in rows(&screen.content["nodes"]) {
                if !node["id"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && ids.insert(id))
                {
                    return Err(invalid("画面存在空白或重复图元 ID，请先修正画面"));
                }
            }
            if grant.nodes.keys().any(|n| !ids.contains(n.as_str())) {
                return Err(invalid("所选图元已不存在，请清理失效授权"));
            }
        }
    }
    Ok(())
}

fn rows(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn denied() -> ScadaError {
    ScadaError::Forbidden("当前角色无权操作该画面或图元".into())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub panel: Option<String>,
    pub screen_id: Option<Uuid>,
    pub node_id: Option<String>,
}
impl User {
    pub fn restricted(&self, project: Uuid) -> bool {
        self.screen_access.contains_key(&project)
    }
    pub fn screen_visible(&self, project: Uuid, id: Uuid) -> bool {
        self.screen_access
            .get(&project)
            .is_none_or(|s| s.contains_key(&id))
    }
    pub fn project_screen(&self, mut screen: Screen) -> Option<Screen> {
        let Some(screens) = self.screen_access.get(&screen.project_id) else {
            return Some(screen);
        };
        let grant = screens.get(&screen.id)?;
        let mut seen = HashSet::new();
        let mut duplicates = HashSet::new();
        for node in rows(&screen.content["nodes"]) {
            if let Some(id) = node["id"].as_str()
                && !seen.insert(id)
            {
                duplicates.insert(id.to_owned());
            }
        }
        if let Some(nodes) = screen.content["nodes"].as_array_mut() {
            nodes.retain_mut(|node| {
                let Some(id) = node["id"].as_str() else {
                    return false;
                };
                if id.is_empty() || duplicates.contains(id) {
                    return false;
                }
                let access = grant.access(id);
                if access == Access::Hidden {
                    return false;
                }
                node["runtimeReadOnly"] = json!(access == Access::View);
                let visible_target = |v: &Value| {
                    v.as_str()
                        .and_then(|s| s.parse::<Uuid>().ok())
                        .is_some_and(|id| screens.contains_key(&id))
                };
                if let Some(props) = node.get_mut("props").and_then(Value::as_object_mut)
                    && props
                        .get("targetScreenId")
                        .is_some_and(|id| !visible_target(id))
                {
                    props.remove("targetScreenId");
                }
                if access == Access::View {
                    node.as_object_mut().unwrap().remove("events");
                } else if let Some(events) = node["events"].as_array_mut() {
                    for event in events {
                        if matches!(
                            event["action"].as_str(),
                            Some("open_popup" | "navigate_screen")
                        ) && !visible_target(&event["targetScreenId"])
                        {
                            *event = json!({"trigger":event["trigger"],"action":"none"});
                        }
                    }
                }
                true
            });
        }
        Some(screen)
    }

    // Called under the same runtime lock as the actual operation. Always bind to the
    // persisted screen and instance, never accept tag mappings supplied by the caller.
    pub async fn check_source(
        &self,
        rt: &ProjectRuntime,
        source: &Source,
        write: Option<(&str, &TagValue)>,
    ) -> Result<(), ScadaError> {
        let Some(screens) = self.screen_access.get(&rt.id) else {
            return Ok(());
        };
        let id = source.screen_id.ok_or_else(denied)?;
        let node_id = source
            .node_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or_else(denied)?;
        if !screens
            .get(&id)
            .is_some_and(|g| g.access(node_id) == Access::Operate)
        {
            return Err(denied());
        }
        let screen = rt.storage.get_screen(id).await?;
        if screen.project_id != rt.id {
            return Err(denied());
        }
        let mut matches = rows(&screen.content["nodes"])
            .iter()
            .filter(|n| n["id"] == node_id);
        let node = matches.next().ok_or_else(denied)?;
        if matches.next().is_some() || node["hidden"] == true {
            return Err(denied());
        }
        if accepts(node, write, |s| s.to_owned()) {
            return Ok(());
        }
        if node["type"] == "component" {
            let props = &node["props"];
            let project = rt.storage.get_project(rt.id).await?;
            let master = rows(&project.settings["deviceTemplates"])
                .iter()
                .find(|t| t["id"] == props["templateId"])
                .ok_or_else(denied)?;
            let resolve = |pattern: &str| {
                props["overrides"][pattern]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        pattern.replace("${Device}", props["device"].as_str().unwrap_or_default())
                    })
            };
            if let Some((tag, value)) = write
                && rows(&master["fields"]).iter().any(|field| {
                    field["pattern"].as_str().is_some_and(|p| resolve(p) == tag)
                        && match field["role"].as_str() {
                            Some("switch" | "setpoint") => true,
                            Some("command") => json!(value) == true,
                            _ => false,
                        }
                })
            {
                return Ok(());
            }
            if rows(&master["nodes"])
                .iter()
                .any(|n| n["hidden"] != true && accepts(n, write, resolve))
            {
                return Ok(());
            }
        }
        Err(denied())
    }
}

fn accepts(
    node: &Value,
    write: Option<(&str, &TagValue)>,
    resolve: impl Fn(&str) -> String,
) -> bool {
    let Some((tag, value)) = write else {
        return node["type"] == "alarm_table";
    };
    let matches = |id: &Value| {
        id.as_str()
            .is_some_and(|s| !s.is_empty() && resolve(s) == tag)
    };
    let value = json!(value);
    let command = &node["props"]["panelControlTagId"];
    if (matches(command) || (node["props"]["panelMode"] == "split" && matches(&node["props"]["panelStopTagId"])))
        && (!matches!(node["props"]["panelMode"].as_str(), Some("pulse" | "split")) || value == true)
        && crate::validation::supports_panel_control(node["type"].as_str().unwrap_or_default())
        && node["tagId"].as_str().is_some_and(|s| !s.is_empty())
        && !matches(&node["props"]["faultTagId"])
        && value.is_boolean()
    {
        return true;
    }
    if matches(&node["tagId"]) {
        let allowed = match node["type"].as_str() {
            Some("numeric_input") => value.is_number(),
            Some("control_button") => value.is_boolean(),
            Some("pump" | "valve") => node["props"]["clickable"] == true
                && command.as_str().unwrap_or_default().is_empty() && value.is_boolean(),
            Some("dropdown") => node["props"]["options"].as_array().map_or_else(
                || value == 0 || value == 1,
                |options| options.iter().any(|o| same_value(&o["value"], &value)),
            ),
            _ => false,
        };
        if allowed {
            return true;
        }
    }
    rows(&node["events"])
        .iter()
        .find(|e| e["trigger"] == "click")
        .is_some_and(|e| {
            e["action"] == "write_tag" && matches(&e["tagId"]) && same_value(&e["value"], &value)
        })
}
fn same_value(configured: &Value, requested: &Value) -> bool {
    if configured == requested {
        return true;
    }
    let Some(s) = configured.as_str().map(str::trim) else {
        return configured
            .as_f64()
            .is_some_and(|n| Some(n) == requested.as_f64());
    };
    match s {
        "true" => requested == true,
        "false" => requested == false,
        _ => s
            .parse::<f64>()
            .map_or_else(|_| requested == s, |n| Some(n) == requested.as_f64()),
    }
}

#[test]
fn panel_control_only_authorizes_the_configured_boolean_command() {
    let mut node = json!({"type":"pump","tagId":"RUN",
        "props":{"clickable":true,"panelControlTagId":"CMD","faultTagId":"FAULT"}});
    let allowed = |node: &Value, id: &str, value: TagValue| {
        accepts(node, Some((id, &value)), |s| format!("M1.{s}"))
    };
    assert!(allowed(&node, "M1.CMD", TagValue::Bool(true)));
    assert!(allowed(&node, "M1.CMD", TagValue::Bool(false)));
    assert!(!allowed(&node, "M1.CMD", TagValue::Int(1)));
    assert!(!allowed(&node, "M1.RUN", TagValue::Bool(true)));
    assert!(!allowed(&node, "M2.CMD", TagValue::Bool(true)));
    node["props"]["panelControlTagId"] = json!("FAULT");
    assert!(!allowed(&node, "M1.FAULT", TagValue::Bool(true)));
    node["props"]["panelControlTagId"] = Value::Null;
    assert!(allowed(&node, "M1.RUN", TagValue::Bool(true)));
}
