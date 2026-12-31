use crate::{AppState, api::ApiError, runtime::ProjectRuntime, trends::text_cell};
use axum::{
    Extension, Json,
    body::Body,
    extract::{Query, State},
    http::header,
    response::{IntoResponse, Response},
};
use scada_core::{AuditLogRecord, ScadaError};
use scada_storage::AuditFilter;
use std::sync::Arc;

type Scope = Option<Extension<Arc<ProjectRuntime>>>;

fn validate(q: &AuditFilter) -> Result<(), ApiError> {
    if q.start.zip(q.end).is_some_and(|(a, b)| a > b) || q.before_id.is_some_and(|n| n <= 0) {
        return Err(ApiError(ScadaError::Validation(
            "请检查审计时间和分页参数".into(),
        )));
    }
    Ok(())
}
pub async fn list(
    State(app): State<AppState>,
    rt: Scope,
    Query(q): Query<AuditFilter>,
) -> Result<Json<Vec<AuditLogRecord>>, ApiError> {
    validate(&q)?;
    Ok(Json(app.storage.list_audits(rt.map(|v| v.id), &q).await?))
}

fn csv(rows: Vec<AuditLogRecord>, header: bool) -> String {
    let mut s = String::new();
    if header {
        s.push_str("\u{feff}ID,时间 UTC,工程 ID,操作人,操作,目标,结果,响应,详情\r\n");
    }
    for row in rows {
        s.push_str(&row.id.to_string());
        for cell in [
            row.ts.to_rfc3339().as_str(),
            row.payload["projectId"].as_str().unwrap_or("系统"),
            &row.operator,
            &row.action,
            &row.target,
            if row.success { "成功" } else { "失败" },
            &row.message,
            &row.payload.to_string(),
        ] {
            s.push(',');
            text_cell(&mut s, cell);
        }
        s.push_str("\r\n");
    }
    s
}

pub async fn export(
    State(app): State<AppState>,
    rt: Scope,
    Query(mut q): Query<AuditFilter>,
) -> Result<Response, ApiError> {
    validate(&q)?;
    let project = rt.map(|v| v.id);
    q.limit = Some(250);
    q.before_id = None;
    let db = app.storage;
    let first = db.list_audits(project, &q).await?;
    // Descending immutable IDs keep later writes (including this export's audit) out of the file.
    let stream = futures_util::stream::try_unfold((Some(first), q), move |(first, mut q)| {
        let db = db.clone();
        async move {
            let header = first.is_some();
            let rows = match first {
                Some(rows) => rows,
                None if q.before_id.is_none() => return Ok(None),
                None => db.list_audits(project, &q).await?,
            };
            if !header && rows.is_empty() {
                return Ok(None);
            }
            q.before_id = if rows.len() == 250 {
                rows.last().map(|r| r.id)
            } else {
                None
            };
            Ok::<_, ScadaError>(Some((csv(rows, header), (None, q))))
        }
    });
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"audit.csv\"",
            ),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}
