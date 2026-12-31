#[path = "../../test_support.rs"]
mod test_support;
use super::*;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use futures_util::{SinkExt, StreamExt};
use scada_core::seed::{
    DEFAULT_PROJECT_ID as A, SECOND_PROJECT_ID as B, default_devices, default_tags,
};
use serde_json::{Value, json};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tower::ServiceExt;

fn config() -> ServerConfig {
    ServerConfig{local_admin:None,bind_addr:"127.0.0.1:0".into(),storage_mode:"memory".into(),data_dir:Default::default(),static_dir:None,database_url:None,
        users:Some(json!([
            {"name":"engineer","role":"admin","token":"a".repeat(32)},
            {"name":"alice","role":"operator","token":"o".repeat(32),"projects":[A],"writeTags":["MEM.AUTO_MODE"]},
            {"name":"guest","role":"viewer","token":"v".repeat(32),"projects":[B]}
        ]).to_string())}
}

async fn call(
    app: &Router,
    who: &str,
    method: &str,
    path: &str,
    body: Value,
    status: u16,
) -> Value {
    let token = if who.len() == 1 {
        who.repeat(32)
    } else {
        who.to_string()
    };
    let mut res = raw(app, &token, method, path, &body, None).await;
    if res.status() == 428 && status != 428 {
        let challenge = read_json(res).await;
        res = raw(
            app,
            &token,
            method,
            path,
            &body,
            challenge["confirmation"].as_str(),
        )
        .await;
    }
    let code = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), usize::MAX).await.unwrap();
    assert_eq!(
        code,
        status,
        "{method} {path}: {}",
        String::from_utf8_lossy(&bytes)
    );
    serde_json::from_slice(&bytes).unwrap_or_default()
}

#[tokio::test]
async fn tag_tools_rewrite_revision_and_delete_impact() {
    let app = build_app(&config()).await.unwrap();
    let inspect = format!("/api/tags/inspect?projectId={A}");
    let rename = format!("/api/tags/rename?projectId={A}");
    let a = default_tags()[0].id.clone();
    let before = call(&app, "a", "POST", &inspect, json!({"ids":[a]}), 200).await;
    assert!(!before["refs"].as_array().unwrap().is_empty());
    let body = json!({"old":a,"new":"Pump.Enabled","revision":before["revision"]});
    call(&app, "o", "POST", &rename, body.clone(), 403).await;
    call(&app, "a", "POST", &rename, body.clone(), 200).await;
    call(&app, "a", "POST", &rename, body, 400).await;
    let after = call(
        &app,
        "a",
        "POST",
        &inspect,
        json!({"ids":[a,"Pump.Enabled"],"deleting":true}),
        200,
    )
    .await;
    assert_eq!(
        before["refs"].as_array().unwrap().len(),
        after["refs"].as_array().unwrap().len()
    );
    assert!(
        after["refs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["tagId"] == "Pump.Enabled")
    );
    call(
        &app,
        "a",
        "DELETE",
        &format!("/api/tags/Pump.Enabled?projectId={A}"),
        Value::Null,
        400,
    )
    .await;
}

#[tokio::test]
async fn registry_and_serial_port_permissions() {
    let app = build_app(&config()).await.unwrap();
    let specs = call(
        &app,
        "o",
        "GET",
        &format!("/api/drivers?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    for protocol in ["modbus_tcp", "modbus_rtu", "modbus_rtu_tcp"] {
        assert!(
            specs
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == protocol && s["family"] == "modbus")
        );
    }
    call(
        &app,
        "o",
        "GET",
        &format!("/api/serial-ports?projectId={A}"),
        Value::Null,
        403,
    )
    .await;
    let add = format!("/api/devices?projectId={A}");
    let dev = json!({"id":"bus1","name":"RS485","projectId":A,"driverType":"modbus_rtu","enabled":true,
        "config":{"serialPort":"COM91","baudRate":19200,"parity":"even","unitId":2}});
    let mut duplicate = dev.clone();
    duplicate["id"] = json!("bus2");
    call(&app, "a", "POST", &add, dev, 201).await;
    call(&app, "a", "POST", &add, duplicate, 400).await;
}

#[tokio::test]
async fn opcua_tools_require_project_admin_and_protect_project_secrets() {
    let app = build_app(&config()).await.unwrap();
    let list = call(
        &app,
        "a",
        "GET",
        &format!("/api/drivers?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert!(
        list.as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == "opc_ua" && s["defaultPort"] == 4840)
    );
    let cfg = json!({"endpoint":"opc.tcp://localhost:4840","securityMode":"SignAndEncrypt",
        "securityPolicy":"Basic256Sha256","identity":"UserName","username":"test"});
    let body = json!({"deviceId":"ua","config":cfg});
    for operation in [
        "browse",
        "test",
        "discover",
        "credentials",
        "trust",
        "revoke",
        "forget",
        "certificates",
    ] {
        let path = format!("/api/opcua/{operation}");
        call(&app, "a", "POST", &path, body.clone(), 400).await;
        call(
            &app,
            "o",
            "POST",
            &format!("{path}?projectId={A}"),
            body.clone(),
            403,
        )
        .await;
        call(
            &app,
            "v",
            "POST",
            &format!("{path}?projectId={B}"),
            body.clone(),
            403,
        )
        .await;
    }
    let path = format!("/api/opcua/subscribe?projectId={A}");
    call(&app, "a", "POST", &path, body, 400).await;
    let mut dev = json!({"id":"ua","name":"OPC UA","driverType":"opc_ua","projectId":A,
        "enabled":false,"config":cfg});
    dev["config"]["password"] = json!("do-not-export");
    let add = format!("/api/devices?projectId={A}");
    call(&app, "a", "POST", &add, dev.clone(), 400).await;
    dev["config"].as_object_mut().unwrap().remove("password");
    call(&app, "a", "POST", &add, dev, 201).await;
    let pkg = call(
        &app,
        "a",
        "GET",
        &format!("/api/projects/{A}/package"),
        Value::Null,
        200,
    )
    .await;
    assert!(!pkg.to_string().contains("do-not-export"));
    assert!(
        pkg["devices"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"] == "ua" && d["config"] == cfg)
    );
}

#[tokio::test]
async fn auth_scope_and_audit() {
    let app = build_app(&config()).await.unwrap();
    let url = format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}");
    let body = json!({"value":false,"operator":"forged"});
    call(&app, "x", "GET", "/api/projects", Value::Null, 401).await;
    call(&app, "a", "GET", "/api/tags", Value::Null, 400).await;
    let list = call(&app, "o", "GET", "/api/projects", Value::Null, 200).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    call(
        &app,
        "v",
        "GET",
        &format!("/api/tags?projectId={A}"),
        Value::Null,
        403,
    )
    .await;
    call(
        &app,
        "v",
        "POST",
        &format!("/api/tags/T/write?projectId={B}"),
        body.clone(),
        403,
    )
    .await;
    call(
        &app,
        "o",
        "POST",
        &format!("/api/projects/{A}/stop"),
        Value::Null,
        403,
    )
    .await;
    call(
        &app,
        "o",
        "POST",
        &url.replace("MEM.AUTO_MODE", "PUMP01.RUN"),
        body.clone(),
        403,
    )
    .await;
    call(&app, "o", "POST", &url, json!({"value":"true"}), 400).await;
    call(&app, "o", "POST", &url, body, 200).await;
    let logs = call(
        &app,
        "o",
        "GET",
        &format!("/api/audits?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(logs[0]["operator"], "alice");
    assert_eq!(logs[0]["payload"]["value"], false);
    assert_eq!(logs[1]["success"], false);
    let session = call(&app, "a", "GET", "/api/session", Value::Null, 200).await;
    assert!(session.get("token").is_none());
}

#[tokio::test]
async fn same_name_independent_projects_and_stop() {
    let app = build_app(&config()).await.unwrap();
    let url = format!("/api/tags?projectId={B}");
    let mut tag = default_tags()
        .into_iter()
        .find(|t| t.id == "MEM.AUTO_MODE")
        .unwrap();
    tag.archive = true;
    call(&app, "a", "POST", &url, json!(tag), 400).await;
    tag.project_id = Some(B);
    call(&app, "a", "POST", &url, json!(tag), 201).await;
    let write = format!("/api/tags/MEM.AUTO_MODE/write?projectId={B}");
    call(&app, "a", "POST", &write, json!({"value":false}), 403).await;
    for action in ["start", "start", "reload"] {
        call(
            &app,
            "a",
            "POST",
            &format!("/api/projects/{B}/{action}"),
            Value::Null,
            200,
        )
        .await;
    }
    call(&app, "a", "POST", &write, json!({"value":false}), 200).await;
    let tags = call(&app, "a", "GET", &url, Value::Null, 200).await;
    assert_eq!(tags[0]["current"]["value"], false);
    let a = call(
        &app,
        "a",
        "GET",
        &format!("/api/tags?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(
        a.as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == tag.id)
            .unwrap()["current"]["value"],
        true
    );
    let history = write.replace("/write", "/history");
    tokio::time::sleep(std::time::Duration::from_millis(650)).await;
    assert_eq!(
        call(&app, "a", "GET", &history, Value::Null, 200).await[0]["value"],
        false
    );
    assert_eq!(
        call(
            &app,
            "a",
            "GET",
            &history.replace(&B.to_string(), &A.to_string()),
            Value::Null,
            200
        )
        .await,
        json!([])
    );
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/stop"),
        Value::Null,
        200,
    )
    .await;
    assert!(call(&app, "a", "GET", &url, Value::Null, 200).await[0]["current"].is_null());
    call(&app, "a", "POST", &write, json!({"value":true}), 403).await;
    call(
        &app,
        "a",
        "DELETE",
        &format!("/api/projects/{B}"),
        Value::Null,
        204,
    )
    .await;
    call(&app, "a", "GET", &url, Value::Null, 404).await;
}

#[tokio::test]
async fn driver_hot_reload_and_atomic_validation() {
    let app = build_app(&config()).await.unwrap();
    let mut dev = default_devices().remove(0);
    let url = format!("/api/devices?projectId={A}");
    let write = format!("/api/tags/PUMP01.RUN/write?projectId={A}");
    for enabled in [false, true] {
        dev.enabled = enabled;
        call(&app, "a", "POST", &url, json!(dev), 201).await;
        call(
            &app,
            "a",
            "POST",
            &write,
            json!({"value":false}),
            if enabled { 200 } else { 502 },
        )
        .await;
    }
    let mut tag = default_tags().remove(0);
    tag.id = "new".into();
    let mut bad = tag.clone();
    bad.id = "".into();
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={A}"),
        json!([tag, bad]),
        400,
    )
    .await;
    let tags = call(
        &app,
        "a",
        "GET",
        &format!("/api/tags?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert!(tags.as_array().unwrap().iter().all(|t| t["id"] != "new"));
}

#[tokio::test]
async fn websocket_requires_project_access_and_returns_snapshot() {
    let (addr, server) = spawn_embedded(config()).await.unwrap();
    let url = format!("ws://{addr}/ws");
    let hello = |actor: &str| {
        Message::text(json!({"op":"auth","token":actor.repeat(32),"projectId":A}).to_string())
    };
    let (mut denied, _) = connect_async(&url).await.unwrap();
    denied.send(hello("v")).await.unwrap();
    assert!(!matches!(denied.next().await, Some(Ok(Message::Text(_)))));
    let (mut socket, _) = connect_async(url).await.unwrap();
    socket.send(hello("o")).await.unwrap();
    let ready = socket.next().await.unwrap().unwrap();
    assert_eq!(ready.to_text().unwrap(), r#"{"op":"ready"}"#);
    socket
        .send(Message::text(
            r#"{"op":"subscribe","tagIds":["MEM.AUTO_MODE"]}"#,
        ))
        .await
        .unwrap();
    let reply = socket.next().await.unwrap().unwrap();
    let snap: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
    assert_eq!(snap["points"][0]["value"], true);
    server.abort();
}

#[tokio::test]
async fn modbus_address_change_replaces_the_live_polling_task() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::time::{Duration, sleep, timeout};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // Reply with the register offset as its value. Only one channel may be active.
    let plc = tokio::spawn(async move {
        for offset in [41_u16, 42] {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut frame = [0; 12];
            let mut count = 0;
            while stream.read_exact(&mut frame).await.is_ok() {
                assert_eq!(frame[7], 3);
                assert_eq!(u16::from_be_bytes([frame[8], frame[9]]), offset);
                frame[5] = 5;
                frame[8] = 2;
                frame[9..11].copy_from_slice(&offset.to_be_bytes());
                if stream.write_all(&frame[..11]).await.is_err() {
                    break;
                }
                count += 1;
            }
            assert!(count > 0);
        }
    });
    let app = build_app(&config()).await.unwrap();
    let diagnostics = format!("/api/devices/modbus_plc_01/diagnostics?projectId={B}");
    call(&app, "o", "GET", &diagnostics, Value::Null, 403).await;
    let disabled = call(
        &app,
        "a",
        "GET",
        &diagnostics.replace(&B.to_string(), &A.to_string()),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(disabled["status"], "disabled");
    let mut device = default_devices().remove(1);
    device.project_id = Some(B);
    device.enabled = true;
    device.config = json!({"host":"127.0.0.1","port":port,"pollMs":100});
    call(
        &app,
        "a",
        "POST",
        &format!("/api/devices?projectId={B}"),
        json!(device),
        201,
    )
    .await;
    let mut tag = default_tags().remove(0);
    tag.id = "sensor".into();
    tag.device_id = device.id;
    tag.project_id = Some(B);
    tag.data_type = scada_core::TagDataType::Int;
    let tags = format!("/api/tags?projectId={B}");
    for addr in [41, 42] {
        tag.address = format!("hr:{addr}");
        call(&app, "a", "POST", &tags, json!(tag), 201).await;
        if addr == 41 {
            call(
                &app,
                "a",
                "POST",
                &format!("/api/projects/{B}/start"),
                Value::Null,
                200,
            )
            .await;
        }
        timeout(Duration::from_secs(3), async {
            loop {
                let data = call(&app, "a", "GET", &tags, Value::Null, 200).await;
                if data[0]["current"]["value"] == addr {
                    break;
                }
                sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
    }
    let stats = call(&app, "v", "GET", &diagnostics, Value::Null, 200).await;
    assert_eq!(stats["status"], "online");
    assert_eq!(stats["goodTags"], 1);
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/stop"),
        Value::Null,
        200,
    )
    .await;
    timeout(Duration::from_secs(2), plc).await.unwrap().unwrap();
    let stats = call(&app, "v", "GET", &diagnostics, Value::Null, 200).await;
    assert_eq!(stats["status"], "stopped");
    assert_eq!(stats["tagCount"], 1);
}

#[test]
fn sqlite_restart_keeps_history_and_scopes_retry() {
    let mut cfg = config();
    cfg.storage_mode = "auto".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-api-{}", uuid::Uuid::new_v4()));
    let status = format!("/api/archive/status?projectId={B}");
    let retry = format!("/api/archive/retry?projectId={B}");
    let history = format!("/api/tags/MEM.AUTO_MODE/history?projectId={B}");
    // Drop the whole runtime between requests, including detached background workers.
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        call(&app, "o", "GET", &status, Value::Null, 403).await;
        call(&app, "v", "POST", &retry, Value::Null, 403).await;
        call(&app, "a", "POST", &retry, Value::Null, 204).await;
        let s = call(&app, "v", "GET", &status, Value::Null, 200).await;
        assert_eq!(s["backend"], "sqlite");
        assert_eq!(s["durable"], true);
        let mut tag = default_tags()
            .into_iter()
            .find(|t| t.id == "MEM.AUTO_MODE")
            .unwrap();
        tag.archive = true;
        tag.project_id = Some(B);
        call(
            &app,
            "a",
            "POST",
            &format!("/api/tags?projectId={B}"),
            json!(tag),
            201,
        )
        .await;
        call(
            &app,
            "a",
            "POST",
            &format!("/api/projects/{B}/start"),
            Value::Null,
            200,
        )
        .await;
        call(
            &app,
            "a",
            "POST",
            &format!("/api/tags/MEM.AUTO_MODE/write?projectId={B}"),
            json!({"value":false}),
            200,
        )
        .await;
    });
    cfg.storage_mode = "sqlite".into();
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let s = call(&app, "v", "GET", &status, Value::Null, 200).await;
                if s["pendingPoints"] == 0 && s["lastSeq"].as_i64().unwrap() > 0 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
        let rows = call(&app, "v", "GET", &history, Value::Null, 200).await;
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["value"], false);
        let logs = call(
            &app,
            "a",
            "GET",
            &format!("/api/audits?projectId={B}"),
            Value::Null,
            200,
        )
        .await;
        assert!(
            logs.as_array()
                .unwrap()
                .iter()
                .any(|row| row["target"] == "/api/archive/retry" && row["success"] == true)
        );
    });
    test_support::remove_test_dir(&cfg.data_dir);
}

#[tokio::test(start_paused = true)]
async fn history_groups_apply_live_with_independent_clocks_and_stop() {
    let app = build_app(&config()).await.unwrap();
    let settings = format!("/api/projects/{B}");
    for id in ["fast", "slow", "disabled", "empty"] {
        let mut tag = default_tags()
            .into_iter()
            .find(|t| t.id == "MEM.AUTO_MODE")
            .unwrap();
        tag.archive = id != "disabled";
        tag.id = id.into();
        tag.project_id = Some(B);
        call(
            &app,
            "a",
            "POST",
            &format!("/api/tags?projectId={B}"),
            json!(tag),
            201,
        )
        .await;
    }
    let mut update = json!({"name":"时序测试","settings":{"retentionDays":30,"historyGroups":[
        {"id":"a","tagIds":["fast","disabled","empty"],"triggerMode":"cycle","archiveIntervalMs":100,"retentionDays":0},
        {"id":"b","tagIds":["slow","fast"],"triggerMode":"cycle","archiveIntervalMs":200,"retentionDays":10}
    ]}});
    call(&app, "a", "PUT", &settings, update.clone(), 200).await;
    call(
        &app,
        "a",
        "POST",
        &format!("{settings}/start"),
        Value::Null,
        200,
    )
    .await;
    for id in ["fast", "slow", "disabled"] {
        call(
            &app,
            "a",
            "POST",
            &format!("/api/tags/{id}/write?projectId={B}"),
            json!({"value":true}),
            200,
        )
        .await;
    }
    let count = async |id: &str| {
        call(
            &app,
            "a",
            "GET",
            &format!("/api/tags/{id}/history?projectId={B}"),
            Value::Null,
            200,
        )
        .await
        .as_array()
        .unwrap()
        .len()
    };
    let tick = async |ms| {
        tokio::task::yield_now().await;
        tokio::time::advance(std::time::Duration::from_millis(ms)).await;
        tokio::task::yield_now().await;
    };
    assert_eq!(count("fast").await, 0);
    tick(101).await;
    assert_eq!(count("fast").await, 1);
    assert_eq!(count("slow").await, 0);
    tick(101).await;
    assert_eq!(count("fast").await, 2);
    assert_eq!(count("slow").await, 1);
    assert_eq!(count("disabled").await, 0);
    assert_eq!(count("empty").await, 0);
    update["settings"]["historyGroups"][0]["triggerMode"] = json!("cov");
    call(&app, "a", "PUT", &settings, update.clone(), 200).await;
    let write = format!("/api/tags/fast/write?projectId={B}");
    for _ in 0..2 {
        call(&app, "a", "POST", &write, json!({"value":false}), 200).await;
    }
    tick(501).await;
    assert_eq!(count("fast").await, 3);
    assert_eq!(count("slow").await, 2);
    for g in update["settings"]["historyGroups"].as_array_mut().unwrap() {
        g["enabled"] = json!(false);
    }
    call(&app, "a", "PUT", &settings, update.clone(), 200).await;
    call(&app, "a", "POST", &write, json!({"value":true}), 200).await;
    tick(501).await;
    assert_eq!(count("fast").await, 3);
    assert_eq!(count("slow").await, 2);
    update["settings"]["historyGroups"][0]["enabled"] = json!(true);
    call(&app, "a", "PUT", &settings, update.clone(), 200).await;
    call(&app, "a", "POST", &write, json!({"value":false}), 200).await;
    assert_eq!(count("fast").await, 4);
    call(
        &app,
        "a",
        "POST",
        &format!("{settings}/stop"),
        Value::Null,
        200,
    )
    .await;
    tick(500).await;
    assert_eq!(count("slow").await, 2);
    for (field, bad) in [
        ("triggerMode", json!("bad")),
        ("archiveDeadband", json!(-1)),
        ("archiveIntervalMs", json!(0)),
        ("retentionDays", json!(-1)),
    ] {
        let mut invalid = update.clone();
        invalid["settings"]["historyGroups"][0][field] = bad;
        call(&app, "a", "PUT", &settings, invalid, 400).await;
    }
    let mut invalid = update.clone();
    invalid["settings"]["diskWarningPercent"] = json!(101);
    call(&app, "a", "PUT", &settings, invalid, 400).await;
    assert_eq!(
        call(&app, "a", "GET", &settings, Value::Null, 200).await["settings"],
        update["settings"]
    );
}

#[tokio::test]
async fn history_backfill_scoped_atomic_and_paginated() {
    let app = build_app(&config()).await.unwrap();
    let url = format!("/api/history/backfill?projectId={A}");
    let details = format!("/api/history/details?projectId={A}");
    let now = chrono::Utc::now() - chrono::Duration::hours(1);
    let point = |n| json!({"tagId":"PIPE.PRESSURE","ts":now+chrono::Duration::seconds(n),"value":n,"quality":"uncertain"});
    let batch = json!({"reason":"仪表恢复","points":(1..=101).map(point).collect::<Vec<_>>()});
    call(&app, "o", "POST", &url, batch.clone(), 403).await;
    call(&app, "a", "POST", &url, batch.clone(), 428).await;
    assert_eq!(
        call(&app, "a", "POST", &url, batch, 200).await["inserted"],
        101
    );
    for points in [
        json!([point(0), point(1)]),
        json!([point(0), point(0)]),
        json!([point(7200)]),
    ] {
        call(
            &app,
            "a",
            "POST",
            &url,
            json!({"reason":"冲突","points":points}),
            400,
        )
        .await;
    }
    let mut q = json!({"tagIds":["PIPE.PRESSURE"],"start":now,"end":now+chrono::Duration::minutes(3),"quality":"uncertain"});
    let first = call(&app, "o", "POST", &details, q.clone(), 200).await;
    assert_eq!(first["rows"].as_array().unwrap().len(), 100);
    assert_eq!(first["rows"][0]["value"], 1);
    q["cursor"] = first["next"].clone();
    let next = call(&app, "o", "POST", &details, q, 200).await;
    assert_eq!(next["rows"][0]["value"], 101);
    assert!(next["next"].is_null());
    let usage = call(
        &app,
        "o",
        "GET",
        &format!("/api/archive/usage?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert!(
        usage
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["tagId"] == "PIPE.PRESSURE" && v["points"].as_i64().unwrap() >= 101)
    );
}

#[tokio::test]
async fn trend_requests_are_scoped_read_only_and_validated() {
    let app = build_app(&config()).await.unwrap();
    let req =
        json!({"tagIds":["a","b"],"start":"2023-01-01T00:00:00Z","end":"2024-02-01T00:00:00Z"});
    let path = format!("/api/history/query?projectId={B}");
    let report = call(&app, "v", "POST", &path, req.clone(), 200).await;
    assert_eq!(report["series"][1]["tagId"], "b");
    assert_eq!(report["series"][0]["stats"]["count"], 0);
    for endpoint in ["query", "details", "export"] {
        let route = format!("/api/history/{endpoint}");
        call(&app, "v", "POST", &route, req.clone(), 400).await;
        call(
            &app,
            "v",
            "POST",
            &format!("{route}?projectId={A}"),
            req.clone(),
            403,
        )
        .await;
        for (field, value) in [
            ("maxPoints", json!(50000)),
            ("end", req["start"].clone()),
            ("tagIds", json!(["a", "a"])),
            ("tagIds", json!(["a/b"])),
            ("tagIds", json!([])),
            (
                "tagIds",
                json!(["1", "2", "3", "4", "5", "6", "7", "8", "9"]),
            ),
        ] {
            let mut bad = req.clone();
            bad[field] = value;
            call(
                &app,
                "v",
                "POST",
                &format!("{route}?projectId={B}"),
                bad,
                400,
            )
            .await;
        }
    }
}

#[test]
fn sqlite_trend_and_csv_scan_the_entire_selected_window() {
    use scada_core::{TagPoint, TagQuality, TagValue};
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-trends-{}", uuid::Uuid::new_v4()));
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let storage = init_storage("sqlite", None, &cfg.data_dir).await.unwrap();
        let archive = scada_storage::Archive::open(storage, &cfg.data_dir)
            .await
            .unwrap();
        let start = Utc::now() - chrono::Duration::minutes(2);
        let end = start + chrono::Duration::seconds(10);
        let sample = |ms: i64, id: &str, value: TagValue| TagPoint {
            details: None,
            raw_value: None,
            tag_id: id.to_string(),
            ts: start + chrono::Duration::milliseconds(ms),
            value,
            quality: TagQuality::Good,
        };
        let mut points: Vec<_> = (-1..=10001)
            .map(|i| sample(i, "flow", TagValue::Int(if i == 2 { 100000 } else { i })))
            .collect();
        points.push(sample(
            0,
            "=text",
            TagValue::String("=a,\"b\"\n换行".into()),
        ));
        archive.sink(B).submit(points).await;
        archive
            .sink(A)
            .submit(vec![sample(0, "flow", TagValue::Int(-9000))])
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            for p in [A, B] {
                while json!(archive.status(p).await.unwrap())["pendingPoints"] != 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }
        })
        .await
        .unwrap();
        drop(archive);
        let app = build_app(&cfg).await.unwrap();
        let req = json!({"tagIds":["flow","=text"],"start":start,"end":end,"maxPoints":64});
        let report = call(
            &app,
            "v",
            "POST",
            &format!("/api/history/query?projectId={B}"),
            req.clone(),
            200,
        )
        .await;
        let flow = &report["series"][0];
        assert_eq!(flow["stats"]["count"], 10001);
        assert_eq!(flow["stats"]["min"], 0.0);
        assert_eq!(flow["stats"]["max"], 100000.0);
        assert!(flow["points"].as_array().unwrap().len() <= 64);
        assert_eq!(report["series"][1]["stats"]["validCount"], 0);
        let request = Request::builder()
            .method("POST")
            .uri(format!("/api/history/export?projectId={B}"))
            .header("Authorization", format!("Bearer {}", "v".repeat(32)))
            .header("Content-Type", "application/json")
            .body(Body::from(req.to_string()))
            .unwrap();
        let res = app.oneshot(request).await.unwrap();
        assert_eq!(res.status(), 200);
        assert!(
            res.headers()["content-type"]
                .to_str()
                .unwrap()
                .starts_with("text/csv")
        );
        let csv = String::from_utf8(to_bytes(res.into_body(), 2_000_000).await.unwrap().to_vec())
            .unwrap();
        assert!(csv.starts_with("\u{feff}tag_id,timestamp_utc,value,quality\r\n"));
        assert_eq!(csv.matches("\"flow\",").count(), 10001);
        assert!(csv.contains(",100000,good\r\n"));
        assert!(csv.contains("\"'=text\","));
        assert!(csv.contains("\"'=a,\"\"b\"\"\n换行\",good"));
    });
    test_support::remove_test_dir(&cfg.data_dir);
}

