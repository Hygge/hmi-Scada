use crate::{
    api::ApiError,
    runtime::{Config, ProjectRuntime, RunState},
};
use axum::{Extension, Json, extract::Path};
use scada_core::{ScadaError, TagDataType, TagPoint, TagQuality, TagValue};
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::time::{Instant, sleep};

impl Config {
    pub(crate) fn validate_acquisition(&self) -> Result<(), ScadaError> {
        for t in self.tags.values() {
            let invalid = |why: &str| ScadaError::Validation(format!("{} · {why}", t.id));
            let external = t.scope == "external";
            let protocol = self
                .devices
                .get(&t.device_id)
                .map(|d| d.driver_type.as_str())
                .unwrap_or("");
            let native = matches!(protocol, "opc_ua" | "mqtt");
            let mode = t.acquisition_mode.as_str();
            match mode {
                "service" | "cov" => {}
                "on_demand" => {}
                "manual" | "conditional" | "periodic" if external && !native => {}
                "subscription" if native && external => {}
                _ => return Err(invalid("当前变量不支持此采集模式")),
            }
            if mode == "conditional"
                && t.acquisition
                    .as_ref()
                    .is_none_or(|a| a.condition_tag_id.is_empty())
            {
                return Err(invalid("条件采集需要指定布尔变量"));
            }
            let Some(a) = &t.acquisition else { continue };
            if !external {
                return Err(invalid("采集设置仅适用于外部变量"));
            }
            if a.validity_ms != 0 && !(100..=86_400_000).contains(&a.validity_ms) {
                return Err(invalid("有效期应为 0 或 100–86400000 ms"));
            }
            if protocol == "opc_ua" && (1..6000).contains(&a.validity_ms) {
                return Err(invalid("OPC UA 启用有效期时至少需要 6000 ms"));
            }
            if mode != "conditional" && !a.condition_tag_id.is_empty() {
                return Err(invalid("非条件采集请清除采集条件"));
            }
            for id in [&a.write_when, &a.condition_tag_id] {
                if id.is_empty() {
                    continue;
                }
                let Some(gate) = self.tags.get(id) else {
                    return Err(invalid("条件变量不存在"));
                };
                if id == &t.id
                    || gate.data_type != TagDataType::Bool
                    || matches!(gate.acquisition_mode.as_str(), "manual" | "conditional")
                {
                    return Err(invalid("条件必须是其他可持续更新的布尔变量"));
                }
            }
            if !t.writable && (!a.write_when.is_empty() || a.feedback.is_some()) {
                return Err(invalid("只读变量不能设置写入条件或回读"));
            }
            if let Some(f) = &a.feedback {
                let id = if f.tag_id.is_empty() {
                    &t.id
                } else {
                    &f.tag_id
                };
                let Some(target) = self.tags.get(id) else {
                    return Err(invalid("反馈变量不存在"));
                };
                if target.scope != "external"
                    || target.data_type != t.data_type
                    || matches!(target.acquisition_mode.as_str(), "manual" | "conditional")
                {
                    return Err(invalid("反馈点须为相同类型、持续更新的外部变量"));
                }
                if !(100..=30000).contains(&f.timeout_ms)
                    || !f.tolerance.is_finite()
                    || f.tolerance < 0.
                    || (f.tolerance > 0.
                        && t.scale().is_none()
                        && !matches!(
                            t.data_type,
                            TagDataType::Float32 | TagDataType::Float64 | TagDataType::Float
                        ))
                {
                    return Err(invalid(
                        "回读超时范围 100–30000 ms，仅浮点或换算变量可设置非零容差",
                    ));
                }
            }
        }
        Ok(())
    }
}

