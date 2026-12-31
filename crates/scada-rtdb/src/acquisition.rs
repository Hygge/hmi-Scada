use super::*;
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Control {
    alarm_inputs: RwLock<HashSet<String>>,
    viewers: DashMap<String, usize>,
    required: RwLock<HashSet<String>>,
    pub(super) manual: DashMap<String, Instant>,
    expiry: RwLock<Vec<(String, Duration)>>,
    writers: DashMap<String, ()>,
}

// A subscription belongs to a socket. Dropping it (also on cancellation)
// releases just this client's demand without affecting other viewers.
#[derive(Default)]
pub struct Interest {
    control: Arc<Control>,
    tags: HashSet<String>,
}
impl Interest {
    pub fn add(&mut self, id: &str) {
        if self.tags.insert(id.to_owned()) {
            *self.control.viewers.entry(id.to_owned()).or_default() += 1;
        }
    }
    pub fn remove(&mut self, id: &str) {
        if self.tags.remove(id) {
            self.control.viewers.remove_if_mut(id, |_, count| {
                *count -= 1;
                *count == 0
            });
        }
    }
}
impl Drop for Interest {
    fn drop(&mut self) {
        for id in std::mem::take(&mut self.tags) {
            self.control.viewers.remove_if_mut(&id, |_, count| {
                *count -= 1;
                *count == 0
            });
        }
    }
}

pub struct WriteGuard(Arc<Control>, String);
impl Drop for WriteGuard {
    fn drop(&mut self) {
        self.0.writers.remove(&self.1);
    }
}

impl RealTimeDb {
    pub fn interest(&self) -> Interest {
        Interest {
            control: self.control.clone(),
            tags: Default::default(),
        }
    }
    pub fn reserve_write(&self, id: &str) -> Result<WriteGuard, ScadaError> {
        if self.control.writers.insert(id.to_string(), ()).is_some() {
            return Err(ScadaError::Driver(format!("{id} 正在写入或等待反馈")));
        }
        Ok(WriteGuard(self.control.clone(), id.to_string()))
    }
    pub fn set_alarm_inputs(&self, ids: HashSet<String>) {
        *self.control.alarm_inputs.write().unwrap() = ids;
    }
    pub fn set_required(&self, ids: HashSet<String>) {
        *self.control.required.write().unwrap() = ids;
    }
    pub fn gate(&self, id: &str) -> bool {
        self.get_point(id)
            .is_some_and(|p| p.quality == TagQuality::Good && p.value == TagValue::Bool(true))
    }
    pub fn request_once(&self, id: &str, until: Instant) {
        self.control.manual.insert(id.to_string(), until);
    }
    pub fn cancel_once(&self, id: &str, until: Instant) {
        self.control.manual.remove_if(id, |_, v| *v == until);
    }
    pub fn manual(&self, id: &str) -> bool {
        self.definitions
            .get(id)
            .is_some_and(|t| t.acquisition_mode == "manual")
    }
    pub fn selective(&self, id: &str) -> bool {
        self.definitions.get(id).is_some_and(|t| {
            matches!(
                t.acquisition_mode.as_str(),
                "manual" | "conditional" | "on_demand"
            )
        })
    }
    pub fn should_poll(&self, id: &str) -> bool {
        let Some(t) = self.definitions.get(id) else {
            return true;
        };
        match t.acquisition_mode.as_str() {
            "manual" => self
                .control
                .manual
                .remove(id)
                .is_some_and(|(_, until)| Instant::now() < until),
            "conditional" => t
                .acquisition
                .as_ref()
                .is_some_and(|a| self.gate(&a.condition_tag_id)),
            "on_demand" => {
                t.archive
                    || self.control.alarm_inputs.read().unwrap().contains(id)
                    || self.control.viewers.contains_key(id)
                    || self.control.required.read().unwrap().contains(id)
            }
            _ => true,
        }
    }
    pub fn received_since(&self, id: &str, since: Instant) -> Option<TagPoint> {
        let state = self.values.get(id)?;
        if state.received.is_some_and(|v| v >= since) {
            state.latest.clone()
        } else {
            None
        }
    }
    pub async fn update_source(
        &self,
        id: &str,
        value: TagValue,
        quality: TagQuality,
        source: Option<chrono::DateTime<Utc>>,
        reason: &str,
    ) {
        self.process([(id, value, quality)], source, reason, false)
            .await
    }