fn trace_rule() -> Value {
    json!({"id":"trace","name":"自动模式报警","tagId":"MEM.AUTO_MODE","condition":"eq_bool",
        "threshold":0,"severity":"critical","delaySecs":0,"deadband":0,"message":"检查自动模式","enabled":true})
}

#[tokio::test]
async fn alarm_auth_suppression_history_and_linked_audit() {
    let app = build_app(&config()).await.unwrap();
    let path = |route: &str| format!("/api/{route}?projectId={A}");
    let create = path("alarm-rules");
    let suppress = path("alarm-rules/trace/suppress");
    let release = path("alarm-rules/trace/release");
    let write = path("tags/MEM.AUTO_MODE/write");
    let history = path("alarms/history");
    let mut r = trace_rule();
    for (field, value) in [
        ("delaySecs", json!(-1)),
        ("deadband", json!(-1)),
        ("threshold", json!(2)),
        ("threshold", Value::Null),
    ] {
        let mut invalid = r.clone();
        invalid[field] = value;
        call(&app, "a", "POST", &create, invalid, 400).await;
    }
    call(&app, "a", "POST", &create, r.clone(), 201).await;
    let hold = json!({"reason":"检修","durationSecs":300,"operator":"fake"});
    call(&app, "o", "POST", &suppress, hold.clone(), 403).await;
    call(
        &app,
        "a",
        "POST",
        &suppress,
        json!({"reason":" ","durationSecs":60}),
        400,
    )
    .await;
    let saved = call(&app, "a", "POST", &suppress, hold, 200).await;
    assert_eq!(saved["suppression"]["operator"], "engineer");
    r["suppression"] = Value::Null;
    assert_eq!(
        call(&app, "a", "POST", &create, r, 201).await["suppression"],
        saved["suppression"]
    );
    call(&app, "o", "POST", &write, json!({"value":false}), 200).await;
    assert_eq!(
        call(&app, "o", "GET", &history, Value::Null, 200).await["stats"]["total"],
        0
    );
    call(&app, "a", "POST", &release, Value::Null, 200).await;
    let first = call(&app, "o", "GET", &history, Value::Null, 200).await;
    let id = first["events"][0]["id"].as_str().unwrap();
    let ack = path(&format!("alarms/{id}/ack"));
    call(&app, "o", "POST", &write, json!({"value":true}), 200).await;
    call(&app, "o", "POST", &write, json!({"value":false}), 200).await;
    let event = call(
        &app,
        "o",
        "POST",
        &ack,
        json!({"operator":"fake","note":"现场核实"}),
        200,
    )
    .await;
    assert_eq!(event["state"], "cleared_acked");
    assert_eq!(event["ackedBy"], "alice");
    assert_eq!(event["detail"]["ackNote"], "现场核实");
    assert_eq!(
        call(&app, "a", "POST", &ack, json!({"note":"replacement"}), 200).await,
        event
    );
    let paged = call(
        &app,
        "o",
        "GET",
        &format!("{history}&pageSize=1&severity=critical&ruleId=trace"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(paged["events"].as_array().unwrap().len(), 1);
    assert_eq!(paged["stats"]["total"], 2);
    assert_eq!(paged["stats"]["unacked"], 1);
    assert_eq!(paged["stats"]["active"], 1);
    assert_eq!(paged["stats"]["severity"]["critical"], 2);
    assert_eq!(paged["stats"]["states"]["cleared_acked"], 1);
    assert_eq!(paged["stats"]["topRules"][0][0], "trace");
    let filtered = call(
        &app,
        "o",
        "GET",
        &format!("{history}&state=cleared_acked&keyword=alice"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(filtered["events"][0]["id"], id);
    assert_eq!(filtered["stats"]["total"], 1);
    call(&app, "v", "GET", &history, Value::Null, 403).await;
    assert_eq!(
        call(
            &app,
            "v",
            "GET",
            &format!("/api/alarms/history?projectId={B}"),
            Value::Null,
            200
        )
        .await["stats"]["total"],
        0
    );
    call(
        &app,
        "a",
        "GET",
        &format!("{history}&pageSize=999"),
        Value::Null,
        400,
    )
    .await;
    let audits = call(
        &app,
        "o",
        "GET",
        &format!("/api/audits?projectId={A}&eventId={id}&ruleId=trace"),
        Value::Null,
        200,
    )
    .await;
    let audits = audits.as_array().unwrap();
    for action in [
        "save_alarm_rule",
        "suppress_alarm",
        "release_alarm",
        "ack_alarm",
    ] {
        assert!(
            audits
                .iter()
                .any(|a| a["action"] == action && a["success"] == true)
        );
    }
    assert!(audits.iter().any(|a| a["operator"] == "alice"
        && a["action"] == "suppress_alarm"
        && a["success"] == false
        && a["payload"]["ruleId"] == "trace"));
    assert!(audits.iter().any(|a| a["operator"] == "alice"
        && a["payload"]["eventId"] == id
        && a["payload"]["note"] == "现场核实"));
}

#[test]
fn sqlite_closed_events_suppression_and_linked_audits_survive_restart() {
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-events-{}", uuid::Uuid::new_v4()));
    let path = |route: &str| format!("/api/{route}?projectId={A}");
    let write = path("tags/MEM.AUTO_MODE/write");
    let history = path("alarms/history");
    let id = tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        call(&app, "a", "POST", &path("alarm-rules"), trace_rule(), 201).await;
        call(&app, "o", "POST", &write, json!({"value":false}), 200).await;
        let report = call(&app, "a", "GET", &history, Value::Null, 200).await;
        let id = report["events"][0]["id"].as_str().unwrap().to_string();
        call(
            &app,
            "o",
            "POST",
            &path(&format!("alarms/{id}/ack")),
            json!({"note":"OK"}),
            200,
        )
        .await;
        call(&app, "o", "POST", &write, json!({"value":true}), 200).await;
        call(
            &app,
            "a",
            "POST",
            &path("alarm-rules/trace/suppress"),
            json!({"reason":"检修","durationSecs":600}),
            200,
        )
        .await;
        id
    });
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        call(&app, "o", "POST", &write, json!({"value":false}), 200).await;
        let report = call(
            &app,
            "o",
            "GET",
            &format!("{history}&tagId=MEM.AUTO_MODE"),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(report["stats"]["total"], 1);
        let event = &report["events"][0];
        assert_eq!(event["id"], id);
        assert_eq!(event["state"], "cleared_acked");
        assert_eq!(event["detail"]["ackNote"], "OK");
        assert_eq!(event["detail"]["rule"]["threshold"], 0.0);
        assert_eq!(event["detail"]["clearReason"], "recovered");
        let ts = event["triggeredAt"].as_str().unwrap();
        let exact = call(
            &app,
            "a",
            "GET",
            &format!("{history}&start={ts}&end={ts}"),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(exact["stats"]["total"], 1);
        let logs = call(
            &app,
            "a",
            "GET",
            &format!("/api/audits?projectId={A}&eventId={id}"),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(logs.as_array().unwrap().len(), 1);
        assert_eq!(logs[0]["operator"], "alice");
    });
    test_support::remove_test_dir(&cfg.data_dir);
}

async fn raw(
    app: &Router,
    token: &str,
    method: &str,
    path: &str,
    body: &Value,
    confirmation: Option<&str>,
) -> axum::response::Response {
    let mut builder = Request::builder()
        .uri(path)
        .method(method)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json");
    if let Some(key) = confirmation {
        builder = builder.header("X-Scada-Confirm", key)
    }
    app.clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap()
}
async fn read_json(res: axum::response::Response) -> Value {
    serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap()
}

const USERS: &str = "/api/security/users";
fn account_policy() -> Value {
    json!({"role":"operator","enabled":true,"allProjects":false,"projects":[A],"allWrites":false,
        "projectWrites":{A.to_string():["MEM.AUTO_MODE"]}})
}
#[tokio::test]
async fn managed_account_scope_write_rotation_and_audit() {
    let app = build_app(&config()).await.unwrap();
    let path = format!("{USERS}/worker");
    let policy = account_policy();
    let create = json!({"name":"worker","policy":policy});
    call(&app, "o", "GET", USERS, Value::Null, 403).await;
    call(&app, "o", "POST", USERS, create.clone(), 403).await;
    call(
        &app,
        "a",
        "DELETE",
        &format!("{USERS}/engineer"),
        Value::Null,
        403,
    )
    .await;
    call(
        &app,
        "a",
        "DELETE",
        &format!("{USERS}/alice"),
        Value::Null,
        403,
    )
    .await;
    let result = call(&app, "a", "POST", USERS, create.clone(), 201).await;
    let token = result["token"].as_str().unwrap();
    assert_eq!(token.len(), 64);
    call(&app, "a", "POST", USERS, create, 400).await;
    let users = call(&app, "a", "GET", USERS, Value::Null, 200).await;
    assert!(!users.to_string().contains(token) && !users.to_string().contains("digest"));
    let write = format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}");
    let data = json!({"value":false});
    call(&app, token, "POST", &write, data.clone(), 200).await;
    call(
        &app,
        token,
        "POST",
        &write.replace("MEM.AUTO_MODE", "SHARED.PLANT_SETPOINT"),
        json!({"value":0.5}),
        403,
    )
    .await;
    call(
        &app,
        token,
        "GET",
        &format!("/api/tags?projectId={B}"),
        Value::Null,
        403,
    )
    .await;
    let mut wider = policy.clone();
    wider["projects"] = json!([A, B]);
    let mut tag = default_tags()
        .into_iter()
        .find(|t| t.id == "MEM.AUTO_MODE")
        .unwrap();
    tag.project_id = Some(B);
    call(
        &app,
        "a",
        "POST",
        &format!("/api/tags?projectId={B}"),
        json!(tag),
        201,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/start"),
        Value::Null,
        200,
    )
    .await;
    call(&app, "a", "PUT", &path, wider, 200).await;
    call(
        &app,
        token,
        "GET",
        &format!("/api/tags?projectId={B}"),
        Value::Null,
        200,
    )
    .await;
    call(
        &app,
        token,
        "POST",
        &write.replace(&A.to_string(), &B.to_string()),
        data,
        403,
    )
    .await;
    let mut admin = policy.clone();
    admin["role"] = json!("admin");
    call(&app, "a", "PUT", &path, admin, 200).await;
    call(&app, token, "GET", USERS, Value::Null, 403).await;
    call(&app, token, "GET", "/api/security/audits", Value::Null, 403).await;
    call(
        &app,
        token,
        "POST",
        "/api/projects",
        json!({"name":"other"}),
        403,
    )
    .await;
    let rotated = call(
        &app,
        "a",
        "POST",
        &format!("{path}/rotate"),
        Value::Null,
        200,
    )
    .await;
    let new = rotated["token"].as_str().unwrap();
    assert_ne!(token, new);
    call(&app, token, "GET", "/api/session", Value::Null, 401).await;
    call(&app, new, "GET", "/api/session", Value::Null, 200).await;
    let mut disabled = policy.clone();
    disabled["enabled"] = json!(false);
    call(&app, "a", "PUT", &path, disabled, 200).await;
    call(&app, new, "GET", "/api/session", Value::Null, 401).await;
    call(&app, "a", "PUT", &path, policy, 200).await;
    call(&app, new, "GET", "/api/session", Value::Null, 200).await;
    call(&app, "a", "DELETE", &path, Value::Null, 200).await;
    call(&app, new, "GET", "/api/session", Value::Null, 401).await;
    let logs = call(&app, "a", "GET", "/api/security/audits", Value::Null, 200).await;
    assert!(
        !logs.to_string().contains(token)
            && !logs.to_string().contains(new)
            && !logs.to_string().contains("digest")
    );
    assert!(
        logs.as_array()
            .unwrap()
            .iter()
            .any(|a| a["action"] == "update_user" && a["payload"]["after"]["enabled"] == false)
    );
}

#[tokio::test(start_paused = true)]
async fn confirmation_is_bound_single_use_and_expires() {
    let app = build_app(&config()).await.unwrap();
    let path = format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}");
    let body = json!({"value":false});
    let challenge = || call(&app, "o", "POST", &path, body.clone(), 428);
    let token = "o".repeat(32);
    let read = || call(&app, "o", "GET", "/api/projects", Value::Null, 200);
    let key = challenge().await;
    let logs = call(
        &app,
        "o",
        "GET",
        &format!("/api/audits?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert!(logs.as_array().unwrap().is_empty());
    let res = raw(
        &app,
        &token,
        "POST",
        &path,
        &json!({"value":true}),
        key["confirmation"].as_str(),
    )
    .await;
    assert_eq!(res.status(), 409);
    assert_eq!(
        raw(
            &app,
            &token,
            "POST",
            &path,
            &body,
            key["confirmation"].as_str()
        )
        .await
        .status(),
        409
    );
    let key = challenge().await;
    assert_eq!(
        raw(
            &app,
            &"a".repeat(32),
            "POST",
            &path,
            &body,
            key["confirmation"].as_str()
        )
        .await
        .status(),
        409
    );
    let key = challenge().await;
    tokio::time::advance(std::time::Duration::from_secs(61)).await;
    assert_eq!(
        raw(
            &app,
            &token,
            "POST",
            &path,
            &body,
            key["confirmation"].as_str()
        )
        .await
        .status(),
        409
    );
    let key = challenge().await;
    for expected in [200, 409] {
        assert_eq!(
            raw(
                &app,
                &token,
                "POST",
                &path,
                &body,
                key["confirmation"].as_str()
            )
            .await
            .status(),
            expected
        );
    }
    assert_eq!(read().await.as_array().unwrap().len(), 1);
}
#[tokio::test]
async fn account_edit_revokes_existing_live_connection() {
    let app = build_app(&config()).await.unwrap();
    let result = call(
        &app,
        "a",
        "POST",
        USERS,
        json!({"name":"worker","policy":account_policy()}),
        201,
    )
    .await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let (mut socket, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
    socket
        .send(Message::text(
            json!({"op":"auth","token":result["token"],"projectId":A}).to_string(),
        ))
        .await
        .unwrap();
    assert_eq!(
        socket.next().await.unwrap().unwrap().to_text().unwrap(),
        r#"{"op":"ready"}"#
    );
    call(
        &app,
        "a",
        "DELETE",
        &format!("{USERS}/worker"),
        Value::Null,
        200,
    )
    .await;
    let closed = tokio::time::timeout(std::time::Duration::from_secs(2), socket.next())
        .await
        .unwrap();
    assert!(matches!(closed, Some(Ok(Message::Close(_)))));
    server.abort();
}

#[test]
fn sqlite_account_restart_and_filtered_audit_csv() {
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-security-{}", uuid::Uuid::new_v4()));
    let token = tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        call(
            &app,
            "a",
            "POST",
            "/api/security/roles",
            json!({"name":"dispatch","description":"dispatch","permissions":["lifecycle"],"screenAccess":{A.to_string():{}}}),
            200,
        )
        .await;
        let mut policy = account_policy();
        policy["customRoles"] = json!(["dispatch"]);
        call(
            &app,
            "a",
            "POST",
            USERS,
            json!({"name":"dispatcher","policy":policy,"password":"sample-test-password"}),
            201,
        )
        .await;
        let created = call(
            &app,
            "a",
            "POST",
            USERS,
            json!({"name":"worker","policy":account_policy()}),
            201,
        )
        .await;
        created["token"].as_str().unwrap().to_owned()
    });
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        let write = format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}");
        let login = call(
            &app,
            "v",
            "POST",
            "/api/session/login",
            json!({"username":"dispatcher","password":"sample-test-password"}),
            200,
        )
        .await;
        let identity = call(
            &app,
            login["token"].as_str().unwrap(),
            "GET",
            "/api/session",
            Value::Null,
            200,
        )
        .await;
        assert_eq!(identity["customRoles"], json!(["dispatch"]));
        assert_eq!(identity["restrictedProjects"], json!([A]));
        assert_eq!(
            call(
                &app,
                login["token"].as_str().unwrap(),
                "GET",
                &format!("/api/screens?projectId={A}"),
                Value::Null,
                200
            )
            .await,
            json!([])
        );
        assert!(
            identity["permissions"]
                .as_array()
                .unwrap()
                .contains(&json!("lifecycle"))
        );
        for flag in [false, true] {
            call(&app, &token, "POST", &write, json!({"value":flag}), 200).await;
        }
        let q = format!(
            "projectId={A}&operator=worker&action=write_tag&target=AUTO_MODE&success=true&limit=1"
        );
        let page = call(
            &app,
            &token,
            "GET",
            &format!("/api/audits?{q}"),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(page[0]["payload"]["value"], true);
        let older = call(
            &app,
            &token,
            "GET",
            &format!("/api/audits?{q}&beforeId={}", page[0]["id"]),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(older[0]["payload"]["value"], false);
        let res = raw(
            &app,
            &token,
            "GET",
            &format!("/api/audits/export?{q}"),
            &Value::Null,
            None,
        )
        .await;
        assert_eq!(res.status(), 200);
        let csv = String::from_utf8(
            to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap();
        assert_eq!(csv.lines().count(), 3);
        assert!(csv.contains("worker") && !csv.contains(&token));
        let admin = call(
            &app,
            "a",
            "GET",
            "/api/security/audits?action=create_user",
            Value::Null,
            200,
        )
        .await;
        assert_eq!(admin[0]["payload"]["account"], "worker");
        call(
            &app,
            &token,
            "GET",
            &format!("/api/audits/export?projectId={B}"),
            Value::Null,
            403,
        )
        .await;
    });
    test_support::remove_test_dir(&cfg.data_dir);
}

#[tokio::test]
async fn project_package_validation_and_scope() {
    let app = build_app(&config()).await.unwrap();
    let base = format!("/api/projects/{A}");
    let export = format!("{base}/package");
    call(&app, "o", "GET", &export, json!(null), 403).await;
    let mut data = call(&app, "a", "GET", &export, json!(null), 200).await;
    let report = call(
        &app,
        "a",
        "POST",
        &format!("{base}/validate"),
        json!({}),
        200,
    )
    .await;
    assert_eq!(report["errors"], 0, "{report}");
    let versions = format!("{base}/versions");
    let release = call(
        &app,
        "a",
        "POST",
        &versions,
        json!({"kind":"release","note":"首版"}),
        200,
    )
    .await;
    let id = release["id"].as_str().unwrap();
    call(
        &app,
        "a",
        "GET",
        &format!("/api/projects/{B}/versions/{id}"),
        json!(null),
        404,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("{versions}/{id}/restore"),
        json!({}),
        428,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("{versions}/{id}/restore"),
        json!({}),
        400,
    )
    .await;
    let import = "/api/projects/import";
    call(
        &app,
        "o",
        "POST",
        import,
        json!({"package":data,"preview":false}),
        403,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        import,
        json!({"package":data,"preview":false}),
        400,
    )
    .await;
    data["screens"][0]["content"]["nodes"][0]["animation"] =
        json!({"visibleTagId":"gone", "tagId":"motion_missing"});
    data["project"]["settings"]["recipes"] =
        json!([{"id":"bad","name":"异常","params":[{"tagId":"missing"}]}]);
    data["alarmRules"][0]["tagId"] = json!("absent");
    data["tags"][0]["projectId"] = json!(B);
    data["project"]["settings"]["startPageId"] = json!("no_page");
    let check = call(
        &app,
        "a",
        "POST",
        import,
        json!({"package":data,"preview":true}),
        200,
    )
    .await;
    assert!(check["report"]["errors"].as_u64().unwrap() >= 5, "{check}");
    assert!(
        check["report"].to_string().contains("motion_missing"),
        "{check}"
    );
    call(
        &app,
        "a",
        "POST",
        import,
        json!({"package":data,"preview":false,"name":"broken"}),
        400,
    )
    .await;
    assert_eq!(
        call(&app, "a", "GET", "/api/projects", json!(null), 200)
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn sqlite_package_roundtrip_restore_after_restart() {
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-package-{}", uuid::Uuid::new_v4()));
    let (base, version, copy) = tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        let data = call(
            &app,
            "a",
            "GET",
            &format!("/api/projects/{A}/package"),
            json!(null),
            200,
        )
        .await;
        let project = call(
            &app,
            "a",
            "POST",
            "/api/projects/import",
            json!({"package":data,"name":"副本","preview":false}),
            201,
        )
        .await;
        assert_eq!(project["status"], "stopped");
        let base = format!("/api/projects/{}", project["id"].as_str().unwrap());
        let copy = call(
            &app,
            "a",
            "GET",
            &format!("{base}/package"),
            json!(null),
            200,
        )
        .await;
        for k in ["devices", "tags", "alarmRules", "screens"] {
            assert_eq!(
                data[k].as_array().unwrap().len(),
                copy[k].as_array().unwrap().len()
            );
            for item in copy[k].as_array().unwrap() {
                assert_eq!(item["projectId"], project["id"]);
            }
        }
        let screens = copy["screens"].as_array().unwrap();
        assert_ne!(
            project["settings"]["startPageId"],
            data["project"]["settings"]["startPageId"]
        );
        assert!(
            screens
                .iter()
                .any(|s| s["id"] == project["settings"]["startPageId"])
        );
        for screen in screens {
            for n in screen["content"]["nodes"].as_array().unwrap() {
                if let Some(target) = n["props"].get("targetScreenId") {
                    assert!(screens.iter().any(|s| &s["id"] == target));
                }
            }
        }
        let version = call(
            &app,
            "a",
            "POST",
            &format!("{base}/versions"),
            json!({"kind":"manual","note":"baseline"}),
            200,
        )
        .await;
        call(&app, "a", "PUT", &base, json!({"name":"已修改"}), 200).await;
        call(
            &app,
            "a",
            "POST",
            &format!("/api/screens?projectId={}", project["id"].as_str().unwrap()),
            json!({"name":"extra"}),
            201,
        )
        .await;
        (base, version, copy)
    });
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        let url = format!("{base}/versions");
        call(
            &app,
            "a",
            "POST",
            &format!("{url}/{}/restore", version["id"].as_str().unwrap()),
            json!({}),
            200,
        )
        .await;
        let restored = call(
            &app,
            "a",
            "GET",
            &format!("{base}/package"),
            json!(null),
            200,
        )
        .await;
        for k in ["screens", "devices", "tags", "alarmRules"] {
            assert_eq!(restored[k], copy[k]);
        }
        assert_eq!(restored["project"]["name"], "副本");
        let versions = call(&app, "a", "GET", &url, json!(null), 200).await;
        assert_eq!(versions[0]["kind"], "restore");
        assert_eq!(versions[1]["kind"], "auto");
        for (i, action) in [(0, "project_restore"), (1, "PUT /api/projects/{id}")] {
            let key = versions[i]["id"].as_str().unwrap();
            let logs = call(
                &app,
                "a",
                "GET",
                &format!(
                    "/api/audits?projectId={}&versionId={key}",
                    copy["project"]["id"].as_str().unwrap()
                ),
                Value::Null,
                200,
            )
            .await;
            assert_eq!(logs[0]["action"], action);
            assert_eq!(logs[0]["payload"]["backupVersionId"], key);
            assert_eq!(logs[0]["operator"], "engineer");
        }
        let undo = call(
            &app,
            "a",
            "GET",
            &format!("{url}/{}", versions[0]["id"].as_str().unwrap()),
            json!(null),
            200,
        )
        .await;
        assert_eq!(undo["project"]["name"], "已修改");
        assert_eq!(undo["screens"].as_array().unwrap().len(), 3);
    });
    let _ = std::fs::remove_dir_all(cfg.data_dir);
}

