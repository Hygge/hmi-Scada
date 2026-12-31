use crate::{
    accounts::Accounts,
    automation::{self, Engine, Script},
};
use chrono::Utc;
use scada_alarm::AlarmEngine;
use scada_core::history::{HistoryPolicy, SampleClock, Trigger};
use scada_core::{
    AlarmRule, DeviceConfig, Project, ScadaError, TagDefinition, TagQuality, TagValue,
};
use scada_rtdb::{RealTimeDb, calculation::Plan};
use scada_storage::maintenance::Maintenance;
use scada_storage::{Archive, Storage};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{RwLock, broadcast, watch},
    task::JoinHandle,
};
use tracing::warn;
use uuid::Uuid;

#[derive(Clone, Default)]
pub struct Config {
    pub devices: BTreeMap<String, DeviceConfig>,
    pub tags: BTreeMap<String, TagDefinition>,
}
impl Config {
    fn grouped_inputs(&self) -> HashMap<&str, Vec<TagDefinition>> {
        let mut inputs = HashMap::<&str, Vec<TagDefinition>>::new();
        for tag in self.tags.values().filter(|t| t.scope == "external") {
            inputs.entry(&tag.device_id).or_default().push(tag.clone());
        }
        inputs
    }
    pub fn validate(&self) -> Result<(), ScadaError> {
        for t in self.tags.values() {
            crate::tag_tools::validate_format(
                t,
                self.devices
                    .get(&t.device_id)
                    .map(|dev| dev.driver_type.as_str()),
            )?;
            t.validate_numeric(
                self.devices
                    .get(&t.device_id)
                    .is_some_and(|d| scada_driver::is_modbus(&d.driver_type)),
            )?;
            if t.id.trim().is_empty()
                || t.id.contains('/')
                || t.deadband < 0.0
                || t.min_value
                    .zip(t.max_value)
                    .is_some_and(|(min, max)| min > max)
            {
                return Err(ScadaError::Validation(format!("invalid tag {}", t.id)));
            }
            match t.scope.as_str() {
                "external" if self.devices.contains_key(&t.device_id) => {}
                "internal" | "shared" | "system" | "calculated" => {}
                _ => {
                    return Err(ScadaError::Validation(format!(
                        "invalid scope or missing device for {}",
                        t.id
                    )));
                }
            }
        }
        self.validate_acquisition()?;
        Plan::compile(&self.tags)?;
        scada_driver::validate_channels(self.devices.values())?;
        let inputs = self.grouped_inputs();
        for dev in self.devices.values() {
            crate::connections::policy(dev)?;
            scada_driver::validate(dev, inputs.get(dev.id.as_str()).map_or(&[], Vec::as_slice))?;
        }
        Ok(())
    }
}

// Preview and startup must select the same sample, including when a draft changes the type.
pub(crate) fn local_value(
    tag: &TagDefinition,
    old: Option<&TagDefinition>,
    current: Option<TagValue>,
    retained: &HashMap<String, TagValue>,
) -> Option<TagValue> {
    let compatible = old.filter(|t| t.scope == tag.scope && t.data_type == tag.data_type);
    let valid = |v: &TagValue| RealTimeDb::validate_value(tag, v).is_ok();
    current
        .filter(|_| compatible.is_some_and(|t| t.initial_value == tag.initial_value))
        .filter(valid)
        .or_else(|| {
            retained
                .get(&tag.id)
                .filter(|_| tag.retain && (old.is_none() || compatible.is_some_and(|t| t.retain)))
                .filter(|v| valid(v))
                .cloned()
        })
        .or_else(|| tag.initial_value.clone())
        .map(|v| RealTimeDb::normalize_local(tag, v))
}

pub struct RunState {
    pub last_backup: Option<tokio::time::Instant>,
    pub scripts: Arc<Vec<Script>>,
    pub scheduler: Option<JoinHandle<()>>,
    pub config: Config,
    pub running: bool,
    pub deleted: bool,
    monitors: HashMap<String, crate::connections::Monitor>,
    pub drivers: HashMap<String, scada_driver::DriverTask>,
    heartbeat: Option<JoinHandle<()>>,
    checkpoint: Option<JoinHandle<()>>,
    cycles: BTreeMap<SampleClock, Vec<String>>,
    sampler: Option<JoinHandle<()>>,
}
impl Drop for RunState {
    fn drop(&mut self) {
        if let Some(t) = self.scheduler.take() {
            t.abort();
        }
        for driver in self.drivers.values() {
            driver.task.abort();
        }
        if let Some(task) = &self.sampler {
            task.abort();
        }
        if let Some(task) = &self.checkpoint {
            task.abort();
        }
        if let Some(task) = &self.heartbeat {
            task.abort();
        }
    }
}

