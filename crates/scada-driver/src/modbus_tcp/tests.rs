use super::*;
use scada_core::{TagDataType as Kind, seed};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn tag(addr: &str, kind: Kind, ms: i32) -> TagDefinition {
    let mut t = seed::default_tags().remove(0);
    t.address = addr.into();
    t.id = addr.into();
    t.data_type = kind;
    t.poll_interval_ms = ms;
    t.device_id = "modbus_plc_01".into();
    t.writable = false;
    t
}
fn device() -> DeviceConfig {
    let mut d = seed::default_devices().remove(1);
    d.enabled = true;
    d
}

#[test]
fn contiguous_only_same_region_and_period() {
    let mut tags = vec![
        tag("hr:2", Kind::Float32, 100),
        tag("hr:1", Kind::Int16, 100),
        tag("hr:3.5", Kind::Bool, 100),
        tag("hr:5", Kind::Int, 100),
        tag("hr:4", Kind::Int, 500),
        tag("ir:4", Kind::Int, 100),
        tag("coil:9", Kind::Bool, 100),
        tag("coil:10", Kind::Bool, 100),
    ];
    let p = Plan::build(&device(), &tags).unwrap();
    assert_eq!(p.blocks.len(), 5);
    assert_eq!((p.blocks[0].area, p.blocks[0].count), (Area::Coil, 2));
    assert_eq!(
        (
            p.blocks[1].start,
            p.blocks[1].count,
            p.blocks[1].points.len()
        ),
        (1, 3, 3)
    );
    let mut d = device();
    d.config["advanced"] = json!({"pduLength":6});
    tags.truncate(2);
    assert_eq!(Plan::build(&d, &tags).unwrap().blocks.len(), 2);
    let tags: Vec<_> = (0..124)
        .map(|i| tag(&format!("hr:{i}"), Kind::Int, 100))
        .chain([tag("hr:124", Kind::Uint64, 100)])
        .collect();
    let p = Plan::build(&device(), &tags).unwrap();
    assert_eq!(
        p.blocks.iter().map(|b| b.count).collect::<Vec<_>>(),
        [124, 4]
    );
    let due = Instant::now();
    assert_eq!(
        next_due(due, due + Duration::from_millis(350), 100),
        (due + Duration::from_millis(400), 3)
    );
}

#[test]
fn addresses_validation_and_bit_masks() {
    let mut d = device();
    d.config["baseAddr"] = json!(1);
    for addr in ["400001.15", "40001.15", "hr:1.15"] {
        let mut t = tag(addr, Kind::Bool, 0);
        t.writable = true;
        let p = Plan::build(&d, &[t]).unwrap();
        let point = &p.points[0];
        assert_eq!((point.start, point.period_ms), (0, 1000));
        assert_eq!(point.decode(&[0x8001]).unwrap(), TagValue::Bool(true));
        assert!(matches!(
            point.write_request(&TagValue::Bool(false)),
            Ok(Request::MaskWriteRegister(0, 0x7fff, 0))
        ));
    }
    for (address, kind) in [
        ("hr:0", Kind::Int),
        ("hr:65536", Kind::Float),
        ("hr:1.16", Kind::Bool),
        ("hr:1", Kind::Bool),
        ("di:3", Kind::Uint32),
        ("ir:1", Kind::String),
        ("hr:1/126", Kind::String),
    ] {
        assert!(
            validate(&d, &[tag(address, kind, 100)]).is_err(),
            "{address}"
        );
    }
    let mut ro = tag("ir:2", Kind::Uint16, 200);
    ro.writable = true;
    assert!(validate(&d, &[ro]).is_err());
    assert!(unpack(Area::Input, 2, Response::ReadInputRegisters(vec![1])).is_err());
    assert!(unpack(Area::Coil, 9, Response::ReadCoils(vec![true; 8])).is_err());
}

