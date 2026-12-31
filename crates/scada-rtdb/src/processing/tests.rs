use super::*;
use Step::*;
fn tag(processing: Vec<Step>) -> TagDefinition {
    let mut t = scada_core::seed::default_tags()
        .into_iter()
        .find(|t| t.id == "PUMP01.FREQ")
        .unwrap();
    t.numeric = None;
    t.processing = processing;
    t.writable = false;
    t.data_type = TagDataType::Float64;
    t.min_value = None;
    t.max_value = None;
    t
}
fn run(steps: Vec<Step>, values: &[f64]) -> Vec<(Option<f64>, TagQuality)> {
    let t = tag(steps);
    t.validate_numeric(false).unwrap();
    let mut p = Processor::default();
    let now = Instant::now();
    values
        .iter()
        .enumerate()
        .map(|(i, &x)| {
            let (v, q, _) = p.sample(
                &t,
                TagValue::Float(x),
                if x.is_nan() { Bad } else { Good },
                now + Duration::from_secs(i as u64),
                None,
            );
            (v.as_f64(), q)
        })
        .collect()
}
#[test]
fn invertible_curve_and_limits() {
    let mut t = tag(vec![Curve {
        points: vec![[0., 100.], [20., 50.], [100., 0.]],
    }]);
    t.writable = true;
    t.data_type = TagDataType::Int16;
    t.validate_numeric(true).unwrap();
    assert_eq!(
        t.raw_command(&TagValue::Float(25.)).unwrap(),
        TagValue::Int(60)
    );
    assert_eq!(
        t.engineering_sample(TagValue::Int(10), Good).0.as_f64(),
        Some(75.)
    );
    assert!(t.raw_command(&TagValue::Float(101.)).is_err());
    t.min_value = Some(25.1);
    assert!(t.raw_command(&TagValue::Float(25.1)).is_err());
    t.processing = vec![Curve {
        points: vec![[0., 0.], [1., 10.], [2., 8.]],
    }];
    assert!(t.validate_numeric(false).is_err());
    t.writable = false;
    t.validate_numeric(false).unwrap();
    t.processing = vec![Curve {
        points: vec![[0., 0.], [0., 10.]],
    }];
    assert!(t.validate_numeric(false).is_err());
}
#[test]
fn windows_smoothing_and_quality() {
    let v = run(
        vec![Mean { window: 2 }, Ema { alpha: 0.5 }],
        &[2., 6., 10., f64::NAN, 12.],
    );
    assert_eq!(
        v,
        [
            (Some(2.), Good),
            (Some(3.), Good),
            (Some(5.5), Good),
            (None, Bad),
            (Some(12.), Good)
        ]
    );
    let m = run(vec![Median { window: 3 }], &[1., 100., 3.]);
    assert_eq!(m[2].0, Some(3.));
    for (action, output, q) in [
        (Action::Clamp, 5., Uncertain),
        (Action::Replace, 1., Uncertain),
        (Action::Hold, 3., Uncertain),
        (Action::Bad, 0., Bad),
    ] {
        let x = run(
            vec![Guard {
                low: 0.,
                high: 10.,
                jump: Some(2.),
                action,
                replacement: Some(1.),
            }],
            &[3., 9.],
        );
        assert_eq!(x[1], ((q != Bad).then_some(output), q));
    }
}
#[test]
fn pulses_require_confirmed_transitions_and_integrals_skip_gaps() {
    let d = Debounce {
        samples: 2,
        stable_ms: 500,
        threshold: 0.5,
    };
    let pulse = Pulse {
        threshold: 0.5,
        edge: Edge::Both,
        increment: 2.,
        initial: 10.,
        gap_ms: 1500,
    };
    let v = run(
        vec![d, pulse.clone()],
        &[0., 1., 0., 1., 1., 1., 0., 0., f64::NAN, 1.],
    );
    assert_eq!(v[3].0, Some(10.));
    assert_eq!(v[4].0, Some(12.));
    assert_eq!(v[7].0, Some(14.));
    assert_eq!(v[9].0, Some(14.));
    let k = Integrate {
        seconds: 60.,
        gap_ms: 1500,
        initial: 1.,
    };
    let v = run(vec![k.clone()], &[60., 120., f64::NAN, 300., 300.]);
    assert_eq!(v[1].0, Some(2.5));
    assert_eq!(v[4].0, Some(7.5));
    let v = run(
        vec![Integrate {
            seconds: 1.,
            gap_ms: 500,
            initial: 1.,
        }],
        &[1., 100.],
    );
    assert_eq!(v[1], (Some(1.), Uncertain));
    assert!(tag(vec![pulse, k]).validate_numeric(false).is_err());
}
#[tokio::test]
async fn snapshot_raw_and_no_synthetic_window_progress() {
    let t = tag(vec![Mean { window: 2 }]);
    let id = t.id.clone();
    let tags = BTreeMap::from([(id.clone(), t)]);
    let db = RealTimeDb::new(None);
    db.configure(&tags, vec![], Default::default(), vec![], true)
        .await;
    db.update_tag(&id, TagValue::Float(2.), Good).await;
    db.update_tag(&id, TagValue::Float(6.), Good).await;
    db.configure(&tags, vec![], Default::default(), vec![], true)
        .await;
    let p = db.get_point(&id).unwrap();
    assert_eq!(p.value.as_f64(), Some(4.));
    assert_eq!(p.raw_value, Some(TagValue::Float(6.)));
}