pub struct ProjectRuntime {
    pub opcua_root: std::path::PathBuf,
    pub automation: Engine,
    pub recipes: crate::recipes::Manager,
    pub id: Uuid,
    pub db: RealTimeDb,
    pub alarms: AlarmEngine,
    retained_writer: tokio::sync::Mutex<()>,
    alarm_writer: tokio::sync::Mutex<()>,
    pub maintenance: Maintenance,
    pub state: RwLock<RunState>,
    pub revision: watch::Sender<u64>,
    pub storage: Arc<dyn Storage>,
}

impl ProjectRuntime {
    fn total_key(t: &TagDefinition) -> String {
        serde_json::json!([
            t.scope,
            t.device_id,
            t.address,
            t.expression,
            t.data_type,
            t.byte_order,
            t.numeric.and_then(|n| n.scale),
            t.processing
        ])
        .to_string()
    }
    async fn persist_totals(&self, cfg: &Config, last: &mut HashMap<String, f64>) {
        for t in cfg.tags.values().filter(|t| t.retain && t.totalizer()) {
            let Some(n) = self.db.total(&t.id) else {
                continue;
            };
            if last.get(&t.id) == Some(&n) {
                continue;
            }
            let saved = TagValue::String(serde_json::json!([Self::total_key(t), n]).to_string());
            match self.storage.retain_value(self.id, &t.id, &saved).await {
                Ok(()) => {
                    last.insert(t.id.clone(), n);
                }
                Err(e) => warn!(tag=%t.id,%e,"could not persist total; will retry"),
            }
        }
    }
    async fn new(
        opcua_root: std::path::PathBuf,
        storage: Arc<dyn Storage>,
        project: &Project,
        config: Config,
        rules: Vec<AlarmRule>,
        archive: &Archive,
        accounts: Arc<Accounts>,
    ) -> Result<Arc<Self>, ScadaError> {
        let id = project.id;
        let db = RealTimeDb::new(Some(archive.sink(id)));
        let policy=HistoryPolicy::parse(&project.settings).unwrap_or_else(|e|{
            warn!(%id,%e,"invalid persisted history settings, disabling expiry and using change archiving");
            HistoryPolicy::default()
        });
        let cycles = Self::cycle_groups(&policy);
        db.set_history_policy(policy.triggers, policy.filters);
        let alarms = AlarmEngine::new(rules);
        let mut rx = alarms.subscribe();
        alarms.restore(storage.load_open_alarms(id).await?);
        let plans =
            crate::engineering::alarm_plans(&project.settings, &config).unwrap_or_else(|e| {
                warn!(%id,%e,"invalid alarm group settings, applying individual alarm rules only");
                Default::default()
            });
        let lookback = plans
            .values()
            .map(|p| p.policy.window_secs.max(p.policy.cooldown_secs))
            .max()
            .unwrap_or(0);
        alarms.set_groups(plans);
        if lookback > 0 {
            use futures_util::TryStreamExt;
            let end = Utc::now();
            let mut rows =
                storage.alarm_history(id, end - chrono::Duration::seconds(lookback), end);
            while let Some(e) = rows.try_next().await? {
                alarms.seed_group_time(
                    &e.tag_id,
                    e.triggered_at,
                    e.detail
                        .group_notice
                        .as_ref()
                        .map(|n| n.groups.as_slice())
                        .unwrap_or_default(),
                );
            }
        }
        alarms.attach(&db);

        let scripts = automation::parse(&project.settings, &config).unwrap_or_else(|e| {
            warn!(%id,%e,"invalid automation configuration, scripts disabled");
            vec![]
        });
        let rt = Arc::new(Self {
            opcua_root,
            recipes: crate::recipes::Manager::new(accounts.clone()),
            automation: Engine::new(accounts),
            id,
            db,
            alarms,
            retained_writer: Default::default(),
            alarm_writer: Default::default(),
            revision: watch::channel(0).0,
            maintenance: archive.maintenance(id, policy.retention),
            storage,
            state: RwLock::new(RunState {
                scripts: Arc::new(scripts),
                scheduler: None,
                last_backup: None,
                config: Config::default(),
                drivers: HashMap::new(),
                monitors: HashMap::new(),
                heartbeat: None,
                checkpoint: None,
                cycles,
                sampler: None,
                running: false,
                deleted: false,
            }),
        });
        let weak = Arc::downgrade(&rt);
        tokio::spawn(async move {
            while !matches!(rx.recv().await, Err(broadcast::error::RecvError::Closed)) {
                // Broadcast is only a wakeup. The engine retains unsaved IDs across lag and failures.
                loop {
                    let Some(runtime) = weak.upgrade() else {
                        return;
                    };
                    match runtime.flush_alarms().await {
                        Ok(()) => break,
                        Err(err) => warn!(%id,%err,"retrying alarm persistence"),
                    }
                    drop(runtime);
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        });
        let mut state = rt.state.write().await;
        let mut running = project.status == "running";
        if running && let Err(err) = config.validate() {
            warn!(%id,%err,"invalid saved configuration, leaving project stopped");
            running = false;
            rt.storage
                .save_project(Project {
                    status: "stopped".into(),
                    ..project.clone()
                })
                .await?;
        }
        rt.apply(&mut state, config, running, false).await?;
        tracing::info!(%id, running, "project initialized");
        drop(state);
        Ok(rt)
    }
    fn cycle_groups(policy: &HistoryPolicy) -> BTreeMap<SampleClock, Vec<String>> {
        let mut groups = BTreeMap::<SampleClock, Vec<String>>::new();
        for (id, trigger) in &policy.triggers {
            if let Trigger::Cycle(ms) = trigger {
                groups
                    .entry(SampleClock::Interval(*ms))
                    .or_default()
                    .push(id.clone());
            } else if let Trigger::Scheduled(times) = trigger {
                for sec in times {
                    groups
                        .entry(SampleClock::Daily(*sec))
                        .or_default()
                        .push(id.clone());
                }
            }
        }
        for ids in groups.values_mut() {
            ids.sort();
        }
        groups
    }

    async fn stop_sampler(state: &mut RunState) {
        if let Some(task) = state.sampler.take() {
            task.abort();
            let _ = task.await;
        }
    }

    fn start_sampler(&self, state: &mut RunState) {
        if state.sampler.is_none() && !state.cycles.is_empty() {
            let db = self.db.clone();
            let groups = state.cycles.clone();
            state.sampler = Some(tokio::spawn(async move { db.run_cycles(groups).await }));
        }
    }

    pub async fn set_policy(&self, state: &mut RunState, policy: HistoryPolicy) {
        let groups = Self::cycle_groups(&policy);
        if groups != state.cycles {
            Self::stop_sampler(state).await;
            state.cycles = groups;
        }
        self.db.set_history_policy(policy.triggers, policy.filters);
        self.maintenance.update(policy.retention);
        if state.running {
            self.start_sampler(state);
        }
    }

    pub async fn flush_alarms(&self) -> Result<(), ScadaError> {
        let _writer = self.alarm_writer.lock().await;
        for event in self.alarms.pending_writes() {
            self.storage
                .save_alarm_event(self.id, event.clone())
                .await?;
            self.alarms.written(&event);
        }
        Ok(())
    }
    pub fn notify(&self) {
        self.db.set_alarm_inputs(
            self.alarms
                .list_rules()
                .into_iter()
                .flat_map(|r| r.inputs().map(str::to_owned).collect::<Vec<_>>())
                .collect(),
        );
        self.revision.send_modify(|r| *r = r.wrapping_add(1));
    }

    // Only call under the project write lock, after validating and saving the new configuration.
    pub async fn apply(
        self: &Arc<Self>,
        state: &mut RunState,
        next: Config,
        running: bool,
        force: bool,
    ) -> Result<(), ScadaError> {
        self.apply_change(state, next, running, force, None).await
    }
    pub(crate) async fn apply_change(
        self: &Arc<Self>,
        state: &mut RunState,
        next: Config,
        running: bool,
        force: bool,
        rename: Option<(&str, &str)>,
    ) -> Result<(), ScadaError> {
        self.recipes.invalidate();
        let starting = running && !state.running;
        if !running && state.running {
            self.stop_automation(state).await;
        }
        let plan = if running {
            Plan::compile(&next.tags)?
        } else {
            Plan::default()
        };
        let restored = if starting && next.tags.values().any(|t| t.retain && t.totalizer()) {
            self.storage.retained(self.id).await?
        } else {
            Default::default()
        };
        let mut initial = vec![];
        if running {
            let local: Vec<_> = next
                .tags
                .values()
                .filter(|t| {
                    matches!(t.scope.as_str(), "internal" | "shared")
                        && (!state.running || state.config.tags.get(&t.id) != Some(t))
                })
                .collect();
            let retained = if local.iter().any(|t| t.retain) {
                self.storage.retained(self.id).await?
            } else {
                HashMap::new()
            };
            for t in local {
                let previous_id = rename
                    .filter(|(_, new)| *new == t.id)
                    .map_or(t.id.as_str(), |(old, _)| old);
                let current = state
                    .running
                    .then(|| self.db.get_point(previous_id))
                    .flatten()
                    .map(|p| p.value);
                if let Some(v) =
                    local_value(t, state.config.tags.get(previous_id), current, &retained)
                {
                    initial.push((t.id.clone(), v));
                }
            }
        }
        let mut reset = vec![];
        if !running || force {
            Self::stop_sampler(state).await;
        }
        let old = &state.config;
        let mut previous = old.grouped_inputs();
        let mut inputs = next.grouped_inputs();
        let mut removed = Vec::new();
        for (id, handle) in &state.drivers {
            if force
                || !running
                || handle.task.is_finished()
                || !crate::connections::same_connection(old.devices.get(id), next.devices.get(id))
                || previous.get(id.as_str()) != inputs.get(id.as_str())
            {
                removed.push(id.clone());
            }
        }
        for id in removed {
            if let Some(m) = state.monitors.remove(&id) {
                let reason = match next.devices.get(&id) {
                    None => "deleted",
                    Some(_) if !running => "stopped",
                    Some(d) if !d.enabled => "disabled",
                    _ => "restarting",
                };
                m.stop(reason).await;
            }
            if let Some(task) = state.drivers.remove(&id) {
                task.task.abort();
                let _ = task.task.await;
            }
            self.db.unregister_device_writer(&id);
            for tag in previous.remove(id.as_str()).unwrap_or_default() {
                reset.push(tag.id.clone());
                self.alarms.invalidate_sample(&tag.id);
            }
        }
        for (id, t) in &old.tags {
            if next.tags.get(id) != Some(t) {
                reset.push(id.clone());
                self.alarms.invalidate_sample(id);
            }
        }
        if !running && let Some(task) = state.heartbeat.take() {
            task.abort();
            let _ = task.await;
        }
        if let Some(task) = state.checkpoint.take() {
            task.abort();
            let _ = task.await;
        }
        if !running && state.running {
            self.persist_totals(&state.config, &mut HashMap::new())
                .await;
        }
        let mut totals = HashMap::new();
        if running {
            for t in next.tags.values().filter(|t| t.totalizer()) {
                let old_id = rename
                    .filter(|(_, new)| *new == t.id)
                    .map_or(t.id.as_str(), |(old, _)| old);
                let compatible = old.tags.get(old_id).is_some_and(|p| {
                    Self::total_key(p) == Self::total_key(t)
                        || rename.is_some()
                            && p.processing == t.processing
                            && p.scope == "calculated"
                            && t.scope == "calculated"
                });
                let n = if state.running && compatible {
                    self.db.total(old_id)
                } else if let Some(TagValue::String(s)) = restored.get(&t.id) {
                    serde_json::from_str::<(String, f64)>(s)
                        .ok()
                        .filter(|(key, _)| t.retain && *key == Self::total_key(t))
                        .map(|(_, v)| v)
                } else {
                    None
                };
                if let Some(n) = n.or_else(|| t.processing.last()?.initial()) {
                    totals.insert(t.id.clone(), n);
                }
            }
        }
        self.db
            .configure_totals(&next.tags, reset, plan, initial, running, totals)
            .await;
        if !running {
            self.alarms.reset_pending();
        } else {
            if state.heartbeat.is_none() {
                let db = self.db.clone();
                let alarms = self.alarms.clone();
                let start = tokio::time::Instant::now();
                state.heartbeat = Some(tokio::spawn(async move {
                    let mut ticker = tokio::time::interval(Duration::from_millis(100));
                    let mut last = None;
                    loop {
                        ticker.tick().await;
                        let now = Utc::now();
                        db.expire().await;
                        alarms.check_delays(now);
                        let secs = start.elapsed().as_secs();
                        if last != Some(secs) {
                            last = Some(secs);
                            for (id, val) in [
                                ("$SYS.UPTIME", TagValue::Int(secs as i64)),
                                (
                                    "$SYS.SERVER_TIME",
                                    TagValue::String(now.format("%Y-%m-%d %H:%M:%S").to_string()),
                                ),
                            ] {
                                if db.get_definition(id).is_some_and(|d| d.scope == "system") {
                                    db.update_tag(id, val, TagQuality::Good).await;
                                }
                            }
                        }
                    }
                }));
            }
            for (id, d) in &next.devices {
                if d.enabled && !state.drivers.contains_key(id) {
                    let mut task = scada_driver::start_in(
                        d.clone(),
                        inputs.remove(id.as_str()).unwrap_or_default(),
                        self.db.clone(),
                        self.opcua_root.clone(),
                    )?;
                    state.monitors.insert(
                        id.clone(),
                        crate::connections::Monitor::start(self, d, &mut task),
                    );
                    state.drivers.insert(id.clone(), task);
                } else if let Some(m) = state.monitors.get(id) {
                    m.configure(d);
                }
            }
        }
        // Reconcile restored alarms even when no driver was started for a saved device.
        for event in self
            .alarms
            .list_active_alarms()
            .into_iter()
            .filter(|e| e.cleared_at.is_none())
        {
            if let Some(id) = event.rule_id.strip_prefix("device-offline/") {
                if !running {
                    self.alarms.clear_device(id, "stopped");
                } else if next.devices.get(id).is_none_or(|d| {
                    !d.enabled || !crate::connections::policy(d).unwrap_or_default().enabled
                }) {
                    self.alarms.clear_device(id, "disabled");
                }
            }
        }
        state.config = next;
        if state
            .config
            .tags
            .values()
            .any(|t| t.acquisition_mode == "on_demand")
        {
            match self.storage.get_project(self.id).await {
                Ok(project) => self.refresh_consumers(state, &project.settings),
                Err(_) => self
                    .db
                    .set_required(state.config.tags.keys().cloned().collect()),
            }
        }
        state.running = running;
        if running
            && state
                .config
                .tags
                .values()
                .any(|t| t.retain && t.totalizer())
        {
            let weak = Arc::downgrade(self);
            state.checkpoint = Some(tokio::spawn(async move {
                let mut last = HashMap::new();
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    let Some(rt) = weak.upgrade() else { break };
                    let state = rt.state.read().await;
                    if !state.running || state.deleted {
                        break;
                    }
                    rt.persist_totals(&state.config, &mut last).await;
                }
            }));
        }
        if starting {
            self.schedule(state, true).await;
        }
        if running {
            self.start_sampler(state);
        }
        self.notify();
        Ok(())
    }

    pub async fn lock(&self) -> Result<tokio::sync::RwLockWriteGuard<'_, RunState>, ScadaError> {
        let state = self.state.write().await;
        if state.deleted {
            return Err(ScadaError::NotFound("project deleted".into()));
        }
        Ok(state)
    }
    pub async fn write(
        &self,
        id: &str,
        value: TagValue,
        user: &crate::accounts::User,
        source: &crate::accounts::screens::Source,
    ) -> Result<Option<scada_core::TagPoint>, ScadaError> {
        let _guard = self.db.reserve_write(id)?;
        let mut revision = self.revision.subscribe();
        let state = self.state.read().await;
        user.check_source(self, source, Some((id, &value))).await?;
        let panel = self.panel_plan(source, id, &value).await?;
        let _other = panel.as_ref().and_then(|p| p.other(id))
            .map(|peer| self.db.reserve_write(peer)).transpose()?;
        if self.recipes.reserved(id) {
            return Err(ScadaError::Forbidden("配方正在下发，该变量已锁定".into()));
        }
        let feedback = state
            .config
            .tags
            .get(id)
            .and_then(|t| t.acquisition.as_ref())
            .and_then(|a| a.feedback.clone());
        revision.borrow_and_update();
        if let Some(plan) = &panel {
            plan.check(self, &state, id, feedback.is_some())?;
        }
        let result = self.write_reserved(&state, id, value.clone()).await;
        let after = tokio::time::Instant::now();
        let pulse_ms = panel.as_ref().map_or(0, |p| p.pulse_ms);
        let accepted = result.is_ok();
        // Reset must finish even if the feedback deadline expires first.
        let finish = async move {
            if pulse_ms > 0 {
                if accepted {
                    tokio::time::sleep_until(after + Duration::from_millis(pulse_ms)).await;
                }
                self.write_reserved(&state, id, TagValue::Bool(false)).await.map_err(|e| {
                    let message = format!("脉冲复位失败，请立即核对 {id} 现场状态：{e}");
                    self.alarms.device_failure(id, "脉冲复位失败", &message);
                    ScadaError::Driver(message)
                })?;
            }
            drop(state);
            result
        };
        if let Some(plan) = panel && plan.timeout_ms > 0 && accepted {
            let f = scada_core::Feedback {tag_id: plan.status, timeout_ms:plan.timeout_ms, tolerance:0.0};
            let target = TagValue::Bool(plan.start);
            let observe = async { tokio::select! {
                result=self.wait_feedback(id,&target,&f,after)=>result.map(Some).map_err(|e| {
                    let message = format!("反馈超时报警 · {} · 期望 {} · {e}", f.tag_id, plan.start);
                    self.alarms.device_failure(id, "反馈超时", &message);
                    ScadaError::Driver(message)
                }),
                _=revision.changed()=>Err(ScadaError::Driver("工程变更中止了反馈确认".into()))
            }};
            let (write, observed) = tokio::join!(finish, observe);
            write?;
            return observed;
        }
        finish.await?;
        if let Some(f) = feedback {
            tokio::select! {
                result=self.wait_feedback(id,&value,&f,after)=>result.map(Some),
                _=revision.changed()=>Err(ScadaError::Driver("命令已应答，工程变更中止了反馈确认".into()))
            }
        } else {
            Ok(None)
        }
    }
    pub(crate) async fn write_locked(
        &self,
        state: &RunState,
        id: &str,
        value: TagValue,
    ) -> Result<(), ScadaError> {
        if self.recipes.reserved(id) {
            return Err(ScadaError::Forbidden("配方正在下发，该变量已锁定".into()));
        }
        let _guard = self.db.reserve_write(id)?;
        self.write_reserved(state, id, value.clone()).await?;
        if let Some(f) = state
            .config
            .tags
            .get(id)
            .and_then(|t| t.acquisition.as_ref())
            .and_then(|a| a.feedback.as_ref())
        {
            self.wait_feedback(id, &value, f, tokio::time::Instant::now())
                .await?;
        }
        Ok(())
    }
    pub(crate) async fn write_reserved(
        &self,
        state: &RunState,
        id: &str,
        value: TagValue,
    ) -> Result<(), ScadaError> {
        if !state.running || state.deleted {
            return Err(ScadaError::Forbidden("project is stopped".into()));
        }
        if let Some(a) = state
            .config
            .tags
            .get(id)
            .and_then(|t| t.acquisition.as_ref())
            && !a.write_when.is_empty()
            && !self.db.gate(&a.write_when)
        {
            return Err(ScadaError::Forbidden(format!(
                "写入条件 {} 未满足或质量异常",
                a.write_when
            )));
        }
        if let Some(tag) = state
            .config
            .tags
            .get(id)
            .filter(|t| t.retain && matches!(t.scope.as_str(), "internal" | "shared"))
        {
            RealTimeDb::validate_write(tag, &value)?;
            let value = RealTimeDb::normalize_local(tag, value);
            let _writer = self.retained_writer.lock().await;
            self.storage.retain_value(self.id, id, &value).await?;
            self.db.update_tag(id, value, TagQuality::Good).await;
            return Ok(());
        }
        tokio::time::timeout(Duration::from_secs(5), self.db.write_tag(id, value))
            .await
            .map_err(|_| ScadaError::Driver("write timed out, device result unknown".into()))?
    }
}