#[test]
fn register_codec_roundtrips_and_known_vectors() {
    for (order, raw) in [
        ("ABCD", [0x3f80, 0]),
        ("BADC", [0x803f, 0]),
        ("CDAB", [0, 0x3f80]),
        ("DCBA", [0, 0x803f]),
    ] {
        let mut t = tag("hr:1", Kind::Float32, 100);
        t.byte_order = order.into();
        let p = Plan::build(&device(), &[t]).unwrap();
        assert_eq!(p.points[0].decode(&raw).unwrap(), TagValue::Float(1.0));
    }
    for (kind, val) in [
        (Kind::Int16, TagValue::Int(-32768)),
        (Kind::Uint16, TagValue::Int(65535)),
        (Kind::Int32, TagValue::Int(-22334455)),
        (Kind::Uint32, TagValue::Int(4294967295)),
        (Kind::Int64, TagValue::String(i64::MIN.to_string())),
        (Kind::Uint64, TagValue::String(u64::MAX.to_string())),
        (Kind::Float32, TagValue::Float(-0.125)),
        (Kind::Float64, TagValue::Float(std::f64::consts::PI)),
        (Kind::String, TagValue::String("站1".into())),
    ] {
        for order in ["1234", "2143", "3412", "4321"] {
            let mut t = tag(
                if kind == Kind::String {
                    "hr:1/4"
                } else {
                    "hr:1"
                },
                kind,
                100,
            );
            t.byte_order = order.into();
            t.writable = true;
            let plan = Plan::build(&device(), &[t]).unwrap();
            let point = &plan.points[0];
            let words = match point.write_request(&val).unwrap() {
                Request::WriteMultipleRegisters(_, w) => w.into_owned(),
                Request::WriteSingleRegister(_, w) => vec![w],
                _ => panic!(),
            };
            assert_eq!(point.decode(&words).unwrap(), val);
        }
    }
    let mut d = device();
    d.config["advanced"] = json!({"boFloat32":"3412"});
    let mut t = tag("hr:1", Kind::Float, 100);
    t.byte_order = "device".into();
    let p = Plan::build(&d, &[t]).unwrap();
    assert_eq!(
        p.points[0].decode(&[0, 0x3f80]).unwrap(),
        TagValue::Float(1.0)
    );
    assert!(p.points[0].decode(&[0, 0x7fc0]).is_err());
}

async fn read_request(stream: &mut TcpStream) -> [u8; 12] {
    let mut frame = [0; 12];
    stream.read_exact(&mut frame).await.unwrap();
    frame
}
async fn reply(stream: &mut TcpStream, req: &[u8], pdu: &[u8]) {
    let mut res = req[..7].to_vec();
    res[5] = pdu.len() as u8 + 1;
    res.extend(pdu);
    stream.write_all(&res).await.unwrap();
}

fn launch(
    listener: &TcpListener,
    tags: Vec<TagDefinition>,
    response_ms: u64,
) -> (RealTimeDb, crate::DriverTask) {
    let mut d = device();
    d.config = json!({"host":"127.0.0.1","port":listener.local_addr().unwrap().port(),"unitId":7,
        "responseTimeoutMs":response_ms,"reconnectInitialMs":100,"reconnectMaxMs":200});
    let db = RealTimeDb::new(None);
    db.register_tags(tags.clone());
    let driver = crate::start(d, tags, db.clone()).unwrap();
    (db, driver)
}

