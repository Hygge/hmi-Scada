//! Communication events are collected by the server even with no UI attached.
use crate::{
    api::ApiError,
    runtime::{ProjectRuntime, RunState},
};
use axum::{
    Extension, Json,
    extract::{Path, Query},
};
use chrono::{DateTime, Utc};
use scada_alarm::AlarmEngine;
use scada_core::{
    AlarmCondition, AlarmRule, AlarmSeverity, AuditLogEntry, AuditLogRecord, DeviceConfig,
    ScadaError,
};
use scada_driver::{Diagnostics, DriverTask};
use scada_storage::{AuditFilter, Storage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{broadcast, oneshot, watch},
    task::JoinHandle,
    time::Instant,
};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub(super) enabled: bool,
    delay_secs: i32,
    severity: AlarmSeverity,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            enabled: false,
            delay_secs: 10,
            severity: AlarmSeverity::Warning,
        }
    }
}

pub fn policy(d: &DeviceConfig) -> Result<Policy, ScadaError> {
    let Some(value) = d.config.get("offlineAlarm") else {
        return Ok(Policy::default());
    };
    let invalid = || {
        ScadaError::Validation(format!(
            "{} 离线报警需设置开关、级别和 0–86400 秒的整数延时",
            d.name
        ))
    };
    let p: Policy = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
    if !(0..=86400).contains(&p.delay_secs) {
        return Err(invalid());
    }
    Ok(p)
}

// Changing alarm options must not interrupt an established PLC connection.
pub fn same_connection(a: Option<&DeviceConfig>, b: Option<&DeviceConfig>) -> bool {
    let (Some(a), Some(b)) = (a, b) else {
        return false;
    };
    if a == b {
        return true;
    }
    let mut left = a.clone();
    let mut right = b.clone();
    for d in [&mut left, &mut right] {
        if let Some(obj) = d.config.as_object_mut() {
            obj.remove("offlineAlarm");
        }
    }
    left == right
}

struct Source {
    device: DeviceConfig,
    project: Uuid,
    alarms: AlarmEngine,
    storage: Arc<dyn Storage>,
}

impl Source {
    fn trigger(&self, p: Policy, reason: &str) {
        let d = &self.device;
        self.alarms.device_offline(&AlarmRule {
            logic: Default::default(),
            id: format!("device-offline/{}", d.id),
            project_id: Some(self.project),
            tag_id: format!("设备/{}", d.id),
            name: format!("设备离线 · {}", d.name),
            message: format!("{} 通信中断，延时 {} 秒。{}", d.name, p.delay_secs, reason),
            condition: AlarmCondition::CommBad,
            severity: p.severity,
            delay_secs: p.delay_secs,
            enabled: true,
            deadband: 0.,
            threshold: None,
            suppression: None,
        });
    }

    async fn record(
        &self,
        from: &str,
        to: &str,
        at: DateTime<Utc>,
        elapsed: Option<u64>,
        reason: &str,
    ) {
        let d = &self.device;
        let entry = AuditLogEntry {
            action: "device_connection".into(),
            operator: "SCADA Server".into(),
            target: d.id.clone(),
            message: reason.to_owned(),
            success: !matches!(to, "offline" | "fault" | "degraded"),
            payload: json!({"projectId":self.project,"deviceId":d.id,"deviceName":d.name,
                "protocol":d.driver_type,"from":from,"to":to,"occurredAt":at,"outageMs":elapsed}),
        };
        if let Err(error) = self.storage.record_audit(entry).await {
            tracing::error!(device=%d.id,%error,"cannot persist connection event");
        }
    }
}

pub struct Monitor {
    settings: watch::Sender<Policy>,
    close: oneshot::Sender<&'static str>,
    task: JoinHandle<()>,
}

