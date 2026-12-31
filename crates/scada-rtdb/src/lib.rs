mod acquisition;
pub mod calculation;
pub mod processing;
pub use acquisition::{Interest, WriteGuard};
use chrono::Utc;
use dashmap::DashMap;
use scada_core::{ScadaError, TagDefinition, TagPoint, TagQuality, TagValue};
use scada_core::{
    TagDataType,
    history::{ArchiveFilter, SampleClock, Trigger},
};
use std::sync::{Arc, OnceLock};
use std::{
    collections::{BTreeMap, HashMap},
    sync::RwLock,
    time::Duration,
};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::time::{Instant, sleep_until};
use tracing::debug;

type SampleObserver = Arc<dyn Fn(&[TagPoint]) + Send + Sync>;

#[derive(Default)]
struct Sampling {
    triggers: HashMap<String, Trigger>,
    filters: HashMap<String, ArchiveFilter>,
    gates: HashMap<String, Vec<String>>,
}

#[derive(Default)]
struct SampleState {
    processor: Option<Box<processing::Processor>>,
    received: Option<Instant>,
    alive: Option<Instant>,
    last_good: Option<(TagValue, Option<TagValue>)>,
    latest: Option<TagPoint>,
    reported: Option<TagPoint>,
    archived: Option<TagPoint>,
}

pub struct WriteCommand {
    pub tag_id: String,
    pub value: TagValue,
    pub reply: oneshot::Sender<Result<(), ScadaError>>,
}

/// 内存实时数据库 (Real-Time Tag Engine)
/// 负责维护全量测点最新快照、死区过滤 (COV)、实时订阅广播、历史归档入队及反控指令路由。
#[derive(Clone)]
pub struct RealTimeDb {
    control: Arc<acquisition::Control>,
    plan: Arc<std::sync::Mutex<calculation::Plan>>,
    triggers: Arc<RwLock<Sampling>>,
    values: Arc<DashMap<String, SampleState>>,
    observer: Arc<OnceLock<SampleObserver>>,
    definitions: Arc<DashMap<String, TagDefinition>>,
    write_channels: Arc<DashMap<String, mpsc::Sender<WriteCommand>>>,
    updates_tx: broadcast::Sender<TagPoint>,
    changes: broadcast::Sender<(Option<TagPoint>, TagPoint)>,
    history: Option<Arc<dyn scada_core::HistorySink>>,
}

impl RealTimeDb {
    pub fn new(history: Option<Arc<dyn scada_core::HistorySink>>) -> Self {
        let (updates_tx, _) = broadcast::channel(4096);
        Self {
            control: Default::default(),
            plan: Default::default(),
            triggers: Arc::default(),
            values: Arc::new(DashMap::new()),
            observer: Arc::default(),
            definitions: Arc::new(DashMap::new()),
            write_channels: Arc::new(DashMap::new()),
            updates_tx,
            changes: broadcast::channel(1024).0,
            history,
        }
    }

    pub fn register_tags(&self, tags: impl IntoIterator<Item = TagDefinition>) {
        for tag in tags {
            self.definitions.insert(tag.id.clone(), tag);
        }
    }

    pub fn remove_tag(&self, tag_id: &str) {
        self.definitions.remove(tag_id);
        self.values.remove(tag_id);
        self.control.manual.remove(tag_id);
    }

    pub fn register_device_writer(&self, device_id: String, tx: mpsc::Sender<WriteCommand>) {
        self.write_channels.insert(device_id, tx);
    }