pub struct ProjectRuntimeManager {
    opcua_root: std::path::PathBuf,
    projects: RwLock<HashMap<Uuid, Arc<ProjectRuntime>>>,
    pub archive: Archive,
    accounts: Arc<Accounts>,
}
impl ProjectRuntimeManager {
    pub async fn load(
        opcua_root: std::path::PathBuf,
        storage: Arc<dyn Storage>,
        archive: Archive,
        accounts: Arc<Accounts>,
    ) -> Result<Self, ScadaError> {
        let mgr = Self {
            opcua_root,
            accounts,
            projects: RwLock::default(),
            archive,
        };
        let devices = storage.list_devices().await?;
        let tags = storage.list_tags().await?;
        let rules = storage.list_alarm_rules().await?;
        for project in storage.list_projects().await? {
            let id = Some(project.id);
            let config = Config {
                devices: devices
                    .iter()
                    .filter(|d| d.project_id == id)
                    .map(|d| (d.id.clone(), d.clone()))
                    .collect(),
                tags: tags
                    .iter()
                    .filter(|t| t.project_id == id)
                    .map(|t| (t.id.clone(), t.clone()))
                    .collect(),
            };
            let rules = rules
                .iter()
                .filter(|r| r.project_id == id)
                .cloned()
                .collect();
            let rt = ProjectRuntime::new(
                mgr.opcua_root.join(project.id.to_string()),
                storage.clone(),
                &project,
                config,
                rules,
                &mgr.archive,
                mgr.accounts.clone(),
            )
            .await?;
            mgr.projects.write().await.insert(project.id, rt);
        }
        Ok(mgr)
    }
    // Host maintenance is not a project stop command: keep the saved status and
    // do not issue device writes through project stop scripts.
    pub async fn shutdown(&self) -> Result<(), ScadaError> {
        let projects: Vec<_> = self.projects.read().await.values().cloned().collect();
        for project in &projects {
            let mut state = project.state.write().await;
            state.running = false;
            for (_, monitor) in state.monitors.drain() {
                monitor.stop("shutdown").await;
            }
            let mut tasks: Vec<_> = state.drivers.drain().map(|(_, d)| d.task).collect();
            tasks.extend(state.scheduler.take());
            tasks.extend(state.heartbeat.take());
            tasks.extend(state.checkpoint.take());
            tasks.extend(state.sampler.take());
            for task in &tasks {
                task.abort();
            }
            for task in tasks {
                let _ = task.await;
            }
            project
                .persist_totals(&state.config, &mut HashMap::new())
                .await;
        }
        self.archive.flush_ingress().await?;
        for project in projects {
            project.flush_alarms().await?;
        }
        Ok(())
    }
    pub async fn add(&self, store: Arc<dyn Storage>, project: &Project) -> Result<(), ScadaError> {
        let rt = ProjectRuntime::new(
            self.opcua_root.join(project.id.to_string()),
            store,
            project,
            Config::default(),
            vec![],
            &self.archive,
            self.accounts.clone(),
        )
        .await?;
        self.projects.write().await.insert(project.id, rt);
        Ok(())
    }
    pub async fn import(
        &self,
        store: Arc<dyn Storage>,
        data: &scada_storage::ProjectPackage,
        config: Config,
    ) -> Result<(), ScadaError> {
        // Prepare the stopped runtime before committing the new project. No driver can start here.
        let rt = ProjectRuntime::new(
            self.opcua_root.join(data.project.id.to_string()),
            store.clone(),
            &data.project,
            config,
            data.alarm_rules.clone(),
            &self.archive,
            self.accounts.clone(),
        )
        .await?;
        store.install_package(data).await?;
        self.projects.write().await.insert(data.project.id, rt);
        Ok(())
    }
    pub async fn get(&self, id: Uuid) -> Result<Arc<ProjectRuntime>, ScadaError> {
        self.projects
            .read()
            .await
            .get(&id)
            .cloned()
            .ok_or_else(|| ScadaError::NotFound(format!("project {id}")))
    }
    pub async fn visible_tag_count(&self, user: &crate::auth::User) -> usize {
        self.projects
            .read()
            .await
            .values()
            .filter(|r| user.permits(r.id))
            .map(|r| r.db.tag_count())
            .sum()
    }
    pub async fn remove(&self, id: Uuid) {
        self.projects.write().await.remove(&id);
    }
}
