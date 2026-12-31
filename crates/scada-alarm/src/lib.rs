mod groups;
use chrono::Utc;
pub use groups::GroupPlan;
use scada_core::{
    AlarmCondition, AlarmEvent, AlarmRule, AlarmState, ScadaError, TagPoint, TagQuality, TagValue,
};
use scada_rtdb::RealTimeDb;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Default)]
struct State {
    groups: groups::Monitor,
    rules: HashMap<String, AlarmRule>,
    held: HashSet<String>,
    samples: HashMap<String, TagPoint>,
    rates: HashMap<String, f64>,
    dirty: HashMap<Uuid, AlarmEvent>,
    by_tag: HashMap<String, Vec<String>>,
    // Only the currently triggered instance is indexed by rule. Cleared
    // instances awaiting acknowledgement are still accessible by event ID.
    triggered: HashMap<String, Uuid>,
    events: HashMap<Uuid, AlarmEvent>,
    completed: VecDeque<Uuid>,
    pending: HashMap<String, (chrono::DateTime<Utc>, TagPoint)>,
}

impl State {
    fn unindex(&mut self, rule: &AlarmRule) {
        for tag in rule.inputs() {
            if let Some(ids) = self.by_tag.get_mut(tag) {
                ids.retain(|id| id != &rule.id);
                if ids.is_empty() {
                    self.by_tag.remove(tag);
                    self.samples.remove(tag);
                    self.rates.remove(tag);
                }
            }
        }
    }
    fn finish(&mut self, id: Uuid) {
        self.completed.push_back(id);
        if self.completed.len() > 1000 {
            if let Some(old) = self.completed.pop_front() {
                self.events.remove(&old);
            }
        }
    }
    fn clear(
        &mut self,
        rule: &str,
        ts: chrono::DateTime<Utc>,
        reason: &str,
        value: Option<&TagValue>,
        tx: &broadcast::Sender<AlarmEvent>,
    ) {
        self.pending.remove(rule);
        let Some(id) = self.triggered.remove(rule) else {
            return;
        };
        let event = self.events.get_mut(&id).unwrap();
        event.cleared_at = Some(ts);
        event.detail.clear_reason = Some(reason.to_owned());
        event.detail.clear_value = value.map(format_tag_value);
        let done = event.acked_at.is_some();
        event.state = if done {
            AlarmState::ClearedAcked
        } else {
            AlarmState::ClearedUnacked
        };
        self.dirty.insert(id, event.clone());
        let _ = tx.send(event.clone());
        if done {
            self.finish(id);
        }
    }
    fn trigger(
        &mut self,
        rule: &AlarmRule,
        pt: &TagPoint,
        ts: chrono::DateTime<Utc>,
        tx: &broadcast::Sender<AlarmEvent>,
    ) {
        self.pending.remove(&rule.id);
        let event = AlarmEvent {
            detail: scada_core::AlarmDetail {
                group_notice: self.groups.record(&rule.tag_id, rule.severity, ts),
                effective_threshold: threshold(self, rule),
                source_value: self.samples.get(&rule.tag_id).map(|p| {
                    let value = if rule.condition == AlarmCondition::Bit {
                        p.raw_value.as_ref().unwrap_or(&p.value)
                    } else {
                        &p.value
                    };
                    format_tag_value(value)
                }),
                rule: Some(AlarmRule {
                    suppression: None,
                    ..rule.clone()
                }),
                ..Default::default()
            },
            id: Uuid::new_v4(),
            rule_id: rule.id.clone(),
            rule_name: rule.name.clone(),
            tag_id: rule.tag_id.clone(),
            severity: rule.severity,
            state: AlarmState::ActiveUnacked,
            message: rule.message.clone(),
            trigger_value: format_tag_value(&pt.value),
            triggered_at: ts,
            acked_at: None,
            acked_by: None,
            cleared_at: None,
        };
        self.triggered.insert(rule.id.clone(), event.id);
        self.dirty.insert(event.id, event.clone());
        self.events.insert(event.id, event.clone());
        let _ = tx.send(event);
    }
}

#[derive(Clone)]
pub struct AlarmEngine {
    state: Arc<Mutex<State>>,
    updates_tx: broadcast::Sender<AlarmEvent>,
}

fn criteria_changed(old: &AlarmRule, rule: &AlarmRule) -> bool {
    old.tag_id != rule.tag_id
        || old.condition != rule.condition
        || old.threshold != rule.threshold
        || old.logic.threshold_tag_id != rule.logic.threshold_tag_id
        || old.logic.bit_index != rule.logic.bit_index
        || old.deadband != rule.deadband
        || old.severity != rule.severity
        || old.delay_secs != rule.delay_secs
}