#[tokio::test]
async fn audit_csv_spans_multiple_pages_and_does_not_log_credentials() {
    let app = build_app(&config()).await.unwrap();
    let path = "/api/security/audits";
    for _ in 0..253 {
        call(&app, "x", "GET", "/api/session", Value::Null, 401).await;
    }
    call(&app, "a", "GET", "/api/session", Value::Null, 200).await;
    let token = "a".repeat(32);
    let response = raw(
        &app,
        &token,
        "GET",
        &format!("{path}/export?success=false&action=session_check"),
        &Value::Null,
        None,
    )
    .await;
    assert_eq!(response.status(), 200);
    let csv = String::from_utf8(
        to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert_eq!(csv.lines().count(), 254);
    assert!(!csv.contains(&"x".repeat(32)) && !csv.contains(&token));
    assert_eq!(
        csv.lines()
            .skip(1)
            .map(|line| line.split(',').next().unwrap())
            .collect::<std::collections::HashSet<_>>()
            .len(),
        253
    );
    let logs = call(
        &app,
        "a",
        "GET",
        &format!("{path}?action=export_audit"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(logs[0]["operator"], "engineer");
    call(
        &app,
        "a",
        "GET",
        &format!("{path}?start=2026-02-01T00:00:00Z&end=2026-01-01T00:00:00Z"),
        Value::Null,
        400,
    )
    .await;
}

#[tokio::test(start_paused = true)]
async fn project_auto_versions_are_bounded_and_releases_are_checked() {
    let app = build_app(&config()).await.unwrap();
    let base = format!("/api/projects/{B}");
    let url = format!("{base}/versions");
    call(
        &app,
        "a",
        "POST",
        &url,
        json!({"kind":"release","note":"保留此版本"}),
        200,
    )
    .await;
    for i in 0..12 {
        call(
            &app,
            "a",
            "PUT",
            &base,
            json!({"name":format!("工程{i}")}),
            200,
        )
        .await;
        tokio::time::advance(std::time::Duration::from_secs(901)).await;
    }
    let rows = call(&app, "a", "GET", &url, json!(null), 200).await;
    assert_eq!(rows.as_array().unwrap().len(), 11);
    assert_eq!(rows[10]["kind"], "release");
    let mut draft = call(
        &app,
        "a",
        "POST",
        &format!("/api/screens?projectId={B}"),
        json!({"name":"工艺图"}),
        201,
    )
    .await;
    draft["content"]["nodes"] = json!([{"id":"x","name":"泵","type":"pump","props":{},"x":0,"y":0,"width":50,"height":50,"tagId":"missing"}]);
    let check = call(
        &app,
        "a",
        "POST",
        &format!("{base}/validate"),
        json!({"screen":draft}),
        200,
    )
    .await;
    assert_eq!(check["errors"], 1);
    let saved = call(
        &app,
        "a",
        "POST",
        &format!("{base}/validate"),
        json!({}),
        200,
    )
    .await;
    assert_eq!(saved["errors"], 0);
    call(
        &app,
        "a",
        "PUT",
        &base,
        json!({"name":"无效配置","settings":{"startPageId":"missing"}}),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &url,
        json!({"kind":"release","note":"拒绝"}),
        400,
    )
    .await;
}

#[tokio::test]
async fn project_restore_replaces_all_definitions_without_restarting() {
    let app = build_app(&config()).await.unwrap();
    let base = format!("/api/projects/{A}");
    let versions = format!("{base}/versions");
    call(&app, "a", "POST", &format!("{base}/stop"), json!({}), 200).await;
    let original = call(
        &app,
        "a",
        "GET",
        &format!("{base}/package"),
        json!(null),
        200,
    )
    .await;
    let snapshot = call(
        &app,
        "a",
        "POST",
        &versions,
        json!({"kind":"manual","note":"设备原始配置"}),
        200,
    )
    .await;
    let rule = original["alarmRules"][0]["id"].as_str().unwrap();
    call(
        &app,
        "a",
        "DELETE",
        &format!("/api/alarm-rules/{rule}?projectId={A}"),
        json!(null),
        204,
    )
    .await;
    call(
        &app,
        "a",
        "DELETE",
        &format!("/api/devices/modbus_plc_01?projectId={A}"),
        json!(null),
        204,
    )
    .await;
    let mut t = original["tags"][0].clone();
    t["id"] = json!("EXTRA");
    t["scope"] = json!("internal");
    call(
        &app,
        "a",
        "POST",
        &format!("/api/tags?projectId={A}"),
        t,
        201,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("{versions}/{}/restore", snapshot["id"].as_str().unwrap()),
        json!({}),
        200,
    )
    .await;
    let data = call(
        &app,
        "a",
        "GET",
        &format!("{base}/package"),
        json!(null),
        200,
    )
    .await;
    assert_eq!(data["project"]["status"], "stopped");
    for k in ["devices", "tags", "alarmRules", "screens"] {
        assert_eq!(original[k], data[k]);
    }
}

#[tokio::test]
async fn publication_conflicts_and_rollback_audits_are_scoped_to_one_version() {
    let app = build_app(&config()).await.unwrap();
    let base = format!("/api/projects/{B}");
    let versions = format!("{base}/versions");
    let overview = format!("{versions}?overview=true");
    let original = call(&app, "a", "GET", &overview, Value::Null, 200).await;
    let release = json!({"kind":"release","note":"验收","expectedRevision":original["revision"]});
    call(&app, "a", "POST", &versions, release.clone(), 428).await;
    let first = call(&app, "a", "POST", &versions, release.clone(), 200).await;
    let id = first["id"].as_str().unwrap();
    assert_eq!(first["releaseNo"], 1);
    assert_eq!(first["revision"], original["revision"]);
    call(&app, "a", "PUT", &base, json!({"name":"变更后"}), 200).await;
    call(&app, "a", "POST", &versions, release, 409).await;
    let stale = format!(
        "{versions}/{id}/restore?expectedRevision={}",
        original["revision"].as_str().unwrap()
    );
    call(&app, "a", "POST", &stale, json!({}), 409).await;
    let changed = call(&app, "a", "GET", &overview, Value::Null, 200).await;
    assert_eq!(changed["versions"].as_array().unwrap().len(), 2);
    assert_eq!(changed["versions"][0]["kind"], "auto");
    assert_eq!(changed["versions"][0]["author"], "engineer");
    let restore = format!(
        "{versions}/{id}/restore?expectedRevision={}",
        changed["revision"].as_str().unwrap()
    );
    call(&app, "a", "POST", &restore, json!({}), 200).await;
    let restored = call(&app, "a", "GET", &overview, Value::Null, 200).await;
    assert_eq!(restored["revision"], original["revision"]);
    assert_eq!(restored["running"], false);
    let backup = &restored["versions"][0];
    assert_eq!(backup["revision"], changed["revision"]);
    let logs = call(
        &app,
        "a",
        "GET",
        &format!("/api/audits?projectId={B}&versionId={id}"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(logs[0]["action"], "project_restore");
    assert_eq!(logs[0]["payload"]["backupVersionId"], backup["id"]);
    assert_eq!(logs[1]["success"], false);
    assert_eq!(logs[2]["action"], "project_release");
    assert_eq!(logs[2]["payload"]["confirmed"], true);
    assert_eq!(logs.as_array().unwrap().len(), 3);
    let another = call(
        &app,
        "a",
        "POST",
        &versions,
        json!({"kind":"release","note":"复验"}),
        200,
    )
    .await;
    assert_eq!(another["releaseNo"], 2);
}

fn local_tag(id: &str) -> Value {
    let mut t = json!(
        default_tags()
            .into_iter()
            .find(|t| t.id == "MEM.AUTO_MODE")
            .unwrap()
    );
    t["projectId"] = json!(B);
    t["id"] = json!(id);
    t["dataType"] = json!("float");
    t["initialValue"] = json!(2);
    t["retain"] = json!(true);
    t
}
fn formula_tag(id: &str, expression: &str) -> Value {
    let mut t = local_tag(id);
    t["scope"] = json!("calculated");
    t["deviceId"] = json!("calculated");
    t["initialValue"] = Value::Null;
    t["retain"] = json!(false);
    t["writable"] = json!(false);
    t["expression"] = json!(expression);
    t["archive"] = json!(true);
    t
}
async fn variable_point(app: &Router, id: &str) -> Value {
    let tags = call(
        app,
        "a",
        "GET",
        &format!("/api/tags?projectId={B}"),
        json!(null),
        200,
    )
    .await;
    tags.as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap()["current"]
        .clone()
}
#[tokio::test]
async fn variable_preview_atomic_edits_and_references() {
    let app = build_app(&config()).await.unwrap();
    let batch = format!("/api/tags/batch?projectId={B}");
    let refs = format!("/api/tags/I/references?projectId={B}");
    let tags = json!([formula_tag("C", "[I] * 3"), local_tag("I")]);
    let trial = call(
        &app,
        "a",
        "POST",
        &format!("/api/calculations/preview?projectId={B}"),
        json!({"id":"C","tags":tags,"removed":[]}),
        200,
    )
    .await;
    assert_eq!(trial["value"], 6.);
    assert_eq!(
        call(
            &app,
            "a",
            "GET",
            &format!("/api/tags?projectId={B}"),
            Value::Null,
            200
        )
        .await,
        json!([])
    );
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!({"tags":tags,"removed":[]}),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/start"),
        json!({}),
        200,
    )
    .await;
    assert_eq!(variable_point(&app, "C").await["value"], 6.);
    call(
        &app,
        "a",
        "POST",
        &format!("/api/tags/C/write?projectId={B}"),
        json!({"value":99}),
        403,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!([formula_tag("C", "[C]")]),
        400,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!({"tags":[],"removed":["I"]}),
        400,
    )
    .await;
    assert_eq!(variable_point(&app, "C").await["value"], 6.);
    let mut wrong = local_tag("wrong");
    wrong["initialValue"] = json!("text");
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!({"tags":[wrong],"removed":["I","C"]}),
        400,
    )
    .await;
    assert_eq!(variable_point(&app, "C").await["value"], 6.);
    call(&app, "o", "GET", &refs, json!(null), 403).await;
    let settings = json!({"scripts":[{"name":"check","id":"s","code":"scada.readTags(['I', 'I2']);\nscada.writeTag('I',1);"}],"recipes":[{"id":"r","name":"r","params":[{"tagId":"I","value":"2"}]}]});
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/projects/{B}"),
        json!({"name":"Local","settings":settings}),
        200,
    )
    .await;
    let list = call(&app, "a", "GET", &refs, json!(null), 200).await;
    assert_eq!(list.as_array().unwrap().len(), 4, "{list}");
    assert_eq!(
        list.as_array()
            .unwrap()
            .iter()
            .filter(|x| x["write"] == true)
            .count(),
        2
    );
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!({"tags":[],"removed":["I","C"]}),
        400,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/projects/{B}"),
        json!({"name":"Local","settings":{}}),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!({"tags":[local_tag("J"),formula_tag("C","[J] + 1")],"removed":["I"]}),
        200,
    )
    .await;
    assert_eq!(variable_point(&app, "C").await["value"], 3.);
    let seed_refs = call(
        &app,
        "a",
        "GET",
        &format!("/api/tags/PIPE.PRESSURE/references?projectId={A}"),
        json!(null),
        200,
    )
    .await;
    assert!(seed_refs.to_string().contains("画面") && seed_refs.to_string().contains("报警"));
    call(
        &app,
        "a",
        "DELETE",
        &format!("/api/devices/sim_station_01?projectId={A}"),
        json!(null),
        400,
    )
    .await;
}

#[tokio::test]
async fn preview_reports_transitive_dependencies_and_faults_without_side_effects() {
    let app = build_app(&config()).await.unwrap();
    let preview = format!("/api/calculations/preview?projectId={B}");
    let mut output = formula_tag("OUT", "round([RAW] + [I])");
    output["dataType"] = json!("uint16");
    let mut tags = json!([
        local_tag("I"),
        formula_tag("RAW", "scale([I], 0, 4, 0, 100)"),
        output,
        formula_tag("NEXT", "[OUT]+1"),
        formula_tag("LAST", "[NEXT]+[OUT]"),
        formula_tag("OTHER", "1/0")
    ]);
    let trial = call(
        &app,
        "a",
        "POST",
        &preview,
        json!({"id":"OUT","tags":tags,"removed":[]}),
        200,
    )
    .await;
    assert_eq!(trial["value"], 52);
    assert_eq!(trial["inputs"], json!(["I", "RAW"]));
    assert_eq!(trial["order"], json!(["RAW", "OUT"]));
    assert_eq!(trial["affected"], json!(["NEXT", "LAST"]));
    assert!(trial["message"].is_null());

    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={B}"),
        tags.clone(),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/start"),
        json!({}),
        200,
    )
    .await;
    assert_eq!(variable_point(&app, "OUT").await["value"], trial["value"]);
    let dependencies = format!("/api/tags/I/dependencies?projectId={B}");
    let graph = call(&app, "a", "GET", &dependencies, Value::Null, 200).await;
    assert_eq!(graph["affected"], json!(["RAW", "OUT", "NEXT", "LAST"]));
    assert_eq!(graph["inputs"], json!([]));
    call(&app, "o", "GET", &dependencies, Value::Null, 403).await;
    call(&app, "v", "GET", &dependencies, Value::Null, 200).await;
    let saved = call(
        &app,
        "a",
        "GET",
        &format!("/api/tags/OUT/dependencies?projectId={B}"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(saved["order"], trial["order"]);
    assert_eq!(saved["affected"], trial["affected"]);
    tags[1]["expression"] = json!("1 / ([I] - 2)");
    let bad = call(
        &app,
        "a",
        "POST",
        &preview,
        json!({"id":"OUT","tags":tags,"removed":[]}),
        200,
    )
    .await;
    assert_eq!(bad["quality"], "bad");
    assert_eq!(bad["message"], "RAW：除数不能为零");
    assert!(bad["value"].is_null());
    assert_eq!(variable_point(&app, "OUT").await["value"], 52);
    call(
        &app,
        "a",
        "POST",
        &preview,
        json!({"id":"OUT","tags":[local_tag("I"),local_tag("I")],"removed":[]}),
        400,
    )
    .await;
}

#[tokio::test]
async fn processing_preview_total_recovery_and_dependents() {
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-process-{}", uuid::Uuid::new_v4()));
    let app = build_app(&cfg).await.unwrap();
    let mut target = formula_tag("T", "[I]");
    target["retain"] = json!(true);
    target["processing"] = json!([{"kind":"pulse","threshold":5,"initial":10,"increment":2,"edge":"rising","gapMs":60000}]);
    let batch = format!("/api/tags/batch?projectId={B}");
    let base = format!("/api/projects/{B}");
    call(
        &app,
        "a",
        "PUT",
        &batch,
        json!([local_tag("I"), target, formula_tag("D", "[T]*3")]),
        200,
    )
    .await;
    call(&app, "a", "POST", &format!("{base}/start"), json!({}), 200).await;
    let preview = format!("/api/processing/preview?projectId={B}");
    let v = call(
        &app,
        "a",
        "POST",
        &preview,
        json!({"tag":target,"values":[0,8,8,0,9,null,8],"intervalMs":100}),
        200,
    )
    .await;
    assert_eq!(v[4]["value"], 14.);
    assert_eq!(v[6]["value"], 14.);
    assert_eq!(variable_point(&app, "T").await["value"], 10.);
    call(
        &app,
        "a",
        "POST",
        &format!("/api/tags/I/write?projectId={B}"),
        json!({"value":7}),
        200,
    )
    .await;
    assert_eq!(variable_point(&app, "D").await["value"], 36.);
    call(&app, "a", "POST", &format!("{base}/stop"), json!({}), 200).await;
    call(&app, "a", "POST", &format!("{base}/start"), json!({}), 200).await;
    assert_eq!(variable_point(&app, "T").await["value"], 12.);
    call(&app, "a", "POST", &format!("{base}/stop"), json!({}), 200).await;
    drop(app);
    let _ = std::fs::remove_dir_all(cfg.data_dir);
}

#[test]
fn sqlite_retained_internal_and_computed_restart() {
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-variables-{}", uuid::Uuid::new_v4()));
    let batch = format!("/api/tags/batch?projectId={B}");
    let base = format!("/api/projects/{B}");
    let write = format!("/api/tags/I/write?projectId={B}");
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        call(
            &app,
            "a",
            "PUT",
            &batch,
            json!([local_tag("I"), formula_tag("C", "[I] * 2")]),
            200,
        )
        .await;
        call(&app, "a", "POST", &format!("{base}/start"), json!({}), 200).await;
        assert_eq!(variable_point(&app, "C").await["value"], 4.);
        call(&app, "a", "POST", &write, json!({"value":7}), 200).await;
        assert_eq!(variable_point(&app, "C").await["value"], 14.);
        let package = call(
            &app,
            "a",
            "GET",
            &format!("{base}/package"),
            json!(null),
            200,
        )
        .await;
        let copy = call(
            &app,
            "a",
            "POST",
            "/api/projects/import",
            json!({"name":"副本","package":package,"preview":false}),
            201,
        )
        .await;
        let id = copy["id"].as_str().unwrap();
        call(
            &app,
            "a",
            "POST",
            &format!("/api/projects/{id}/start"),
            json!({}),
            200,
        )
        .await;
        let list = call(
            &app,
            "a",
            "GET",
            &format!("/api/tags?projectId={id}"),
            json!(null),
            200,
        )
        .await;
        assert_eq!(list[0]["current"]["value"], 4.);
    });
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        assert_eq!(variable_point(&app, "I").await["value"], 7);
        assert_eq!(variable_point(&app, "C").await["value"], 14.);
        call(&app, "a", "POST", &format!("{base}/stop"), json!({}), 200).await;
        let preview = format!("/api/calculations/preview?projectId={B}");
        let trial = call(
            &app,
            "a",
            "POST",
            &preview,
            json!({"id":"C","tags":[],"removed":[]}),
            200,
        )
        .await;
        assert_eq!(trial["value"], 14.);
        assert!(variable_point(&app, "C").await.is_null());
        let mut t = local_tag("I");
        t["dataType"] = json!("float32");
        let converted = call(
            &app,
            "a",
            "POST",
            &preview,
            json!({"id":"C","tags":[t],"removed":[]}),
            200,
        )
        .await;
        assert_eq!(converted["value"], 4.);
        call(&app, "a", "PUT", &batch, json!([t]), 200).await;
        call(&app, "a", "POST", &format!("{base}/start"), json!({}), 200).await;
        assert_eq!(variable_point(&app, "C").await["value"], 4.);
        call(&app, "a", "POST", &write, json!({"value":0.1}), 200).await;
        assert_eq!(
            variable_point(&app, "C").await["value"],
            2. * 0.1_f32 as f64
        );
        t["initialValue"] = json!(0);
        t["maxValue"] = json!(0.1);
        call(&app, "a", "PUT", &batch, json!([t]), 200).await;
        call(&app, "a", "POST", &format!("{base}/stop"), json!({}), 200).await;
        call(&app, "a", "POST", &format!("{base}/start"), json!({}), 200).await;
        assert_eq!(
            variable_point(&app, "C").await["value"],
            2. * 0.1_f32 as f64
        );
        t["retain"] = json!(false);
        call(&app, "a", "PUT", &batch, json!([t]), 200).await;
        call(&app, "a", "POST", &format!("{base}/stop"), json!({}), 200).await;
        assert!(variable_point(&app, "C").await.is_null());
        t["retain"] = json!(true);
        call(&app, "a", "PUT", &batch, json!([t]), 200).await;
        call(&app, "a", "POST", &format!("{base}/start"), json!({}), 200).await;
        assert_eq!(variable_point(&app, "C").await["value"], 0.);
    });
    let _ = std::fs::remove_dir_all(cfg.data_dir);
}