impl ProjectRuntime {
    // Background consumers must not lose their inputs when the last screen closes.
    pub(crate) fn refresh_consumers(&self, state: &RunState, settings: &serde_json::Value) {
        let mut ids = HashSet::new();
        for tag in state.config.tags.values() {
            if tag.totalizer() {
                ids.insert(tag.id.clone());
            }
            if let Some(a) = &tag.acquisition {
                ids.insert(a.condition_tag_id.clone());
                ids.insert(a.write_when.clone());
                if let Some(f) = &a.feedback {
                    ids.insert(if f.tag_id.is_empty() {
                        tag.id.clone()
                    } else {
                        f.tag_id.clone()
                    });
                }
            }
            if tag.scope == "calculated"
                && let Ok(inputs) =
                    scada_rtdb::calculation::dependencies(tag.expression.as_deref().unwrap_or(""))
            {
                ids.extend(inputs);
            }
            if tag.acquisition_mode == "on_demand"
                && state.scripts.iter().any(|s| s.consumes(&tag.id))
            {
                ids.insert(tag.id.clone());
            }
        }
        for group in settings["historyGroups"].as_array().into_iter().flatten() {
            if let Some(id) = group["conditionTagId"].as_str() {
                ids.insert(id.to_owned());
            }
        }
        for recipe in settings["recipes"].as_array().into_iter().flatten() {
            for param in recipe["params"].as_array().into_iter().flatten() {
                for key in ["tagId", "readbackTagId"] {
                    if let Some(id) = param[key].as_str() {
                        ids.insert(id.to_owned());
                    }
                }
            }
        }
        ids.remove("");
        self.db.set_required(ids);
    }

    pub(crate) async fn wait_feedback(
        &self,
        id: &str,
        target: &TagValue,
        f: &scada_core::Feedback,
        after: Instant,
    ) -> Result<TagPoint, ScadaError> {
        let feedback = if f.tag_id.is_empty() { id } else { &f.tag_id };
        let deadline = after + Duration::from_millis(f.timeout_ms);
        loop {
            if let Some(p) = self.db.received_since(feedback, after)
                && p.quality == TagQuality::Good
                && crate::recipes::same(&p.value, target, f.tolerance)
            {
                return Ok(p);
            }
            if Instant::now() >= deadline {
                return Err(ScadaError::Driver(format!(
                    "命令已应答，但 {feedback} 在 {} ms 内未确认到位。请核对现场值，未自动重发",
                    f.timeout_ms
                )));
            }
            sleep(Duration::from_millis(25)).await;
        }
    }
}

pub(crate) async fn sample_once(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Path(id): Path<String>,
) -> Result<Json<TagPoint>, ApiError> {
    let started = Instant::now();
    let until = started + Duration::from_secs(10);
    struct Pending<'a>(&'a scada_rtdb::RealTimeDb, &'a str, Instant);
    impl Drop for Pending<'_> {
        fn drop(&mut self) {
            self.0.cancel_once(self.1, self.2)
        }
    }
    let mut revision = rt.revision.subscribe();
    {
        let state = rt.state.read().await;
        let t = state
            .config
            .tags
            .get(&id)
            .ok_or_else(|| ScadaError::NotFound(id.clone()))?;
        if !state.running
            || t.scope != "external"
            || t.acquisition_mode != "manual"
            || !state
                .config
                .devices
                .get(&t.device_id)
                .is_some_and(|d| d.enabled)
        {
            return Err(ScadaError::Validation("请选择运行中已启用通道的手动采集点".into()).into());
        }
        rt.db.request_once(&id, until);
    }
    let _pending = Pending(&rt.db, &id, until);
    loop {
        if revision.has_changed().unwrap_or(true) || Instant::now() >= until {
            return Err(ScadaError::Driver("单次采集超时或配置变更".into()).into());
        }
        if let Some(point) = rt.db.received_since(&id, started) {
            return Ok(Json(point));
        }
        tokio::select! {
            _=revision.changed()=>return Err(ScadaError::Driver("采集配置已变更".into()).into()),
            _=sleep(Duration::from_millis(40))=>{}
        }
    }
}

pub(crate) async fn snapshot(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Path(id): Path<String>,
) -> Json<Option<TagPoint>> {
    Json(rt.db.get_point(&id))
}