impl Monitor {
    pub fn start(rt: &ProjectRuntime, device: &DeviceConfig, driver: &mut DriverTask) -> Self {
        let source = Source {
            device: device.clone(),
            project: rt.id,
            alarms: rt.alarms.clone(),
            storage: rt.storage.clone(),
        };
        let (settings, rx) = watch::channel(policy(device).unwrap_or_default());
        let (close, stop) = oneshot::channel();
        let task = tokio::spawn(observe(
            source,
            driver.transitions.take().unwrap(),
            driver.diagnostics.as_ref().unwrap().clone(),
            rx,
            stop,
        ));
        Self {
            settings,
            close,
            task,
        }
    }
    pub fn configure(&self, device: &DeviceConfig) {
        let p = policy(device).unwrap_or_default();
        self.settings.send_if_modified(|old| {
            if *old == p {
                return false;
            }
            *old = p;
            true
        });
    }
    pub async fn stop(self, reason: &'static str) {
        let _ = self.close.send(reason);
        let _ = self.task.await;
    }
}

async fn observe(
    source: Source,
    mut edges: broadcast::Receiver<Diagnostics>,
    latest: watch::Receiver<Diagnostics>,
    mut settings: watch::Receiver<Policy>,
    mut stop: oneshot::Receiver<&'static str>,
) {
    let mut previous = "";
    let mut closed = false;
    let mut down: Option<Instant> = None;
    let mut due: Option<Instant> = None;
    let mut reason = String::new();
    let mut p = *settings.borrow_and_update();
    loop {
        tokio::select! {
            biased;
            result=&mut stop=>{
                if let Ok(status)=result {
                    if status!="shutdown" && status!="restarting" {
                        source.alarms.clear_device(&source.device.id,status);
                    }
                    let msg=match status {
                        "disabled"=>"设备已禁用","deleted"=>"设备已删除","shutdown"=>"采集服务关闭",
                        "restarting"=>"采集配置已变更，重启驱动",_=>"工程已停止",
                    };
                    source.record(previous,status,Utc::now(),None,msg).await;
                }
                break;
            }
            result=settings.changed()=>{
                if result.is_err(){break}
                p=*settings.borrow_and_update();
                if !p.enabled {source.alarms.clear_device(&source.device.id,"disabled");}
                due=down.filter(|_|p.enabled).map(|at|at+Duration::from_secs(p.delay_secs as u64));
            }
            result=edges.recv(),if !closed=>{
                let stats=match result{
                    Ok(s)=>s,
                    Err(broadcast::error::RecvError::Lagged(_))=>{
                        edges=edges.resubscribe();
                        latest.borrow().clone()
                    }
                    Err(broadcast::error::RecvError::Closed)=>{
                        closed=true;
                        Diagnostics{status:"fault",last_error:Some("采集驱动异常退出".into()),..Default::default()}
                    }
                };
                let now=stats.status_since.unwrap_or_else(Utc::now);
                let status=stats.status;
                if previous==status {continue;}
                let mut elapsed=None;
                let message=match status {
                    "fault"|"offline"=>{
                        reason=stats.last_error.unwrap_or_else(||"通信中断".into());
                        if down.is_none(){
                            let start=Instant::now();
                            down=Some(start);
                            due=p.enabled.then(||start+Duration::from_secs(p.delay_secs as u64));
                        }
                        reason.clone()
                    }
                    "online"|"degraded"=>{
                        elapsed=down.take().map(|start|start.elapsed().as_millis() as u64);
                        due=None;
                        source.alarms.clear_device(&source.device.id,"recovered");
                        if status=="degraded"{stats.last_error.unwrap_or_else(||"部分测点异常".into())}
                        else if elapsed.is_some() || previous=="degraded" {"通信恢复".into()} else {"连接正常".into()}
                    }
                    "idle"=>{source.alarms.clear_device(&source.device.id,"idle");"等待采集请求或没有外部测点".into()}
                    _=>"开始连接".into()
                };
                if p.enabled && p.delay_secs==0 && down.is_some(){source.trigger(p,&reason);due=None;}
                source.record(previous,status,now,elapsed,&message).await;
                previous=status;
            }
            _=tokio::time::sleep_until(due.unwrap_or_else(Instant::now)),if due.is_some()=>{
                due=None;
                source.trigger(p,&reason);
            }
        }
    }
}