#[tokio::test]
async fn device_templates_resolve_instance_references_and_protect_masters() {
    let app = build_app(&config()).await.unwrap();
    let base = format!("/api/projects/{A}");
    let mut project = call(
        &app,
        "a",
        "GET",
        &format!("{base}/package"),
        json!(null),
        200,
    )
    .await["project"]
        .clone();
    let run = "${Device}.RUN";
    let amps = "${Device}.CURRENT";
    let fault = "${Device}.FAULT";
    project["settings"]["deviceTemplates"] = json!([{
        "id":"motor","name":"通用泵","version":1,"width":100,"height":100,
        "fields":[{"pattern":run,"label":"运行","role":"switch"},
            {"pattern":amps,"label":"电流","role":"monitor"},
            {"pattern":fault,"label":"故障","role":"monitor"}],
        "nodes":[{"type":"pump","name":"泵","id":"p","tagId":run,"x":0,"y":0,"width":100,"height":100,
            "animation":{"blinkTagId":fault},"props":{"faultTagId":fault,"tagIds":[amps]}}]
    }]);
    let update = |p: &serde_json::Value| json!({"name":p["name"],"settings":p["settings"]});
    call(&app, "a", "PUT", &base, update(&project), 200).await;
    let instance = |id: &str, overrides: serde_json::Value| {
        json!({
            "type":"component","id":id,"name":id,"x":0,"y":0,"width":100,"height":100,
            "props":{"templateId":"motor","device":id,"overrides":overrides}
        })
    };
    let mut draft = call(&app,"a","POST",&format!("/api/screens?projectId={A}"),
        json!({"name":"泵实例","content":{"nodes":[instance("PUMP01", json!({})), instance("PUMP02", json!({(fault):"PUMP01.FAULT"}))]}}),201).await;
    let screen = draft["id"].as_str().unwrap();
    let access =
        json!({A.to_string():{screen:{"defaultAccess":"view","nodes":{"PUMP01":"operate"}}}});
    call(
        &app,
        "a",
        "POST",
        "/api/security/roles",
        json!({"name":"pump","description":"","permissions":[],"screenAccess":access}),
        200,
    )
    .await;
    let mut policy = account_policy();
    policy["customRoles"] = json!(["pump"]);
    policy["allWrites"] = json!(true);
    policy["projectWrites"] = json!({});
    let account = call(
        &app,
        "a",
        "POST",
        USERS,
        json!({"name":"pumpUser","policy":policy}),
        201,
    )
    .await;
    let token = account["token"].as_str().unwrap();
    let url = |tag: &str, node: &str| {
        format!("/api/tags/{tag}/write?projectId={A}&screenId={screen}&nodeId={node}")
    };
    call(
        &app,
        token,
        "POST",
        &url("PUMP01.RUN", "PUMP01"),
        json!({"value":true}),
        200,
    )
    .await;
    call(
        &app,
        token,
        "POST",
        &url("PUMP02.RUN", "PUMP01"),
        json!({"value":true}),
        403,
    )
    .await;
    call(
        &app,
        token,
        "POST",
        &url("PUMP02.RUN", "PUMP02"),
        json!({"value":true}),
        403,
    )
    .await;
    call(
        &app,
        token,
        "POST",
        &url("PUMP01.CURRENT", "PUMP01"),
        json!({"value":1}),
        403,
    )
    .await;
    let validate = format!("{base}/validate");
    let report = call(&app, "a", "POST", &validate, json!({}), 200).await;
    assert_eq!(report["errors"], 0, "{report}");
    for (tag, write, count) in [
        ("PUMP02.RUN", true, 1),
        ("PUMP01.FAULT", false, 2),
        ("PUMP01.CURRENT", false, 1),
    ] {
        let refs = call(
            &app,
            "a",
            "GET",
            &format!("/api/tags/{tag}/references?projectId={A}"),
            json!(null),
            200,
        )
        .await;
        assert_eq!(
            refs.as_array()
                .unwrap()
                .iter()
                .filter(
                    |v| v["write"] == write && v["location"].as_str().unwrap().contains("泵实例")
                )
                .count(),
            count
        );
    }
    let mut invalid = project.clone();
    invalid["settings"]["deviceTemplates"] = json!([]);
    call(&app, "a", "PUT", &base, update(&invalid), 400).await;
    let mut invalid = project.clone();
    invalid["settings"]["deviceTemplates"][0]["nodes"][0]["type"] = json!("component");
    call(&app, "a", "PUT", &base, update(&invalid), 400).await;
    let mut invalid = project.clone();
    invalid["settings"]["deviceTemplates"][0]["fields"][1]["role"] = json!("setpoint");
    call(&app, "a", "PUT", &base, update(&invalid), 400).await;
    draft["content"]["nodes"][0]["props"]["overrides"] =
        json!({(run):"PUMP01.FREQ",(amps):"UNKNOWN"});
    let bad = call(&app, "a", "POST", &validate, json!({"screen":draft}), 200).await;
    assert_eq!(bad["errors"], 2, "{bad}");
    let mut package = call(
        &app,
        "a",
        "GET",
        &format!("{base}/package"),
        json!(null),
        200,
    )
    .await;
    assert_eq!(
        package["project"]["settings"]["deviceTemplates"],
        project["settings"]["deviceTemplates"]
    );
    package["project"]["settings"]["deviceTemplates"][0]["nodes"][0]["events"] =
        json!([{"trigger":"click","action":"write_tag","tagId":amps}]);
    let check = call(
        &app,
        "a",
        "POST",
        "/api/projects/import",
        json!({"package":package,"preview":true}),
        200,
    )
    .await;
    assert!(check.to_string().contains("测点只读"), "{check}");
}

