//! One ordered pass over each range. Memory use is proportional to the drawing
//! budget, including when a range contains millions of equally timed samples.
use chrono::{DateTime, Utc};
use futures_util::{TryStreamExt, stream::BoxStream};
use scada_core::{HistoryPoint, ScadaError, TagQuality};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub type HistoryStream<'a> = BoxStream<'a, Result<HistoryPoint, ScadaError>>;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    MinMax,
    Avg,
    Min,
    Max,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrendRequest {
    pub tag_ids: Vec<String>,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    #[serde(default)]
    pub mode: Mode,
    #[serde(default = "default_points")]
    pub max_points: usize,
}
fn default_points() -> usize {
    1200
}

impl TrendRequest {
    pub fn validate(&self) -> Result<(), ScadaError> {
        let invalid = |s: &str| ScadaError::Validation(s.into());
        let mut seen = HashSet::new();
        if !(1..=8).contains(&self.tag_ids.len())
            || self
                .tag_ids
                .iter()
                .any(|id| id.trim().is_empty() || id.contains('/') || !seen.insert(id))
        {
            return Err(invalid("请选择 1–8 个不同的有效变量"));
        }
        if self.start >= self.end
            || self.start.timestamp_nanos_opt().is_none()
            || self.end.timestamp_nanos_opt().is_none()
        {
            return Err(invalid("无效时间范围，结束时间须晚于开始时间"));
        }
        if !(16..=4096).contains(&self.max_points) {
            return Err(invalid("每条曲线的点数上限应为 16–4096"));
        }
        Ok(())
    }
    fn buckets(&self) -> usize {
        match self.mode {
            Mode::MinMax => (self.max_points - 2) / 3,
            _ => self.max_points / 2,
        }
    }
}