fn snapshot(state: &RunState, d: &DeviceConfig, count: usize, active: bool) -> Value {
    let current = state
        .drivers
        .get(&d.id)
        .filter(|task| !task.task.is_finished())
        .and_then(|task| task.diagnostics.as_ref())
        .map(|rx| rx.borrow().clone());
    let mut stats = json!(current.unwrap_or_else(|| Diagnostics {
        tag_count: count,
        status: if !state.running {
            "stopped"
        } else if !d.enabled {
            "disabled"
        } else {
            "fault"
        },
        ..Default::default()
    }));
    stats["deviceId"] = json!(d.id);
    stats["name"] = json!(d.name);
    stats["protocol"] = json!(d.driver_type);
    stats["offlineAlarm"] = json!(policy(d).unwrap_or_default());
    stats["alarmActive"] = json!(active);
    stats
}

pub async fn diagnostics(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let state = rt.state.read().await;
    let dev = state
        .config
        .devices
        .get(&id)
        .ok_or_else(|| ScadaError::NotFound(format!("device {id}")))?;
    let count = state
        .config
        .tags
        .values()
        .filter(|t| t.scope == "external" && t.device_id == id)
        .count();
    let active = rt.alarms.list_active_alarms().iter().any(|a| {
        a.cleared_at.is_none() && a.rule_id.strip_prefix("device-offline/") == Some(id.as_str())
    });
    Ok(Json(snapshot(&state, dev, count, active)))
}

pub async fn overview(Extension(rt): Extension<Arc<ProjectRuntime>>) -> Json<Vec<Value>> {
    let state = rt.state.read().await;
    let mut counts = std::collections::HashMap::new();
    for t in state.config.tags.values().filter(|t| t.scope == "external") {
        *counts.entry(&t.device_id).or_insert(0usize) += 1;
    }
    let active = rt
        .alarms
        .list_active_alarms()
        .into_iter()
        .filter(|a| a.cleared_at.is_none())
        .map(|a| a.rule_id)
        .collect::<std::collections::HashSet<_>>();
    Json(
        state
            .config
            .devices
            .values()
            .map(|d| {
                snapshot(
                    &state,
                    d,
                    counts.get(&d.id).copied().unwrap_or(0),
                    active.contains(&format!("device-offline/{}", d.id)),
                )
            })
            .collect(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Search {
    device_id: Option<String>,
    start: Option<DateTime<Utc>>,
    end: Option<DateTime<Utc>>,
    before_id: Option<i64>,
}

pub async fn events(
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Query(q): Query<Search>,
) -> Result<Json<Vec<AuditLogRecord>>, ApiError> {
    if q.start.zip(q.end).is_some_and(|(a, b)| a > b) {
        return Err(ScadaError::Validation("开始时间不能晚于结束时间".into()).into());
    }
    let filter = AuditFilter {
        action: Some("device_connection".into()),
        device_id: q.device_id,
        start: q.start,
        end: q.end,
        before_id: q.before_id,
        limit: Some(100),
        ..Default::default()
    };
    Ok(Json(rt.storage.list_audits(Some(rt.id), &filter).await?))
}

pub async fn update_policy(
    Extension(ctx): Extension<crate::packages::BackupContext>,
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Path(id): Path<String>,
    Json(p): Json<Policy>,
) -> Result<Json<DeviceConfig>, ApiError> {
    let mut state = rt.lock().await?;
    let mut cfg = state.config.clone();
    let d = cfg
        .devices
        .get_mut(&id)
        .ok_or_else(|| ScadaError::NotFound(format!("device {id}")))?;
    let obj = d
        .config
        .as_object_mut()
        .ok_or_else(|| ScadaError::Validation("设备配置格式错误".into()))?;
    obj.insert("offlineAlarm".into(), json!(p));
    let dev = d.clone();
    cfg.validate()?;
    rt.backup(&mut state, &ctx).await?;
    let saved = rt.storage.save_device(dev).await?;
    let running = state.running;
    rt.apply(&mut state, cfg, running, false).await?;
    rt.flush_alarms().await?;
    Ok(Json(saved))
}