#[tokio::test]
async fn automation_isolated_debug_permissions_and_deadlines() {
    let app = build_app(&config()).await.unwrap();
    let endpoint = |kind: &str| format!("/api/automation/{kind}?projectId={B}");
    let debug = endpoint("debug");
    let run = endpoint("run");
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={B}"),
        json!([local_tag("I"), local_tag("J")]),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/start"),
        json!({}),
        200,
    )
    .await;
    let mut script = json!({"id":"m","name":"manual","code":"globalThis.temp=3; scada.log(typeof fetch,typeof process,typeof window); await scada.writeTag('I', scada.readTag('I')+3);","writeTags":["I"]});
    call(&app, "v", "POST", &debug, script.clone(), 403).await;
    let trial = call(&app, "a", "POST", &debug, script.clone(), 200).await;
    assert_eq!(trial["success"], true, "{trial}");
    assert_eq!(trial["lines"][0], "undefined undefined undefined");
    assert_eq!(trial["writes"][0], json!(["I", 5]));
    assert_eq!(variable_point(&app, "I").await["value"], 2);
    let result = call(&app, "a", "POST", &run, script.clone(), 200).await;
    assert_eq!(result["applied"], 1, "{result}");
    assert_eq!(variable_point(&app, "I").await["value"], 5);
    script["code"] = json!(
        "scada.log(typeof temp);scada.log((await scada.queryAudits(1)).length);scada.log((await scada.queryHistory('I',15)).length)"
    );
    let result = call(&app, "a", "POST", &debug, script.clone(), 200).await;
    assert_eq!(result["lines"][0], "undefined", "{result}");
    assert_eq!(result["success"], true, "{result}");
    script["readTags"] = json!(["I"]);
    for body in [
        "scada.readTag('J')",
        "await scada.writeTag('I',9);scada.writeTag('J',2)",
        "await scada.writeTag('I',9);throw Error('halt')",
        "const x = ;",
        "scada.queryAudits(1)",
    ] {
        script["code"] = json!(body);
        let result = call(&app, "a", "POST", &run, script.clone(), 200).await;
        assert_eq!(result["success"], false, "{result}");
        assert_eq!(result["applied"], 0);
    }
    script["code"] = json!("scada.writeTag('I',10);while(true){}");
    script["timeoutMs"] = json!(40);
    let result = call(&app, "a", "POST", &run, script, 200).await;
    assert!(
        result["error"].as_str().unwrap().contains("超时"),
        "{result}"
    );
    assert_eq!(variable_point(&app, "I").await["value"], 5);
}

#[tokio::test]
async fn automation_lifecycle_change_interval_and_alarm() {
    let app = build_app(&config()).await.unwrap();
    let project = format!("/api/projects/{B}");
    let status = format!("/api/automation/status?projectId={B}");
    let mut input = local_tag("I");
    input["deadband"] = json!(100);
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={B}"),
        json!([input, local_tag("J")]),
        200,
    )
    .await;
    let mut rule = trace_rule();
    rule["tagId"] = json!("I");
    rule["condition"] = json!("gt");
    rule["threshold"] = json!(6);
    call(
        &app,
        "a",
        "POST",
        &format!("/api/alarm-rules?projectId={B}"),
        rule,
        201,
    )
    .await;
    let tasks = json!([
        {"id":"start","name":"start","trigger":"start","enabled":true,"owner":"forged","code":"scada.writeTag('I',7)","writeTags":["I"]},
        {"id":"end","name":"end","trigger":"stop","enabled":true,"code":"scada.writeTag('J',11)","writeTags":["J"]},
        {"id":"change","name":"change","trigger":"change","enabled":true,"tagId":"I","code":"scada.log(scada.event.previous.value,scada.event.point.value)"},
        {"id":"alarm","name":"alarm","trigger":"alarm","ruleId":"trace","alarmState":"active_unacked","enabled":true,"code":"scada.log(scada.event.alarm.ruleId)"},
        {"id":"tick","name":"tick","trigger":"interval","intervalMs":100,"enabled":true,"code":"scada.log('tick')"}
    ]);
    let saved = call(
        &app,
        "a",
        "PUT",
        &project,
        json!({"name":"tasks","settings":{"scripts":tasks}}),
        200,
    )
    .await;
    assert_eq!(saved["settings"]["scripts"][0]["owner"], "engineer");
    for _ in 0..2 {
        call(
            &app,
            "a",
            "POST",
            &format!("{project}/start"),
            json!({}),
            200,
        )
        .await;
    }
    assert_eq!(variable_point(&app, "I").await["value"], 7);
    let mut observed = Value::Null;
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        observed = call(&app, "a", "GET", &status, Value::Null, 200).await;
        if [2, 3, 4]
            .iter()
            .all(|&i: &usize| observed["tasks"][i]["stats"]["runs"].as_u64().unwrap_or(0) >= 1)
        {
            break;
        }
    }
    assert_eq!(observed["tasks"][0]["stats"]["runs"], 1, "{observed}");
    for line in ["2 7", "trace", "tick"] {
        assert!(
            observed["logs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["lines"][0] == line),
            "{observed}"
        );
    }
    call(
        &app,
        "a",
        "POST",
        &format!("{project}/stop"),
        json!({}),
        200,
    )
    .await;
    let stopped = call(&app, "a", "GET", &status, Value::Null, 200).await;
    assert_eq!(stopped["scheduled"], false);
    assert_eq!(stopped["logs"][0]["trigger"], "stop");
    assert_eq!(stopped["logs"][0]["applied"], 1);
    tokio::time::sleep(std::time::Duration::from_millis(165)).await;
    assert_eq!(
        stopped,
        call(&app, "a", "GET", &status, Value::Null, 200).await
    );
    call(
        &app,
        "a",
        "POST",
        &format!("{project}/start"),
        json!({}),
        200,
    )
    .await;
    assert_eq!(variable_point(&app, "J").await["value"], 11);
}

#[tokio::test]
async fn automation_authority_hot_reload_and_audits() {
    let mut cfg = config();
    let mut users: Value = serde_json::from_str(cfg.users.as_deref().unwrap()).unwrap();
    users.as_array_mut().unwrap().push(json!({"name":"limited","role":"admin","projects":[B],"writeTags":["J"],"token":"r".repeat(32)}));
    cfg.users = Some(users.to_string());
    let app = build_app(&cfg).await.unwrap();
    let project = format!("/api/projects/{B}");
    let status = format!("/api/automation/status?projectId={B}");
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={B}"),
        json!([local_tag("I"), local_tag("J")]),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("{project}/start"),
        json!({}),
        200,
    )
    .await;
    let mut task = json!({"id":"sample","name":"sample","enabled":true,"owner":"engineer","trigger":"interval","intervalMs":100,
      "code":"scada.writeTag('I',10)","writeTags":["I"]});
    let settings = |s: &Value| json!({"name":"automation","settings":{"scripts":[s]}});
    call(&app, "r", "PUT", &project, settings(&task), 403).await;
    let denied = call(
        &app,
        "r",
        "POST",
        &format!("/api/automation/run?projectId={B}"),
        task.clone(),
        200,
    )
    .await;
    assert_eq!(denied["success"], false);
    assert_eq!(variable_point(&app, "I").await["value"], 2);
    let audits = call(
        &app,
        "a",
        "GET",
        &format!("/api/audits?projectId={B}&action=script_run"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(audits[0]["success"], false, "{audits}");
    task["writeTags"] = json!(["J"]);
    task["code"] =
        json!("scada.log(scada.event.type);scada.writeTag('J',scada.event.point?.value ?? 9)");
    let mut preview = task.clone();
    preview["sample"] = json!({"type":"change","point":{"value":22}});
    let trial = call(
        &app,
        "r",
        "POST",
        &format!("/api/automation/debug?projectId={B}"),
        preview,
        200,
    )
    .await;
    assert_eq!(trial["lines"][0], "change", "{trial}");
    assert_eq!(trial["writes"][0][1], 22);
    assert_eq!(variable_point(&app, "J").await["value"], 2);
    let saved = call(&app, "r", "PUT", &project, settings(&task), 200).await;
    assert_eq!(saved["settings"]["scripts"][0]["owner"], "limited");
    for _ in 0..50 {
        if variable_point(&app, "J").await["value"] == 9 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(variable_point(&app, "J").await["value"], 9);
    let mut broken = task.clone();
    broken["code"] = json!("const bad = ;");
    call(&app, "r", "PUT", &project, settings(&broken), 400).await;
    assert_eq!(
        call(&app, "a", "GET", &status, Value::Null, 200).await["scheduled"],
        true
    );
    let package = call(
        &app,
        "a",
        "GET",
        &format!("{project}/package"),
        Value::Null,
        200,
    )
    .await;
    let copy = call(
        &app,
        "a",
        "POST",
        "/api/projects/import",
        json!({"name":"import","package":package,"preview":false}),
        201,
    )
    .await;
    assert!(copy["settings"]["scripts"][0]["enabled"].is_null());
    assert!(copy["settings"]["scripts"][0]["owner"].is_null());
    task["enabled"] = json!(false);
    call(&app, "r", "PUT", &project, settings(&task), 200).await;
    assert_eq!(
        call(&app, "a", "GET", &status, Value::Null, 200).await["scheduled"],
        false
    );
}

#[test]
fn unattended_server_restores_running_projects_and_drains_history() {
    use std::time::Duration;
    let mut cfg = config();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-svc-{}", uuid::Uuid::new_v4()));
    cfg.storage_mode = "sqlite".into();
    let first = lock_engine(&cfg).unwrap();
    assert!(lock_engine(&cfg).is_err());
    drop(first);
    for _ in 0..2 {
        let lease = lock_engine(&cfg).unwrap();
        let start = Utc::now();
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let (ready, started) = tokio::sync::oneshot::channel();
            let (stop, stopped) = tokio::sync::oneshot::channel();
            let host = serve_until(
                cfg.clone(),
                |addr| {
                    assert!(addr.port() > 0);
                    ready.send(()).unwrap();
                    Ok(())
                },
                async {
                    stopped.await.unwrap();
                },
            );
            // No HTTP requests or WebSocket subscribers are needed for acquisition.
            let check = async {
                started.await.unwrap();
                let store = init_storage("sqlite", None, &cfg.data_dir).await.unwrap();
                let saved = store.list_projects().await.unwrap();
                assert!(saved.iter().any(|p| p.id == A && p.status == "running"));
                assert!(saved.iter().any(|p| p.id == B && p.status == "stopped"));
                tokio::time::timeout(Duration::from_secs(15), async {
                    loop {
                        let rows = store
                            .query_history(A, "TANK01.LEVEL", start, Utc::now(), 10)
                            .await
                            .unwrap();
                        if rows.len() >= 2 {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                })
                .await
                .expect("no fresh samples without clients");
                stop.send(()).unwrap();
            };
            let (result, _) = tokio::join!(host, check);
            result.unwrap();
        });
        drop(lease);
    }
    test_support::remove_test_dir(&cfg.data_dir);
}

#[tokio::test]
async fn local_password_login_is_opt_in_and_loopback_only() {
    let mut cfg = config();
    let mut verifier = [7u8; 48];
    let (salt, key) = verifier.split_at_mut(16);
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        std::num::NonZeroU32::new(600_000).unwrap(),
        salt,
        b"fixture-password",
        key,
    );
    cfg.local_admin = Some(verifier.iter().map(|v| format!("{v:02x}")).collect());
    let login = |host: &str, password: &str| {
        Request::post("/api/session/password")
            .header("host", host)
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"username":"admin","password":password}).to_string(),
            ))
            .unwrap()
    };
    let explicit = build_app(&cfg).await.unwrap();
    assert_eq!(
        explicit
            .oneshot(login("localhost", "fixture-password"))
            .await
            .unwrap()
            .status(),
        404
    );
    cfg.users = None;
    cfg.bind_addr = "0.0.0.0:8080".into();
    assert!(cfg.local_token().is_err());
    assert!(build_app(&cfg).await.is_err());
    cfg.bind_addr = "127.0.0.1:0".into();
    assert!(cfg.local_token().unwrap().is_none());
    let app = build_app(&cfg).await.unwrap();
    assert_eq!(
        app.clone()
            .oneshot(login("external.example", "fixture-password"))
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        app.clone()
            .oneshot(login("localhost", "wrong"))
            .await
            .unwrap()
            .status(),
        401
    );
    let response = app
        .clone()
        .oneshot(login("localhost:5173", "fixture-password"))
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body = read_json(response).await;
    let token = body["token"].as_str().unwrap();
    let user = call(&app, token, "GET", "/api/session", Value::Null, 200).await;
    assert_eq!(user["name"], "admin");
    assert_eq!(user["role"], "admin");
    let restarted = build_app(&cfg).await.unwrap();
    call(&restarted, token, "GET", "/api/session", Value::Null, 401).await;
}