impl AlarmEngine {
    pub fn new(rules: Vec<AlarmRule>) -> Self {
        let engine = Self {
            state: Arc::default(),
            updates_tx: broadcast::channel(1024).0,
        };
        for rule in rules {
            engine.upsert_rule(rule);
        }
        engine
    }
    pub fn restore(&self, events: Vec<AlarmEvent>) {
        let mut st = self.state.lock().unwrap();
        for event in events {
            let id = event.rule_id.clone();
            let active = event.cleared_at.is_none();
            // A crash can separate committing a rule change from closing its old event.
            let reason = match st.rules.get(&id) {
                None if id.starts_with("device-offline/") => None,
                None => Some("deleted"),
                Some(rule) if !rule.enabled => Some("disabled"),
                Some(rule)
                    if event
                        .detail
                        .rule
                        .as_ref()
                        .is_some_and(|old| criteria_changed(old, rule)) =>
                {
                    Some("rule_changed")
                }
                _ => None,
            };
            if active {
                st.triggered.insert(id.clone(), event.id);
            }
            st.events.insert(event.id, event);
            if active && let Some(reason) = reason {
                st.clear(&id, Utc::now(), reason, None, &self.updates_tx);
            }
        }
    }
    // Keep the latest complete lifecycle per ID until the writer confirms it.
    // Slow subscribers and a redelivery cannot roll a newer transition back.
    pub fn pending_writes(&self) -> Vec<AlarmEvent> {
        let mut events: Vec<_> = self.state.lock().unwrap().dirty.values().cloned().collect();
        events.sort_by_key(|e| e.triggered_at);
        events
    }
    pub fn written(&self, event: &AlarmEvent) {
        let mut state = self.state.lock().unwrap();
        if state
            .dirty
            .get(&event.id)
            .is_some_and(|last| last.state == event.state)
        {
            state.dirty.remove(&event.id);
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AlarmEvent> {
        self.updates_tx.subscribe()
    }
    pub fn attach(&self, db: &RealTimeDb) {
        let engine = self.clone();
        db.observe_batch(move |points| engine.evaluate_batch(points));
    }
    pub fn rule(&self, id: &str) -> Option<AlarmRule> {
        self.state.lock().unwrap().rules.get(id).cloned()
    }
    pub fn list_rules(&self) -> Vec<AlarmRule> {
        let mut list: Vec<_> = self.state.lock().unwrap().rules.values().cloned().collect();
        let now = Utc::now();
        for rule in &mut list {
            if !suppressed(rule, now) {
                rule.suppression = None;
            }
        }
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }
    pub fn upsert_rule(&self, rule: AlarmRule) {
        let mut st = self.state.lock().unwrap();
        if st.rules.get(&rule.id) == Some(&rule) {
            return;
        }
        st.held.remove(&rule.id);
        if let Some(old) = st.rules.remove(&rule.id) {
            st.unindex(&old);
            st.pending.remove(&rule.id);
            if !rule.enabled || criteria_changed(&old, &rule) {
                st.clear(
                    &rule.id,
                    Utc::now(),
                    if rule.enabled {
                        "rule_changed"
                    } else {
                        "disabled"
                    },
                    None,
                    &self.updates_tx,
                );
            }
        }
        if rule.enabled {
            for tag in rule.inputs() {
                st.by_tag
                    .entry(tag.to_owned())
                    .or_default()
                    .push(rule.id.clone());
            }
        }
        st.rules.insert(rule.id.clone(), rule);
    }
    pub fn remove_rule(&self, id: &str) {
        let mut st = self.state.lock().unwrap();
        if let Some(old) = st.rules.remove(id) {
            st.unindex(&old);
            st.held.remove(id);
            st.clear(id, Utc::now(), "deleted", None, &self.updates_tx);
        }
    }
    /// A batch failure is a completed incident which still requires acknowledgement.
    pub fn recipe_failure(&self, recipe: &str, name: &str, tag: &str, message: &str) -> Uuid {
        self.operation_failure(format!("recipe:{recipe}"), format!("配方执行失败 · {name}"), tag, message, "recipe_finished")
    }
    pub fn device_failure(&self, tag: &str, name: &str, message: &str) -> Uuid {
        self.operation_failure(format!("device:{tag}"), format!("{name} · {tag}"), tag, message, "operation_finished")
    }
    fn operation_failure(&self, rule_id: String, rule_name: String, tag: &str, message: &str, reason: &str) -> Uuid {
        let ts = Utc::now();
        let mut event = AlarmEvent {
            id: Uuid::new_v4(),
            rule_id,
            rule_name,
            tag_id: tag.to_owned(),
            severity: scada_core::AlarmSeverity::Warning,
            state: AlarmState::ClearedUnacked,
            message: message.into(),
            trigger_value: "failed".into(),
            triggered_at: ts,
            cleared_at: Some(ts),
            acked_at: None,
            acked_by: None,
            detail: scada_core::AlarmDetail {
                clear_reason: Some(reason.into()),
                ..Default::default()
            },
        };
        let id = event.id;
        let mut st = self.state.lock().unwrap();
        event.detail.group_notice = st.groups.record(tag, event.severity, ts);
        st.events.insert(id, event.clone());
        st.dirty.insert(id, event.clone());
        let _ = self.updates_tx.send(event);
        id
    }
    pub fn list_active_alarms(&self) -> Vec<AlarmEvent> {
        let mut list: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .events
            .values()
            .filter(|e| e.state != AlarmState::ClearedAcked)
            .cloned()
            .collect();
        list.sort_by_key(|e| {
            (
                e.acked_at.is_some(),
                std::cmp::Reverse(e.severity as u8),
                std::cmp::Reverse(e.triggered_at),
            )
        });
        list
    }
    pub fn list_recent_alarms(&self, limit: usize) -> Vec<AlarmEvent> {
        let mut list: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .events
            .values()
            .cloned()
            .collect();
        list.sort_by_key(|e| std::cmp::Reverse(e.triggered_at));
        list.truncate(limit);
        list
    }
    pub fn acknowledge(&self, id: Uuid, operator: &str) -> Result<AlarmEvent, ScadaError> {
        self.acknowledge_with_note(id, operator, None)
    }

    pub fn acknowledge_with_note(
        &self,
        id: Uuid,
        operator: &str,
        note: Option<String>,
    ) -> Result<AlarmEvent, ScadaError> {
        let mut st = self.state.lock().unwrap();
        let event = st
            .events
            .get_mut(&id)
            .ok_or_else(|| ScadaError::NotFound(format!("alarm event {id}")))?;
        if event.acked_at.is_some() {
            return Ok(event.clone());
        }
        event.detail.ack_note = note;
        event.acked_by = Some(operator.to_owned());
        event.acked_at = Some(Utc::now());
        let done = event.cleared_at.is_some();
        event.state = if done {
            AlarmState::ClearedAcked
        } else {
            AlarmState::ActiveAcked
        };
        let updated = event.clone();
        st.dirty.insert(id, updated.clone());
        if done {
            st.finish(id);
        }
        let _ = self.updates_tx.send(updated.clone());
        Ok(updated)
    }
    pub fn invalidate_sample(&self, tag: &str) {
        let mut state = self.state.lock().unwrap();
        state.samples.remove(tag);
        state.rates.remove(tag);
        for id in state.by_tag.get(tag).cloned().unwrap_or_default() {
            state.held.remove(&id);
            state.pending.remove(&id);
        }
    }
    // Device alarms are not point rules. They share acknowledgement, history and
    // restart recovery, while their source is the driver's connection lifecycle.
    pub fn device_offline(&self, rule: &AlarmRule) {
        let mut state = self.state.lock().unwrap();
        if state.triggered.contains_key(&rule.id) {
            return;
        }
        let now = Utc::now();
        let pt = TagPoint {
            details: None,
            raw_value: None,
            tag_id: rule.tag_id.clone(),
            value: TagValue::String("离线".into()),
            quality: TagQuality::Bad,
            ts: now,
        };
        state.trigger(rule, &pt, now, &self.updates_tx);
    }

    pub fn clear_device(&self, id: &str, reason: &str) {
        let mut state = self.state.lock().unwrap();
        state.clear(
            &format!("device-offline/{id}"),
            Utc::now(),
            reason,
            None,
            &self.updates_tx,
        );
    }

    pub fn reset_pending(&self) {
        let mut st = self.state.lock().unwrap();
        st.pending.clear();
        st.held.clear();
        st.samples.clear();
        st.rates.clear();
    }
    pub fn check_delays(&self, now: chrono::DateTime<Utc>) {
        let mut st = self.state.lock().unwrap();
        // A COV driver may never report the same value again after expiry.
        let expired: Vec<_> = st
            .held
            .iter()
            .filter(|id| {
                !suppressed(&st.rules[*id], now) && !st.groups.held(&st.rules[*id].tag_id, now)
            })
            .cloned()
            .collect();
        for id in expired {
            st.held.remove(&id);
            evaluate(&mut st, &id, now, false, &self.updates_tx);
        }
        let due: Vec<_> = st
            .pending
            .iter()
            .filter(|(id, (deadline, _))| *deadline <= now && !st.rules[*id].condition.is_rate())
            .map(|(id, (_, pt))| (st.rules[id].clone(), pt.clone()))
            .collect();
        for (rule, pt) in due {
            st.trigger(&rule, &pt, now, &self.updates_tx);
        }
    }
    pub fn evaluate_point(&self, pt: &TagPoint) {
        self.evaluate_batch(std::slice::from_ref(pt));
    }

    fn evaluate_batch(&self, points: &[TagPoint]) {
        let mut st = self.state.lock().unwrap();
        let mut dirty = HashMap::new();
        for pt in points {
            let Some(ids) = st.by_tag.get(&pt.tag_id) else {
                continue;
            };
            for id in ids {
                let source = st.rules[id].tag_id == pt.tag_id;
                let update = dirty.entry(id.clone()).or_insert((pt.ts, false));
                update.0 = update.0.max(pt.ts);
                update.1 |= source;
            }
            if ids
                .iter()
                .any(|id| st.rules[id].tag_id == pt.tag_id && st.rules[id].condition.is_rate())
            {
                let rate = st
                    .samples
                    .get(&pt.tag_id)
                    .and_then(|prev| {
                        let dt = (pt.ts - prev.ts).num_nanoseconds()? as f64 / 1e9;
                        if dt <= 0.0 {
                            return None;
                        }
                        Some((good_number(pt)? - good_number(prev)?) / dt)
                    })
                    .filter(|v| v.is_finite());
                st.rates.remove(&pt.tag_id);
                if let Some(rate) = rate {
                    st.rates.insert(pt.tag_id.clone(), rate);
                }
            }
            st.samples.insert(pt.tag_id.clone(), pt.clone());
        }
        for (id, (ts, source)) in dirty {
            evaluate(&mut st, &id, ts, source, &self.updates_tx);
        }
    }

    // Snapshot before locking the alarm state. The RTDB observer runs under its own lock.
    pub fn refresh_rule(&self, rule: &AlarmRule, db: &RealTimeDb) {
        let points = db.get_snapshot(&rule.inputs().map(str::to_owned).collect::<Vec<_>>());
        let mut st = self.state.lock().unwrap();
        if !rule.enabled || st.rules.get(&rule.id) != Some(rule) {
            return;
        }
        for pt in points {
            if st.samples.get(&pt.tag_id).is_none_or(|old| old.ts < pt.ts) {
                st.rates.remove(&pt.tag_id);
                st.samples.insert(pt.tag_id.clone(), pt);
            }
        }
        evaluate(&mut st, &rule.id, Utc::now(), false, &self.updates_tx);
    }
}

fn suppressed(rule: &AlarmRule, now: chrono::DateTime<Utc>) -> bool {
    rule.suppression.as_ref().is_some_and(|s| s.until > now)
}

fn good_number(pt: &TagPoint) -> Option<f64> {
    if pt.quality != TagQuality::Good {
        return None;
    }
    pt.value.as_f64().filter(|v| v.is_finite())
}

fn threshold(st: &State, rule: &AlarmRule) -> Option<f64> {
    if let Some(tag) = &rule.logic.threshold_tag_id {
        good_number(st.samples.get(tag)?)
    } else {
        rule.threshold
    }
}

fn bit_value(pt: &TagPoint, index: u8) -> Option<TagValue> {
    // The original device word may be signed, scaled or encoded as a 64-bit decimal string.
    let bits = match pt.raw_value.as_ref().unwrap_or(&pt.value) {
        TagValue::Int(n) => *n as u64,
        TagValue::String(s) => s
            .parse::<u64>()
            .or_else(|_| s.parse::<i64>().map(|n| n as u64))
            .ok()?,
        _ => return None,
    };
    Some(TagValue::Int((bits.checked_shr(index as u32)? & 1) as i64))
}

fn evaluate(
    st: &mut State,
    id: &str,
    now: chrono::DateTime<Utc>,
    source_sample: bool,
    tx: &broadcast::Sender<AlarmEvent>,
) {
    use AlarmCondition::*;
    let rule = &st.rules[id];
    let active = st.triggered.contains_key(id);
    let Some(sample) = st.samples.get(&rule.tag_id) else {
        return;
    };
    // Only a known good, true inhibit signal may block new events.
    let inhibited = rule
        .logic
        .inhibit_tag_id
        .as_ref()
        .and_then(|t| st.samples.get(t))
        .is_some_and(|p| p.quality == TagQuality::Good && p.value.as_bool() == Some(true));
    let timed = suppressed(rule, now) || st.groups.held(&rule.tag_id, now);
    if !active && (timed || inhibited) {
        st.pending.remove(id);
        if timed {
            st.held.insert(id.to_owned());
        } else {
            st.held.remove(id);
        }
        return;
    }
    st.held.remove(id);
    let mut pt = sample.clone();
    pt.ts = now;
    let limit = threshold(st, rule);
    let db = if active { rule.deadband } else { 0. };
    let hit = (|| -> Option<bool> {
        if rule.condition == CommBad {
            return Some(pt.quality == TagQuality::Bad);
        }
        if pt.quality != TagQuality::Good {
            return None;
        }
        if rule.condition == EqBool {
            return Some(pt.value.as_bool()? == (limit? != 0.));
        }
        if rule.condition == Bit {
            pt.value = bit_value(sample, rule.logic.bit_index?)?;
            return Some(pt.value.as_f64()? == limit?);
        }
        let th = limit?;
        if rule.condition.is_rate() {
            if th <= 0. || th <= rule.deadband {
                return None;
            }
            let rate = *st.rates.get(&rule.tag_id)?;
            pt.value = TagValue::Float(rate);
            let speed = match rule.condition {
                RateFall => -rate,
                RateChange => rate.abs(),
                _ => rate,
            };
            return Some(speed >= th - db);
        }
        let v = good_number(&pt)?;
        Some(match rule.condition {
            HighHigh | High | Gte => v >= th - db,
            LowLow | Low | Lte => v <= th + db,
            Gt => v > th - db,
            Lt => v < th + db,
            _ => return None,
        })
    })();
    match hit {
        None => {
            st.pending.remove(id);
        }
        Some(false) => st.clear(id, now, "recovered", Some(&pt.value), tx),
        Some(true) if !active => {
            // A cached slope alone cannot prove that a rate persisted through a delay.
            if rule.condition.is_rate()
                && !source_sample
                && (rule.delay_secs > 0 || rule.logic.threshold_tag_id.is_none())
            {
                return;
            }
            if rule.delay_secs > 0 {
                let (deadline, last) = st.pending.entry(id.to_owned()).or_insert_with(|| {
                    (
                        now + chrono::Duration::seconds(rule.delay_secs as i64),
                        pt.clone(),
                    )
                });
                *last = pt.clone();
                if now < *deadline {
                    return;
                }
            }
            let rule = rule.clone();
            st.trigger(&rule, &pt, now, tx);
        }
        _ => {}
    }
}

fn format_tag_value(val: &TagValue) -> String {
    match val {
        TagValue::Bool(b) => {
            if *b {
                "TRUE".into()
            } else {
                "FALSE".into()
            }
        }
        TagValue::Int(i) => i.to_string(),
        TagValue::Float(f) => f.to_string(),
        TagValue::String(s) => s.clone(),
        TagValue::Null => "NULL".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use scada_core::AlarmSeverity;

    #[test]
    fn alarm_state_machine_and_deadband_hysteresis() {
        let rule = AlarmRule {
            logic: Default::default(),
            suppression: None,
            id: "r1".into(),
            project_id: None,
            name: "High Pressure".into(),
            tag_id: "P1".into(),
            condition: AlarmCondition::Gt,
            threshold: Some(1.0),
            severity: AlarmSeverity::Critical,
            deadband: 0.1,
            delay_secs: 0,
            message: "Over pressure".into(),
            enabled: true,
        };
        let engine = AlarmEngine::new(vec![rule]);

        // Below threshold -> no alarm
        engine.evaluate_point(&TagPoint {
            details: None,
            raw_value: None,
            tag_id: "P1".into(),
            value: TagValue::Float(0.95),
            ts: Utc::now(),
            quality: TagQuality::Good,
        });
        assert!(engine.list_active_alarms().is_empty());

        // Above threshold -> ActiveUnacked
        engine.evaluate_point(&TagPoint {
            details: None,
            raw_value: None,
            tag_id: "P1".into(),
            value: TagValue::Float(1.10),
            ts: Utc::now(),
            quality: TagQuality::Good,
        });
        let active = engine.list_active_alarms();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].state, AlarmState::ActiveUnacked);

        // Within deadband (0.95 > 1.0 - 0.1 = 0.9) -> stays active
        engine.evaluate_point(&TagPoint {
            details: None,
            raw_value: None,
            tag_id: "P1".into(),
            value: TagValue::Float(0.95),
            ts: Utc::now(),
            quality: TagQuality::Good,
        });
        assert_eq!(
            engine.list_active_alarms()[0].state,
            AlarmState::ActiveUnacked
        );

        // Acknowledge while active -> ActiveAcked
        let acked = engine.acknowledge(active[0].id, "admin").unwrap();
        assert_eq!(acked.state, AlarmState::ActiveAcked);

        // Drops below hysteresis (0.85 <= 0.9) -> ClearedAcked & removed from active list
        engine.evaluate_point(&TagPoint {
            details: None,
            raw_value: None,
            tag_id: "P1".into(),
            value: TagValue::Float(0.85),
            ts: Utc::now(),
            quality: TagQuality::Good,
        });
        assert!(engine.list_active_alarms().is_empty());
    }

    #[test]
    fn old_ack_cannot_remove_retriggered_alarm() {
        let engine = AlarmEngine::new(scada_core::seed::default_alarm_rules());
        let sample = |v| {
            engine.evaluate_point(&TagPoint {
                details: None,
                raw_value: None,
                tag_id: "PIPE.PRESSURE".into(),
                value: TagValue::Float(v),
                ts: Utc::now(),
                quality: TagQuality::Good,
            })
        };
        sample(1.1);
        let old = engine.list_active_alarms()[0].id;
        sample(0.9);
        sample(1.2);
        engine.acknowledge(old, "alice").unwrap();
        let active = engine.list_active_alarms();
        assert_eq!(active.len(), 1);
        assert_ne!(active[0].id, old);
        assert_eq!(
            engine.acknowledge(old, "bob").unwrap().acked_by.as_deref(),
            Some("alice")
        );
    }

    #[tokio::test]
    async fn slow_ramp_triggers_even_inside_reporting_deadband() {
        let engine = AlarmEngine::new(scada_core::seed::default_alarm_rules());
        let db = RealTimeDb::new(None);
        db.register_tags(scada_core::seed::default_tags());
        engine.attach(&db);
        let mut updates = db.subscribe();
        for n in 1040..=1051 {
            db.update_tag(
                "PIPE.PRESSURE",
                TagValue::Float(n as f64 / 1000.),
                TagQuality::Good,
            )
            .await;
        }
        assert_eq!(engine.list_active_alarms().len(), 1);
        let mut count = 0;
        while updates.try_recv().is_ok() {
            count += 1;
        }
        assert!((2..=3).contains(&count));
        db.update_tag("PIPE.PRESSURE", TagValue::Null, TagQuality::Bad)
            .await;
        assert_eq!(
            engine.list_active_alarms()[0].state,
            AlarmState::ActiveUnacked
        );
    }

    #[test]
    fn delay_cancels_on_recovery_and_open_alarm_survives_restart() {
        let mut rules = scada_core::seed::default_alarm_rules();
        for r in &mut rules {
            r.delay_secs = 2;
        }
        let engine = AlarmEngine::new(rules.clone());
        let ts = Utc::now();
        let at = |s| ts + chrono::Duration::seconds(s);
        let sample = |s, v| {
            engine.evaluate_point(&TagPoint {
                details: None,
                raw_value: None,
                ts: at(s),
                value: TagValue::Float(v),
                tag_id: "PIPE.PRESSURE".into(),
                quality: TagQuality::Good,
            })
        };
        sample(0, 1.2);
        sample(1, 0.8);
        engine.check_delays(at(3));
        assert!(engine.list_active_alarms().is_empty());
        sample(4, 1.2);
        engine.check_delays(at(5));
        assert!(engine.list_active_alarms().is_empty());
        engine.check_delays(at(6));
        let events = engine.list_active_alarms();
        let id = events[0].id;
        let restored = AlarmEngine::new(rules);
        restored.restore(events);
        assert_eq!(
            restored.acknowledge(id, "alice").unwrap().state,
            AlarmState::ActiveAcked
        );
    }

    #[test]
    fn suppression_cancels_pending_restarts_delay_and_never_masks_existing_events() {
        let mut r = scada_core::seed::default_alarm_rules().remove(1);
        r.delay_secs = 2;
        let engine = AlarmEngine::new(vec![r.clone()]);
        let now = Utc::now();
        let at = |s| now + chrono::Duration::seconds(s);
        let sample = |s, v| {
            engine.evaluate_point(&TagPoint {
                details: None,
                raw_value: None,
                ts: at(s),
                value: TagValue::Float(v),
                quality: TagQuality::Good,
                tag_id: "PIPE.PRESSURE".into(),
            })
        };
        sample(0, 1.2);
        let suppression = |s, e| {
            Some(scada_core::AlarmSuppression {
                operator: "admin".into(),
                reason: "test".into(),
                started_at: at(s),
                until: at(e),
            })
        };
        r.suppression = suppression(1, 10);
        engine.upsert_rule(r.clone());
        sample(1, 1.2);
        engine.check_delays(at(9));
        assert!(engine.list_active_alarms().is_empty());
        engine.check_delays(at(10));
        engine.check_delays(at(11));
        assert!(engine.list_active_alarms().is_empty());
        engine.check_delays(at(12));
        let first = engine.list_active_alarms()[0].clone();
        assert_eq!(first.triggered_at, at(12));
        r.suppression = suppression(13, 25);
        engine.upsert_rule(r);
        sample(13, 1.11);
        assert_eq!(engine.list_active_alarms()[0].id, first.id);
        sample(14, 0.9);
        sample(15, 1.3);
        sample(16, 0.8);
        engine.check_delays(at(30));
        assert_eq!(engine.list_active_alarms().len(), 1);
        assert_eq!(
            engine.list_active_alarms()[0].state,
            AlarmState::ClearedUnacked
        );
        assert_eq!(
            engine.list_active_alarms()[0].detail.clear_value.as_deref(),
            Some("0.9")
        );
    }

    #[test]
    fn severity_order_and_interrupted_rule_changes_survive_restart() {
        let mut high = scada_core::seed::default_alarm_rules().remove(0);
        high.delay_secs = 0;
        high.severity = AlarmSeverity::Critical;
        high.condition = AlarmCondition::Gt;
        high.threshold = Some(10.);
        let mut low = high.clone();
        low.id = "notice".into();
        low.severity = AlarmSeverity::Info;
        let engine = AlarmEngine::new(vec![low.clone(), high.clone()]);
        engine.evaluate_point(&TagPoint {
            details: None,
            raw_value: None,
            ts: Utc::now(),
            tag_id: high.tag_id.clone(),
            quality: TagQuality::Good,
            value: TagValue::Float(12.),
        });
        let events = engine.list_active_alarms();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].severity, AlarmSeverity::Critical);
        engine.acknowledge(events[0].id, "a").unwrap();
        assert_eq!(engine.list_active_alarms()[0].id, events[1].id);
        high.threshold = Some(20.);
        let restored = AlarmEngine::new(vec![high]);
        restored.restore(engine.list_active_alarms());
        let remaining = restored.list_active_alarms();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].detail.clear_reason.as_deref(), Some("deleted"));
        let writes = restored.pending_writes();
        assert_eq!(writes.len(), 2);
        let changed = writes.iter().find(|e| e.id == events[0].id).unwrap();
        assert_eq!(changed.state, AlarmState::ClearedAcked);
        assert_eq!(changed.detail.clear_reason.as_deref(), Some("rule_changed"));
        assert_eq!(changed.detail.rule.as_ref().unwrap().threshold, Some(10.));
    }

    #[test]
    fn invalid_quality_cancels_delay_and_old_write_cannot_discard_ack() {
        let mut r = scada_core::seed::default_alarm_rules().remove(2);
        r.delay_secs = 1;
        let engine = AlarmEngine::new(vec![r.clone()]);
        let now = Utc::now();
        let sample = |s, v, q| {
            engine.evaluate_point(&TagPoint {
                details: None,
                raw_value: None,
                ts: now + chrono::Duration::seconds(s),
                value: TagValue::Float(v),
                quality: q,
                tag_id: r.tag_id.clone(),
            })
        };
        sample(0, 24., TagQuality::Good);
        sample(1, 24., TagQuality::Uncertain);
        engine.check_delays(now + chrono::Duration::seconds(2));
        assert!(engine.list_active_alarms().is_empty());
        sample(3, 23., TagQuality::Good);
        sample(4, 23., TagQuality::Good);
        let old = engine.pending_writes().pop().unwrap();
        sample(5, 26.9, TagQuality::Good);
        assert_eq!(
            engine.list_active_alarms()[0].state,
            AlarmState::ActiveUnacked
        );
        engine
            .acknowledge_with_note(old.id, "a", Some("checked".into()))
            .unwrap();
        engine.written(&old);
        assert_eq!(engine.pending_writes()[0].state, AlarmState::ActiveAcked);
        sample(6, 27., TagQuality::Good);
        let last = engine.pending_writes().pop().unwrap();
        assert_eq!(last.state, AlarmState::ClearedAcked);
        assert_eq!(last.detail.ack_note.as_deref(), Some("checked"));
        engine.written(&last);
        assert!(engine.pending_writes().is_empty());
    }
}

