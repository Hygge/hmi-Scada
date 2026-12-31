//! Local commit is the boundary between acquisition and asynchronous delivery.
use crate::{Storage, sqlite, storage_error as err};
use chrono::Utc;
use scada_core::{HistorySink, ScadaError, TagPoint};
use serde::Serialize;
use sqlx::{SqlitePool, types::Json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{Notify, mpsc, oneshot},
    time::{sleep, timeout},
};
use tracing::{error, warn};
use uuid::Uuid;

const MAX_POINTS: usize = 1000;

pub struct HistoryBatch {
    pub(crate) source: Uuid,
    pub(crate) project: Uuid,
    frames: Vec<(i64, Vec<TagPoint>)>,
}

impl HistoryBatch {
    pub(crate) fn last_seq(&self) -> i64 {
        self.frames.last().expect("non-empty batch").0
    }
    pub(crate) fn len(&self) -> usize {
        self.frames.iter().map(|(_, pts)| pts.len()).sum()
    }
    // A lost ACK may lead to a different batch boundary on the next attempt.
    pub(crate) fn newer_than(&self, cursor: i64) -> impl Iterator<Item = &TagPoint> {
        self.frames
            .iter()
            .filter(move |(seq, _)| *seq > cursor)
            .flat_map(|(_, pts)| pts)
    }
}

#[derive(Default, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveStatus {
    #[sqlx(skip)]
    backend: String,
    #[sqlx(skip)]
    durable: bool,
    pending_points: i64,
    pending_batches: i64,
    last_seq: i64,
    attempts: i64,
    last_success_ms: Option<i64>,
    retry_at_ms: i64,
    last_error: Option<String>,
    #[sqlx(skip)]
    buffer_error: Option<String>,
}

struct Queue {
    pool: SqlitePool,
    source: Uuid,
    wake: Notify,
    buffer_error: Mutex<Option<String>>,
}

fn now() -> i64 {
    Utc::now().timestamp_millis()
}
fn backoff(attempts: i64) -> i64 {
    (500_i64 << attempts.clamp(0, 6)).min(30_000)
}

impl Queue {
    async fn open(dir: &Path, target: Uuid) -> Result<Self, ScadaError> {
        let pool = sqlite::pool(&dir.join(format!("archive-{target}.sqlite3"))).await?;
        let mut tx = pool.begin().await.map_err(err)?;
        sqlx::raw_sql(include_str!("archive.sql"))
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        sqlx::query("INSERT OR IGNORE INTO source VALUES(1,?)")
            .bind(Uuid::new_v4().to_string())
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        let uuid: String = sqlx::query_scalar("SELECT uuid FROM source")
            .fetch_one(&mut *tx)
            .await
            .map_err(err)?;
        tx.commit().await.map_err(err)?;
        Ok(Self {
            pool,
            source: uuid.parse().map_err(err)?,
            wake: Notify::new(),
            buffer_error: Mutex::default(),
        })
    }