async fn latest_recipe(app: &Router, project: uuid::Uuid) -> Value {
    for _ in 0..180 {
        let data = call(
            app,
            "a",
            "GET",
            &format!("/api/recipes/runs?projectId={project}"),
            Value::Null,
            200,
        )
        .await;
        if !data["runs"][0]["finishedAt"].is_null() {
            return data["runs"][0].clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("recipe did not finish");
}
fn recipe_command(epoch: &Value, action: &str, version: &Value, source: &Value) -> Value {
    json!({"epoch":epoch,"requestId":uuid::Uuid::new_v4(),"recipeId":"blend","versionId":version,"action":action,"sourceId":source})
}
#[tokio::test]
async fn recipe_version_validation_dispatch_and_restore() {
    let app = build_app(&config()).await.unwrap();
    let project = format!("/api/projects/{B}");
    let path = format!("/api/recipes/runs?projectId={B}");
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={B}"),
        json!([local_tag("I"), local_tag("J")]),
        200,
    )
    .await;
    let mut cfg = json!({"name":"工艺","settings":{"recipes":[{"id":"blend","name":"混合","params":[
      {"tagId":"I","value":"4.5","group":"流量","max":5},{"tagId":"J","value":"8"}]}],
      "scripts":[{"id":"done","name":"after","enabled":true,"trigger":"recipe","recipeId":"blend","code":"scada.log(scada.event.status)"}]}});
    for bad in [
        json!({"tagId":"I","value":3}),
        json!({"tagId":"J","value":"NaN"}),
        json!({"tagId":"J","value":8,"max":5}),
    ] {
        let mut invalid = cfg.clone();
        invalid["settings"]["recipes"][0]["params"][1] = bad;
        call(&app, "a", "PUT", &project, invalid, 400).await;
    }
    let saved = call(&app, "a", "PUT", &project, cfg.clone(), 200).await;
    let old = &saved["settings"]["recipeVersions"][0]["id"];
    cfg["settings"] = saved["settings"].clone();
    cfg["settings"]["recipes"][0]["params"][1]["value"] = json!("7");
    let saved = call(&app, "a", "PUT", &project, cfg.clone(), 200).await;
    let versions = &saved["settings"]["recipeVersions"];
    assert_eq!(versions[0]["recipe"]["params"][1]["value"], "8");
    assert_eq!(versions[1]["number"], 2);
    let ver = &versions[1]["id"];
    let epoch = &json!(0);
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "apply", ver, &Value::Null),
        400,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("{project}/start"),
        json!({}),
        200,
    )
    .await;
    let preview = call(
        &app,
        "a",
        "GET",
        &format!("/api/recipes/blend/preview?projectId={B}"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(preview["items"][0]["before"], 2);
    let epoch = &preview["epoch"];
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(&json!(987654), "apply", ver, &Value::Null),
        400,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "apply", old, &Value::Null),
        400,
    )
    .await;
    let cmd = recipe_command(epoch, "apply", ver, &Value::Null);
    call(&app, "v", "POST", &path, cmd.clone(), 403).await;
    call(&app, "a", "POST", &path, cmd.clone(), 202).await;
    let run = latest_recipe(&app, B).await;
    assert_eq!(run["status"], "success", "{run}");
    assert_eq!(run["items"][0]["actual"], 4.5);
    assert_eq!(variable_point(&app, "J").await["value"], 7.);
    call(&app, "a", "POST", &path, cmd, 400).await;
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "restore", ver, &run["id"]),
        202,
    )
    .await;
    let restored = latest_recipe(&app, B).await;
    assert_eq!(restored["status"], "success", "{restored}");
    assert_eq!(variable_point(&app, "I").await["value"], 2);
    let logs = call(
        &app,
        "a",
        "GET",
        &format!("/api/automation/status?projectId={B}"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(logs["logs"][0]["lines"][0], "success", "{logs}");
    let audits = call(
        &app,
        "a",
        "GET",
        &format!("/api/audits?projectId={B}&action=recipe_item"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(audits.as_array().unwrap().len(), 4);
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "apply", ver, &Value::Null),
        202,
    )
    .await;
    let run = latest_recipe(&app, B).await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/tags/I/write?projectId={B}"),
        json!({"value":10}),
        200,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "restore", ver, &run["id"]),
        400,
    )
    .await;
    assert_eq!(variable_point(&app, "I").await["value"], 10);
}

#[tokio::test]
async fn recipe_failed_feedback_retries_and_alarms() {
    let app = build_app(&config()).await.unwrap();
    let path = format!("/api/recipes/runs?projectId={A}");
    let cfg = json!({"name":"仿真","settings":{"recipes":[{"id":"blend","name":"阀门反馈","timeoutMs":1250,"retries":1,"params":[
        {"tagId":"SHARED.PLANT_SETPOINT","value":"0.64"},
        {"tagId":"PUMP01.RUN","value":false,"readbackTagId":"VALVE01.OPEN"},
        {"tagId":"MEM.AUTO_MODE","value":false}]}]}});
    let saved = call(&app, "a", "PUT", &format!("/api/projects/{A}"), cfg, 200).await;
    let ver = &saved["settings"]["recipeVersions"][0]["id"];
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    let preview = call(
        &app,
        "a",
        "GET",
        &format!("/api/recipes/blend/preview?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    let epoch = &preview["epoch"];
    let cmd = recipe_command(epoch, "apply", ver, &Value::Null);
    call(&app, "o", "POST", &path, cmd.clone(), 403).await;
    call(&app, "a", "POST", &path, cmd, 202).await;
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "apply", ver, &Value::Null),
        400,
    )
    .await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}"),
        json!({"value":false}),
        403,
    )
    .await;
    let run = latest_recipe(&app, A).await;
    assert_eq!(run["status"], "failed", "{run}");
    assert_eq!(run["items"][1]["attempts"], 2, "{run}");
    assert_eq!(run["items"][2]["status"], "skipped");
    assert!(run["alarmId"].is_string());
    let alarms = call(
        &app,
        "a",
        "GET",
        &format!("/api/alarms/active?projectId={A}"),
        Value::Null,
        200,
    )
    .await;
    assert!(
        alarms
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == run["alarmId"])
    );
    // Failure remains present. Manual retry must preserve the initial restore point.
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "retry", ver, &run["id"]),
        202,
    )
    .await;
    let retried = latest_recipe(&app, A).await;
    assert_eq!(retried["items"][0]["attempts"], 0);
    assert_eq!(retried["items"][0]["before"], run["items"][0]["before"]);
    assert_eq!(retried["items"][1]["attempts"], 2);
    assert_eq!(retried["items"][2]["status"], "skipped");
    call(
        &app,
        "a",
        "POST",
        &path,
        recipe_command(epoch, "restore", ver, &retried["id"]),
        202,
    )
    .await;
    let restored = latest_recipe(&app, A).await;
    assert_eq!(restored["items"][0]["actual"], run["items"][0]["before"]);
    assert_eq!(restored["status"], "success", "{restored}");
    assert_eq!(
        restored["items"][1]["attempts"], 1,
        "restore the command even when separate feedback was unchanged"
    );
    assert_eq!(restored["items"][2]["attempts"], 0);
}

#[test]
fn sqlite_recipe_versions_and_audits_persist_without_replay() {
    let mut cfg = config();
    cfg.storage_mode = "sqlite".into();
    cfg.data_dir = std::env::temp_dir().join(format!("scada-recipes-{}", uuid::Uuid::new_v4()));
    let path = format!("/api/recipes/runs?projectId={A}");
    let preview = format!("/api/recipes/blend/preview?projectId={A}");
    let saved = tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        let data = json!({"name":"仿真","settings":{"recipes":[{"id":"blend","name":"自动模式","params":[
            {"tagId":"MEM.AUTO_MODE","value":false}]}]}});
        let saved = call(&app,"a","PUT",&format!("/api/projects/{A}"),data,200).await;
        let settings = &saved["settings"];
        crate::recipes::validate_history(settings).unwrap();
        let mut malformed = settings.clone();
        malformed["recipeVersions"][0]["recipe"]["params"] = json!({});
        assert!(crate::recipes::validate_history(&malformed).is_err());
        let view = call(&app,"a","GET",&preview,Value::Null,200).await;
        call(&app,"a","POST",&path,recipe_command(&view["epoch"],"apply",&view["versionId"],&Value::Null),202).await;
        let run = latest_recipe(&app,A).await;
        assert_eq!(run["status"], "success", "{run}");
        run
    });
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let app = build_app(&cfg).await.unwrap();
        let view = call(&app, "a", "GET", &preview, Value::Null, 200).await;
        assert_eq!(view["versionId"], saved["versionId"]);
        let ledger = call(&app, "a", "GET", &path, Value::Null, 200).await;
        assert_eq!(ledger["runs"], json!([]));
        let audits = call(
            &app,
            "a",
            "GET",
            &format!("/api/audits?projectId={A}&action=recipe_result"),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(audits[0]["payload"]["runId"], saved["id"], "{audits}");
    });
    let _ = std::fs::remove_dir_all(&cfg.data_dir);
}

#[tokio::test]
async fn structure_preview_commit_and_group_membership() {
    let app = build_app(&config()).await.unwrap();
    let project = format!("/api/projects/{B}");
    let preview = format!("/api/tags/structure-preview?projectId={B}");
    let save = format!("/api/tags/batch?projectId={B}");
    let mut update = json!({"name":"组态","settings":{"udts":[{"id":"T","name":"Pump","fields":[
        {"name":"Run","offset":".0","dataType":"bool"},
        {"name":"Hz","offset":"+2","dataType":"float","archive":true,"unit":"Hz"}
    ]}]}});
    call(&app, "a", "PUT", &project, update.clone(), 200).await;
    let instance = json!({"typeId":"T","name":"P1","base":"","interval":500,"writable":true});
    let rows = call(&app, "a", "POST", &preview, instance.clone(), 200).await;
    assert_eq!(rows[0]["id"], "P1.Run");
    assert_eq!(rows[1]["archive"], true);
    let mut request = json!({"instance":instance,"tags":rows,"removed":[]});
    request["tags"][1]["unit"] = json!("bad");
    call(&app, "a", "PUT", &save, request.clone(), 400).await;
    request["tags"][1]["unit"] = json!("Hz");
    call(&app, "a", "PUT", &save, request.clone(), 200).await;
    call(&app, "a", "PUT", &save, request, 400).await;
    call(
        &app,
        "a",
        "PUT",
        &project,
        json!({"name":"组态","settings":{}}),
        400,
    )
    .await;
    update["settings"]["alarmGroups"] = json!([{"id":"a","name":"厂区"},{"id":"b","name":"泵站","parentId":"a","tagIds":["P1.Run"]}]);
    call(&app, "a", "PUT", &project, update.clone(), 200).await;
    call(
        &app,
        "a",
        "DELETE",
        &format!("/api/tags/P1.Run?projectId={B}"),
        Value::Null,
        400,
    )
    .await;
    update["settings"]["alarmGroups"][0]["parentId"] = json!("b");
    call(&app, "a", "PUT", &project, update, 400).await;
}

#[tokio::test]
async fn nested_alarm_group_filters_before_history_statistics() {
    let app = build_app(&config()).await.unwrap();
    let update = json!({"name":"分组","settings":{"alarmGroups":[{"id":"root","name":"总组"},
        {"id":"leaf","name":"启停","parentId":"root","tagIds":["MEM.AUTO_MODE"]},
        {"id":"empty","name":"其他","tagIds":[]}
    ]}});
    call(&app, "a", "PUT", &format!("/api/projects/{A}"), update, 200).await;
    call(
        &app,
        "a",
        "POST",
        &format!("/api/alarm-rules?projectId={A}"),
        trace_rule(),
        201,
    )
    .await;
    call(
        &app,
        "o",
        "POST",
        &format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}"),
        json!({"value":false}),
        200,
    )
    .await;
    for (id, n) in [("root", 1), ("leaf", 1), ("empty", 0)] {
        let rows = call(
            &app,
            "o",
            "GET",
            &format!("/api/alarms/history?projectId={A}&groupId={id}&ruleId=trace"),
            Value::Null,
            200,
        )
        .await;
        assert_eq!(rows["stats"]["total"], n);
        assert_eq!(rows["events"].as_array().unwrap().len(), n);
    }
    call(
        &app,
        "o",
        "GET",
        &format!("/api/alarms/history?projectId={A}&groupId=missing"),
        Value::Null,
        400,
    )
    .await;
}

#[test]
fn nested_arrays_use_relative_offsets_and_check_overlaps() {
    let mut cfg = crate::runtime::Config::default();
    let dev = default_devices().remove(1);
    let mut project = scada_core::seed::default_projects().remove(0);
    project.settings = json!({"udts":[{"id":"pump","name":"泵","fields":[{"name":"Run","dataType":"bool","offset":"+0.3"},{"name":"Temp","dataType":"float32","offset":"+1","arrayLen":2,"stride":2}]},{"id":"line","name":"产线","fields":[{"name":"Pump","dataType":"struct","typeId":"pump","offset":"+4","arrayLen":2,"stride":5}]}]});
    let instance:crate::engineering::Instance=serde_json::from_value(json!({"typeId":"line","name":"Line","deviceId":dev.id,"base":"2@hr:20","writable":false,"interval":500})).unwrap();
    cfg.devices.insert(dev.id.clone(), dev);
    let tags = instance.expand(&project, &cfg).unwrap();
    assert_eq!(tags[3].id, "Line.Pump[1].Run");
    assert_eq!(tags[3].address, "2@hr:29.3");
    assert_eq!(tags[5].address, "2@hr:32");
    project.settings["udts"][1]["fields"][0]["stride"] = json!(3);
    assert!(instance.expand(&project, &cfg).is_err());
}

#[test]
fn structure_expands_protocol_addresses_and_rejects_overlap() {
    let mut cfg = crate::runtime::Config::default();
    let mut dev = default_devices().remove(0);
    dev.driver_type = "modbus_tcp".into();
    dev.config = json!({"baseAddr":1});
    let mut project = scada_core::seed::default_projects().remove(0);
    project.settings = json!({"udts":[{"id":"T","name":"泵","fields":[
        {"name":"Run","offset":".15","dataType":"bool"},
        {"name":"Trip","offset":"+0.2","dataType":"bool"},
        {"name":"Freq","offset":"+1","dataType":"float32"},
        {"name":"Label","offset":"+3/8","dataType":"string"}
    ]}]});
    let instance = |base: &str, writable: bool| {
        serde_json::from_value::<crate::engineering::Instance>(
        json!({"typeId":"T","name":"泵01","deviceId":dev.id,"base":base,"writable":writable,"interval":500})
    ).unwrap()
    };
    cfg.devices.insert(dev.id.clone(), dev.clone());
    let tags = instance("hr:1", false).expand(&project, &cfg).unwrap();
    assert_eq!(
        tags.iter().map(|t| t.address.as_str()).collect::<Vec<_>>(),
        ["hr:1.15", "hr:1.2", "hr:2", "hr:4/8"]
    );
    for base in ["hr:0", "hr:65535", "hr:4294967295", "di:1"] {
        assert!(instance(base, false).expand(&project, &cfg).is_err());
    }
    assert!(instance("ir:1", true).expand(&project, &cfg).is_err());
    project.settings["udts"][0]["fields"][3]["offset"] = json!("+2/8");
    assert!(instance("hr:1", false).expand(&project, &cfg).is_err());
    cfg.devices.get_mut(&dev.id).unwrap().driver_type = "mqtt".into();
    let rows = instance("station/1", false).expand(&project, &cfg).unwrap();
    assert_eq!(rows[2].address, "station/1#Freq");
    assert!(instance("station/1", true).expand(&project, &cfg).is_err());
}