    pub fn subscribe_changes(&self) -> broadcast::Receiver<(Option<TagPoint>, TagPoint)> {
        self.changes.subscribe()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TagPoint> {
        self.updates_tx.subscribe()
    }

    pub fn get_definition(&self, tag_id: &str) -> Option<TagDefinition> {
        self.definitions.get(tag_id).map(|v| v.clone())
    }

    pub fn list_definitions(&self) -> Vec<TagDefinition> {
        let mut items: Vec<_> = self.definitions.iter().map(|e| e.value().clone()).collect();
        items.sort_by(|a, b| a.id.cmp(&b.id));
        items
    }

    pub fn get_point(&self, tag_id: &str) -> Option<TagPoint> {
        self.values.get(tag_id).and_then(|v| v.latest.clone())
    }

    pub fn get_snapshot(&self, tag_ids: &[String]) -> Vec<TagPoint> {
        // Avoid mixing inputs from two acquisition batches during a preview.
        let _batch = self.plan.lock().unwrap();
        tag_ids.iter().filter_map(|id| self.get_point(id)).collect()
    }

    pub fn tag_count(&self) -> usize {
        self.definitions.len()
    }

    pub fn observe_samples(&self, observer: impl Fn(&TagPoint) + Send + Sync + 'static) {
        self.observe_batch(move |points| points.iter().for_each(&observer));
    }

    // Called under the plan lock after derived points settle, before filtering by archive policy.
    pub fn observe_batch(&self, observer: impl Fn(&[TagPoint]) + Send + Sync + 'static) {
        assert!(
            self.observer.set(Arc::new(observer)).is_ok(),
            "a sample observer is already installed"
        );
    }

    pub fn unregister_device_writer(&self, id: &str) {
        self.write_channels.remove(id);
    }

    pub fn clear_samples(&self) {
        self.values.clear();
    }

    pub fn set_history_triggers(&self, next: HashMap<String, Trigger>) {
        self.set_history_policy(next, HashMap::new())
    }

    pub fn set_history_policy(
        &self,
        triggers: HashMap<String, Trigger>,
        filters: HashMap<String, ArchiveFilter>,
    ) {
        let _batch = self.plan.lock().unwrap();
        let mut policy = self.triggers.write().unwrap();
        if policy.triggers == triggers && policy.filters == filters {
            return;
        }
        for mut entry in self.values.iter_mut() {
            if policy.triggers.get(entry.key()) != triggers.get(entry.key())
                || policy.filters.get(entry.key()) != filters.get(entry.key())
            {
                entry.archived = None;
            }
        }
        let mut gates: HashMap<String, Vec<String>> = HashMap::new();
        for (id, f) in &filters {
            if let Some((gate, _)) = &f.condition {
                gates.entry(gate.clone()).or_default().push(id.clone());
            }
        }
        *policy = Sampling {
            triggers,
            filters,
            gates,
        };
    }

    // Read the gate before locking a member: they may share a DashMap shard.
    fn candidate(
        &self,
        policy: &Sampling,
        id: &str,
        ts: chrono::DateTime<Utc>,
        clock: bool,
        source: bool,
    ) -> Option<TagPoint> {
        let def = self.definitions.get(id)?;
        if !def.archive {
            return None;
        }
        let filter = policy.filters.get(id);
        let open = filter
            .and_then(|f| f.condition.as_ref())
            .is_none_or(|(gate, wanted)| {
                self.get_point(gate).is_some_and(|p| {
                    p.quality == TagQuality::Good && p.value == TagValue::Bool(*wanted)
                })
            });
        let mut state = self.values.get_mut(id)?;
        if !open {
            state.archived = None;
            return None;
        }
        let compression = filter.and_then(|f| f.compression);
        let band = match policy.triggers.get(id)? {
            Trigger::Change(b) if !clock && (source || state.archived.is_none()) => *b,
            Trigger::Cycle(_) | Trigger::Scheduled(_) if clock => 0.,
            _ => return None,
        };
        let mut point = state.latest.clone()?;
        if !source {
            point.ts = ts;
        }
        if (!clock || compression.is_some())
            && let Some(last) = &state.archived
        {
            let heartbeat = compression
                .is_some_and(|(_, secs)| (point.ts - last.ts).num_seconds() >= secs as i64);
            let tolerance = compression.map_or(band, |(v, _)| band.max(v));
            if !heartbeat
                && point.quality == last.quality
                && !archive_changed(&point.value, &last.value, tolerance, &def.data_type)
            {
                return None;
            }
        }
        if !clock || compression.is_some() {
            state.archived = Some(point.clone());
        }
        Some(point)
    }

    fn filtered(&self, observed: &[TagPoint], points: &mut Vec<TagPoint>) {
        let policy = self.triggers.read().unwrap();
        if policy.filters.is_empty() {
            return;
        }
        let mut affected = HashMap::new();
        for p in observed {
            if policy.filters.contains_key(&p.tag_id) {
                affected.insert(&p.tag_id, true);
            }
            if let Some(members) = policy.gates.get(&p.tag_id) {
                for id in members {
                    affected.entry(id).or_insert(false);
                }
            }
        }
        let now = Utc::now();
        for (id, source) in affected {
            points.extend(self.candidate(&policy, id, now, false, source));
        }
    }

    // Each interval has its own monotonic deadline. Missed slots are skipped:
    // a delayed flush must never synthesize a series of backdated measurements.
    pub async fn run_cycles(&self, groups: BTreeMap<SampleClock, Vec<String>>) {
        let Some(sink) = &self.history else { return };
        let start = Instant::now();
        let wall = Utc::now();
        let mut tasks: Vec<_> = groups
            .into_iter()
            .map(|(clock, ids)| {
                let delay = match clock {
                    SampleClock::Interval(ms) => Duration::from_millis(ms),
                    SampleClock::Daily(sec) => daily_delay(wall, sec),
                };
                let slot = matches!(clock, SampleClock::Daily(_)).then(|| wall + delay);
                (
                    start
                        + delay.min(if slot.is_some() {
                            Duration::from_secs(60)
                        } else {
                            delay
                        }),
                    clock,
                    ids,
                    slot,
                )
            })
            .collect();
        while let Some(next) = tasks.iter().map(|t| t.0).min() {
            sleep_until(next).await;
            let mut batch = Vec::new();
            {
                let _guard = self.plan.lock().unwrap();
                let policy = self.triggers.read().unwrap();
                let now = Instant::now();
                let ts = Utc::now();
                for (due, clock, ids, slot) in &mut tasks {
                    if *due > now {
                        continue;
                    }
                    *due = now
                        + match *clock {
                            SampleClock::Interval(ms) => {
                                let period = Duration::from_millis(ms);
                                let remainder =
                                    now.duration_since(*due).as_nanos() % period.as_nanos();
                                period - Duration::from_nanos(remainder as u64)
                            }
                            SampleClock::Daily(sec) => {
                                // Recheck the wall clock periodically across sleep/resume and time corrections.
                                let target = slot.as_mut().unwrap();
                                if ts < *target {
                                    *due = now
                                        + (*target - ts)
                                            .to_std()
                                            .unwrap()
                                            .min(Duration::from_secs(60));
                                    continue;
                                }
                                let missed = (ts - *target).num_seconds() >= 60;
                                let delay = daily_delay(ts, sec);
                                *target = ts + delay;
                                let wake = delay.min(Duration::from_secs(60));
                                if missed {
                                    *due = now + wake;
                                    continue;
                                }
                                wake
                            }
                        };
                    for id in ids {
                        batch.extend(self.candidate(&policy, id, ts, true, false));
                    }
                }
            }
            if !batch.is_empty() {
                sink.submit(batch).await;
            }
        }
    }

    pub async fn update_tag(&self, tag_id: &str, value: TagValue, quality: TagQuality) {
        self.update_batch([(tag_id, value, quality)]).await
    }

    pub async fn update_batch<'a>(
        &self,
        samples: impl IntoIterator<Item = (&'a str, TagValue, TagQuality)>,
    ) {
        self.process(samples, None, "", false).await
    }
    pub async fn update_driver_batch<'a>(
        &self,
        samples: impl IntoIterator<Item = (&'a str, TagValue, TagQuality)>,
        bad_reason: &str,
    ) {
        self.process(samples, None, bad_reason, false).await
    }
    pub async fn failed_batch<'a>(&self, ids: impl IntoIterator<Item = &'a str>, reason: &str) {
        self.process(
            ids.into_iter()
                .map(|id| (id, TagValue::Null, TagQuality::Bad)),
            None,
            reason,
            true,
        )
        .await
    }
    async fn process<'a>(
        &self,
        samples: impl IntoIterator<Item = (&'a str, TagValue, TagQuality)>,
        source: Option<chrono::DateTime<Utc>>,
        reason: &str,
        synthetic: bool,
    ) {
        let mut points = Vec::new();
        {
            // Process a whole source batch before visiting any dependent. Never hold this lock across an await.
            let plan = self.plan.lock().unwrap();
            let mut dirty = Default::default();
            let mut observed = Vec::new();
            for (id, value, q) in samples {
                if self
                    .definitions
                    .get(id)
                    .is_none_or(|t| t.scope == "calculated")
                {
                    continue;
                }
                points.extend(self.prepare_sample(
                    id,
                    value,
                    q,
                    &mut observed,
                    source,
                    reason,
                    synthetic,
                ));
                plan.mark(id, &mut dirty);
            }
            plan.run(self, dirty, false, &mut points, &mut observed);
            self.filtered(&observed, &mut points);
            if let Some(observer) = self.observer.get() {
                observer(&observed);
            }
        }
        self.submit(points).await;
    }

