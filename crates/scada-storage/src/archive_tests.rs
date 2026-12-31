#[path = "../../test_support.rs"]
mod test_support;
use super::*;
use crate::sqlite::SqliteStorage;
use scada_core::{
    AlarmEvent, AlarmSeverity, AlarmState, TagQuality, TagValue,
    seed::{DEFAULT_PROJECT_ID as A, SECOND_PROJECT_ID as B},
};
use std::path::PathBuf;

async fn setup() -> (PathBuf, SqliteStorage, Queue) {
    let dir = std::env::temp_dir().join(format!("scada-{}", Uuid::new_v4()));
    let db = SqliteStorage::open(&dir.join("db.sqlite3")).await.unwrap();
    let queue = Queue::open(&dir, db.archive_id().unwrap()).await.unwrap();
    (dir, db, queue)
}

fn sample(n: i64) -> TagPoint {
    TagPoint {
        details: None,
        raw_value: None,
        tag_id: "shared".into(),
        value: TagValue::Int(n),
        ts: chrono::DateTime::from_timestamp(1700000000, 0).unwrap(),
        quality: TagQuality::Uncertain,
    }
}

async fn values(db: &SqliteStorage, p: Uuid) -> Vec<TagValue> {
    let ts = sample(0).ts;
    db.query_history(p, "shared", ts, ts, 5000)
        .await
        .unwrap()
        .into_iter()
        .map(|pt| {
            assert_eq!(pt.quality, TagQuality::Uncertain);
            pt.value
        })
        .collect()
}

async fn cleanup(dir: PathBuf, db: SqliteStorage, q: Queue) {
    q.pool.close().await;
    db.pool.close().await;
    test_support::remove_test_dir(&dir);
}

#[tokio::test]
async fn backfill_respects_pending_delivery_and_rolls_back_conflicts() {
    let (dir, db, q) = setup().await;
    q.enqueue(A, Uuid::new_v4(), &[sample(1)]).await.unwrap();
    assert!(q.check_pending(A, &[sample(2)], false).await.is_err());
    q.check_pending(B, &[sample(2)], false).await.unwrap();
    let mut other = sample(5);
    other.ts += chrono::Duration::nanoseconds(1);
    q.check_pending(A, &[other.clone()], false).await.unwrap();
    assert!(q.check_pending(A, &[other.clone()], true).await.is_err());
    q.step(&db).await.unwrap();
    assert!(db.backfill(A, &[other.clone(), sample(4)]).await.is_err());
    db.backfill(A, &[other]).await.unwrap();
    assert_eq!(values(&db, A).await, vec![TagValue::Int(1)]);
    cleanup(dir, db, q).await;
}