    // Expire in the same critical section as real samples. Never overwrite a newer reading.
    pub async fn expire(&self) {
        let mut points = Vec::new();
        {
            let plan = self.plan.lock().unwrap();
            let expiry = self.control.expiry.read().unwrap();
            let mut dirty = std::collections::BTreeSet::new();
            let mut observed = vec![];
            for (id, ttl) in expiry.iter() {
                let due = self.values.get(id).is_some_and(|s| {
                    s.alive.is_some_and(|t| t.elapsed() >= *ttl)
                        && s.latest
                            .as_ref()
                            .is_none_or(|p| p.quality != TagQuality::Bad)
                });
                if !due {
                    continue;
                }
                points.extend(self.prepare_sample(
                    id,
                    TagValue::Null,
                    TagQuality::Bad,
                    &mut observed,
                    None,
                    "stale",
                    true,
                ));
                plan.mark(id, &mut dirty);
            }
            if observed.is_empty() && points.is_empty() && dirty.is_empty() {
                return;
            }
            plan.run(self, dirty, false, &mut points, &mut observed);
            self.filtered(&observed, &mut points);
            if let Some(observer) = self.observer.get() {
                observer(&observed);
            }
        }
        self.submit(points).await;
    }

    pub(super) fn start_expiry(&self, tags: &BTreeMap<String, TagDefinition>, running: bool) {
        let mut expiry = self.control.expiry.write().unwrap();
        expiry.clear();
        if !running {
            return;
        }
        for t in tags.values() {
            let ms = t.acquisition.as_ref().map_or(0, |a| a.validity_ms);
            if ms > 0 {
                self.values
                    .entry(t.id.clone())
                    .or_default()
                    .alive
                    .get_or_insert_with(Instant::now);
                expiry.push((t.id.clone(), Duration::from_millis(ms)));
            }
        }
    }
}

