use std::time::Duration;

use async_trait::async_trait;
use rumqttc::{AsyncClient, Event, Incoming, MqttOptions, QoS};
use scada_core::{DeviceConfig, ScadaError, TagDefinition, TagQuality, TagValue};
use scada_rtdb::{RealTimeDb, WriteCommand};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::{info, warn};

use crate::ProtocolDriver;

/// 标准工业 MQTT 物联网采集与下行反控驱动
///
/// 设备配置示例：
/// `{ "host": "127.0.0.1", "port": 1883, "clientId": "scada-edge-01", "keepAliveSecs": 30 }`
///
/// 测点地址规范：
/// - `topic`：纯主题路径，payload 可以是标量 (`"42.5"` / `"true"`) 或 JSON；
/// - `topic#json_key`：从 JSON payload 中提取指定字段（例如 `factory/pump1/telemetry#pressure`）。
pub struct MqttDriver(pub crate::Reporter);

pub(super) fn validate(device: &DeviceConfig, tags: &[TagDefinition]) -> Result<(), ScadaError> {
    let bad = |msg: &str| ScadaError::Validation(format!("{}: {msg}", device.id));
    if tags
        .iter()
        .any(|t| t.address.split('#').next().unwrap_or("").trim().is_empty())
    {
        return Err(bad("empty MQTT topic"));
    }
    if device
        .config
        .get("keepAliveSecs")
        .and_then(|v| v.as_u64())
        .is_some_and(|v| !(1..=65535).contains(&v))
    {
        return Err(bad("invalid MQTT keepAliveSecs"));
    }
    Ok(())
}

pub fn parse_mqtt_payload(payload: &[u8], json_field: Option<&str>) -> Option<TagValue> {
    let text = std::str::from_utf8(payload).ok()?.trim();
    if let Some(field) = json_field {
        let json_val: serde_json::Value = serde_json::from_str(text).ok()?;
        // Preserve literal keys containing dots, then resolve member paths and array indices.
        let extracted = json_val.get(field).or_else(|| {
            let mut cur = &json_val;
            for member in field.split('.') {
                let mut parts = member.split('[');
                let key = parts.next()?;
                if !key.is_empty() {
                    cur = cur.get(key)?;
                }
                for part in parts {
                    let idx = part.strip_suffix(']')?.parse::<usize>().ok()?;
                    cur = cur.get(idx)?;
                }
            }
            Some(cur)
        })?;
        return json_to_tag_value(extracted);
    }
    if let Ok(json_val) = serde_json::from_str::<serde_json::Value>(text) {
        if let Some(v) = json_to_tag_value(&json_val) {
            return Some(v);
        }
    }
    if let Ok(b) = text.parse::<bool>() {
        return Some(TagValue::Bool(b));
    }
    if let Ok(f) = text.parse::<f64>() {
        return Some(TagValue::Float(f));
    }
    Some(TagValue::String(text.to_string()))
}

fn json_to_tag_value(v: &serde_json::Value) -> Option<TagValue> {
    match v {
        serde_json::Value::Bool(b) => Some(TagValue::Bool(*b)),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(TagValue::Int(i))
            } else {
                n.as_f64().map(TagValue::Float)
            }
        }
        serde_json::Value::String(s) => Some(TagValue::String(s.clone())),
        serde_json::Value::Null => Some(TagValue::Null),
        _ => None,
    }
}

fn split_topic_field(addr: &str) -> (&str, Option<&str>) {
    match addr.split_once('#') {
        Some((topic, field)) if !field.trim().is_empty() => (topic.trim(), Some(field.trim())),
        _ => (addr.trim(), None),
    }
}