#[tokio::test]
async fn member_template_sync_preserves_manual_changes_and_rejects_stale_preview() {
    let app = build_app(&config()).await.unwrap();
    let project = format!("/api/projects/{B}");
    let preview = format!("/api/structures/preview?projectId={B}");
    let apply = format!("/api/structures/apply?projectId={B}");
    let alarms = format!("/api/alarm-rules?projectId={B}");
    let mut update = json!({"name":"组态","settings":{"udts":[{"id":"T","name":"Pump","fields":[
        {"name":"Run","offset":".0","dataType":"bool"},
        {"name":"Hz","offset":"+2","dataType":"float","archive":true,"unit":"Hz",
          "archiveTemplate":{"triggerMode":"cycle","archiveIntervalMs":1000,"retentionDays":30,"archiveDeadband":0,"enabled":true},
          "alarmTemplates":[{"id":"high","name":"{instance} {field} 高","condition":"gt","severity":"warning","message":"{tag} 超限","threshold":50,"deadband":1,"delaySecs":3,"enabled":true}]
        }
    ]}]}});
    let mut invalid = update.clone();
    invalid["settings"]["udts"][0]["fields"][1]["archiveTemplate"]["archiveIntervalMs"] = json!(10);
    call(&app, "a", "PUT", &project, invalid, 400).await;
    let mut invalid = update.clone();
    invalid["settings"]["udts"][0]["fields"][1]["alarmTemplates"][0]["condition"] =
        json!("eq_bool");
    call(&app, "a", "PUT", &project, invalid, 400).await;
    call(&app, "a", "PUT", &project, update.clone(), 200).await;
    let mut req = json!({"instance":{"typeId":"T","name":"P1","base":"","interval":500,"writable":true},"sync":false});
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    req["revision"] = plan["revision"].clone();
    call(&app, "v", "POST", &apply, req.clone(), 403).await;
    call(&app, "a", "POST", &apply, req.clone(), 200).await;
    req["sync"] = json!(true);
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    assert_eq!(plan["changes"], json!([]));
    let p = call(&app, "a", "GET", &project, Value::Null, 200).await;
    assert_eq!(
        p["settings"]["historyGroups"][0]["tagIds"],
        json!(["P1.Hz"])
    );
    update["settings"] = p["settings"].clone();
    update["settings"]["historyGroups"][0]["archiveDeadband"] = json!(0);
    call(&app, "a", "PUT", &project, update.clone(), 200).await;
    let unchanged = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    assert_eq!(unchanged["changes"], json!([]));
    let fields = &mut update["settings"]["udts"][0]["fields"];
    fields[1]["alarmTemplates"][0]["threshold"] = json!(60);
    fields[1]["archiveTemplate"]["enabled"] = json!(false);
    fields[0] = json!({"name":"Temp","offset":"+4","dataType":"float"});
    call(&app, "a", "PUT", &project, update.clone(), 200).await;
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    req["revision"] = plan["revision"].clone();
    req["selected"] = json!(["tag:P1.Temp", "archive:P1.Hz"]);
    let mut rule = call(&app, "a", "GET", &alarms, Value::Null, 200).await[0].clone();
    assert_eq!(rule["message"], "P1.Hz 超限");
    assert_eq!(rule["name"], "P1 Hz 高");
    rule["threshold"] = json!(55);
    call(&app, "a", "POST", &alarms, rule, 201).await;
    call(&app, "a", "POST", &apply, req.clone(), 400).await;
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    let changes = plan["changes"].as_array().unwrap();
    assert!(
        changes
            .iter()
            .any(|c| c["kind"] == "alarm" && c["conflict"] == true)
    );
    assert!(
        changes
            .iter()
            .any(|c| c["kind"] == "retired" && c["locked"] == true)
    );
    req["revision"] = plan["revision"].clone();
    call(&app, "a", "POST", &apply, req.clone(), 200).await;
    let tags = call(
        &app,
        "a",
        "GET",
        &format!("/api/tags?projectId={B}"),
        Value::Null,
        200,
    )
    .await;
    assert!(tags.as_array().unwrap().iter().any(|t| t["id"] == "P1.Run"));
    assert!(
        tags.as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "P1.Temp")
    );
    let rules = call(&app, "a", "GET", &alarms, Value::Null, 200).await;
    assert_eq!(rules[0]["threshold"], 55.0);
    update["settings"] =
        call(&app, "a", "GET", &project, Value::Null, 200).await["settings"].clone();
    assert_eq!(update["settings"]["historyGroups"][0]["enabled"], false);
    update["settings"]["udts"][0]["fields"][1]["alarmTemplates"] = json!([]);
    call(&app, "a", "PUT", &project, update, 200).await;
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    assert!(
        plan["changes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["kind"] == "alarm" && c["after"].is_null() && c["conflict"] == true)
    );
    req["revision"] = plan["revision"].clone();
    req["selected"] = json!(["udt:P1.Hz:high"]);
    call(&app, "a", "POST", &apply, req, 200).await;
    assert_eq!(
        call(&app, "a", "GET", &alarms, Value::Null, 200).await,
        json!([])
    );
}

#[tokio::test]
async fn legacy_instance_sync_only_adopts_reviewed_changes() {
    let app = build_app(&config()).await.unwrap();
    let project = format!("/api/projects/{B}");
    let preview = format!("/api/structures/preview?projectId={B}");
    let apply = format!("/api/structures/apply?projectId={B}");
    let mut update = json!({"name":"旧工程","settings":{"udts":[{"id":"T","name":"Pump","fields":[
        {"name":"Run","dataType":"bool","description":"手动说明"}
    ]}]}});
    call(&app, "a", "PUT", &project, update.clone(), 200).await;
    let instance = json!({"typeId":"T","name":"P1","base":"","interval":500,"writable":true});
    let old_preview = format!("/api/tags/structure-preview?projectId={B}");
    let tags = call(&app, "a", "POST", &old_preview, instance.clone(), 200).await;
    call(
        &app,
        "a",
        "PUT",
        &format!("/api/tags/batch?projectId={B}"),
        json!({"instance":instance,"tags":tags,"removed":[]}),
        200,
    )
    .await;
    let field = &mut update["settings"]["udts"][0]["fields"][0];
    field["description"] = json!("模板说明");
    field["alarmTemplates"] = json!([{"id":"on","name":"运行","condition":"eq_bool","severity":"info","message":"启动","threshold":1,"deadband":0,"delaySecs":0,"enabled":true}]);
    call(&app, "a", "PUT", &project, update, 200).await;
    let mut req = json!({"instance":instance,"sync":true});
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    assert_eq!(plan["changes"][0]["conflict"], true);
    req["revision"] = plan["revision"].clone();
    req["selected"] = json!(["udt:P1.Run:on"]);
    call(&app, "a", "POST", &apply, req.clone(), 200).await;
    let plan = call(&app, "a", "POST", &preview, req.clone(), 200).await;
    assert_eq!(plan["changes"].as_array().unwrap().len(), 1);
    assert_eq!(plan["changes"][0]["before"]["description"], "手动说明");
    assert_eq!(plan["changes"][0]["conflict"], true);
    req["instance"]["writable"] = json!(false);
    call(&app, "a", "POST", &preview, req, 400).await;
}