    pub async fn configure(
        &self,
        tags: &BTreeMap<String, TagDefinition>,
        remove: Vec<String>,
        plan: calculation::Plan,
        initial: Vec<(String, TagValue)>,
        running: bool,
    ) {
        self.configure_totals(tags, remove, plan, initial, running, Default::default())
            .await
    }
    pub async fn configure_totals(
        &self,
        tags: &BTreeMap<String, TagDefinition>,
        remove: Vec<String>,
        plan: calculation::Plan,
        initial: Vec<(String, TagValue)>,
        running: bool,
        totals: HashMap<String, f64>,
    ) {
        let mut points = Vec::new();
        {
            let mut active = self.plan.lock().unwrap();
            let mut dirty = std::collections::BTreeSet::new();
            for id in remove {
                plan.mark(&id, &mut dirty);
                self.remove_tag(&id);
            }
            self.register_tags(tags.values().cloned());
            for (id, n) in totals {
                let mut state = self.values.entry(id).or_default();
                if state.processor.is_none() {
                    state
                        .processor
                        .get_or_insert_with(Default::default)
                        .restore(n);
                }
            }
            self.start_expiry(tags, running);
            *active = plan;
            if running {
                let mut observed = Vec::new();
                for (id, value) in initial {
                    active.mark(&id, &mut dirty);
                    points.extend(self.prepare(&id, value, TagQuality::Good, &mut observed));
                }
                // A metadata save must not advance a moving window or debounce a duplicate sample.
                active.run(self, dirty, true, &mut points, &mut observed);
                self.filtered(&observed, &mut points);
                if let Some(observer) = self.observer.get() {
                    observer(&observed);
                }
            } else {
                self.clear_samples();
            }
        }
        self.submit(points).await;
    }

