use super::*;
use tokio::{sync::broadcast::error::RecvError, time::Instant as Clock};

impl ProjectRuntime {
    pub(crate) async fn stop_automation(self: &Arc<Self>, state: &mut RunState) {
        if let Some(t) = state.scheduler.take() {
            t.abort();
            let _ = t.await;
        }
        if !state.deleted {
            for s in state
                .scripts
                .iter()
                .filter(|s| s.active() && s.trigger == Trigger::Stop)
            {
                self.execute_script(state, s, json!({"type":"stop"}), None, false)
                    .await;
            }
        }
    }

    // Called under the lifecycle write lock. A scheduler holds the read lock through
    // evaluation and commit, so replacing it cannot interrupt a pending device write.
    pub(crate) async fn schedule(self: &Arc<Self>, state: &mut RunState, start: bool) {
        if let Some(t) = state.scheduler.take() {
            t.abort();
            let _ = t.await;
        }
        let scripts = state.scripts.clone();
        self.automation
            .monitor
            .lock()
            .unwrap()
            .stats
            .retain(|id, _| scripts.iter().any(|s| &s.id == id));
        if !state.running || !scripts.iter().any(Script::active) {
            return;
        }
        let watch_tags = scripts
            .iter()
            .any(|s| s.active() && s.trigger == Trigger::Change);
        let watch_alarms = scripts
            .iter()
            .any(|s| s.active() && s.trigger == Trigger::Alarm);
        let watch_recipes = scripts
            .iter()
            .any(|s| s.active() && s.trigger == Trigger::Recipe);
        let mut recipes = watch_recipes.then(|| self.recipes.events.subscribe());
        let mut changes = watch_tags.then(|| self.db.subscribe_changes());
        let mut alarms = watch_alarms.then(|| self.alarms.subscribe());
        if start {
            for s in scripts
                .iter()
                .filter(|s| s.active() && s.trigger == Trigger::Start)
            {
                self.execute_script(state, s, json!({"type":"start"}), None, false)
                    .await;
            }
        }
        let mut timers: Vec<_> = scripts
            .iter()
            .filter(|s| s.active() && s.trigger == Trigger::Interval)
            .map(|s| {
                let d = Duration::from_millis(s.interval_ms);
                (s.id.clone(), Clock::now() + d, d)
            })
            .collect();
        if timers.is_empty() && !watch_tags && !watch_alarms && !watch_recipes {
            return;
        }
        let weak = Arc::downgrade(self);
        state.scheduler = Some(tokio::spawn(async move {
            let mut recent = HashMap::<String, VecDeque<Clock>>::new();
            loop {
                let deadline = timers.iter().map(|(_, next, _)| *next).min();
                let event = tokio::select! {
                    _=tokio::time::sleep_until(deadline.unwrap_or_else(Clock::now)), if deadline.is_some()=>Ok(json!({"type":"interval"})),
                    change=async {changes.as_mut().unwrap().recv().await}, if watch_tags=>change.map(|(old,point)|json!({"type":"change","tagId":point.tag_id,"previous":old,"point":point})),
                    job=async {recipes.as_mut().unwrap().recv().await},if watch_recipes=>job,
                    alarm=async {alarms.as_mut().unwrap().recv().await}, if watch_alarms=>alarm.map(|a|json!({"type":"alarm","tagId":a.tag_id,"alarm":a})),
                };
                let Some(rt) = weak.upgrade() else { break };
                let event = match event {
                    Ok(v) => v,
                    Err(RecvError::Lagged(n)) => {
                        rt.automation.monitor.lock().unwrap().lagged += n;
                        continue;
                    }
                    Err(RecvError::Closed) => break,
                };
                for s in scripts.iter().filter(|s| s.active()) {
                    let now = Clock::now();
                    match s.trigger {
                        Trigger::Interval if event["type"] == "interval" => {
                            let (_, next, period) =
                                timers.iter_mut().find(|(id, _, _)| id == &s.id).unwrap();
                            if now < *next {
                                continue;
                            }
                            let missed = (now - *next).as_millis() / period.as_millis();
                            *next +=
                                Duration::from_millis(((missed + 1) * period.as_millis()) as u64);
                            if missed > 0 {
                                rt.automation
                                    .monitor
                                    .lock()
                                    .unwrap()
                                    .stats
                                    .entry(s.id.clone())
                                    .or_default()
                                    .skipped += missed as u64;
                            }
                        }
                        Trigger::Recipe
                            if event["type"] == "recipe"
                                && (s.recipe_id.is_empty() || event["recipeId"] == s.recipe_id) => {
                        }
                        Trigger::Change
                            if event["type"] == "change" && event["tagId"] == s.tag_id => {}
                        Trigger::Alarm
                            if event["type"] == "alarm"
                                && (s.rule_id.is_empty()
                                    || event["alarm"]["ruleId"] == s.rule_id)
                                && (s.alarm_state.is_empty()
                                    || event["alarm"]["state"] == s.alarm_state)
                                && s.can_read(event["tagId"].as_str().unwrap_or_default()) => {}
                        _ => continue,
                    }
                    // Limit feedback, including loops involving computed tags and alarm actions.
                    if s.trigger != Trigger::Interval {
                        let times = recent.entry(s.id.clone()).or_default();
                        while times
                            .front()
                            .is_some_and(|t| now - *t >= Duration::from_secs(1))
                        {
                            times.pop_front();
                        }
                        if times.len() >= 20 {
                            rt.automation
                                .monitor
                                .lock()
                                .unwrap()
                                .stats
                                .entry(s.id.clone())
                                .or_default()
                                .skipped += 1;
                            continue;
                        }
                        times.push_back(now);
                    }
                    // Let lifecycle requests proceed between tasks, even for a large batch.
                    let guard = rt.state.read().await;
                    if !guard.running || !Arc::ptr_eq(&scripts, &guard.scripts) {
                        return;
                    }
                    rt.execute_script(&guard, s, event.clone(), None, false)
                        .await;
                    if s.trigger == Trigger::Interval {
                        let (_, next, period) =
                            timers.iter_mut().find(|(id, _, _)| id == &s.id).unwrap();
                        let done = Clock::now();
                        if done >= *next {
                            let missed = (done - *next).as_millis() / period.as_millis() + 1;
                            *next += Duration::from_millis((missed * period.as_millis()) as u64);
                            rt.automation
                                .monitor
                                .lock()
                                .unwrap()
                                .stats
                                .entry(s.id.clone())
                                .or_default()
                                .skipped += missed as u64;
                        }
                    }
                }
            }
        }));
    }
}