#[tokio::test]
async fn failed_commit_retains_progress_and_retry_survives_reopen() {
    let (dir, db, q) = setup().await;
    let target = db.archive_id().unwrap();
    let id = Uuid::new_v4();
    for _ in 0..2 {
        q.enqueue(A, id, &[sample(1), sample(2)]).await.unwrap();
    }
    sqlx::query(
        "CREATE TRIGGER reject BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'offline'); END",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    assert!(q.step(&db).await.unwrap());
    let s = q.status(A).await.unwrap();
    assert_eq!(
        (s.last_seq, s.pending_batches, s.pending_points, s.attempts),
        (0, 1, 2, 1)
    );
    assert!(s.last_error.unwrap().contains("offline"));
    assert!(values(&db, A).await.is_empty());
    assert_eq!(backoff(0), 500);
    assert_eq!(backoff(100), 30000);
    q.pool.close().await;
    let q = Queue::open(&dir, target).await.unwrap();
    assert_eq!(q.status(A).await.unwrap().retry_at_ms, s.retry_at_ms);
    sqlx::query("DROP TRIGGER reject")
        .execute(&db.pool)
        .await
        .unwrap();
    // Even a long backoff for A must not block B.
    sqlx::query("UPDATE delivery SET retry_at_ms=?")
        .bind(now() + 30000)
        .execute(&q.pool)
        .await
        .unwrap();
    q.enqueue(B, Uuid::new_v4(), &[sample(3)]).await.unwrap();
    assert!(q.step(&db).await.unwrap());
    assert_eq!(values(&db, B).await, vec![TagValue::Int(3)]);
    assert!(!q.step(&db).await.unwrap());
    q.retry(A).await.unwrap();
    assert!(q.step(&db).await.unwrap());
    let s = q.status(A).await.unwrap();
    assert_eq!(
        (
            s.attempts,
            s.retry_at_ms,
            s.pending_points,
            s.pending_batches
        ),
        (0, 0, 0, 0)
    );
    assert!(s.last_seq > 0 && s.last_error.is_none());
    assert_eq!(
        values(&db, A).await,
        vec![TagValue::Int(1), TagValue::Int(2)]
    );
    cleanup(dir, db, q).await;
}

#[tokio::test]
async fn lost_ack_and_regrouping_after_restart_preserve_equal_timestamps() {
    let (dir, db, q) = setup().await;
    q.enqueue(A, Uuid::new_v4(), &[sample(1)]).await.unwrap();
    let first = q.read(A).await.unwrap().unwrap();
    db.append_history_batch(&first).await.unwrap();
    let target = db.archive_id().unwrap();
    db.pool.close().await;
    q.pool.close().await;
    let db = SqliteStorage::open(&dir.join("db.sqlite3")).await.unwrap();
    assert_eq!(db.archive_id(), Some(target));
    let q = Queue::open(&dir, target).await.unwrap();
    assert_eq!(q.source, first.source);
    q.enqueue(A, Uuid::new_v4(), &[sample(2)]).await.unwrap();
    assert!(q.step(&db).await.unwrap());
    db.append_history_batch(&first).await.unwrap();
    assert_eq!(
        values(&db, A).await,
        vec![TagValue::Int(1), TagValue::Int(2)]
    );
    assert_eq!(q.status(A).await.unwrap().pending_points, 0);
    let other = Queue::open(&dir, Uuid::new_v4()).await.unwrap();
    assert_ne!(q.source, other.source);
    assert_eq!(other.status(A).await.unwrap().last_seq, 0);
    other.pool.close().await;
    cleanup(dir, db, q).await;
}

#[tokio::test]
async fn sqlite_configuration_alarms_and_batch_rollback() {
    let (dir, db, q) = setup().await;
    let mut a = db.get_project(A).await.unwrap();
    a.name = "恢复测试".into();
    db.save_project(a).await.unwrap();
    let mut tag = db
        .list_tags()
        .await
        .unwrap()
        .into_iter()
        .find(|t| t.project_id == Some(A) && t.scope == "external")
        .unwrap();
    let device = tag.device_id.clone();
    tag.project_id = Some(B);
    db.save_tag(tag.clone()).await.unwrap();
    tag.id = "rollback".into();
    let mut invalid = tag.clone();
    invalid.project_id = None;
    assert!(db.save_tags(&[tag, invalid]).await.is_err());
    db.delete_device(A, &device).await.unwrap();
    let mut event = AlarmEvent {
        detail: Default::default(),
        id: Uuid::new_v4(),
        rule_id: "r".into(),
        rule_name: "R".into(),
        tag_id: "T".into(),
        severity: AlarmSeverity::Info,
        state: AlarmState::ActiveUnacked,
        message: "m".into(),
        trigger_value: "1".into(),
        triggered_at: Utc::now(),
        acked_at: None,
        acked_by: None,
        cleared_at: None,
    };
    db.save_alarm_event(A, event.clone()).await.unwrap();
    db.pool.close().await;
    let db = SqliteStorage::open(&dir.join("db.sqlite3")).await.unwrap();
    assert_eq!(db.get_project(A).await.unwrap().name, "恢复测试");
    let tags = db.list_tags().await.unwrap();
    assert!(
        !tags
            .iter()
            .any(|t| t.id == "rollback" || (t.device_id == device && t.project_id == Some(A)))
    );
    assert!(
        tags.iter()
            .any(|t| t.device_id == device && t.project_id == Some(B))
    );
    assert_eq!(db.load_open_alarms(A).await.unwrap()[0].id, event.id);
    assert!(db.load_open_alarms(B).await.unwrap().is_empty());
    event.state = AlarmState::ClearedAcked;
    db.save_alarm_event(A, event).await.unwrap();
    assert!(db.load_open_alarms(A).await.unwrap().is_empty());
    for p in db.list_projects().await.unwrap() {
        db.delete_project(p.id).await.unwrap();
    }
    db.pool.close().await;
    let db = SqliteStorage::open(&dir.join("db.sqlite3")).await.unwrap();
    assert!(db.list_projects().await.unwrap().is_empty());
    assert!(
        db.list_screens(A).await.unwrap().is_empty()
            && db.list_screens(B).await.unwrap().is_empty()
    );
    cleanup(dir, db, q).await;
}

#[tokio::test]
async fn worker_recovers_from_disk_error_and_automatically_catches_up() {
    let (dir, db, q) = setup().await;
    sqlx::query(
        "CREATE TRIGGER disk_error BEFORE INSERT ON pending BEGIN SELECT RAISE(ABORT,'disk'); END",
    )
    .execute(&q.pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER reject BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT,'offline'); END",
    )
    .execute(&db.pool)
    .await
    .unwrap();
    let db = Arc::new(db);
    let archive = Archive::open(db.clone(), &dir).await.unwrap();
    let sink = archive.sink(A);
    let task = tokio::spawn(async move {
        sink.submit((0..1001).map(sample).collect()).await;
    });
    timeout(Duration::from_secs(10), async {
        while archive.status(A).await.unwrap().buffer_error.is_none() {
            sleep(Duration::from_millis(10)).await;
        }
        assert!(!task.is_finished());
        sqlx::query("DROP TRIGGER disk_error")
            .execute(&q.pool)
            .await
            .unwrap();
        task.await.unwrap();
        while archive.status(A).await.unwrap().attempts == 0 {
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(archive.status(A).await.unwrap().pending_points, 1001);
        sqlx::query("DROP TRIGGER reject")
            .execute(&db.pool)
            .await
            .unwrap();
        while archive.status(A).await.unwrap().pending_points > 0 {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        values(&db, A).await,
        (0..1001).map(TagValue::Int).collect::<Vec<_>>()
    );
    archive.local.as_ref().unwrap().0.pool.close().await;
    drop(archive);
    q.pool.close().await;
    db.pool.close().await;
    test_support::remove_test_dir(&dir);
}

#[tokio::test]
async fn history_preserves_types_source_time_and_range_boundaries() {
    let (dir, db, q) = setup().await;
    let mut samples = vec![];
    for (i, value) in [
        TagValue::Float(1.2345678901234567),
        TagValue::String(u64::MAX.to_string()),
        TagValue::Bool(false),
        TagValue::Null,
        TagValue::Int(i64::MAX),
    ]
    .into_iter()
    .enumerate()
    {
        let mut pt = sample(0);
        pt.ts += chrono::Duration::nanoseconds(i as i64);
        pt.value = value;
        samples.push(pt);
    }
    q.enqueue(A, Uuid::new_v4(), &samples).await.unwrap();
    q.step(&db).await.unwrap();
    let rows = db
        .query_history(A, "shared", samples[0].ts, samples[4].ts, 5)
        .await
        .unwrap();
    assert_eq!(rows.len(), 5);
    for (pt, row) in samples.iter().zip(rows) {
        assert_eq!(pt.value, row.value);
        assert_eq!(pt.ts, row.ts);
    }
    let rows = db
        .query_history(A, "shared", samples[1].ts, samples[3].ts, 2)
        .await
        .unwrap();
    assert_eq!(rows[0].value, TagValue::Bool(false));
    assert_eq!(rows[1].value, TagValue::Null);
    cleanup(dir, db, q).await;
}

#[tokio::test]
async fn retention_respects_group_project_boundary_and_pending_rows() {
    let (dir, db, q) = setup().await;
    let now = sample(0).ts + chrono::Duration::days(10);
    let mut group = sample(4);
    group.tag_id = "group".into();
    let mut forever = sample(5);
    forever.tag_id = "forever".into();
    let mut boundary = sample(6);
    boundary.ts = now - chrono::Duration::days(3);
    q.enqueue(
        A,
        Uuid::new_v4(),
        &[sample(1), group.clone(), forever.clone(), boundary.clone()],
    )
    .await
    .unwrap();
    q.deliver(&db, A).await.unwrap();
    q.enqueue(B, Uuid::new_v4(), &[sample(2)]).await.unwrap();
    q.deliver(&db, B).await.unwrap();
    q.enqueue(A, Uuid::new_v4(), &[sample(3)]).await.unwrap();
    let progress = q.status(A).await.unwrap().last_seq;
    let mut policy = scada_core::history::Retention {
        default_days: 3,
        days: [("group".into(), 20), ("forever".into(), 0)].into(),
        disk_warning_percent: 85,
    };
    assert_eq!(db.prune_history(A, &policy, now).await.unwrap(), 1);
    assert_eq!(q.status(A).await.unwrap().last_seq, progress);
    assert_eq!(q.status(A).await.unwrap().pending_points, 1);
    assert!(values(&db, A).await.is_empty());
    assert_eq!(values(&db, B).await, vec![TagValue::Int(2)]);
    for pt in [group.clone(), forever, boundary] {
        assert_eq!(
            db.query_history(A, &pt.tag_id, pt.ts, pt.ts, 10)
                .await
                .unwrap()[0]
                .value,
            pt.value
        );
    }
    policy.default_days = 0;
    policy.days.insert("group".into(), 1);
    q.deliver(&db, A).await.unwrap();
    assert_eq!(db.prune_history(A, &policy, now).await.unwrap(), 1);
    assert!(
        db.query_history(A, "group", group.ts, now, 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(values(&db, A).await, vec![TagValue::Int(3)]);
    cleanup(dir, db, q).await;
}

#[tokio::test]
async fn maintenance_drains_multiple_pages_and_applies_new_policy() {
    let (dir, db, q) = setup().await;
    let db = Arc::new(db);
    for count in [1000, 1000, 3] {
        q.enqueue(A, Uuid::new_v4(), &vec![sample(1); count])
            .await
            .unwrap();
        q.deliver(db.as_ref(), A).await.unwrap();
    }
    let task = crate::maintenance::Maintenance::start(
        db.clone(),
        Some(dir.clone()),
        A,
        Default::default(),
    );
    timeout(Duration::from_secs(5), async {
        while task.status().last_cleanup_ms.is_none() {
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(task.status().cleaned_points, 0);
        assert!(task.status().disk_total_bytes.unwrap() > 0);
        sqlx::query("CREATE TRIGGER locked BEFORE DELETE ON history BEGIN SELECT RAISE(ABORT,'locked'); END")
            .execute(&db.pool).await.unwrap();
        task.update(scada_core::history::Retention{default_days:2,..Default::default()});
        while task.status().cleanup_error.is_none(){sleep(Duration::from_millis(10)).await;}
        assert_eq!(task.status().cleaned_points,0);
        assert_eq!(values(&db,A).await.len(),2003);
        sqlx::query("DROP TRIGGER locked").execute(&db.pool).await.unwrap();
        task.update(scada_core::history::Retention {
            default_days: 1,
            ..Default::default()
        });
        while task.status().cleaned_points < 2003 {
            sleep(Duration::from_millis(10)).await;
        }
        assert!(task.status().cleanup_error.is_none());
        assert!(values(&db, A).await.is_empty());
    })
    .await
    .unwrap();
    drop(task);
    db.pool.close().await;
    q.pool.close().await;
    test_support::remove_test_dir(&dir);
}

#[tokio::test]
async fn trend_ranges_use_history_index_without_temp_sort() {
    use sqlx::Row;
    let (dir, db, q) = setup().await;
    let explain = format!("EXPLAIN QUERY PLAN {}", crate::sqlite::HISTORY_SCAN);
    let rows = sqlx::query(&explain)
        .bind(A.to_string())
        .bind("shared")
        .bind(0_i64)
        .bind(i64::MAX)
        .fetch_all(&db.pool)
        .await
        .unwrap();
    let plan = rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>()
        .join(" ");
    assert!(
        plan.contains("history_lookup") && !plan.contains("TEMP B-TREE"),
        "{plan}"
    );
    cleanup(dir, db, q).await;
}