#[cfg(test)]
mod advanced_tests {
    use super::*;
    use AlarmCondition::*;
    use chrono::{DateTime, Duration};

    fn rule(c: AlarmCondition) -> AlarmRule {
        let mut r = scada_core::seed::default_alarm_rules().remove(1);
        r.condition = c;
        r.tag_id = "source".into();
        r.threshold = Some(10.);
        r.deadband = 2.;
        r.delay_secs = 0;
        r
    }
    fn point(id: &str, n: i64, ts: DateTime<Utc>) -> TagPoint {
        TagPoint {
            tag_id: id.into(),
            ts,
            quality: TagQuality::Good,
            value: TagValue::Int(n),
            details: None,
            raw_value: None,
        }
    }
    fn active(e: &AlarmEngine) -> usize {
        e.list_active_alarms()
            .iter()
            .filter(|event| event.cleared_at.is_none())
            .count()
    }
    #[tokio::test]
    async fn one_batch_never_compares_against_the_previous_limit_or_inhibit() {
        let mut r = rule(High);
        r.threshold = None;
        r.logic.threshold_tag_id = Some("limit".into());
        r.logic.inhibit_tag_id = Some("inhibit".into());
        let e = AlarmEngine::new(vec![r]);
        let db = RealTimeDb::new(None);
        e.attach(&db);
        db.register_tags(["source", "limit", "inhibit"].map(|id| {
            let mut def = scada_core::seed::default_tags().remove(0);
            def.id = id.into();
            def.scope = "external".into();
            def.data_type = if id == "inhibit" {
                scada_core::TagDataType::Bool
            } else {
                scada_core::TagDataType::Int
            };
            def
        }));
        for (source, limit, gate) in [
            (5, 10, false),
            (15, 20, false),
            (25, 20, true),
            (15, 20, false),
        ] {
            db.update_batch([
                ("source", TagValue::Int(source), TagQuality::Good),
                ("limit", TagValue::Int(limit), TagQuality::Good),
                ("inhibit", TagValue::Bool(gate), TagQuality::Good),
            ])
            .await;
        }
        assert!(e.list_recent_alarms(10).is_empty());
        db.update_tag("limit", TagValue::Int(12), TagQuality::Good)
            .await;
        assert_eq!(active(&e), 1);
    }