    async fn submit(&self, points: Vec<TagPoint>) {
        if !points.is_empty() {
            if let Some(sink) = &self.history {
                sink.submit(points).await;
            }
        }
    }

    // Release all DashMap guards before waiting for local persistence.
    fn prepare(
        &self,
        tag_id: &str,
        value: TagValue,
        quality: TagQuality,
        observed: &mut Vec<TagPoint>,
    ) -> Option<TagPoint> {
        self.prepare_sample(tag_id, value, quality, observed, None, "", false)
    }
    fn prepare_sample(
        &self,
        tag_id: &str,
        value: TagValue,
        quality: TagQuality,
        observed: &mut Vec<TagPoint>,
        source: Option<chrono::DateTime<Utc>>,
        reason: &str,
        synthetic: bool,
    ) -> Option<TagPoint> {
        let triggers = self.triggers.read().unwrap();
        let def = self.definitions.get(tag_id)?;
        let mut state = self.values.entry(tag_id.to_owned()).or_default();
        let pt = state.point(&def, value, quality, source, reason, synthetic);
        let quality = pt.quality;
        if self.changes.receiver_count() > 0
            && state
                .latest
                .as_ref()
                .is_none_or(|last| last.quality != quality || last.value != pt.value)
        {
            let _ = self.changes.send((state.latest.clone(), pt.clone()));
        }
        state.latest = Some(pt.clone());
        if self.observer.get().is_some() || !triggers.filters.is_empty() {
            observed.push(pt.clone());
        }
        let changed = |prev: &TagPoint, band| {
            prev.quality != quality || pt.value.exceeds_deadband(&prev.value, band)
        };
        if state.reported.as_ref().is_none_or(|prev| {
            def.acquisition_mode == "periodic"
                || changed(prev, def.deadband)
                || prev.details.as_ref().map(|v| &v.reason)
                    != pt.details.as_ref().map(|v| &v.reason)
        }) {
            let _ = self.updates_tx.send(pt.clone());
            state.reported = Some(pt.clone());
        }
        if def.archive
            && !triggers.filters.contains_key(tag_id)
            && let Trigger::Change(band) = triggers
                .triggers
                .get(tag_id)
                .cloned()
                .unwrap_or(Trigger::Change(0.0))
            && state.archived.as_ref().is_none_or(|prev| {
                prev.quality != quality
                    || archive_changed(&pt.value, &prev.value, band, &def.data_type)
            })
        {
            state.archived = Some(pt.clone());
            return Some(pt);
        }
        None
    }

