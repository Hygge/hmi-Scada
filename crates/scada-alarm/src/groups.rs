use super::{AlarmEngine, evaluate};
use chrono::{DateTime, Duration, Utc};
use scada_core::{AlarmGroupPolicy, AlarmSeverity, GroupNotice};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Default)]
pub struct GroupPlan {
    pub tags: HashSet<String>,
    pub policy: AlarmGroupPolicy,
    pub until: Option<DateTime<Utc>>,
}

#[derive(Default)]
struct Window {
    plan: GroupPlan,
    times: VecDeque<DateTime<Utc>>,
    last_notice: Option<DateTime<Utc>>,
}

impl Window {
    fn storm_until(&self) -> Option<DateTime<Utc>> {
        let p = &self.plan.policy;
        if !p.storm_enabled || self.times.len() < p.storm_count {
            return None;
        }
        Some(*self.times.front()? + Duration::seconds(p.window_secs))
    }

    // Only the newest N event times determine if at least N triggers are in (now-window, now].
    fn push(&mut self, ts: DateTime<Utc>) {
        let p = &self.plan.policy;
        if p.storm_enabled {
            let at = self.times.partition_point(|t| *t <= ts);
            self.times.insert(at, ts);
            if self.times.len() > p.storm_count {
                self.times.pop_front();
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Monitor {
    windows: HashMap<String, Window>,
    index: HashMap<String, Vec<String>>,
    holds: HashMap<String, DateTime<Utc>>,
}

impl Monitor {
    pub fn held(&self, tag: &str, now: DateTime<Utc>) -> bool {
        self.holds.get(tag).is_some_and(|end| *end > now)
    }
    pub fn record(
        &mut self,
        tag: &str,
        level: AlarmSeverity,
        ts: DateTime<Utc>,
    ) -> Option<GroupNotice> {
        let mut notice = GroupNotice::default();
        for id in self.index.get(tag)? {
            let w = self.windows.get_mut(id).unwrap();
            let already = w.storm_until().is_some_and(|until| until > ts);
            w.push(ts);
            let until = w.storm_until().filter(|end| *end > ts);
            let started = until.is_some() && !already;
            if let Some(end) = until {
                notice.storm_until.insert(id.clone(), end);
                if started {
                    notice.storm_starts.push(id.clone());
                }
            }
            let p = &w.plan.policy;
            let eligible = level as u8 >= p.min_severity as u8;
            let cooled = w
                .last_notice
                .is_none_or(|last| ts >= last + Duration::seconds(p.cooldown_secs));
            if eligible && (started || cooled) && (p.popup || p.sound) {
                notice.groups.push(id.clone());
                notice.popup |= p.popup;
                notice.sound |= p.sound;
                w.last_notice = Some(ts);
            }
        }
        (!notice.groups.is_empty() || !notice.storm_until.is_empty()).then_some(notice)
    }
}

impl AlarmEngine {
    pub fn set_groups(&self, plans: BTreeMap<String, GroupPlan>) {
        let now = Utc::now();
        let mut state = self.state.lock().unwrap();
        let mut next = Monitor::default();
        for (id, plan) in plans {
            for tag in &plan.tags {
                next.index.entry(tag.clone()).or_default().push(id.clone());
                if let Some(until) = plan.until.filter(|v| *v > now) {
                    let end = next.holds.entry(tag.clone()).or_insert(until);
                    *end = (*end).max(until);
                }
            }
            let mut window = state.groups.windows.remove(&id).unwrap_or_default();
            let old = &window.plan;
            if old.tags != plan.tags
                || old.policy.storm_enabled != plan.policy.storm_enabled
                || old.policy.storm_count != plan.policy.storm_count
                || old.policy.window_secs != plan.policy.window_secs
            {
                window.times.clear();
            }
            if old.policy != plan.policy || old.tags != plan.tags {
                window.last_notice = None;
            }
            window.plan = plan;
            next.windows.insert(id, window);
        }
        let changed: Vec<_> = state
            .rules
            .values()
            .filter(|rule| {
                rule.enabled
                    && (state.groups.held(&rule.tag_id, now) != next.held(&rule.tag_id, now)
                        || state.held.contains(&rule.id) && !next.held(&rule.tag_id, now))
            })
            .map(|r| r.id.clone())
            .collect();
        state.groups = next;
        for id in changed {
            evaluate(&mut state, &id, now, false, &self.updates_tx);
        }
    }
    pub fn storms(&self) -> BTreeMap<String, DateTime<Utc>> {
        let state = self.state.lock().unwrap();
        let now = Utc::now();
        state
            .groups
            .windows
            .iter()
            .filter_map(|(id, w)| {
                w.storm_until()
                    .filter(|end| *end > now)
                    .map(|end| (id.clone(), end))
            })
            .collect()
    }
    // Replay trigger times at server startup, without publishing notifications or events.
    pub fn seed_group_time(&self, tag: &str, ts: DateTime<Utc>, notified: &[String]) {
        let mut state = self.state.lock().unwrap();
        let groups = &mut state.groups;
        if let Some(ids) = groups.index.get(tag) {
            for id in ids {
                let w = groups.windows.get_mut(id).unwrap();
                w.push(ts);
                if notified.contains(id) {
                    w.last_notice = Some(ts.max(w.last_notice.unwrap_or(ts)));
                }
            }
        }
    }
}
