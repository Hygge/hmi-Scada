use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::IntoResponse;
use futures_util::{SinkExt, StreamExt};
use scada_core::{TagPoint, WsClientMessage, WsServerMessage};
use tokio::sync::broadcast::error::RecvError;
use tracing::{debug, warn};

use crate::AppState;

pub async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

/// 按画面按需订阅 + 150ms COV 合并帧推送，避免高频测点直接冲垮前端渲染帧率。
async fn handle_socket(socket: WebSocket, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Hello {
        op: String,
        token: String,
        project_id: uuid::Uuid,
    }
    let Ok(Some(Ok(Message::Text(text)))) =
        tokio::time::timeout(Duration::from_secs(5), receiver.next()).await
    else {
        return;
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&text) else {
        return;
    };
    let mut permissions = state.accounts.updated.subscribe();
    let Some(identity) = state.accounts.authenticate(&hello.token) else {
        return;
    };
    if hello.op != "auth" || !identity.permits(hello.project_id) {
        return;
    }
    let Ok(rt) = state.manager.get(hello.project_id).await else {
        return;
    };
    let mut changes = rt.revision.subscribe();
    if rt.state.read().await.deleted {
        return;
    }

    let mut rtdb_rx = rt.db.subscribe();
    let mut alarm_rx = rt.alarms.subscribe();
    if send_json(&mut sender, &WsServerMessage::Ready)
        .await
        .is_err()
    {
        return;
    }
    state.active_ws.fetch_add(1, Ordering::Relaxed);

    let mut demand = rt.db.interest();
    let mut subscribed: HashSet<String> = HashSet::new();
    let mut pending_batch: HashMap<String, TagPoint> = HashMap::new();
    let mut flush_interval = tokio::time::interval(Duration::from_millis(150));

    let expiry = state.accounts.expires(&hello.token);
    let timeout = async {
        if let Some(instant) = expiry {
            tokio::time::sleep_until(instant.into()).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::pin!(timeout);
    debug!("websocket client connected");

    loop {
        tokio::select! {
            biased;
            _ = &mut timeout=>{
                let _=sender.send(Message::Close(Some(axum::extract::ws::CloseFrame{code:4003,reason:"session expired".into()}))).await;
                break;
            }
            _ = permissions.changed()=>{
                if !state.accounts.authenticate(&hello.token).is_some_and(|u|u.revision==identity.revision){
                    let _=sender.send(Message::Close(Some(axum::extract::ws::CloseFrame{code:4003,reason:"permissions changed".into()}))).await;
                    break;
                }
            }
            _ = changes.changed() => {
                if rt.state.read().await.deleted {
                    let _=send_json(&mut sender,&WsServerMessage::ProjectDeleted).await;
                    break;
                }
                pending_batch.clear();
                rtdb_rx=rt.db.subscribe();
                if send_json(&mut sender,&WsServerMessage::Refresh).await.is_err(){break}
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<WsClientMessage>(&text) {
                            Ok(WsClientMessage::Subscribe { tag_ids }) => {
                                let snapshot = rt.db.get_snapshot(&tag_ids);
                                for id in tag_ids {
                                    demand.add(&id);
                                    subscribed.insert(id);
                                }
                                let msg = WsServerMessage::Snapshot { points: snapshot };
                                if send_json(&mut sender, &msg).await.is_err() {
                                    break;
                                }
                            }
                            Ok(WsClientMessage::Unsubscribe { tag_ids }) => {
                                for id in tag_ids {
                                    demand.remove(&id);
                                    subscribed.remove(&id);
                                    pending_batch.remove(&id);
                                }
                            }
                            Ok(WsClientMessage::Ping) => {
                                if send_json(&mut sender, &WsServerMessage::Pong).await.is_err() {
                                    break;
                                }
                            }
                            Err(err) => {
                                let _ = send_json(&mut sender, &WsServerMessage::Error {
                                    message: format!("invalid message: {err}"),
                                }).await;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(err)) => {
                        warn!(%err, "websocket receive error");
                        break;
                    }
                }
            }
            update = rtdb_rx.recv() => {
                match update {
                    Ok(pt) => {
                        if subscribed.contains(&pt.tag_id) {
                            // 同一合并窗口内同一测点只保留最新值
                            pending_batch.insert(pt.tag_id.clone(), pt);
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        warn!(skipped, "ws subscriber lagged, resyncing snapshot");
                        pending_batch.clear();
                        rtdb_rx=rt.db.subscribe();
                        let ids: Vec<_> = subscribed.iter().cloned().collect();
                        let snapshot = rt.db.get_snapshot(&ids);
                        let _ = send_json(&mut sender, &WsServerMessage::Snapshot { points: snapshot }).await;
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            alarm_ev = alarm_rx.recv() => {
                if let Ok(event) = alarm_ev {
                    if send_json(&mut sender, &WsServerMessage::AlarmUpdate { event }).await.is_err() {
                        break;
                    }
                } else {break;}
            }
            _ = flush_interval.tick() => {
                if !pending_batch.is_empty() {
                    let points: Vec<_> = pending_batch.drain().map(|(_, v)| v).collect();
                    if send_json(&mut sender, &WsServerMessage::Batch { points }).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    state.active_ws.fetch_sub(1, Ordering::Relaxed);
    debug!("websocket client disconnected");
}

async fn send_json(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    payload: &WsServerMessage,
) -> Result<(), ()> {
    let text = serde_json::to_string(payload).map_err(|_| ())?;
    sender
        .send(Message::Text(text.into()))
        .await
        .map_err(|_| ())
}