#[async_trait]
impl ProtocolDriver for MqttDriver {
    fn spawn(
        &self,
        device: DeviceConfig,
        tags: Vec<TagDefinition>,
        rtdb: RealTimeDb,
    ) -> Result<JoinHandle<()>, ScadaError> {
        let host = device
            .config
            .get("host")
            .and_then(|v| v.as_str())
            .unwrap_or("127.0.0.1")
            .to_string();
        let port = device
            .config
            .get("port")
            .and_then(|v| v.as_u64())
            .unwrap_or(1883) as u16;
        let client_id = device
            .config
            .get("clientId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                format!(
                    "scada-{}-{}",
                    device.project_id.unwrap_or_default(),
                    device.id
                )
            });
        let keep_alive = device
            .config
            .get("keepAliveSecs")
            .and_then(|v| v.as_u64())
            .unwrap_or(30);

        let (write_tx, mut write_rx) = mpsc::channel::<WriteCommand>(64);
        rtdb.register_device_writer(device.id.clone(), write_tx);

        let updates = self.0.clone();
        let mut stats = crate::Diagnostics {
            tag_count: tags.len(),
            status: if tags.is_empty() {
                "idle"
            } else {
                "connecting"
            },
            ..Default::default()
        };
        updates.send_replace(stats.clone());
        let dev_id = device.id.clone();
        let handle = tokio::spawn(async move {
            if tags.is_empty() {
                std::future::pending::<()>().await;
                return;
            }
            info!(device_id = %dev_id, %host, port, %client_id, "starting MQTT driver");
            let mut opts = MqttOptions::new(client_id, host, port);
            opts.set_keep_alive(Duration::from_secs(keep_alive));

            let (client, mut eventloop) = AsyncClient::new(opts, 128);

            let topics = tags
                .iter()
                .map(|t| split_topic_field(&t.address).0)
                .collect::<std::collections::BTreeSet<_>>();
            stats.block_count = topics.len();
            let mut quality = vec![None; tags.len()];
            let mut rejected = false;
            loop {
                tokio::select! {
                    ev = eventloop.poll() => {
                        match ev {
                            Ok(Event::Incoming(Incoming::ConnAck(_))) => {
                                // Clean sessions lose all subscriptions on disconnect. Queue one
                                // SUBSCRIBE per connection without blocking the event loop.
                                rejected=client.try_subscribe_many(topics.iter().map(|t|rumqttc::SubscribeFilter::new(t.to_string(),QoS::AtMostOnce))).is_err();
                                if rejected {stats.exceptions+=1;stats.error("MQTT 订阅请求未入队".into());}
                                stats.retry_in_ms=None;
                                stats.status=if rejected {"degraded"} else {"online"};
                                quality.fill(None);
                                stats.good_tags=0;stats.bad_tags=0;
                                updates.send_replace(stats.clone());
                            }
                            Ok(Event::Incoming(Incoming::SubAck(ack))) => {
                                if ack.return_codes.iter().any(|code|matches!(code,rumqttc::SubscribeReasonCode::Failure)){
                                    rejected=true;
                                    stats.status="degraded";
                                    stats.exceptions+=1;
                                    stats.error("MQTT 服务器拒绝了部分主题订阅".into());
                                    updates.send_replace(stats.clone());
                                }
                            }
                            Ok(Event::Incoming(Incoming::Publish(p))) => {
                                let mut samples=Vec::new();
                                stats.read_requests+=1;
                                let mut received=false;
                                for (index,tag) in tags.iter().enumerate() {
                                    let (topic,field)=split_topic_field(&tag.address);
                                    if topic!=p.topic || !rtdb.should_poll(&tag.id) {continue;}
                                    let value=parse_mqtt_payload(&p.payload,field);
                                    let q=if matches!(value,None|Some(TagValue::Null)) {
                                        stats.decode_errors+=1;
                                        stats.error(format!("{} 数据为空或解析失败",tag.id));
                                        TagQuality::Bad
                                    } else {received=true;TagQuality::Good};
                                    quality[index]=Some(q);
                                    samples.push((tag.id.as_str(),value.unwrap_or(TagValue::Null),q));
                                }
                                if received {stats.success();}
                                stats.good_tags=quality.iter().filter(|q|**q==Some(TagQuality::Good)).count();
                                stats.bad_tags=quality.iter().filter(|q|**q==Some(TagQuality::Bad)).count();
                                stats.status=if rejected || stats.bad_tags>0 {"degraded"} else {"online"};
                                updates.send_replace(stats.clone());
                                rtdb.update_driver_batch(samples,"decode_error").await;
                            }
                            Ok(_) => {}
                            Err(err) => {
                                warn!(device_id = %dev_id, %err, "mqtt poll error, retrying in 5s");
                                stats.status="offline";
                                stats.transport_errors+=1;stats.good_tags=0;stats.bad_tags=tags.len();
                                stats.retry_in_ms=Some(5000);
                                stats.error(format!("MQTT 连接中断: {err}"));
                                updates.send_replace(stats.clone());
                                rtdb.failed_batch(tags.iter().map(|tag|tag.id.as_str()).collect::<Vec<_>>(),"communication").await;
                                tokio::time::sleep(Duration::from_secs(5)).await;
                                stats.reconnects+=1;
                                stats.retry_in_ms=None;
                                updates.send_replace(stats.clone());
                            }
                        }
                    }
                    Some(cmd) = write_rx.recv() => {
                        if cmd.reply.is_closed() { continue; }
                        if !matches!(stats.status,"online"|"degraded") {
                            let _=cmd.reply.send(Err(ScadaError::Driver("MQTT 连接尚未就绪".into())));continue;
                        }
                        stats.write_requests+=1;
                        let res = match tags.iter().find(|t| t.id == cmd.tag_id) {
                            Some(tag) => {
                                let (topic, field) = split_topic_field(&tag.address);
                                let payload = if let Some(f) = field {
                                    serde_json::json!({ f: cmd.value }).to_string()
                                } else {
                                    serde_json::to_string(&cmd.value).unwrap_or_default()
                                };
                                client
                                    .try_publish(topic, QoS::AtLeastOnce, false, payload)
                                    .map_err(|e| ScadaError::Driver(format!("mqtt publish error: {e}")))
                            }
                            None => Err(ScadaError::NotFound(format!("mqtt tag '{}'", cmd.tag_id))),
                        };
                        updates.send_replace(stats.clone());
                        let _ = cmd.reply.send(res);
                    }
                }
            }
        });

        Ok(handle)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_scalar_and_json_mqtt_payloads() {
        let payload = br#"{"Pump":[{"Code":[0,8]}],"Pump[0].Code[0]":55}"#;
        assert_eq!(
            parse_mqtt_payload(payload, Some("Pump[0].Code[1]")),
            Some(TagValue::Int(8))
        );
        assert_eq!(
            parse_mqtt_payload(payload, Some("Pump[0].Code[0]")),
            Some(TagValue::Int(55))
        );
        assert_eq!(parse_mqtt_payload(payload, Some("Pump[1].Code[0]")), None);
        assert_eq!(
            parse_mqtt_payload(b"42.5", None),
            Some(TagValue::Float(42.5))
        );
        assert_eq!(
            parse_mqtt_payload(b"true", None),
            Some(TagValue::Bool(true))
        );
        assert_eq!(
            parse_mqtt_payload(br#"{"pressure": 0.85, "run": true}"#, Some("pressure")),
            Some(TagValue::Float(0.85))
        );
        assert_eq!(
            parse_mqtt_payload(br#"{"pressure": 0.85, "run": true}"#, Some("run")),
            Some(TagValue::Bool(true))
        );
    }

    #[tokio::test]
    async fn broker_reconnect_resubscribes_and_reports_bad_payloads() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::{TcpListener, TcpStream};
        async fn packet(socket: &mut TcpStream, kind: u8) -> Vec<u8> {
            assert_eq!(socket.read_u8().await.unwrap(), kind);
            let length = socket.read_u8().await.unwrap();
            assert!(length < 128);
            let mut data = vec![0; length as usize];
            socket.read_exact(&mut data).await.unwrap();
            data
        }
        tokio::time::timeout(Duration::from_secs(16),async {
            let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut device=scada_core::seed::default_devices().remove(1);
            device.driver_type="mqtt".into();
            device.enabled=true;
            device.config=serde_json::json!({"host":"127.0.0.1","port":listener.local_addr().unwrap().port(),"clientId":"qa"});
            let mut tag=scada_core::seed::default_tags().remove(0);
            tag.id="sample".into();tag.address="foo#v".into();tag.device_id=device.id.clone();
            tag.data_type=scada_core::TagDataType::Int;
            let db=RealTimeDb::new(None);
            db.register_tags(vec![tag.clone()]);
            let mut driver=crate::start(device,vec![tag],db).unwrap();
            let rx=driver.diagnostics.as_mut().unwrap();
            for attempt in 0..2 {
                let (mut socket,_)=listener.accept().await.unwrap();
                packet(&mut socket,0x10).await;
                socket.write_all(&[0x20,2,0,0]).await.unwrap();
                let subscription=packet(&mut socket,0x82).await;
                assert_eq!(&subscription[2..],b"\x00\x03foo\x00");
                socket.write_all(&[0x90,3,subscription[0],subscription[1],0]).await.unwrap();
                rx.wait_for(|s|s.status=="online").await.unwrap();
                socket.write_all(b"\x30\x07\x00\x03foo{}").await.unwrap();
                rx.wait_for(|s|s.status=="degraded" && s.bad_tags==1).await.unwrap();
                socket.write_all(b"\x30\x0c\x00\x03foo{\"v\":5}").await.unwrap();
                let status=rx.wait_for(|s|s.status=="online" && s.good_tags==1).await.unwrap().clone();
                assert_eq!(status.decode_errors,attempt+1);
                assert_eq!(status.successful_requests,attempt+1);
                assert_eq!(status.reconnects,attempt);
                drop(socket);
                rx.wait_for(|s|s.status=="offline").await.unwrap();
            }
            driver.task.abort();
        }).await.unwrap();
    }
}