impl SampleState {
    pub(super) fn point(
        &mut self,
        def: &TagDefinition,
        raw: TagValue,
        q: TagQuality,
        source: Option<chrono::DateTime<Utc>>,
        reason: &str,
        synthetic: bool,
    ) -> TagPoint {
        let (mut value, quality, mut raw_value, why_processing) = if def.processing.is_empty() {
            let (v, q, r) = def.engineering_sample(raw, q);
            (v, q, r, "")
        } else {
            let (v, quality, msg) = self.processor.get_or_insert_with(Default::default).sample(
                def,
                raw.clone(),
                q,
                Instant::now(),
                None,
            );
            (v, quality, Some(raw), msg)
        };
        let now = Utc::now();
        let mut info = self
            .latest
            .as_ref()
            .and_then(|p| p.details.as_deref())
            .cloned()
            .unwrap_or_default();
        let why = if !why_processing.is_empty() {
            why_processing
        } else if q != quality {
            if quality == TagQuality::Bad {
                "conversion_error"
            } else {
                "out_of_range"
            }
        } else if !reason.is_empty() && quality != TagQuality::Good {
            reason
        } else if def.scope == "calculated" && quality != TagQuality::Good {
            "calculation"
        } else {
            match quality {
                TagQuality::Good => "good",
                TagQuality::Bad => "communication",
                TagQuality::Uncertain => "uncertain",
            }
        };
        info.reason = why.chars().take(240).collect();
        if !synthetic {
            if q != TagQuality::Bad {
                self.received = Some(Instant::now());
                self.alive = self.received;
                info.received_at = Some(now);
                info.source_ts = source;
            }
            if quality == TagQuality::Good {
                info.last_good_at = Some(now);
                if def.acquisition.as_ref().is_some_and(|a| a.keep_last) {
                    self.last_good = Some((value.clone(), raw_value.clone()));
                }
            }
        }
        if quality == TagQuality::Bad {
            info.failures = info.failures.saturating_add(1);
            if let Some((v, raw)) = &self.last_good {
                value = v.clone();
                if def.processing.is_empty() {
                    raw_value = raw.clone();
                }
            }
        } else {
            info.failures = 0;
            if self.latest.as_ref().is_none_or(|p| p.value != value) {
                info.changed_at = Some(now);
            }
        }
        TagPoint {
            tag_id: def.id.clone(),
            value,
            quality,
            raw_value,
            ts: now,
            details: Some(Box::new(info)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use scada_core::{Acquisition, seed::default_tags};
    #[tokio::test]
    async fn expiry_preserves_measurement_clocks_and_recovers_on_equal_sample() {
        let db = RealTimeDb::new(None);
        let mut tag = default_tags()
            .into_iter()
            .find(|t| t.id == "PUMP01.FREQ")
            .unwrap();
        let id = tag.id.clone();
        tag.acquisition = Some(Acquisition {
            validity_ms: 500,
            keep_last: true,
            ..Default::default()
        });
        let tags = BTreeMap::from([(id.clone(), tag)]);
        db.configure(&tags, vec![], Default::default(), vec![], true)
            .await;
        let mut rx = db.subscribe();
        let source = Utc::now() - chrono::Duration::seconds(5);
        let value = TagValue::Float(18.5);
        db.update_source(&id, value.clone(), TagQuality::Good, Some(source), "")
            .await;
        let first = rx.try_recv().unwrap();
        db.expire().await;
        assert!(rx.try_recv().is_err());
        db.values.get_mut(&id).unwrap().alive = Some(Instant::now() - Duration::from_secs(1));
        db.expire().await;
        let stale = rx.try_recv().unwrap();
        assert_eq!(stale.quality, TagQuality::Bad);
        assert_eq!(stale.value, value);
        let d = stale.details.unwrap();
        assert_eq!(d.reason, "stale");
        assert_eq!(d.source_ts, Some(source));
        assert_eq!(d.received_at, Some(first.ts));
        assert_eq!(d.changed_at, Some(first.ts));
        db.expire().await;
        assert!(rx.try_recv().is_err());
        db.update_tag(&id, value, TagQuality::Good).await;
        let fresh = rx.try_recv().unwrap();
        assert_eq!(fresh.quality, TagQuality::Good);
        assert_eq!(fresh.details.unwrap().failures, 0);
    }
    #[tokio::test]
    async fn demand_and_one_shot_are_scoped_and_do_not_replay() {
        let db = RealTimeDb::new(None);
        let mut tag = default_tags().remove(0);
        tag.archive = false;
        let id = tag.id.clone();
        tag.acquisition_mode = "on_demand".into();
        db.register_tags([tag.clone()]);
        assert!(!db.should_poll(&id));
        let mut a = db.interest();
        let mut b = db.interest();
        a.add(&id);
        a.add(&id);
        b.add(&id);
        drop(a);
        assert!(db.should_poll(&id));
        b.remove(&id);
        assert!(!db.should_poll(&id));
        db.set_alarm_inputs(HashSet::from([id.clone()]));
        assert!(db.should_poll(&id));
        tag.acquisition_mode = "manual".into();
        db.register_tags([tag.clone()]);
        assert!(!db.should_poll(&id));
        db.request_once(&id, Instant::now() + Duration::from_secs(1));
        assert!(db.should_poll(&id));
        assert!(!db.should_poll(&id));
        db.request_once(&id, Instant::now() - Duration::from_secs(1));
        assert!(!db.should_poll(&id));
        tag.acquisition_mode = "periodic".into();
        db.register_tags([tag]);
        let mut rx = db.subscribe();
        for _ in 0..2 {
            db.update_tag(&id, TagValue::Bool(true), TagQuality::Good)
                .await;
            assert!(rx.try_recv().is_ok());
        }
    }
}