    /// 只检查可写性、类型和上下限，供组态校验与实际反控共用。
    pub fn validate_write(def: &TagDefinition, value: &TagValue) -> Result<(), ScadaError> {
        let tag_id = &def.id;
        if !def.writable || matches!(def.scope.as_str(), "system" | "calculated") {
            return Err(ScadaError::Forbidden(format!(
                "tag '{tag_id}' is read-only"
            )));
        }

        if def.scale().is_some() {
            return def.raw_command(value).map(|_| ());
        }
        Self::validate_value(def, value)
    }

    pub fn normalize_local(def: &TagDefinition, value: TagValue) -> TagValue {
        if def.scale().is_none()
            && def.data_type == TagDataType::Float32
            && let Some(n) = value.as_f64()
        {
            return TagValue::Float(n as f32 as f64);
        }
        value
    }

    pub fn validate_value(def: &TagDefinition, value: &TagValue) -> Result<(), ScadaError> {
        let tag_id = &def.id;
        let valid = match (def.data_type, value) {
            (TagDataType::Bool, TagValue::Bool(_))
            | (TagDataType::String | TagDataType::Datetime, TagValue::String(_)) => true,
            (TagDataType::Int64, TagValue::String(s)) => s.parse::<i64>().is_ok(),
            (TagDataType::Uint64, TagValue::String(s)) => s.parse::<u64>().is_ok(),
            (
                TagDataType::Float | TagDataType::Float32 | TagDataType::Float64,
                TagValue::Int(_),
            ) => true,
            (kind, TagValue::Int(n)) => integer_fits(kind, *n),
            (TagDataType::Float32, TagValue::Float(f)) => (*f as f32).is_finite(),
            (TagDataType::Float | TagDataType::Float64, TagValue::Float(f)) => f.is_finite(),
            _ => false,
        };
        if !valid {
            return Err(ScadaError::Validation(
                "write value does not match tag type or numeric range".into(),
            ));
        }
        if let Some(num) = value.as_f64() {
            // Compare local Float32 samples and configured bounds at the same precision.
            // Otherwise a valid 0.1 becomes 0.10000000149 after persistence and fails on restart.
            let precision = |v: f64| {
                if def.data_type == TagDataType::Float32
                    && matches!(def.scope.as_str(), "internal" | "shared")
                {
                    v as f32 as f64
                } else {
                    v
                }
            };
            if let Some(min) = def.min_value {
                if precision(num) < precision(min) {
                    return Err(ScadaError::Validation(format!(
                        "value {num} is below min {min} for '{tag_id}'"
                    )));
                }
            }
            if let Some(max) = def.max_value {
                if precision(num) > precision(max) {
                    return Err(ScadaError::Validation(format!(
                        "value {num} exceeds max {max} for '{tag_id}'"
                    )));
                }
            }
        }

        Ok(())
    }

    pub async fn write_tag(&self, tag_id: &str, value: TagValue) -> Result<(), ScadaError> {
        let def = self
            .get_definition(tag_id)
            .ok_or_else(|| ScadaError::NotFound(format!("tag '{tag_id}'")))?;

        Self::validate_write(&def, &value)?;

        // 内部变量 / 共享变量直接在内存实时库生效，无需经过外部 PLC 驱动
        if def.scope == "internal" || def.scope == "shared" {
            self.update_tag(tag_id, Self::normalize_local(&def, value), TagQuality::Good)
                .await;
            return Ok(());
        }

        let writer = self
            .write_channels
            .get(&def.device_id)
            .map(|w| w.clone())
            .ok_or_else(|| {
                ScadaError::Driver(format!("device '{}' is not running", def.device_id))
            })?;

        let (reply_tx, reply_rx) = oneshot::channel();
        writer
            .send(WriteCommand {
                tag_id: tag_id.to_string(),
                value: def.raw_command(&value)?,
                reply: reply_tx,
            })
            .await
            .map_err(|_| {
                ScadaError::Driver(format!("device '{}' channel closed", def.device_id))
            })?;

        debug!(tag_id, ?value, "dispatched write command to driver");
        reply_rx
            .await
            .map_err(|_| ScadaError::Driver("driver dropped write reply".into()))?
    }
}

fn integer_fits(kind: TagDataType, n: i64) -> bool {
    match kind {
        TagDataType::Int | TagDataType::Int64 => true,
        TagDataType::Int16 => i16::try_from(n).is_ok(),
        TagDataType::Uint16 => u16::try_from(n).is_ok(),
        TagDataType::Int32 => i32::try_from(n).is_ok(),
        TagDataType::Uint32 => u32::try_from(n).is_ok(),
        TagDataType::Uint64 => n >= 0,
        _ => false,
    }
}