#[tokio::test]
async fn device_outage_delay_ack_recovery_and_event_filter() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::time::{Duration, sleep, timeout};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let healthy = Arc::new(AtomicBool::new(false));
    let server = healthy.clone();
    let plc = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut frame = [0; 12];
            while stream.read_exact(&mut frame).await.is_ok() {
                if !server.load(Ordering::Relaxed) {
                    break;
                }
                frame[5] = 5;
                frame[8] = 2;
                frame[9] = 0;
                frame[10] = 45;
                if stream.write_all(&frame[..11]).await.is_err() {
                    break;
                }
            }
        }
    });
    let app = build_app(&config()).await.unwrap();
    let path = |route: &str| format!("/api/{route}?projectId={B}");

    let mut dev = default_devices().remove(1);
    dev.project_id = Some(B);
    dev.enabled = true;
    dev.id = "plc".into();
    dev.config = json!({"host":"127.0.0.1","port":port,"pollMs":80,"reconnectInitialMs":60,"reconnectMaxMs":120,
        "offlineAlarm":{"enabled":true,"delaySecs":1,"severity":"critical"}});
    call(&app, "a", "POST", &path("devices"), json!(dev), 201).await;
    let diag = path("devices/plc/diagnostics");
    let events = path("device-events");
    let active = path("alarms/active");
    let policy = path("devices/plc/offline-alarm");
    let read = |p: String| {
        let app = app.clone();
        async move { call(&app, "v", "GET", &p, Value::Null, 200).await }
    };
    assert_eq!(read(diag.clone()).await["status"], "stopped");
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/start"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(read(diag.clone()).await["status"], "idle");
    let mut tag = default_tags().remove(0);
    tag.project_id = Some(B);
    tag.id = "sensor".into();
    tag.address = "hr:0".into();
    tag.device_id = dev.id.clone();
    tag.data_type = scada_core::TagDataType::Int;
    call(&app, "a", "POST", &path("tags"), json!(tag), 201).await;
    let wait_status = |status: &'static str| {
        let url = diag.clone();
        let read = &read;
        async move {
            timeout(Duration::from_secs(5), async {
                loop {
                    let d = read(url.clone()).await;
                    if d["status"] == status {
                        break d;
                    }
                    sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    wait_status("offline").await;
    sleep(Duration::from_millis(200)).await;
    assert_eq!(read(active.clone()).await, json!([]));
    let alarm = timeout(Duration::from_secs(5), async {
        loop {
            let list = read(active.clone()).await;
            if !list[0].is_null() {
                break list[0].clone();
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(alarm["severity"], "critical");
    assert_eq!(alarm["ruleId"], "device-offline/plc");
    let ack = path(&format!("alarms/{}/ack", alarm["id"].as_str().unwrap()));
    call(&app, "a", "POST", &ack, json!({"note":"test"}), 200).await;
    let before = read(diag.clone()).await;
    assert!(before["reconnects"].as_u64().unwrap() > 1);
    call(
        &app,
        "v",
        "PUT",
        &policy,
        json!({"enabled":false,"delaySecs":5,"severity":"warning"}),
        403,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        &policy,
        json!({"enabled":true,"delaySecs":90000,"severity":"warning"}),
        400,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        &policy,
        json!({"enabled":true,"delaySecs":1,"severity":"warning"}),
        200,
    )
    .await;
    assert_eq!(
        read(diag.clone()).await["statusSince"],
        before["statusSince"]
    );
    healthy.store(true, Ordering::Relaxed);
    wait_status("online").await;
    sleep(Duration::from_millis(100)).await;
    assert_eq!(read(active.clone()).await, json!([]));
    assert_eq!(
        read(path("device-diagnostics")).await[0]["alarmActive"],
        false
    );
    call(
        &app,
        "a",
        "POST",
        &format!("/api/projects/{B}/stop"),
        Value::Null,
        200,
    )
    .await;
    let rows = read(format!("{events}&deviceId=plc")).await;
    let rows = rows.as_array().unwrap();
    assert_eq!(rows[0]["payload"]["to"], "stopped");
    assert_eq!(
        rows.iter()
            .filter(|e| e["payload"]["to"] == "offline")
            .count(),
        1
    );
    assert!(
        rows.iter().any(|e| e["payload"]["to"] == "online"
            && e["payload"]["outageMs"].as_u64().unwrap() >= 1000)
    );
    assert_eq!(read(format!("{events}&deviceId=pl")).await, json!([]));
    call(&app, "o", "GET", &events, Value::Null, 403).await;
    plc.abort();
}

#[tokio::test]
async fn advanced_rules_validate_types_and_protect_all_inputs() {
    let app = build_app(&config()).await.unwrap();
    let path = |suffix: &str| format!("/api/{suffix}?projectId={B}");
    let mut gate = local_tag("Gate");
    gate["dataType"] = json!("bool");
    gate["initialValue"] = json!(false);
    let mut word = local_tag("Word");
    word["dataType"] = json!("uint16");
    call(
        &app,
        "a",
        "PUT",
        &path("tags/batch"),
        json!([local_tag("Input"), local_tag("Limit"), gate, word]),
        200,
    )
    .await;
    let mut r = trace_rule();
    r["tagId"] = json!("Input");
    r["condition"] = json!("high_high");
    r["thresholdTagId"] = json!("Limit");
    r["inhibitTagId"] = json!("Gate");
    let saved = call(&app, "a", "POST", &path("alarm-rules"), r.clone(), 201).await;
    assert!(saved["threshold"].is_null());
    assert_eq!(saved["thresholdTagId"], "Limit");
    for (field, id) in [
        ("thresholdTagId", "Gate"),
        ("thresholdTagId", "Input"),
        ("thresholdTagId", "missing"),
        ("inhibitTagId", "Limit"),
    ] {
        let mut bad = r.clone();
        bad[field] = json!(id);
        call(&app, "a", "POST", &path("alarm-rules"), bad, 400).await;
    }
    for id in ["Limit", "Gate"] {
        let refs = call(
            &app,
            "a",
            "GET",
            &path(&format!("tags/{id}/references")),
            Value::Null,
            200,
        )
        .await;
        assert!(!refs.as_array().unwrap().is_empty());
        call(
            &app,
            "a",
            "DELETE",
            &path(&format!("tags/{id}")),
            Value::Null,
            400,
        )
        .await;
    }
    call(&app, "a", "POST", &path("tags"), local_tag("Gate"), 400).await;
    let mut bit = trace_rule();
    bit["id"] = json!("word");
    bit["condition"] = json!("bit");
    bit["tagId"] = json!("Word");
    bit["bitIndex"] = json!(16);
    call(&app, "a", "POST", &path("alarm-rules"), bit.clone(), 400).await;
    bit["bitIndex"] = json!(15);
    call(&app, "a", "POST", &path("alarm-rules"), bit, 201).await;
    let mut rate = trace_rule();
    rate["tagId"] = json!("Input");
    rate["condition"] = json!("rate_change");
    rate["threshold"] = json!(1);
    rate["deadband"] = json!(1);
    call(&app, "a", "POST", &path("alarm-rules"), rate, 400).await;
}

#[tokio::test]
async fn group_holds_overlap_and_storm_snapshots_are_deduplicated() {
    let app = build_app(&config()).await.unwrap();
    let path = |p: &str| format!("/api/{p}?projectId={A}");
    let project = format!("/api/projects/{A}");
    let mut cfg = json!({"name":"分组","settings":{"alarmGroups":[
        {"id":"parent","name":"全厂","tagIds":["MEM.AUTO_MODE"],"policy":{"stormCount":2,"windowSecs":60,"popup":true,"cooldownSecs":300}},
        {"id":"leaf","name":"子组","parentId":"parent","tagIds":["MEM.AUTO_MODE"],"policy":{"stormCount":2,"windowSecs":60,"sound":true,"cooldownSecs":300}}
    ]}});
    let mut invalid = cfg.clone();
    invalid["settings"]["alarmGroups"][0]["policy"]["stormCount"] = json!(1);
    call(&app, "a", "PUT", &project, invalid, 400).await;
    call(&app, "a", "PUT", &project, cfg.clone(), 200).await;
    let cmd = path("alarm-groups/suppression");
    let write = path("tags/MEM.AUTO_MODE/write");
    let history = path("alarms/history");
    let hold =
        |id: &str| json!({"action":"suppress","groupId":id,"reason":"检修","durationSecs":600});
    let release = |id: &str| json!({"action":"release","groupId":id});
    call(&app, "o", "POST", &cmd, hold("parent"), 403).await;
    call(&app, "a", "POST", &cmd, hold("missing"), 400).await;
    call(&app, "a", "POST", &cmd, hold("parent"), 200).await;
    call(&app, "a", "POST", &cmd, hold("leaf"), 200).await;
    call(&app, "a", "POST", &cmd, hold("leaf"), 400).await;
    cfg["settings"]["alarmGroupHolds"] = json!({});
    let saved = call(&app, "a", "PUT", &project, cfg, 200).await;
    assert_eq!(
        saved["settings"]["alarmGroupHolds"]["leaf"]["operator"],
        "engineer"
    );
    call(&app, "a", "POST", &path("alarm-rules"), trace_rule(), 201).await;
    call(&app, "o", "POST", &write, json!({"value":false}), 200).await;
    call(&app, "a", "POST", &cmd, release("parent"), 200).await;
    assert_eq!(
        call(&app, "a", "GET", &history, Value::Null, 200).await["stats"]["total"],
        0
    );
    call(&app, "a", "POST", &cmd, release("leaf"), 200).await;
    let first = call(&app, "a", "GET", &history, Value::Null, 200).await;
    assert_eq!(first["stats"]["total"], 1);
    let notice = &first["events"][0]["detail"]["groupNotice"];
    assert_eq!(notice["popup"], true);
    assert_eq!(notice["sound"], true);
    for v in [true, false, true, false] {
        call(&app, "o", "POST", &write, json!({"value":v}), 200).await;
    }
    let report = call(
        &app,
        "o",
        "GET",
        &path("alarm-groups/analysis"),
        Value::Null,
        200,
    )
    .await;
    assert_eq!(report["all"]["total"], 3);
    assert_eq!(report["all"]["stormStarts"], 1);
    for id in ["parent", "leaf"] {
        let row = &report["groups"][id];
        assert_eq!(row["total"], 3);
        assert_eq!(row["stormStarts"], 1);
        assert_eq!(row["peak"], 3);
        assert_eq!(row["top"][0], json!(["trace", 3]));
        assert!(report["storms"][id].is_string());
    }
    let last = call(&app, "a", "GET", &history, Value::Null, 200).await;
    assert_eq!(last["events"][0]["detail"]["groupNotice"]["sound"], false);
    assert_eq!(last["events"][1]["detail"]["groupNotice"]["sound"], true);
}

#[tokio::test]
async fn acquisition_guards_feedback_and_manual_sampling() {
    let app = build_app(&config()).await.unwrap();
    let batch = format!("/api/tags/batch?projectId={A}");
    let snapshot = |id: &str| format!("/api/tags/{id}/snapshot?projectId={A}");
    let external = |id: &str| json!(default_tags().into_iter().find(|t| t.id == id).unwrap());
    let mut freq = external("PUMP01.FREQ");
    freq["acquisition"] =
        json!({"writeWhen":"MEM.AUTO_MODE","feedback":{"timeoutMs":4000,"tolerance":0.1}});
    let mut level = external("TANK01.LEVEL");
    level["acquisitionMode"] = json!("manual");
    let mut temp = external("TANK01.TEMP");
    temp["acquisitionMode"] = json!("conditional");
    temp["acquisition"] = json!({"conditionTagId":"MEM.AUTO_MODE"});
    call(&app, "a", "PUT", &batch, json!([freq, level, temp]), 200).await;
    let write = format!("/api/tags/PUMP01.FREQ/write?projectId={A}");
    let gate = format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}");
    call(&app, "a", "POST", &gate, json!({"value":false}), 200).await;
    call(&app, "a", "POST", &write, json!({"value":34.0}), 403).await;
    let sample = format!("/api/tags/TANK01.LEVEL/sample?projectId={A}");
    call(&app, "o", "POST", &sample, Value::Null, 403).await;
    let first = call(&app, "a", "POST", &sample, Value::Null, 200).await;
    assert_eq!(first["quality"], "good");
    assert!(first["details"]["lastGoodAt"].is_string());
    let prior = call(&app, "a", "GET", &snapshot("TANK01.TEMP"), Value::Null, 200).await;
    call(&app, "a", "POST", &gate, json!({"value":true}), 200).await;
    let ack = call(&app, "a", "POST", &write, json!({"value":34.0}), 200).await;
    assert_eq!(ack["feedback"]["value"], 34.0);
    assert_eq!(
        call(
            &app,
            "a",
            "GET",
            &snapshot("TANK01.LEVEL"),
            Value::Null,
            200
        )
        .await["ts"],
        first["ts"]
    );
    assert_ne!(
        call(&app, "a", "GET", &snapshot("TANK01.TEMP"), Value::Null, 200).await["ts"],
        prior["ts"]
    );
    freq["acquisition"]["feedback"] = json!({"tagId":"TANK01.LEVEL","timeoutMs":100});
    call(&app, "a", "PUT", &batch, json!([freq]), 400).await;
    freq["acquisition"]["feedback"] = json!({"tagId":"PIPE.FLOW","timeoutMs":100});
    call(&app, "a", "PUT", &batch, json!([freq]), 200).await;
    let timeout = call(&app, "a", "POST", &write, json!({"value":34.0}), 502).await;
    assert!(timeout["error"].as_str().unwrap().contains("未确认到位"));
}

#[tokio::test]
async fn custom_role_password_and_revocation() {
    let app = build_app(&config()).await.unwrap();
    let roles = "/api/security/roles";
    let login = "/api/session/login";
    let session = "/api/session";
    let role = json!({"name":"shift","permissions":["write"],"description":"operator"});
    let other = json!({"name":"design","permissions":["screens"],"description":""});
    call(&app, "o", "POST", roles, role.clone(), 403).await;
    call(&app, "a", "POST", roles, role.clone(), 200).await;
    call(&app, "a", "POST", roles, other, 200).await;
    call(&app, "a", "POST", roles, role.clone(), 400).await;
    let mut policy = account_policy();
    policy["role"] = json!("viewer");
    policy["customRoles"] = json!(["shift", "design"]);
    let password = "test-credential-one";
    let new = "test-credential-two";
    let body = json!({"name":"worker","policy":policy,"password":password});
    let result = call(&app, "a", "POST", USERS, body, 201).await;
    assert!(result["token"].is_null());
    assert_eq!(result["user"]["hasPassword"], true);
    assert!(!result.to_string().contains(password));
    assert!(result["user"].get("password").is_none());
    let credentials = json!({"username":"worker","password":password});
    call(
        &app,
        "v",
        "POST",
        login,
        json!({"username":"worker","password":"wrong"}),
        401,
    )
    .await;
    let data = call(&app, "v", "POST", login, credentials.clone(), 200).await;
    let t = data["token"].as_str().unwrap();
    let me = call(&app, t, "GET", session, Value::Null, 200).await;
    assert_eq!(me["permissions"], json!(["write", "screens"]));
    call(&app, t, "GET", roles, Value::Null, 403).await;
    call(
        &app,
        t,
        "POST",
        &format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}"),
        json!({"value":true}),
        200,
    )
    .await;
    call(
        &app,
        t,
        "POST",
        &format!("/api/tags/SHARED.PLANT_SETPOINT/write?projectId={A}"),
        json!({"value":1}),
        403,
    )
    .await;
    call(
        &app,
        t,
        "POST",
        &format!("/api/projects/{A}/stop"),
        Value::Null,
        403,
    )
    .await;
    call(
        &app,
        t,
        "POST",
        &format!("/api/screens?projectId={B}"),
        json!({}),
        403,
    )
    .await;
    call(
        &app,
        "a",
        "DELETE",
        "/api/security/roles/shift",
        Value::Null,
        400,
    )
    .await;
    call(
        &app,
        "a",
        "PUT",
        "/api/security/roles/shift",
        json!({"name":"shift","permissions":["acknowledge"],"description":""}),
        200,
    )
    .await;
    call(&app, t, "GET", session, Value::Null, 401).await;
    let data = call(&app, "v", "POST", login, credentials.clone(), 200).await;
    let t = data["token"].as_str().unwrap();
    call(
        &app,
        t,
        "POST",
        &format!("/api/tags/MEM.AUTO_MODE/write?projectId={A}"),
        json!({"value":true}),
        403,
    )
    .await;
    call(
        &app,
        t,
        "POST",
        "/api/session/change-password",
        json!({"currentPassword":"wrong","password":new}),
        400,
    )
    .await;
    call(
        &app,
        t,
        "POST",
        "/api/session/change-password",
        json!({"currentPassword":password,"password":new}),
        200,
    )
    .await;
    call(&app, t, "GET", session, Value::Null, 401).await;
    call(&app, "v", "POST", login, credentials.clone(), 401).await;
    let data = call(
        &app,
        "v",
        "POST",
        login,
        json!({"username":"worker","password":new}),
        200,
    )
    .await;
    let t = data["token"].as_str().unwrap();
    call(&app, t, "POST", "/api/session/logout", Value::Null, 204).await;
    call(&app, t, "GET", session, Value::Null, 401).await;
    call(
        &app,
        "a",
        "POST",
        "/api/security/users/worker/password",
        json!({"password":password}),
        200,
    )
    .await;
    let data = call(&app, "v", "POST", login, credentials, 200).await;
    let t = data["token"].as_str().unwrap();
    call(
        &app,
        "a",
        "POST",
        "/api/security/users/worker/revoke",
        Value::Null,
        200,
    )
    .await;
    call(&app, t, "GET", session, Value::Null, 401).await;
    call(
        &app,
        "a",
        "DELETE",
        "/api/security/users/worker",
        Value::Null,
        200,
    )
    .await;
    call(
        &app,
        "a",
        "DELETE",
        "/api/security/roles/shift",
        Value::Null,
        200,
    )
    .await;
}

#[tokio::test]
async fn device_split_pulse_interlock_feedback_and_audit() {
    let app = build_app(&config()).await.unwrap();
    let url = |route:&str|format!("/api/{route}?projectId={A}");
    let mut bool_tag = serde_json::to_value(default_tags().into_iter().find(|t|t.id=="MEM.AUTO_MODE").unwrap()).unwrap();
    bool_tag["retain"]=json!(false);
    for id in ["P.START","P.STOP","P.RUN","P.OK"] {
        bool_tag["id"]=json!(id);
        bool_tag["name"]=json!(id);
        call(&app,"a","POST",&url("tags"),bool_tag.clone(),201).await;
        call(&app,"a","POST",&url(&format!("tags/{id}/write")),json!({"value":false}),200).await;
    }
    let screen=call(&app,"a","POST",&url("screens"),json!({"name":"panel","content":{"nodes":[
        {"id":"pump","type":"pump","tagId":"P.RUN","props":{"panelMode":"split","panelControlTagId":"P.START",
        "panelStopTagId":"P.STOP","panelPermitTagId":"P.OK","panelPulseMs":100,"panelFeedbackMs":350}}
    ]}}),201).await;
    let screen_id=screen["id"].as_str().unwrap();
    let cmd=|id:&str|format!("{}&screenId={screen_id}&nodeId=pump",url(&format!("tags/{id}/write")));
    let pulse=|ms:u64| json!({"command":true,"panel":json!(["split","P.START","P.STOP","P.RUN","P.OK","",ms,350]).to_string()});
    let on=json!({"value":true});
    call(&app,"a","POST",&cmd("P.START"),on.clone(),403).await;
    call(&app,"a","POST",&cmd("P.START"),pulse(100),403).await;
    call(&app,"a","POST",&cmd("P.STOP"),pulse(100),502).await;
    assert_eq!(call(&app,"a","GET",&url("tags/P.STOP/snapshot"),Value::Null,200).await["value"],false);
    let alarms=call(&app,"a","GET",&url("alarms/active"),Value::Null,200).await;
    assert!(alarms.as_array().unwrap().iter().any(|a|a["ruleId"]=="device:P.STOP"));
    call(&app,"a","POST",&url("tags/P.OK/write"),on.clone(),200).await;
    call(&app,"a","POST",&cmd("P.START"),pulse(101),403).await;
    let start=cmd("P.START");
    let (reply,_)=tokio::join!(
        call(&app,"a","POST",&start,pulse(100),200),
        async {
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            call(&app,"a","POST",&url("tags/P.RUN/write"),on,200).await;
        }
    );
    assert_eq!(reply["feedback"]["value"],true);
    assert_eq!(call(&app,"a","GET",&url("tags/P.START/snapshot"),Value::Null,200).await["value"],false);
    let logs=call(&app,"a","GET",&format!("{}&action=device_operation&deviceId={screen_id}/pump",url("audits")),Value::Null,200).await;
    assert_eq!(logs.as_array().unwrap().len(),4);
    assert_eq!(logs[0]["success"],true);
    let short=call(&app,"a","POST",&url("screens"),json!({"name":"short","content":{"nodes":[
        {"id":"one","type":"fan","tagId":"P.RUN","props":{"panelMode":"pulse","panelControlTagId":"P.START",
        "panelPulseMs":250,"panelFeedbackMs":100}}
    ]}}),201).await;
    let single=format!("{}&screenId={}&nodeId=one",url("tags/P.START/write"),short["id"].as_str().unwrap());
    let body=json!({"command":true,"panel":json!(["pulse","P.START","","P.RUN","","",250,100]).to_string()});
    let (failed,_)=tokio::join!(
        call(&app,"a","POST",&single,body,502),
        async {
            tokio::time::sleep(std::time::Duration::from_millis(160)).await;
            assert_eq!(call(&app,"a","GET",&url("tags/P.START/snapshot"),Value::Null,200).await["value"],true);
            call(&app,"a","POST",&url("tags/P.RUN/write"),json!({"value":true}),200).await;
        }
    );
    assert!(failed.to_string().contains("反馈超时"));
    assert_eq!(call(&app,"a","GET",&url("tags/P.START/snapshot"),Value::Null,200).await["value"],false);
}

#[tokio::test]
async fn screen_grants_filter_read_and_guard_runtime_operations() {
    let app = build_app(&config()).await.unwrap();
    let path = |route: &str| format!("/api/{route}?projectId={A}");
    let screens = path("screens");
    let s=call(&app,"a","POST",&screens,json!({"name":"operations","content":{"nodes":[
 {"id":"switch","type":"control_button","tagId":"MEM.AUTO_MODE"},
 {"id":"readonly","type":"control_button","tagId":"MEM.AUTO_MODE","events":[{"action":"write_tag","tagId":"MEM.AUTO_MODE"}]},
 {"id":"hidden","type":"control_button","tagId":"MEM.AUTO_MODE"},
 {"id":"label","type":"text","tagId":"MEM.AUTO_MODE"},
 {"id":"ack","type":"alarm_table"},
 {"id":"event","type":"text","events":[{"action":"write_tag","trigger":"click","tagId":"MEM.AUTO_MODE","value":"false"}]}
 ]}}),201).await;
    let id = s["id"].as_str().unwrap();
    let other = call(&app, "a", "POST", &screens, json!({"name":"private"}), 201).await;
    let private = other["id"].as_str().unwrap();
    let roles = "/api/security/roles";
    let grant = json!({"defaultAccess":"view","nodes":{"switch":"operate","hidden":"hidden","label":"operate","event":"operate"}});
    let mut role = json!({"name":"floor","permissions":["screens","export"],"description":"","screenAccess":{A.to_string():{id:grant}}});
    assert!(role["screenAccess"][A.to_string()].get(id).is_some());
    let mut invalid = role.clone();
    invalid["screenAccess"][A.to_string()][id]["nodes"]["missing"] = json!("operate");
    call(&app, "a", "POST", roles, invalid, 400).await;
    call(&app, "a", "POST", roles, role.clone(), 200).await;
    call(&app,"a","POST",roles,json!({"name":"acknowledger","description":"","permissions":[],"screenAccess":{A.to_string():{id:{"defaultAccess":"hidden","nodes":{"ack":"operate"}}}}}),200).await;
    let mut policy = account_policy();
    policy["customRoles"] = json!(["floor", "acknowledger"]);
    policy["projectWrites"] = json!({});
    policy["allWrites"] = json!(true);
    let worker = call(
        &app,
        "a",
        "POST",
        USERS,
        json!({"name":"floor1","policy":policy}),
        201,
    )
    .await;
    let token = worker["token"].as_str().unwrap();
    assert_eq!(worker["user"]["restrictedProjects"], json!([A]));
    let list = call(&app, token, "GET", &screens, Value::Null, 200).await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    let one = path(&format!("screens/{id}"));
    let page = call(&app, token, "GET", &one, Value::Null, 200).await;
    assert_eq!(list[0], page);
    let nodes = page["content"]["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 5);
    assert!(!nodes.iter().any(|n| n["id"] == "hidden"));
    assert_eq!(nodes[1]["runtimeReadOnly"], true);
    assert!(nodes[1].get("events").is_none());
    assert_eq!(nodes[3]["runtimeReadOnly"], false);
    call(
        &app,
        token,
        "GET",
        &path(&format!("screens/{private}")),
        Value::Null,
        403,
    )
    .await;
    call(&app, token, "DELETE", &one, Value::Null, 403).await;
    call(
        &app,
        token,
        "POST",
        &screens,
        json!({"name":"blocked"}),
        403,
    )
    .await;
    call(
        &app,
        token,
        "GET",
        &format!("/api/projects/{A}/package"),
        Value::Null,
        403,
    )
    .await;
    call(
        &app,
        token,
        "GET",
        &format!("/api/projects/{A}/versions"),
        Value::Null,
        403,
    )
    .await;
    let write = path("tags/MEM.AUTO_MODE/write");
    let operation = |node: &str| format!("{write}&screenId={id}&nodeId={node}");
    let value = json!({"value":true});
    for target in [
        &write,
        &operation("hidden"),
        &operation("readonly"),
        &operation("label"),
        &operation("missing"),
        &operation("event"),
        &operation("switch").replace(id, private),
        &operation("switch").replace("MEM.AUTO_MODE", "SHARED.PLANT_SETPOINT"),
    ] {
        call(&app, token, "POST", target, value.clone(), 403).await;
    }
    call(&app, token, "POST", &operation("switch"), value, 200).await;
    call(&app, "a", "POST", &path("alarm-rules"), trace_rule(), 201).await;
    call(
        &app,
        token,
        "POST",
        &operation("event"),
        json!({"value":false}),
        200,
    )
    .await;
    let history = call(
        &app,
        token,
        "GET",
        &path("alarms/history"),
        Value::Null,
        200,
    )
    .await;
    let event = history["events"][0]["id"].as_str().unwrap();
    let ack = path(&format!("alarms/{event}/ack"));
    call(&app, token, "POST", &ack, json!({}), 403).await;
    call(
        &app,
        token,
        "POST",
        &format!("{ack}&screenId={id}&nodeId=switch"),
        json!({}),
        403,
    )
    .await;
    call(
        &app,
        token,
        "POST",
        &format!("{ack}&screenId={id}&nodeId=ack"),
        json!({}),
        200,
    )
    .await;
    role["screenAccess"][A.to_string()] = json!({});
    call(&app, "a", "PUT", "/api/security/roles/floor", role, 200).await;
    call(
        &app,
        token,
        "POST",
        &operation("switch"),
        json!({"value":true}),
        403,
    )
    .await;
    let filtered = call(&app, token, "GET", &one, Value::Null, 200).await;
    assert_eq!(filtered["content"]["nodes"].as_array().unwrap().len(), 1);
    let original = call(&app, "a", "GET", &one, Value::Null, 200).await;
    assert_eq!(original, s);
}

#[tokio::test]
async fn screen_stale_edit_keeps_latest_content_and_connections() {
    let app = build_app(&config()).await.unwrap();
    let list = format!("/api/screens?projectId={A}");
    let created = call(&app, "a", "POST", &list, json!({"name": "关联测试"}), 201).await;
    let path = format!("/api/screens/{}?projectId={A}", created["id"].as_str().unwrap());
    let mut update = json!({
        "name": "供水", "width": 1280, "height": 720, "background": "#111111",
        "expectedUpdatedAt": created["updatedAt"],
        "content":{"nodes":[
            {"id":"tank","name":"水箱","type":"tank","x":10,"y":10,"width":100,"height":100,"props":{}},
            {"id":"link","name":"管道","type":"pipe","x":100,"y":50,"width":260,"height":20,
             "props":{"pathPoints":[{"x":0,"y":0.5},{"x":1,"y":0.5}]},
             "anchors":{"start":{"nodeId":"tank","side":"right"}}}
        ]}
    });
    let saved = call(&app, "a", "PUT", &path, update.clone(), 200).await;
    let mut stale = update.clone();
    stale["name"] = json!("另一个窗口的修改");
    let conflict = call(&app, "a", "PUT", &path, stale, 409).await;
    assert_eq!(conflict["code"], "screen_version_conflict");
    let current = call(&app, "a", "GET", &path, json!(null), 200).await;
    assert_eq!(current["name"], saved["name"]);
    assert_eq!(current["content"], update["content"]);
    update["expectedUpdatedAt"] = saved["updatedAt"].clone();
    call(&app, "a", "PUT", &path, update.clone(), 200).await;
    update.as_object_mut().unwrap().remove("expectedUpdatedAt");
    call(&app, "a", "PUT", &path, update, 200).await;
}