#[tokio::test]
async fn wire_batch_and_multiple_rates() {
    timeout(Duration::from_secs(5), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (db, driver) = launch(
            &listener,
            vec![
                tag("hr:0", Kind::Uint16, 50),
                tag("hr:1", Kind::Float32, 50),
                tag("hr:3", Kind::Int, 250),
                tag("coil:1", Kind::Bool, 250),
                tag("coil:2", Kind::Bool, 250),
            ],
            1000,
        );
        let (mut stream, _) = listener.accept().await.unwrap();
        let (mut fast, mut slow) = (0, 0);
        while slow < 2 {
            let req = read_request(&mut stream).await;
            assert_eq!(req[6], 7);
            let pdu: &[u8] = match &req[7..] {
                [3, 0, 0, 0, 3] => {
                    fast += 1;
                    &[3, 6, 0, 17, 0x3f, 0x80, 0, 0]
                }
                [3, 0, 3, 0, 1] => {
                    slow += 1;
                    &[3, 2, 0, 22]
                }
                [1, 0, 1, 0, 2] => &[1, 1, 2],
                other => panic!("unexpected request {other:?}"),
            };
            reply(&mut stream, &req, pdu).await;
        }
        assert!(fast >= 3, "fast={fast},slow={slow}");
        assert_eq!(db.get_point("hr:1").unwrap().value, TagValue::Float(1.0));
        assert_eq!(db.get_point("coil:2").unwrap().value, TagValue::Bool(true));
        let stats = driver.diagnostics.as_ref().unwrap().borrow().clone();
        assert_eq!((stats.block_count, stats.good_tags), (3, 5));
        driver.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn timeout_bad_quality_reconnect_and_no_write_replay() {
    timeout(Duration::from_secs(5), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut t = tag("hr:0", Kind::Int, 50);
        t.writable = true;
        let (db, mut driver) = launch(&listener, vec![t], 120);
        let rx = driver.diagnostics.as_mut().unwrap();
        let (mut first, _) = listener.accept().await.unwrap();
        let _req = read_request(&mut first).await;
        rx.wait_for(|s| s.status == "offline").await.unwrap();
        assert_eq!(rx.borrow().timeouts, 1);
        assert_eq!(db.get_point("hr:0").unwrap().quality, TagQuality::Bad);
        assert!(db.write_tag("hr:0", TagValue::Int(7)).await.is_err());
        let (mut second, _) = listener.accept().await.unwrap();
        let req = read_request(&mut second).await;
        assert_eq!(req[7], 3);
        reply(&mut second, &req, &[3, 2, 0, 9]).await;
        rx.wait_for(|s| s.status == "online").await.unwrap();
        assert_eq!(rx.borrow().reconnects, 1);
        assert_eq!(db.get_point("hr:0").unwrap().value, TagValue::Int(9));
        drop(second);
        rx.wait_for(|s| s.status == "offline").await.unwrap();
        assert_eq!(db.get_point("hr:0").unwrap().quality, TagQuality::Bad);
        driver.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn illegal_address_is_isolated_without_resetting_connection() {
    timeout(Duration::from_secs(4), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (db, mut driver) = launch(
            &listener,
            vec![tag("ir:1", Kind::Int, 500), tag("ir:2", Kind::Int, 500)],
            1000,
        );
        let (mut stream, _) = listener.accept().await.unwrap();
        for (start, n) in [(1, 2), (1, 1), (2, 1)] {
            let req = read_request(&mut stream).await;
            assert_eq!(&req[7..], &[4, 0, start, 0, n]);
            reply(
                &mut stream,
                &req,
                if n == 2 || start == 2 {
                    &[0x84, 2]
                } else {
                    &[4, 2, 0, 44]
                },
            )
            .await;
        }
        let rx = driver.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.exceptions == 2).await.unwrap();
        assert_eq!(rx.borrow().status, "degraded");
        assert_eq!(db.get_point("ir:1").unwrap().value, TagValue::Int(44));
        assert_eq!(db.get_point("ir:2").unwrap().quality, TagQuality::Bad);
        assert_eq!(rx.borrow().reconnects, 0);
        driver.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn writes_match_wire_format_and_reject_invalid_echo() {
    timeout(Duration::from_secs(6), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut t = tag("hr:10", Kind::Float32, 60_000);
        t.byte_order = "CDAB".into();
        t.writable = true;
        let mut flag = tag("hr:12.3", Kind::Bool, 60_000);
        flag.writable = true;
        let (db, mut driver) = launch(&listener, vec![t, flag], 1000);
        let (mut stream, _) = listener.accept().await.unwrap();
        let req = read_request(&mut stream).await;
        reply(&mut stream, &req, &[3, 6, 0, 0, 0, 0, 0, 0]).await;
        let rx = driver.diagnostics.as_mut().unwrap();
        rx.wait_for(|s| s.status == "online").await.unwrap();
        let plc = async {
            let mut packet = [0; 17];
            stream.read_exact(&mut packet).await.unwrap();
            assert_eq!(&packet[7..], &[16, 0, 10, 0, 2, 4, 0, 0, 0x3f, 0x80]);
            reply(&mut stream, &packet, &[16, 0, 10, 0, 2]).await;
            let mut mask = [0; 14];
            stream.read_exact(&mut mask).await.unwrap();
            assert_eq!(&mask[7..], &[22, 0, 12, 0xff, 0xf7, 0, 8]);
            reply(&mut stream, &mask, &mask[7..]).await;
            stream.read_exact(&mut mask).await.unwrap();
            // Mismatched address is not an acknowledgement.
            reply(&mut stream, &mask, &[22, 0, 13, 0xff, 0xf7, 0, 0]).await;
        };
        let client = async {
            db.write_tag("hr:10", TagValue::Float(1.0)).await.unwrap();
            db.write_tag("hr:12.3", TagValue::Bool(true)).await.unwrap();
            assert!(
                db.write_tag("hr:12.3", TagValue::Bool(false))
                    .await
                    .is_err()
            );
            rx.wait_for(|s| s.status == "offline").await.unwrap();
            assert_eq!(rx.borrow().write_requests, 3);
        };
        tokio::join!(plc, client);
        driver.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn repeated_failure_caps_backoff_and_decoder_recovers() {
    timeout(Duration::from_secs(6), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (db, mut driver) = launch(&listener, vec![tag("hr:7", Kind::Float32, 50)], 500);
        let rx = driver.diagnostics.as_mut().unwrap();
        for (n, wait) in [(1, 100), (2, 200), (3, 200)] {
            let (stream, _) = listener.accept().await.unwrap();
            drop(stream);
            rx.wait_for(|s| s.transport_errors >= n).await.unwrap();
            assert_eq!(rx.borrow().retry_in_ms, Some(wait));
        }
        let (mut stream, _) = listener.accept().await.unwrap();
        let req = read_request(&mut stream).await;
        reply(&mut stream, &req, &[3, 4, 0x7f, 0xc0, 0, 0]).await;
        rx.wait_for(|s| s.decode_errors == 1).await.unwrap();
        assert_eq!(db.get_point("hr:7").unwrap().quality, TagQuality::Bad);
        let req = read_request(&mut stream).await;
        reply(&mut stream, &req, &[3, 4, 0x3f, 0x80, 0, 0]).await;
        rx.wait_for(|s| s.status == "online").await.unwrap();
        assert_eq!(db.get_point("hr:7").unwrap().value, TagValue::Float(1.0));
        drop(stream);
        rx.wait_for(|s| s.transport_errors == 4).await.unwrap();
        assert_eq!(rx.borrow().retry_in_ms, Some(100));
        driver.task.abort();
    })
    .await
    .unwrap();
}

#[test]
fn serial_validation_station_boundaries_and_block_ownership() {
    let mut d = device();
    d.driver_type = "modbus_rtu".into();
    d.config = json!({"serialPort":"COM12","baudRate":9600,"unitId":2,"parity":"even","dataBits":8,"stopBits":1});
    let points = [
        tag("hr:0", Kind::Int, 100),
        tag("2@hr:1", Kind::Int, 100),
        tag("3@40001", Kind::Int, 100),
    ];
    let p = Plan::build(&d, &points).unwrap();
    assert_eq!(p.blocks.len(), 2);
    assert_eq!((p.blocks[0].unit, p.blocks[0].count), (2, 2));
    assert_eq!((p.blocks[1].unit, p.blocks[1].start), (3, 0));
    assert_eq!(p.gap, Duration::from_micros(4011));
    for (key, value) in [
        ("unitId", json!(0)),
        ("unitId", json!(248)),
        ("serialPort", json!("")),
        ("serialPort", json!("COM0")),
        ("parity", json!("invalid")),
        ("baudRate", json!(0)),
        ("dataBits", json!(7)),
        ("stopBits", json!(3)),
        ("frameGapMs", json!(-1)),
    ] {
        let mut invalid = d.clone();
        invalid.config[key] = value;
        assert!(crate::validate(&invalid, &points).is_err(), "{key}");
    }
    for addr in ["0@hr:1", "248@hr:1", "1@1@hr:0", "x@40001", "@hr:1"] {
        assert!(
            crate::validate(&d, &[tag(addr, Kind::Int, 50)]).is_err(),
            "{addr}"
        );
    }
    let mut other = d.clone();
    other.id = "duplicate".into();
    assert!(crate::validate_channels([&d, &other].into_iter()).is_err());
    other.enabled = false;
    assert!(crate::validate_channels([&d, &other].into_iter()).is_ok());
    d.driver_type = "modbus_tcp".into();
    assert!(crate::validate(&d, &[tag("255@hr:0", Kind::Int, 100)]).is_ok());
}

// Independent reference checksum for the test peer.
fn frame(bytes: &[u8]) -> Vec<u8> {
    let mut crc = 0xffffu16;
    for b in bytes {
        crc ^= u16::from(*b);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0xa001
            } else {
                crc >> 1
            };
        }
    }
    let mut out = bytes.to_vec();
    out.extend(crc.to_le_bytes());
    out
}

#[tokio::test]
async fn rtu_tunnel_fragments_read_and_write_with_crc() {
    timeout(Duration::from_secs(5), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut d = device();
        d.driver_type = "modbus_rtu_tcp".into();
        d.config =
            json!({"host":"127.0.0.1","port":listener.local_addr().unwrap().port(),"unitId":1});
        let mut t = tag("7@hr:9", Kind::Uint16, 10000);
        t.writable = true;
        let db = RealTimeDb::new(None);
        db.register_tags([t.clone()]);
        let mut driver = crate::start(d, vec![t], db.clone()).unwrap();
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut req = [0; 8];
        stream.read_exact(&mut req).await.unwrap();
        assert_eq!(req.to_vec(), frame(&[7, 3, 0, 9, 0, 1]));
        let reply = frame(&[7, 3, 2, 0, 42]);
        stream.write_all(&reply[..3]).await.unwrap();
        stream.write_all(&reply[3..]).await.unwrap();
        driver
            .diagnostics
            .as_mut()
            .unwrap()
            .wait_for(|s| s.status == "online")
            .await
            .unwrap();
        assert_eq!(db.get_point("7@hr:9").unwrap().value, TagValue::Int(42));
        let peer = async {
            stream.read_exact(&mut req).await.unwrap();
            assert_eq!(req.to_vec(), frame(&[7, 6, 0, 9, 0, 53]));
            stream.write_all(&req).await.unwrap();
        };
        let (_, result) = tokio::join!(peer, db.write_tag("7@hr:9", TagValue::Int(53)));
        result.unwrap();
        driver.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn rtu_rejects_wrong_unit_and_bad_crc() {
    for corrupt in [false, true] {
        let (client, mut peer) = tokio::io::duplex(256);
        let mut ctx = tokio_modbus::client::rtu::attach_slave(client, Slave(1));
        let bad = async {
            let mut request = [0; 8];
            peer.read_exact(&mut request).await.unwrap();
            let mut reply = frame(&[if corrupt { 1 } else { 2 }, 3, 2, 0, 5]);
            if corrupt {
                reply[6] ^= 1;
            }
            peer.write_all(&reply).await.unwrap();
            peer.shutdown().await.unwrap();
        };
        let (_, result) = tokio::join!(
            bad,
            timeout(
                Duration::from_secs(1),
                ctx.call(Request::ReadHoldingRegisters(0, 1))
            )
        );
        assert!(!matches!(result, Ok(Ok(Ok(_)))));
    }
}

#[tokio::test]
async fn tcp_timeout_isolated_per_unit_and_failed_station_recovers() {
    timeout(Duration::from_secs(6), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (db, mut driver) = launch(
            &listener,
            vec![tag("hr:0", Kind::Int, 50), tag("8@hr:0", Kind::Int, 50)],
            100,
        );
        let rx = driver.diagnostics.as_mut().unwrap();
        let (mut first, _) = listener.accept().await.unwrap();
        let req = read_request(&mut first).await;
        assert_eq!(req[6], 7);
        reply(&mut first, &req, &[3, 2, 0, 7]).await;
        let lost = read_request(&mut first).await;
        assert_eq!(lost[6], 8);
        let (mut second, _) = listener.accept().await.unwrap();
        assert_eq!(db.get_point("hr:0").unwrap().quality, TagQuality::Good);
        assert_eq!(db.get_point("8@hr:0").unwrap().quality, TagQuality::Bad);
        assert_eq!(rx.borrow().stations[&8].failures, 1);
        let mut healthy = 0;
        loop {
            let req = read_request(&mut second).await;
            reply(&mut second, &req, &[3, 2, 0, req[6]]).await;
            if req[6] == 8 {
                break;
            }
            healthy += 1;
        }
        assert!(healthy > 0);
        rx.wait_for(|s| s.status == "online").await.unwrap();
        assert_eq!(db.get_point("8@hr:0").unwrap().value, TagValue::Int(8));
        driver.task.abort();
    })
    .await
    .unwrap();
}