    // Only one ingress worker writes each queue. Remember its last request even
    // after delivery so retrying an ambiguous local COMMIT cannot enqueue twice.
    async fn enqueue(&self, p: Uuid, id: Uuid, points: &[TagPoint]) -> Result<(), ScadaError> {
        let project = p.to_string();
        let mut tx = self.pool.begin().await.map_err(err)?;
        let result=sqlx::query("INSERT INTO delivery(project_id,last_batch_id,pending_points,pending_batches) VALUES(?,?,?,1)
            ON CONFLICT(project_id) DO UPDATE SET last_batch_id=excluded.last_batch_id,
            pending_points=pending_points+excluded.pending_points,pending_batches=pending_batches+1
            WHERE last_batch_id IS NOT excluded.last_batch_id")
            .bind(&project).bind(id.to_string()).bind(points.len() as i64).execute(&mut *tx).await.map_err(err)?;
        if result.rows_affected() > 0 {
            sqlx::query("INSERT INTO pending(project_id,count,body) VALUES(?,?,?)")
                .bind(project)
                .bind(points.len() as i64)
                .bind(Json(points))
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        tx.commit().await.map_err(err)?;
        self.wake.notify_one();
        Ok(())
    }

    async fn read(&self, p: Uuid) -> Result<Option<HistoryBatch>, ScadaError> {
        // Bound the bytes read and decoded even when all queued frames are large.
        let rows = sqlx::query_as::<_, (i64, Json<Vec<TagPoint>>)>(
            "WITH head AS (
                SELECT seq,count FROM pending WHERE project_id=? ORDER BY seq LIMIT 64
             ), sizes AS (
                SELECT seq,sum(count) OVER (ORDER BY seq) AS total FROM head
             )
             SELECT pending.seq,body FROM sizes JOIN pending USING(seq)
             WHERE total<=? ORDER BY pending.seq",
        )
        .bind(p.to_string())
        .bind(MAX_POINTS as i64)
        .fetch_all(&self.pool)
        .await
        .map_err(err)?;
        let frames: Vec<_> = rows
            .into_iter()
            .map(|(seq, Json(points))| (seq, points))
            .collect();
        Ok((!frames.is_empty()).then_some(HistoryBatch {
            source: self.source,
            project: p,
            frames,
        }))
    }

    async fn deliver(&self, target: &dyn Storage, p: Uuid) -> Result<(), ScadaError> {
        let Some(batch) = self.read(p).await? else {
            return Ok(());
        };
        timeout(Duration::from_secs(10), target.append_history_batch(&batch))
            .await
            .map_err(|_| err("archive timeout"))??;
        // Local deletion and local acknowledgement are indivisible.
        let mut tx = self.pool.begin().await.map_err(err)?;
        sqlx::query("DELETE FROM pending WHERE project_id=? AND seq<=?")
            .bind(p.to_string())
            .bind(batch.last_seq())
            .execute(&mut *tx)
            .await
            .map_err(err)?;
        sqlx::query("UPDATE delivery SET last_seq=max(last_seq,?),last_success_ms=?,last_attempt_ms=?,attempts=0,retry_at_ms=0,last_error=NULL WHERE project_id=?")
            .bind(batch.last_seq()).bind(now()).bind(now()).bind(p.to_string()).execute(&mut *tx).await.map_err(err)?;
        tx.commit().await.map_err(err)
    }

    async fn step(&self, target: &dyn Storage) -> Result<bool, ScadaError> {
        let next = sqlx::query_as::<_, (String, i64)>(
            "SELECT project_id,attempts FROM delivery
            WHERE pending_batches>0 AND retry_at_ms<=? ORDER BY last_attempt_ms,project_id LIMIT 1",
        )
        .bind(now())
        .fetch_optional(&self.pool)
        .await
        .map_err(err)?;
        let Some((project, attempts)) = next else {
            return Ok(false);
        };
        if let Err(e) = self.deliver(target, project.parse().map_err(err)?).await {
            let retry = now() + backoff(attempts);
            warn!(%project,%e,retry,"history retained for retry");
            sqlx::query("UPDATE delivery SET attempts=attempts+1,last_error=?,last_attempt_ms=?,retry_at_ms=? WHERE project_id=?")
                .bind(e.to_string()).bind(now()).bind(retry).bind(project).execute(&self.pool).await.map_err(err)?;
        }
        Ok(true)
    }
    async fn check_pending(
        &self,
        project: Uuid,
        points: &[TagPoint],
        postgres: bool,
    ) -> Result<(), ScadaError> {
        use futures_util::TryStreamExt;
        let key = |pt: &TagPoint| {
            if postgres {
                pt.ts.timestamp_micros()
            } else {
                pt.ts.timestamp_nanos_opt().unwrap_or(i64::MIN)
            }
        };
        let keys = points
            .iter()
            .map(|p| (p.tag_id.as_str(), key(p)))
            .collect::<std::collections::HashSet<_>>();
        let mut frames = sqlx::query_scalar::<_, Json<Vec<TagPoint>>>(
            "SELECT body FROM pending WHERE project_id=?",
        )
        .bind(project.to_string())
        .fetch(&self.pool);
        while let Some(Json(frame)) = frames.try_next().await.map_err(err)? {
            for pt in &frame {
                if keys.contains(&(pt.tag_id.as_str(), key(pt))) {
                    return Err(ScadaError::Validation(format!(
                        "{} 在 {} 已有待补传记录，整批未写入",
                        pt.tag_id, pt.ts
                    )));
                }
            }
        }
        Ok(())
    }

    async fn status(&self, p: Uuid) -> Result<ArchiveStatus, ScadaError> {
        let mut status =
            sqlx::query_as::<_, ArchiveStatus>("SELECT * FROM delivery WHERE project_id=?")
                .bind(p.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(err)?
                .unwrap_or_default();
        status.buffer_error = self.buffer_error.lock().unwrap().clone();
        Ok(status)
    }
    async fn retry(&self, p: Uuid) -> Result<(), ScadaError> {
        sqlx::query("UPDATE delivery SET retry_at_ms=0 WHERE project_id=?")
            .bind(p.to_string())
            .execute(&self.pool)
            .await
            .map_err(err)?;
        self.wake.notify_one();
        Ok(())
    }
}

struct Submission {
    project: Uuid,
    points: Vec<TagPoint>,
    committed: oneshot::Sender<()>,
}

#[derive(Clone)]
pub struct Archive {
    dir: Option<std::path::PathBuf>,
    target: Arc<dyn Storage>,
    local: Option<(Arc<Queue>, mpsc::Sender<Submission>)>,
}
impl Archive {
    pub async fn open(target: Arc<dyn Storage>, dir: &Path) -> Result<Self, ScadaError> {
        let Some(id) = target.archive_id() else {
            return Ok(Self {
                target,
                local: None,
                dir: None,
            });
        };
        let queue = Arc::new(Queue::open(dir, id).await?);
        let (tx, mut rx) = mpsc::channel::<Submission>(64);
        let ingress = queue.clone();
        tokio::spawn(async move {
            while let Some(item) = rx.recv().await {
                for chunk in item.points.chunks(MAX_POINTS) {
                    let id = Uuid::new_v4();
                    let mut failures = 0;
                    while let Err(e) = ingress.enqueue(item.project, id, chunk).await {
                        error!(%e,"cannot persist history, applying backpressure");
                        *ingress.buffer_error.lock().unwrap() = Some(e.to_string());
                        sleep(Duration::from_millis(backoff(failures) as u64)).await;
                        failures += 1;
                    }
                    *ingress.buffer_error.lock().unwrap() = None;
                }
                let _ = item.committed.send(());
            }
        });
        let weak = Arc::downgrade(&queue);
        let db = target.clone();
        tokio::spawn(async move {
            while let Some(q) = weak.upgrade() {
                match q.step(db.as_ref()).await {
                    Ok(true) => continue,
                    Ok(false) => {
                        let _ = timeout(Duration::from_millis(500), q.wake.notified()).await;
                    }
                    Err(e) => {
                        error!(%e,"archive queue unavailable");
                        sleep(Duration::from_secs(1)).await;
                    }
                }
            }
        });
        Ok(Self {
            target,
            local: Some((queue, tx)),
            dir: Some(dir.to_owned()),
        })
    }
    /// A zero-point marker is acknowledged after every preceding batch has
    /// reached durable local storage. Remote delivery can resume on restart.
    pub async fn flush_ingress(&self) -> Result<(), ScadaError> {
        if let Some((_, tx)) = &self.local {
            let (committed, ack) = oneshot::channel();
            tx.send(Submission {
                project: Uuid::nil(),
                points: vec![],
                committed,
            })
            .await
            .map_err(|_| err("history worker stopped"))?;
            ack.await.map_err(|_| err("history commit interrupted"))?;
        }
        Ok(())
    }

    pub fn maintenance(
        &self,
        project: Uuid,
        initial: scada_core::history::Retention,
    ) -> crate::maintenance::Maintenance {
        crate::maintenance::Maintenance::start(
            self.target.clone(),
            self.dir.clone(),
            project,
            initial,
        )
    }

    pub fn sink(&self, project: Uuid) -> Arc<dyn HistorySink> {
        Arc::new(ProjectSink {
            archive: self.clone(),
            project,
        })
    }
    pub async fn backfill(&self, project: Uuid, points: &[TagPoint]) -> Result<(), ScadaError> {
        if let Some((queue, tx)) = &self.local {
            // A zero-length submission acknowledges all earlier queue commits.
            // Read pending first: delivery only removes a frame after its target commit.
            timeout(Duration::from_secs(10), async {
                let (committed, ack) = oneshot::channel();
                tx.send(Submission {
                    project,
                    points: Vec::new(),
                    committed,
                })
                .await
                .map_err(err)?;
                ack.await.map_err(err)?;
                queue
                    .check_pending(project, points, self.target.backend_name() != "sqlite")
                    .await
            })
            .await
            .map_err(|_| err("核对待补传记录超时，请检查归档队列后重试"))??;
        }
        self.target.backfill(project, points).await
    }

    pub async fn status(&self, p: Uuid) -> Result<ArchiveStatus, ScadaError> {
        let mut status = if let Some((q, _)) = &self.local {
            q.status(p).await?
        } else {
            ArchiveStatus::default()
        };
        status.backend = self.target.backend_name().into();
        status.durable = self.local.is_some();
        Ok(status)
    }
    pub async fn retry(&self, p: Uuid) -> Result<(), ScadaError> {
        let Some((q, _)) = &self.local else {
            return Err(ScadaError::Validation(
                "memory storage has no archive queue".into(),
            ));
        };
        q.retry(p).await
    }
}

struct ProjectSink {
    archive: Archive,
    project: Uuid,
}
#[async_trait::async_trait]
impl HistorySink for ProjectSink {
    async fn submit(&self, points: Vec<TagPoint>) {
        if points.is_empty() {
            return;
        }
        if let Some((_, tx)) = &self.archive.local {
            let (committed, ack) = oneshot::channel();
            if tx
                .send(Submission {
                    project: self.project,
                    points,
                    committed,
                })
                .await
                .is_err()
                || ack.await.is_err()
            {
                error!("history buffer worker stopped before commit");
            }
        } else {
            let batch = HistoryBatch {
                source: Uuid::nil(),
                project: self.project,
                frames: vec![(1, points)],
            };
            if let Err(e) = self.archive.target.append_history_batch(&batch).await {
                error!(%e,"memory archive failed");
            }
        }
    }
}

#[cfg(test)]
#[path = "archive_tests.rs"]
mod tests;
