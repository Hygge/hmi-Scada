use crate::{
    accounts::screens::Source,
    runtime::{ProjectRuntime, RunState},
};
use scada_core::{ScadaError, TagQuality, TagValue};
use serde_json::{Value, json};

pub(crate) struct Plan {
    command: String,
    stop: String,
    permit: String,
    fault: String,
    pub status: String,
    pub start: bool,
    pub pulse_ms: u64,
    pub timeout_ms: u64,
}

fn invalid() -> ScadaError {
    ScadaError::Forbidden("设备控制配置无效或已变化，请刷新画面并核对命令与反馈绑定".into())
}

fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

impl ProjectRuntime {
    // The client echoes the configuration it confirmed. Only persisted mappings drive writes.
    pub(crate) async fn panel_plan(
        &self,
        source: &Source,
        id: &str,
        value: &TagValue,
    ) -> Result<Option<Plan>, ScadaError> {
        let (Some(screen), Some(key)) = (source.screen_id, source.node_id.as_deref()) else {
            return if source.panel.is_some() {
                Err(invalid())
            } else {
                Ok(None)
            };
        };
        let saved = self.storage.get_screen(screen).await?;
        if saved.project_id != self.id {
            return Err(invalid());
        }
        let mut matches = rows(&saved.content["nodes"])
            .iter()
            .filter(|n| n["id"] == key);
        let node = matches.next().ok_or_else(invalid)?;
        if matches.next().is_some() || node["hidden"] == true {
            return Err(invalid());
        }
        let mut plan = None;
        if node["type"] == "component" {
            let instance = &node["props"];
            let project = self.storage.get_project(self.id).await?;
            let master = rows(&project.settings["deviceTemplates"])
                .iter()
                .find(|t| t["id"] == instance["templateId"])
                .ok_or_else(invalid)?;
            for child in rows(&master["nodes"]) {
                if let Some(next) =
                    Plan::parse(child, Some(instance), id, value, source.panel.as_deref())?
                {
                    if plan.is_some() {
                        return Err(invalid());
                    }
                    plan = Some(next);
                }
            }
        } else {
            plan = Plan::parse(node, None, id, value, source.panel.as_deref())?;
        }
        if plan.is_none() && source.panel.is_some() {
            return Err(invalid());
        }
        Ok(plan)
    }
}

impl Plan {
    fn parse(
        node: &Value,
        instance: Option<&Value>,
        id: &str,
        value: &TagValue,
        echo: Option<&str>,
    ) -> Result<Option<Self>, ScadaError> {
        let p = &node["props"];
        let resolve = |v: &Value| {
            let s = v.as_str().unwrap_or_default();
            if let Some(i) = instance
                && !s.is_empty()
            {
                return i["overrides"][s]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        s.replace("${Device}", i["device"].as_str().unwrap_or_default())
                    });
            }
            s.to_owned()
        };
        let command = resolve(&p["panelControlTagId"]);
        let stop = resolve(&p["panelStopTagId"]);
        if command != id && stop != id {
            return Ok(None);
        }
        let status = resolve(&node["tagId"]);
        let permit = resolve(&p["panelPermitTagId"]);
        let fault = resolve(&p["faultTagId"]);
        let mode = if p["panelMode"].is_null() {
            "hold"
        } else {
            p["panelMode"].as_str().ok_or_else(invalid)?
        };
        let pulse_ms = match mode {
            "hold" => 0,
            "pulse" | "split" => p["panelPulseMs"]
                .as_u64()
                .filter(|ms| (100..=5000).contains(ms))
                .ok_or_else(invalid)?,
            _ => return Err(invalid()),
        };
        let timeout_ms = if p["panelFeedbackMs"].is_null() {
            0
        } else {
            p["panelFeedbackMs"].as_u64().ok_or_else(invalid)?
        };
        let TagValue::Bool(on) = value else {
            return Err(invalid());
        };
        if !crate::validation::supports_panel_control(node["type"].as_str().unwrap_or_default())
            || command.is_empty()
            || status.is_empty()
            || (mode == "split") == stop.is_empty()
            || command == stop
            || (pulse_ms > 0 && !on)
            || (timeout_ms != 0 && !(100..=30000).contains(&timeout_ms))
            || [&command, &stop].iter().any(|s| {
                !s.is_empty()
                    && (**s == fault
                        || **s == permit
                        || ((pulse_ms > 0 || timeout_ms > 0) && **s == status))
            })
        {
            return Err(invalid());
        }
        let expected = json!([
            mode, command, stop, status, permit, fault, pulse_ms, timeout_ms
        ]);
        if echo.is_some() || pulse_ms > 0 || timeout_ms > 0 || !permit.is_empty() {
            if echo
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .as_ref()
                != Some(&expected)
            {
                return Err(invalid());
            }
        }
        Ok(Some(Self {
            start: *on && id == command,
            command,
            stop,
            status,
            permit,
            fault,
            pulse_ms,
            timeout_ms,
        }))
    }

    pub fn other(&self, id: &str) -> Option<&str> {
        if self.stop.is_empty() {
            None
        } else if id == self.command {
            Some(&self.stop)
        } else {
            Some(&self.command)
        }
    }

    fn signal(rt: &ProjectRuntime, id: &str) -> Result<bool, ScadaError> {
        if let Some(point) = rt.db.get_point(id)
            && point.quality == TagQuality::Good
            && let TagValue::Bool(b) = point.value
        {
            return Ok(b);
        }
        Err(ScadaError::Forbidden(format!(
            "{id} 布尔信号质量异常或不可用"
        )))
    }

    pub fn check(
        &self,
        rt: &ProjectRuntime,
        state: &RunState,
        id: &str,
        has_feedback: bool,
    ) -> Result<(), ScadaError> {
        Self::signal(rt, &self.status)?;
        if self.start {
            if !self.fault.is_empty() && Self::signal(rt, &self.fault)? {
                return Err(ScadaError::Forbidden("故障未解除".into()));
            }
            if !self.permit.is_empty() && !Self::signal(rt, &self.permit)? {
                return Err(ScadaError::Forbidden("启动联锁未满足".into()));
            }
        }
        let tag = state.config.tags.get(id).ok_or_else(invalid)?;
        if has_feedback && (self.pulse_ms > 0 || self.timeout_ms > 0) {
            return Err(ScadaError::Forbidden(
                "请勿同时配置变量回读和面板脉冲或反馈".into(),
            ));
        }
        if self.pulse_ms > 0 {
            if !state.running
                || state.deleted
                || tag.retain
                || tag
                    .acquisition
                    .as_ref()
                    .is_some_and(|a| !a.write_when.is_empty())
            {
                return Err(ScadaError::Forbidden(
                    "脉冲需运行中的工程及无保持、无变量写入条件的专用命令点".into(),
                ));
            }
            scada_rtdb::RealTimeDb::validate_write(tag, &TagValue::Bool(true))?;
            if Self::signal(rt, id)?
                || self
                    .other(id)
                    .is_some_and(|peer| !matches!(Self::signal(rt, peer), Ok(false)))
            {
                return Err(ScadaError::Forbidden("脉冲命令点未复位或信号异常".into()));
            }
        }
        Ok(())
    }
}
