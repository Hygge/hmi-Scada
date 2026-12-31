use crate::{AppState, api::ApiError, runtime::ProjectRuntime};
use axum::{
    Extension, Json,
    body::Body,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::{TryStreamExt, stream};
use scada_core::{HistoryPoint, ScadaError, TagQuality, TagValue};
use scada_storage::trends::{self, Series, TrendRequest};
use serde::Serialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::sync::{OwnedSemaphorePermit, mpsc};

#[derive(Serialize)]
pub struct Report {
    #[serde(flatten)]
    request: TrendRequest,
    series: Vec<Series>,
}

fn acquire(app: &AppState, req: &TrendRequest) -> Result<OwnedSemaphorePermit, Response> {
    req.validate().map_err(|e| ApiError(e).into_response())?;
    app.history_reads.clone().try_acquire_owned().map_err(|_| {
        (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":"历史查询繁忙，请稍后重试"})),
        )
            .into_response()
    })
}

pub async fn query(
    State(app): State<AppState>,
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Json(req): Json<TrendRequest>,
) -> Result<Json<Report>, Response> {
    let _permit = acquire(&app, &req)?;
    let mut series = Vec::new();
    for id in &req.tag_ids {
        let rows = rt.storage.scan_history(rt.id, id, req.start, req.end);
        let result = trends::reduce(id.clone(), &req, rows)
            .await
            .map_err(|e| ApiError(e).into_response())?;
        series.push(result);
    }
    Ok(Json(Report {
        request: req,
        series,
    }))
}

// Quote text per RFC 4180 and keep spreadsheet readers from executing text cells.
pub(crate) fn text_cell(out: &mut String, s: &str) {
    out.push('"');
    if s.trim_start().starts_with(['=', '+', '-', '@']) || s.starts_with(['\t', '\r', '\n']) {
        out.push('\'');
    }
    for c in s.chars() {
        if c == '"' {
            out.push('"')
        }
        out.push(c);
    }
    out.push('"');
}

fn csv_row(out: &mut String, id: &str, pt: HistoryPoint) {
    text_cell(out, id);
    out.push(',');
    out.push_str(&pt.ts.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true));
    out.push(',');
    match pt.value {
        TagValue::Null => {}
        TagValue::Int(v) => out.push_str(&v.to_string()),
        TagValue::Float(v) => out.push_str(&v.to_string()),
        TagValue::Bool(v) => out.push_str(if v { "true" } else { "false" }),
        TagValue::String(v) => text_cell(out, &v),
    }
    out.push_str(match pt.quality {
        TagQuality::Good => ",good\r\n",
        TagQuality::Bad => ",bad\r\n",
        TagQuality::Uncertain => ",uncertain\r\n",
    });
}

#[derive(serde::Deserialize, serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    tag_id: String,
    ts: chrono::DateTime<chrono::Utc>,
    count: usize,
}

#[derive(serde::Deserialize)]
pub struct RawRequest {
    #[serde(flatten)]
    query: TrendRequest,
    quality: Option<TagQuality>,
    cursor: Option<Cursor>,
}

pub async fn details(
    State(app): State<AppState>,
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Json(req): Json<RawRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let _permit = acquire(&app, &req.query)?;
    let mut result = Vec::new();
    let mut last = req.cursor;
    let mut start_tag = 0;
    if let Some(c) = &last {
        start_tag = req
            .query
            .tag_ids
            .iter()
            .position(|id| id == &c.tag_id && c.ts >= req.query.start && c.ts <= req.query.end)
            .ok_or_else(|| {
                ApiError(ScadaError::Validation("无效分页位置".into())).into_response()
            })?;
    }
    for id in &req.query.tag_ids[start_tag..] {
        let cursor = last.clone().filter(|c| c.tag_id == *id);
        let mut skip = cursor.as_ref().map_or(0, |c| c.count);
        let start = cursor.map_or(req.query.start, |c| c.ts);
        let mut rows = rt.storage.scan_history(rt.id, id, start, req.query.end);
        while let Some(pt) = rows
            .try_next()
            .await
            .map_err(|e| ApiError(e).into_response())?
        {
            if req.quality.is_some_and(|q| pt.quality != q) {
                continue;
            }
            if pt.ts == start && skip > 0 {
                skip -= 1;
                continue;
            }
            if result.len() == 100 {
                return Ok(Json(json!({"rows":result,"next":last})));
            }
            let count = last
                .as_ref()
                .filter(|c| c.ts == pt.ts && c.tag_id == *id)
                .map_or(1, |c| c.count + 1);
            last = Some(Cursor {
                tag_id: id.clone(),
                ts: pt.ts,
                count,
            });
            let value = match pt.value {
                TagValue::Int(i) if i.unsigned_abs() > 9_007_199_254_740_991 => {
                    TagValue::String(i.to_string())
                }
                value => value,
            };
            result.push(json!({"tagId":id,"ts":pt.ts,"value":value,"quality":pt.quality}));
        }
    }
    Ok(Json(json!({"rows":result,"next":null})))
}

pub async fn usage(
    State(app): State<AppState>,
    Extension(rt): Extension<Arc<ProjectRuntime>>,
) -> Result<Json<Vec<scada_storage::HistoryUsage>>, ApiError> {
    let _permit = app
        .history_reads
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError(ScadaError::Validation("历史查询繁忙，请稍后重试".into())))?;
    Ok(Json(rt.storage.history_usage(rt.id).await?))
}

#[derive(serde::Deserialize)]
pub struct Backfill {
    reason: String,
    points: Vec<scada_core::TagPoint>,
}