    #[test]
    fn independent_limits_are_inclusive_with_hysteresis() {
        for (c, d) in [(HighHigh, 1), (High, 1), (Low, -1), (LowLow, -1)] {
            let engine = AlarmEngine::new(vec![rule(c)]);
            for (n, count) in [(10 - d, 0), (10, 1), (10 - 2 * d, 1), (10 - 3 * d, 0)] {
                engine.evaluate_point(&point("source", n, Utc::now()));
                assert_eq!(active(&engine), count);
            }
        }
    }
    #[test]
    fn bit_predicate_uses_raw_word_and_preserves_64_bits() {
        for (idx, value, target) in [
            (15, TagValue::Int(-32768), 1.),
            (63, TagValue::String("9223372036854775808".into()), 1.),
            (1, TagValue::Int(5), 0.),
        ] {
            let mut r = rule(Bit);
            r.logic.bit_index = Some(idx);
            r.threshold = Some(target);
            let e = AlarmEngine::new(vec![r]);
            let mut pt = point("source", 0, Utc::now());
            pt.raw_value = Some(value);
            e.evaluate_point(&pt);
            assert_eq!(active(&e), 1);
            assert_eq!(e.list_active_alarms()[0].trigger_value, target.to_string());
        }
    }
    #[test]
    fn inhibit_and_threshold_recheck_without_source_updates() {
        let mut r = rule(High);
        r.logic.inhibit_tag_id = Some("inhibit".into());
        r.logic.threshold_tag_id = Some("limit".into());
        r.threshold = None;
        r.delay_secs = 1;
        let e = AlarmEngine::new(vec![r]);
        let now = Utc::now();
        let at = |n| now + Duration::seconds(n);
        let inhibit = |n, v| {
            e.evaluate_point(&TagPoint {
                value: TagValue::Bool(v),
                ..point("inhibit", 0, at(n))
            })
        };
        e.evaluate_point(&point("source", 10, at(0)));
        e.evaluate_point(&point("limit", 9, at(1)));
        inhibit(1, true);
        e.check_delays(at(3));
        assert_eq!(active(&e), 0);
        inhibit(4, false);
        e.check_delays(at(4));
        assert_eq!(active(&e), 0);
        e.check_delays(at(5));
        assert_eq!(active(&e), 1);
        inhibit(6, true);
        e.evaluate_point(&TagPoint {
            quality: TagQuality::Bad,
            ..point("limit", 30, at(7))
        });
        assert_eq!(active(&e), 1);
        e.evaluate_point(&point("limit", 13, at(8)));
        assert_eq!(active(&e), 0);
        assert_eq!(
            e.list_active_alarms()[0].detail.effective_threshold,
            Some(9.)
        );
        e.evaluate_point(&point("limit", 8, at(9)));
        e.evaluate_point(&TagPoint {
            quality: TagQuality::Bad,
            ..point("inhibit", 1, at(10))
        });
        e.check_delays(at(11));
        assert_eq!(active(&e), 1);
    }
    #[test]
    fn rates_use_elapsed_time_fresh_confirmation_and_good_samples() {
        for (c, d) in [(RateRise, 1_i64), (RateFall, -1), (RateChange, -1)] {
            let mut r = rule(c);
            r.delay_secs = 1;
            let e = AlarmEngine::new(vec![r]);
            let now = Utc::now();
            let pt = |s, n: i64| point("source", n * d, now + Duration::seconds(s));
            e.evaluate_point(&pt(0, 0));
            e.evaluate_point(&pt(2, 15));
            e.evaluate_point(&pt(3, 25));
            assert_eq!(active(&e), 0);
            e.check_delays(now + Duration::seconds(4));
            assert_eq!(active(&e), 0);
            e.evaluate_point(&pt(5, 51));
            assert_eq!(active(&e), 1);
            assert_eq!(
                e.list_active_alarms()[0].trigger_value,
                (13 * d).to_string()
            );
            e.evaluate_point(&TagPoint {
                quality: TagQuality::Uncertain,
                ..pt(6, 50)
            });
            e.evaluate_point(&pt(7, 50));
            assert_eq!(active(&e), 1);
            e.evaluate_point(&pt(8, 50));
            assert_eq!(active(&e), 0);
        }
    }
}
