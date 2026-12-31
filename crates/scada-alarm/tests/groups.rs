use chrono::{DateTime, Duration, Utc};
use scada_alarm::{AlarmEngine, GroupPlan};
use scada_core::{
    AlarmCondition, AlarmGroupPolicy, AlarmRule, AlarmSeverity, TagPoint, TagQuality, TagValue,
};

fn rule() -> AlarmRule {
    let mut r = scada_core::seed::default_alarm_rules().remove(1);
    r.tag_id = "PV".into();
    r.condition = AlarmCondition::High;
    r.threshold = Some(10.);
    r.deadband = 0.;
    r.delay_secs = 0;
    r
}
fn point(ts: DateTime<Utc>, n: i64) -> TagPoint {
    TagPoint {
        tag_id: "PV".into(),
        value: TagValue::Int(n),
        quality: TagQuality::Good,
        ts,
        details: None,
        raw_value: None,
    }
}

#[test]
fn whole_group_expiry_restarts_delay_and_preserves_active_recovery() {
    let mut r = rule();
    r.delay_secs = 2;
    let e = AlarmEngine::new(vec![r]);
    let now = Utc::now();
    let at = |t| now + Duration::seconds(t);
    let hold = |t| {
        e.set_groups(
            [(
                "group".into(),
                GroupPlan {
                    tags: ["PV".into()].into(),
                    until: Some(at(t)),
                    ..Default::default()
                },
            )]
            .into(),
        )
    };
    e.evaluate_point(&point(at(0), 12));
    hold(10);
    e.check_delays(at(9));
    assert!(e.list_active_alarms().is_empty());
    e.check_delays(at(10));
    e.check_delays(at(11));
    assert!(e.list_active_alarms().is_empty());
    e.check_delays(at(12));
    let id = e.list_active_alarms()[0].id;
    hold(20);
    e.evaluate_point(&point(at(13), 8));
    assert!(e.list_active_alarms()[0].cleared_at.is_some());
    e.acknowledge(id, "test").unwrap();
    e.evaluate_point(&point(at(14), 11));
    e.check_delays(at(19));
    assert!(e.list_active_alarms().is_empty());
}

#[test]
fn storm_window_excludes_the_left_endpoint_and_severity_only_filters_notifications() {
    let mut r = rule();
    r.severity = AlarmSeverity::Info;
    let e = AlarmEngine::new(vec![r]);
    e.set_groups(
        [(
            "g".into(),
            GroupPlan {
                tags: ["PV".into()].into(),
                policy: AlarmGroupPolicy {
                    storm_count: 2,
                    window_secs: 10,
                    popup: true,
                    sound: true,
                    min_severity: AlarmSeverity::Warning,
                    ..Default::default()
                },
                until: None,
            },
        )]
        .into(),
    );
    let now = Utc::now();
    let at = |t| now + Duration::seconds(t);
    for t in [0, 10, 11, 12, 23, 24] {
        e.evaluate_point(&point(at(t), 12));
        e.evaluate_point(&point(at(t) + Duration::milliseconds(10), 0));
    }
    let list = e.list_recent_alarms(20);
    assert_eq!(list.len(), 6);
    let starts = list
        .iter()
        .filter_map(|ev| {
            let n = ev.detail.group_notice.as_ref()?;
            assert!(!n.popup && !n.sound && n.groups.is_empty());
            (!n.storm_starts.is_empty()).then_some(ev.triggered_at)
        })
        .collect::<Vec<_>>();
    assert_eq!(starts, vec![at(24), at(11)]);
}