fn daily_delay(now: chrono::DateTime<Utc>, sec: u32) -> Duration {
    let delta = (i64::from(sec) - now.timestamp()).rem_euclid(86400);
    Duration::from_secs(if delta == 0 { 86400 } else { delta as u64 })
        - Duration::from_nanos(now.timestamp_subsec_nanos().into())
}

fn archive_changed(value: &TagValue, previous: &TagValue, band: f64, kind: &TagDataType) -> bool {
    if band == 0.0 {
        return value != previous;
    }
    match (value, previous) {
        (TagValue::Int(a), TagValue::Int(b)) => a.abs_diff(*b) as f64 >= band,
        (TagValue::String(a), TagValue::String(b))
            if matches!(kind, TagDataType::Int64 | TagDataType::Uint64) =>
        {
            match (a.parse::<i128>(), b.parse::<i128>()) {
                (Ok(x), Ok(y)) => x.abs_diff(y) as f64 >= band,
                _ => a != b,
            }
        }
        (TagValue::Float(_) | TagValue::Int(_), TagValue::Float(_) | TagValue::Int(_)) => {
            value.exceeds_deadband(previous, band)
        }
        _ => value != previous,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use scada_core::TagDataType;

    #[tokio::test]
    async fn deadband_filters_small_changes() {
        let rtdb = RealTimeDb::new(None);
        rtdb.register_tags(vec![TagDefinition {
            expression: None,
            initial_value: None,
            retain: false,
            id: "T1".into(),
            project_id: None,
            device_id: "dev1".into(),
            name: "Temp".into(),
            scope: "external".into(),
            group_name: "".into(),
            data_type: TagDataType::Float,
            udt_name: None,
            unit: "C".into(),
            address: "".into(),
            writable: false,
            poll_interval_ms: 500,
            acquisition_mode: "service".into(),
            byte_order: "ABCD".into(),
            processing: vec![],
            format: None,
            acquisition: None,
            numeric: None,
            min_value: None,
            max_value: None,
            deadband: 0.5,
            archive: false,
            description: "".into(),
        }]);
        let mut rx = rtdb.subscribe();

        rtdb.update_tag("T1", TagValue::Float(10.0), TagQuality::Good)
            .await;
        assert!(rx.try_recv().is_ok());

        // Within deadband (0.2 < 0.5): should not broadcast
        rtdb.update_tag("T1", TagValue::Float(10.2), TagQuality::Good)
            .await;
        assert!(rx.try_recv().is_err());

        // Exceeds deadband (0.6 >= 0.5): should broadcast
        rtdb.update_tag("T1", TagValue::Float(10.8), TagQuality::Good)
            .await;
        assert!(rx.try_recv().is_ok());
    }

    #[tokio::test]
    async fn history_is_independent_and_removed_points_stay_removed() {
        let (tx, mut history) = mpsc::channel(10);
        struct TestSink(mpsc::Sender<TagPoint>);
        #[async_trait::async_trait]
        impl scada_core::HistorySink for TestSink {
            async fn submit(&self, points: Vec<TagPoint>) {
                for pt in points {
                    self.0.send(pt).await.unwrap();
                }
            }
        }
        let db = RealTimeDb::new(Some(Arc::new(TestSink(tx))));
        db.register_tags(scada_core::seed::default_tags());
        let mut reports = db.subscribe();
        let id = "PIPE.PRESSURE";
        for value in [1.0, 1.001, 1.001] {
            db.update_tag(id, TagValue::Float(value), TagQuality::Good)
                .await;
        }
        assert_eq!(db.get_point(id).unwrap().value, TagValue::Float(1.001));
        assert_eq!(reports.try_recv().unwrap().value, TagValue::Float(1.0));
        assert!(reports.try_recv().is_err());
        assert_eq!(history.try_recv().unwrap().value, TagValue::Float(1.0));
        assert_eq!(history.try_recv().unwrap().value, TagValue::Float(1.001));
        assert!(history.try_recv().is_err());
        db.update_tag(id, TagValue::Float(1.001), TagQuality::Bad)
            .await;
        assert_eq!(reports.try_recv().unwrap().quality, TagQuality::Bad);
        db.remove_tag(id);
        db.update_tag(id, TagValue::Float(9.0), TagQuality::Good)
            .await;
        assert!(db.get_point(id).is_none());
    }

    #[tokio::test]
    async fn conditional_compression_uses_settled_batch_and_resets_on_bad_gate() {
        let db = RealTimeDb::new(None);
        db.register_tags(scada_core::seed::default_tags());
        let id = "PIPE.PRESSURE";
        let gate = "MEM.AUTO_MODE";
        db.set_history_policy(
            [(id.into(), Trigger::Change(0.))].into(),
            [(
                id.into(),
                ArchiveFilter {
                    condition: Some((gate.into(), true)),
                    compression: Some((1., 60)),
                },
            )]
            .into(),
        );
        let last = || db.values.get(id).unwrap().archived.clone();
        db.update_batch([
            (id, TagValue::Float(3.), TagQuality::Good),
            (gate, TagValue::Bool(true), TagQuality::Good),
        ])
        .await;
        assert_eq!(last().unwrap().value, TagValue::Float(3.));
        db.update_tag(id, TagValue::Float(3.2), TagQuality::Good)
            .await;
        assert_eq!(last().unwrap().value, TagValue::Float(3.));
        db.update_tag(id, TagValue::Float(3.2), TagQuality::Uncertain)
            .await;
        assert_eq!(last().unwrap().quality, TagQuality::Uncertain);
        db.update_batch([
            (id, TagValue::Float(8.), TagQuality::Good),
            (gate, TagValue::Bool(true), TagQuality::Bad),
        ])
        .await;
        assert!(last().is_none());
        db.update_tag(gate, TagValue::Bool(true), TagQuality::Good)
            .await;
        assert_eq!(last().unwrap().value, TagValue::Float(8.));
        db.values.get_mut(id).unwrap().archived.as_mut().unwrap().ts -=
            chrono::Duration::seconds(61);
        db.update_tag(id, TagValue::Float(8.2), TagQuality::Good)
            .await;
        assert_eq!(last().unwrap().value, TagValue::Float(8.2));
    }

    #[test]
    fn daily_rollover() {
        let now = "2026-01-01T23:59:59.750Z".parse().unwrap();
        assert_eq!(daily_delay(now, 0), Duration::from_millis(250));
        assert_eq!(daily_delay(now, 86399), Duration::from_millis(86399250));
    }

    #[test]
    fn history_deadband_accumulates_and_quality_bypasses_it() {
        let db = RealTimeDb::new(None);
        db.register_tags(scada_core::seed::default_tags());
        let id = "PIPE.PRESSURE";
        db.set_history_triggers([(id.into(), Trigger::Change(2.0))].into());
        let update = |v, q| {
            db.prepare(id, TagValue::Float(v), q, &mut Vec::new())
                .is_some()
        };
        assert!(update(10., TagQuality::Good));
        assert!(!update(11., TagQuality::Good));
        assert!(update(12., TagQuality::Good));
        assert!(update(12., TagQuality::Bad));
        assert!(!update(12., TagQuality::Bad));
        assert!(update(12., TagQuality::Good));
        db.set_history_triggers([(id.into(), Trigger::Cycle(1000))].into());
        assert!(!update(50., TagQuality::Good));
        db.set_history_triggers(HashMap::new());
        assert!(update(50., TagQuality::Good));
        assert!(archive_changed(
            &TagValue::Bool(true),
            &TagValue::Bool(false),
            10.,
            &TagDataType::Bool
        ));
        assert!(archive_changed(
            &TagValue::String("123".into()),
            &TagValue::String("124".into()),
            10.,
            &TagDataType::String
        ));
        assert!(!archive_changed(
            &TagValue::String(u64::MAX.to_string()),
            &TagValue::String((u64::MAX - 1).to_string()),
            2.,
            &TagDataType::Uint64
        ));
    }
}

#[cfg(test)]
mod numeric_tests {
    use super::*;
    use scada_core::{NumericConfig, Scale};
    fn input() -> TagDefinition {
        let mut t = scada_core::seed::default_tags().remove(0);
        t.id = "sensor".into();
        t.writable = true;
        t.scope = "external".into();
        t.data_type = TagDataType::Uint16;
        t.min_value = Some(1.);
        t.max_value = Some(9.);
        t.numeric = Some(NumericConfig {
            scale: Some(Scale {
                raw_min: 0.,
                raw_max: 1000.,
                eng_min: 0.,
                eng_max: 10.,
            }),
            decimals: Some(1),
            read_min: Some(0.),
            read_max: Some(9.5),
        });
        t
    }

    #[tokio::test]
    async fn scaled_inputs_reach_calculations_and_writes_return_raw_counts() {
        let db = RealTimeDb::new(None);
        let sensor = input();
        let mut calc = sensor.clone();
        calc.id = "total".into();
        calc.scope = "calculated".into();
        calc.numeric = None;
        calc.data_type = TagDataType::Float64;
        calc.writable = false;
        calc.expression = Some("[sensor]*2".into());
        let tags = BTreeMap::from([(sensor.id.clone(), sensor.clone()), (calc.id.clone(), calc)]);
        let plan = calculation::Plan::compile(&tags).unwrap();
        db.configure(&tags, vec![], plan, vec![], true).await;
        db.update_tag("sensor", TagValue::Int(525), TagQuality::Good)
            .await;
        let p = db.get_point("sensor").unwrap();
        assert_eq!(p.raw_value, Some(TagValue::Int(525)));
        assert_eq!(p.value, TagValue::Float(5.25));
        assert_eq!(db.get_point("total").unwrap().value, TagValue::Float(10.5));

        let (tx, mut rx) = mpsc::channel(1);
        db.register_device_writer(sensor.device_id.clone(), tx);
        for n in [0.9, 9.01, 11.0] {
            assert!(db.write_tag("sensor", TagValue::Float(n)).await.is_err());
            assert!(rx.try_recv().is_err());
        }
        let read = tokio::spawn(async move {
            let cmd = rx.recv().await.unwrap();
            assert_eq!(cmd.value, TagValue::Int(631));
            cmd.reply.send(Ok(())).unwrap();
        });
        db.write_tag("sensor", TagValue::Float(6.307))
            .await
            .unwrap();
        read.await.unwrap();
        assert_eq!(db.get_point("sensor").unwrap().value, TagValue::Float(5.25));
        db.update_tag("sensor", TagValue::Int(960), TagQuality::Good)
            .await;
        assert_eq!(
            db.get_point("sensor").unwrap().quality,
            TagQuality::Uncertain
        );
        assert_eq!(db.get_point("sensor").unwrap().value, TagValue::Float(9.6));
        db.update_tag("sensor", TagValue::Int(1100), TagQuality::Good)
            .await;
        assert_eq!(db.get_point("sensor").unwrap().value, TagValue::Float(11.));
        assert_eq!(
            db.get_point("sensor").unwrap().quality,
            TagQuality::Uncertain
        );
        db.update_tag("sensor", TagValue::Null, TagQuality::Bad)
            .await;
        assert_eq!(db.get_point("sensor").unwrap().quality, TagQuality::Bad);
    }

    #[test]
    fn reverse_scale_and_range_validation() {
        let mut t = input();
        let mut n = t.numeric.unwrap();
        n.scale = Some(Scale {
            raw_min: 1000.,
            raw_max: 0.,
            eng_min: 0.,
            eng_max: 10.,
        });
        t.numeric = Some(n);
        t.validate_numeric(true).unwrap();
        assert_eq!(
            t.raw_command(&TagValue::Float(2.5)).unwrap(),
            TagValue::Int(750)
        );
        assert_eq!(
            t.engineering_sample(TagValue::Int(750), TagQuality::Good).0,
            TagValue::Float(2.5)
        );
        t.max_value = Some(5.009);
        assert!(t.raw_command(&TagValue::Float(5.008)).is_err());
        for bad in [
            NumericConfig {
                decimals: Some(13),
                ..n
            },
            NumericConfig {
                read_min: Some(10.),
                ..n
            },
            NumericConfig {
                scale: Some(Scale {
                    eng_min: 10.,
                    ..n.scale.unwrap()
                }),
                ..n
            },
            NumericConfig {
                scale: Some(Scale {
                    raw_max: 1000.,
                    ..n.scale.unwrap()
                }),
                ..n
            },
            NumericConfig {
                scale: Some(Scale {
                    raw_max: -5.,
                    ..n.scale.unwrap()
                }),
                ..n
            },
        ] {
            t.numeric = Some(bad);
            assert!(t.validate_numeric(true).is_err());
        }
        t.numeric = Some(n);
        t.data_type = TagDataType::Int64;
        assert!(t.validate_numeric(false).is_err());
        t.data_type = TagDataType::Float32;
        t.scope = "internal".into();
        assert!(t.validate_numeric(false).is_err());
    }
}