#[derive(Clone, Copy, Serialize)]
pub struct PlotPoint {
    pub ts: DateTime<Utc>,
    pub value: Option<f64>,
    pub quality: TagQuality,
    #[serde(skip)]
    ordinal: u64,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub count: u64,
    pub first_sample: Option<DateTime<Utc>>,
    pub last_sample: Option<DateTime<Utc>>,
    pub valid_count: u64,
    pub bad_count: u64,
    pub uncertain_count: u64,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub avg: Option<f64>,
    pub first: Option<f64>,
    pub last: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Series {
    pub tag_id: String,
    pub stats: Stats,
    pub points: Vec<PlotPoint>,
    pub downsampled: bool,
    pub bucket_ms: Option<f64>,
}

fn mean(old: f64, value: f64, count: u64) -> f64 {
    let n = count as f64;
    let delta = value - old;
    if delta.is_finite() {
        old + delta / n
    } else {
        old * ((n - 1.) / n) + value / n
    }
}

impl Stats {
    fn observe(&mut self, point: HistoryPoint) -> PlotPoint {
        self.count += 1;
        self.first_sample.get_or_insert(point.ts);
        self.last_sample = Some(point.ts);
        match point.quality {
            TagQuality::Bad => self.bad_count += 1,
            TagQuality::Uncertain => self.uncertain_count += 1,
            TagQuality::Good => {}
        }
        let value = point
            .value
            .as_f64()
            .filter(|n| n.is_finite() && point.quality == TagQuality::Good);
        if let Some(v) = value {
            self.valid_count += 1;
            self.first.get_or_insert(v);
            self.last = Some(v);
            self.min = Some(self.min.map_or(v, |m| m.min(v)));
            self.max = Some(self.max.map_or(v, |m| m.max(v)));
            self.avg = Some(mean(self.avg.unwrap_or_default(), v, self.valid_count));
        }
        PlotPoint {
            ts: point.ts,
            value,
            quality: point.quality,
            ordinal: self.count,
        }
    }
}

#[derive(Default)]
struct Bucket {
    low: Option<PlotPoint>,
    high: Option<PlotPoint>,
    gap: Option<PlotPoint>,
    avg: Option<PlotPoint>,
    count: u64,
}
impl Bucket {
    fn add(&mut self, pt: PlotPoint) {
        if let Some(v) = pt.value {
            self.count += 1;
            if self.low.is_none_or(|prev| pt.value < prev.value) {
                self.low = Some(pt)
            }
            if self.high.is_none_or(|prev| pt.value >= prev.value) {
                self.high = Some(pt)
            }
            let old = self.avg.and_then(|p| p.value).unwrap_or_default();
            self.avg = Some(PlotPoint {
                value: Some(mean(old, v, self.count)),
                ..pt
            });
        } else {
            self.gap.get_or_insert(pt);
        }
    }
    fn emit(&self, mode: Mode, out: &mut Vec<PlotPoint>) {
        let from = out.len();
        match mode {
            Mode::MinMax => {
                out.extend(self.low);
                out.extend(self.high);
            }
            Mode::Avg => out.extend(self.avg),
            Mode::Min => out.extend(self.low),
            Mode::Max => out.extend(self.high),
        }
        out.extend(self.gap);
        out[from..].sort_unstable_by_key(|p| p.ordinal);
    }
}

pub async fn reduce(
    id: String,
    req: &TrendRequest,
    mut rows: HistoryStream<'_>,
) -> Result<Series, ScadaError> {
    req.validate()?;
    let base = req.start.timestamp_nanos_opt().unwrap() as i128;
    let span = req.end.timestamp_nanos_opt().unwrap() as i128 - base;
    let bins = req.buckets() as i128;
    let mut stats = Stats::default();
    let mut bucket = Bucket::default();
    let mut index = 0;
    let mut raw = Vec::new();
    let mut out = Vec::new();
    let mut last = None;
    while let Some(row) = rows.try_next().await? {
        let pt = stats.observe(row);
        let offset = pt
            .ts
            .timestamp_nanos_opt()
            .ok_or_else(|| ScadaError::Storage("timestamp out of range".into()))?
            as i128
            - base;
        let bin = (offset * bins / span).min(bins - 1);
        if bin != index {
            bucket.emit(req.mode, &mut out);
            bucket = Bucket::default();
            index = bin;
        }
        if req.mode == Mode::MinMax {
            if stats.count == 1 {
                out.push(pt)
            }
            if raw.len() < req.max_points {
                raw.push(pt)
            }
            last = Some(pt);
        }
        bucket.add(pt);
    }
    let reduced = req.mode != Mode::MinMax || stats.count > req.max_points as u64;
    let points = if reduced {
        bucket.emit(req.mode, &mut out);
        out.extend(last);
        out.dedup_by_key(|p| p.ordinal);
        out
    } else {
        raw
    };
    Ok(Series {
        tag_id: id,
        downsampled: stats.count > points.len() as u64,
        points,
        stats,
        bucket_ms: reduced.then_some(span as f64 / bins as f64 / 1e6),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use futures_util::{StreamExt, stream};
    use scada_core::TagValue;

    fn point(ms: i64, n: i64, q: TagQuality) -> HistoryPoint {
        HistoryPoint {
            ts: DateTime::UNIX_EPOCH + Duration::milliseconds(ms),
            value: TagValue::Int(n),
            quality: q,
        }
    }
    fn request(mode: Mode) -> TrendRequest {
        TrendRequest {
            tag_ids: vec!["v".into()],
            start: DateTime::UNIX_EPOCH,
            end: DateTime::UNIX_EPOCH + Duration::seconds(100),
            mode,
            max_points: 16,
        }
    }
    #[tokio::test]
    async fn large_range_preserves_extrema_gaps_and_boundaries() {
        let rows = stream::iter((0..=100_000).map(|i| {
            let n = match i {
                300 => 123456,
                301 => -98765,
                900 => 999999,
                _ => i,
            };
            Ok(point(
                i,
                n,
                if i == 900 {
                    TagQuality::Bad
                } else {
                    TagQuality::Good
                },
            ))
        }))
        .boxed();
        let r = reduce("v".into(), &request(Mode::MinMax), rows)
            .await
            .unwrap();
        assert_eq!(r.stats.count, 100001);
        assert_eq!(r.stats.first_sample, Some(DateTime::UNIX_EPOCH));
        assert_eq!(r.stats.last_sample, Some(request(Mode::MinMax).end));
        assert_eq!(r.stats.valid_count, 100000);
        assert_eq!(r.stats.min, Some(-98765.));
        assert_eq!(r.stats.max, Some(123456.));
        assert!(r.downsampled && r.points.len() <= 16);
        assert_eq!(r.points.first().unwrap().value, Some(0.));
        assert_eq!(r.points.last().unwrap().value, Some(100000.));
        assert!(r.points.windows(2).all(|pts| pts[0].ts < pts[1].ts));
        for v in [None, Some(-98765.), Some(123456.)] {
            assert!(r.points.iter().any(|pt| pt.value == v));
        }
    }
    #[tokio::test]
    async fn weighted_statistics_ignore_invalid_and_keep_duplicate_samples() {
        use TagQuality::*;
        let mut missing = point(3, 0, Good);
        missing.value = TagValue::Null;
        let rows = vec![
            point(0, -1, Bad),
            point(1, 1, Good),
            point(1, 3, Good),
            point(2, 8, Uncertain),
            missing,
            point(100000, 14, Good),
        ];
        for (mode, v) in [
            (Mode::Min, 1.),
            (Mode::Max, 3.),
            (Mode::Avg, 2.),
            (Mode::MinMax, 1.),
        ] {
            let s = reduce(
                "v".into(),
                &request(mode),
                stream::iter(rows.iter().cloned().map(Ok)).boxed(),
            )
            .await
            .unwrap();
            assert_eq!(
                (
                    s.stats.count,
                    s.stats.valid_count,
                    s.stats.bad_count,
                    s.stats.uncertain_count
                ),
                (6, 3, 1, 1)
            );
            assert_eq!(s.stats.avg, Some(6.));
            assert_eq!((s.stats.first, s.stats.last), (Some(1.), Some(14.)));
            assert_eq!(s.points[0].value, None);
            assert_eq!(s.points[1].value, Some(v));
            if mode == Mode::MinMax {
                assert_eq!(s.points.len(), 6);
            }
        }
        let empty = reduce("v".into(), &request(Mode::MinMax), stream::empty().boxed())
            .await
            .unwrap();
        assert!(empty.points.is_empty() && empty.stats.avg.is_none());
    }
}