pub async fn backfill(
    State(app): State<AppState>,
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Json(mut req): Json<Backfill>,
) -> Result<Response, ApiError> {
    use scada_core::{TagDataType, history::HistoryPolicy};
    let invalid = |s: &str| ApiError(ScadaError::Validation(s.to_owned()));
    if !(1..=500).contains(&req.points.len())
        || !(1..=200).contains(&req.reason.trim().chars().count())
    {
        return Err(invalid("补录限 1–500 条，请填写 1–200 字原因"));
    }
    let state = rt.lock().await?;
    let retention = HistoryPolicy::parse(&rt.storage.get_project(rt.id).await?.settings)?.retention;
    let now = chrono::Utc::now();
    let mut keys = std::collections::HashSet::new();
    for (idx, pt) in req.points.iter_mut().enumerate() {
        let error = |msg: &str| invalid(&format!("第 {} 行 {} · {msg}", idx + 1, pt.tag_id));
        let Some(mut tag) = state
            .config
            .tags
            .get(&pt.tag_id)
            .filter(|t| t.archive)
            .cloned()
        else {
            return Err(error("变量不存在或未启用归档"));
        };
        let days = retention
            .days
            .get(&pt.tag_id)
            .copied()
            .unwrap_or(retention.default_days);
        if pt.ts > now
            || pt.ts.timestamp_nanos_opt().is_none()
            || (days > 0 && pt.ts < now - chrono::Duration::days(days.into()))
        {
            return Err(error("时间超出保留范围或晚于服务器当前时间"));
        }
        if !keys.insert((pt.tag_id.clone(), pt.ts)) {
            return Err(error("同一变量时间点重复"));
        }
        // Historical engineering observations never use control limits or write paths.
        tag.min_value = None;
        tag.max_value = None;
        if tag.scale().is_some() || !tag.processing.is_empty() && tag.data_type != TagDataType::Bool
        {
            tag.data_type = TagDataType::Float64;
        }
        pt.raw_value = None;
        if !matches!((&pt.value, pt.quality), (TagValue::Null, TagQuality::Bad)) {
            scada_rtdb::RealTimeDb::validate_value(&tag, &pt.value)
                .map_err(|_| error("工程值与变量类型或取值范围不符"))?;
            if let TagValue::String(s) = &pt.value
                && (s.len() > 8192
                    || (tag.data_type == TagDataType::Datetime
                        && chrono::DateTime::parse_from_rfc3339(s).is_err()))
            {
                return Err(error("文本过长或日期时间缺少时区"));
            }
            if let TagValue::Int(n) = pt.value
                && matches!(tag.data_type, TagDataType::Int64 | TagDataType::Uint64)
            {
                pt.value = TagValue::String(n.to_string());
            }
        }
    }
    app.manager.archive.backfill(rt.id, &req.points).await?;
    let mut res = Json(json!({"inserted":req.points.len()})).into_response();
    let ids = req
        .points
        .iter()
        .map(|p| &p.tag_id)
        .collect::<std::collections::BTreeSet<_>>();
    res.extensions_mut().insert(crate::alarms::Trace(
        json!({"reason":req.reason.trim(),"inserted":req.points.len(),"tagIds":ids,
        "start":req.points.iter().map(|p|p.ts).min(),"end":req.points.iter().map(|p|p.ts).max()}),
    ));
    Ok(res)
}

type Chunks = mpsc::Sender<Result<String, ScadaError>>;

async fn write_csv(rt: &ProjectRuntime, raw: RawRequest, tx: &Chunks) -> Result<(), ScadaError> {
    let req = raw.query;
    let mut buf = String::from("\u{feff}tag_id,timestamp_utc,value,quality\r\n");
    for id in &req.tag_ids {
        let mut rows = rt.storage.scan_history(rt.id, id, req.start, req.end);
        while let Some(point) = rows.try_next().await? {
            if raw.quality.is_some_and(|q| point.quality != q) {
                continue;
            }
            csv_row(&mut buf, id, point);
            if buf.len() >= 64 * 1024 {
                if tx.send(Ok(std::mem::take(&mut buf))).await.is_err() {
                    return Ok(());
                }
            }
        }
    }
    if !buf.is_empty() {
        let _ = tx.send(Ok(buf)).await;
    }
    Ok(())
}

pub async fn export(
    State(app): State<AppState>,
    Extension(rt): Extension<Arc<ProjectRuntime>>,
    Json(req): Json<RawRequest>,
) -> Result<Response, Response> {
    let permit = acquire(&app, &req.query)?;
    let (tx, mut rx) = mpsc::channel(2);
    tokio::spawn(async move {
        let _permit = permit;
        // Bounded backpressure and cancellation release the database cursor on disconnect.
        tokio::select! {
            _=tx.closed()=>{},
            result=tokio::time::timeout(Duration::from_secs(1800),write_csv(&rt,req,&tx))=>{
                if let Err(error)=result.unwrap_or_else(|_|Err(ScadaError::Storage("CSV export timed out".into()))){
                    let _=tx.send(Err(error)).await;
                }
            }
        }
    });
    let first = rx
        .recv()
        .await
        .unwrap_or_else(|| Err(ScadaError::Storage("CSV export interrupted".into())))
        .map_err(|e| ApiError(e).into_response())?;
    let chunks = stream::unfold((Some(Ok(first)), rx), |(first, mut rx)| async move {
        let next = match first {
            Some(chunk) => Some(chunk),
            None => rx.recv().await,
        };
        next.map(|chunk| (chunk, (None, rx)))
    });
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"history.csv\"",
            ),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(chunks),
    )
        .into_response())
}
