use super::*;
use crate::MemberLayout;
use scada_core::{TagQuality, seed};
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream, UdpSocket},
    time::timeout,
};

fn device(cpu: &str, transport: &str) -> DeviceConfig {
    let mut d = seed::default_devices().remove(1);
    d.enabled = true;
    d.id = "fins_test".into();
    d.driver_type = "omron_fins".into();
    d.config = json!({"host":"127.0.0.1","plcType":cpu,"transport":transport,"responseTimeoutMs":450,"reconnectInitialMs":100});
    d
}
fn tag(addr: &str, kind: Kind) -> TagDefinition {
    let mut t = seed::default_tags().remove(0);
    t.id = addr.into();
    t.address = addr.into();
    t.device_id = "fins_test".into();
    t.data_type = kind;
    t.poll_interval_ms = 5000;
    t.writable = false;
    t.byte_order = "device".into();
    t
}

#[test]
fn six_areas_codes_aliases_and_extended_banks() {
    let cfg = Config::load(&device("CJ", "TCP")).unwrap();
    for (prefix, word, bit) in [
        ("CIO", 0xb0, 0x30),
        ("DM", 0x82, 2),
        ("D", 0x82, 2),
        ("WR", 0xb1, 0x31),
        ("W", 0xb1, 0x31),
        ("HR", 0xb2, 0x32),
        ("H", 0xb2, 0x32),
        ("AR", 0xb3, 0x33),
        ("A", 0xb3, 0x33),
        ("EM", 0x98, 0x0a),
        ("EM0:", 0xa0, 0x20),
        ("E0.", 0xa0, 0x20),
        ("E0_", 0xa0, 0x20),
        ("emf:", 0xaf, 0x2f),
        ("EM10:", 0x60, 0xe0),
        ("EM18:", 0x68, 0xe8),
    ] {
        for (tail, k, code, start) in [
            ("100", Kind::Uint16, word, 100),
            ("100.03", Kind::Bool, bit, 1603),
        ] {
            let a = cfg.point(&tag(&format!("{prefix}{tail}"), k)).unwrap().0;
            assert_eq!((a.area.code, a.start, a.size), (code, start, 1));
        }
    }
}

#[test]
fn configuration_guards_and_port_collisions() {
    let d = device("CS", "UDP");
    for (key, v) in [
        ("plcType", json!("other")),
        ("transport", json!("serial")),
        ("da1", json!(255)),
        ("sa1", json!(-1)),
        ("dna", json!(128)),
        ("dna", json!(1)),
        ("sna", json!(255)),
        ("gct", json!(8)),
        ("maxWords", json!(1000)),
        ("maxBits", json!(1999)),
        ("wordOrder", json!("unknown")),
    ] {
        let mut bad = d.clone();
        bad.config[key] = v;
        assert!(crate::validate(&bad, &[]).is_err(), "{key}");
    }
    let mut d = d;
    d.config["localPort"] = json!(9600);
    let mut second = d.clone();
    second.id = "other".into();
    assert!(crate::validate_channels([&d, &second].into_iter()).is_err());
    second.config["localPort"] = json!(0);
    assert!(crate::validate_channels([&d, &second].into_iter()).is_ok());
    second.config["sa1"] = json!(10);
    second.config["da1"] = json!(10);
    assert!(validate(&second, &[]).is_err());
}
#[test]
fn model_and_range_validation() {
    for cpu in ["CJ", "CS", "CP", "NJ", "NX"] {
        let d = device(cpu, "TCP");
        assert!(
            validate(
                &d,
                &[
                    tag("DM32767", Kind::Uint16),
                    tag("CIO6143.15", Kind::Bool),
                    tag("EM1:100", Kind::Int32)
                ]
            )
            .is_ok()
        );
        for (a, k) in [
            ("D32767", Kind::Float32),
            ("WR512", Kind::Uint16),
            ("H1536.0", Kind::Bool),
            ("CIO0.16", Kind::Bool),
            ("EM19:1", Kind::Int16),
            ("DM12.3", Kind::Int32),
            ("AR5000", Kind::Uint16),
            ("EM0:", Kind::Uint16),
            ("D32767/2", Kind::String),
            ("D0/0", Kind::String),
            ("A0", Kind::Bool),
        ] {
            assert!(validate(&d, &[tag(a, k)]).is_err(), "{cpu}: {a}");
        }
        let mut t = tag("AR0", Kind::Uint16);
        assert_eq!(
            validate(&d, &[t.clone()]).is_ok(),
            !matches!(cpu, "NJ" | "NX")
        );
        t.writable = true;
        assert!(validate(&d, &[t.clone()]).is_err());
        assert!(
            crate::driver("omron_fins").unwrap().validate_write.unwrap()(&d, &t, &TagValue::Int(1))
                .is_err()
        );
    }
}
#[test]
fn words_bits_and_text_are_lossless() {
    let cfg = Config::load(&device("CP", "TCP")).unwrap();
    for (k, v, b) in [
        (Kind::Int16, TagValue::Int(-2), vec![255, 254]),
        (
            Kind::Uint32,
            TagValue::Int(0x12345678),
            vec![86, 120, 18, 52],
        ),
        (Kind::Float32, TagValue::Float(1.5), vec![0, 0, 63, 192]),
        (
            Kind::Float64,
            TagValue::Float(-0.25),
            vec![0, 0, 0, 0, 0, 0, 191, 208],
        ),
        (
            Kind::Uint64,
            TagValue::String(u64::MAX.to_string()),
            vec![255; 8],
        ),
        (
            Kind::String,
            TagValue::String("泵".into()),
            vec![230, 179, 181, 0],
        ),
        (Kind::Bool, TagValue::Bool(true), vec![1]),
    ] {
        let a = cfg
            .point(&tag(
                match k {
                    Kind::String => "D0/2",
                    Kind::Bool => "WR2.10",
                    _ => "DM0",
                },
                k,
            ))
            .unwrap()
            .0;
        assert_eq!(a.encode(k, &v).unwrap(), b);
        assert_eq!(a.decode(k, &b).unwrap(), v);
    }
    let mut t = tag("D1", Kind::Float32);
    t.byte_order = "ABCD".into();
    let a = cfg.point(&t).unwrap().0;
    assert_eq!(
        a.decode(t.data_type, &[63, 128, 0, 0]).unwrap(),
        TagValue::Float(1.0)
    );
    assert!(a.decode(t.data_type, &f32::NAN.to_be_bytes()).is_err());
    assert!(
        cfg.point(&tag("D0.0", Kind::Bool))
            .unwrap()
            .0
            .decode(Kind::Bool, &[2])
            .is_err()
    );
}

#[test]
fn structure_offsets_and_alias_overlap() {
    let d = device("CJ", "TCP");
    let mut l = Layout::new(&d, "EM2:100", true).unwrap();
    assert_eq!(l.member(Kind::Bool, ".15").unwrap(), "EM2:100.15");
    assert!(l.reserve("E2_100.15", Kind::Bool).is_err());
    assert!(l.reserve("E3_100.15", Kind::Bool).is_ok());
    assert!(l.member(Kind::Uint16, "+0").is_err());
    assert_eq!(l.member(Kind::Float32, "+2").unwrap(), "EM2:102");
    assert!(l.member(Kind::Int16, "+3").is_err());
    assert_eq!(l.member(Kind::String, "+4/8").unwrap(), "EM2:104/8");
    assert!(Layout::new(&d, "AR1", true).is_err());
}
#[test]
fn merge_by_bank_unit_period_and_gap() {
    let mut d = device("CJ", "TCP");
    let mut slow = tag("D3", Kind::Int16);
    slow.poll_interval_ms = 0;
    let tags = [
        tag("CIO0.15", Kind::Bool),
        tag("CIO1.0", Kind::Bool),
        tag("EM0:0", Kind::Uint16),
        tag("EM1:1", Kind::Uint16),
        tag("D0", Kind::Int16),
        tag("DM2", Kind::Int16),
        slow,
    ];
    assert_eq!(
        polling::Plan::<Config>::build(&d, &tags)
            .unwrap()
            .blocks(4)
            .len(),
        6
    );
    d.config["maxGap"] = json!(1);
    let plan = polling::Plan::<Config>::build(&d, &tags).unwrap();
    assert_eq!(plan.blocks(4).len(), 5);
    assert_eq!(plan.blocks(2).len(), 6);
}

fn response(r: &[u8], code: u16, data: &[u8]) -> Vec<u8> {
    let mut b = vec![192, 0, 2];
    b.extend(&r[6..9]);
    b.extend(&r[3..6]);
    b.extend(&r[9..12]);
    b.extend(code.to_be_bytes());
    b.extend(data);
    b
}
fn packet(command: u8, data: &[u8]) -> Vec<u8> {
    let mut b = vec![
        70,
        73,
        78,
        83,
        0,
        0,
        0,
        8 + data.len() as u8,
        0,
        0,
        0,
        command,
        0,
        0,
        0,
        0,
    ];
    b.extend(data);
    b
}
async fn job(s: &mut TcpStream) -> Vec<u8> {
    let mut h = [0; 16];
    s.read_exact(&mut h).await.unwrap();
    assert_eq!(&h[..7], b"FINS\0\0\0");
    assert_eq!(&h[8..], &[0, 0, 0, 2, 0, 0, 0, 0]);
    let mut data = vec![0; h[7] as usize - 8];
    s.read_exact(&mut data).await.unwrap();
    data
}
async fn handshake(l: &TcpListener, sa1: u8) -> TcpStream {
    let (mut s, _) = l.accept().await.unwrap();
    s.set_nodelay(true).unwrap();
    let mut b = [0; 20];
    s.read_exact(&mut b).await.unwrap();
    assert_eq!(b.as_slice(), packet(0, &[0, 0, 0, sa1]));
    for part in packet(1, &[0, 0, 0, 21, 0, 0, 0, 40]).chunks(5) {
        s.write_all(part).await.unwrap();
    }
    s
}
fn launch(d: DeviceConfig, tags: Vec<TagDefinition>) -> (RealTimeDb, crate::DriverTask) {
    let db = RealTimeDb::new(None);
    db.register_tags(tags.clone());
    let task = crate::start(d, tags, db.clone()).unwrap();
    (db, task)
}
async fn tcp(
    mut d: DeviceConfig,
    tags: Vec<TagDefinition>,
) -> (TcpListener, RealTimeDb, crate::DriverTask) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    d.config["port"] = json!(l.local_addr().unwrap().port());
    let (db, task) = launch(d, tags);
    (l, db, task)
}

#[tokio::test]
async fn tcp_auto_nodes_keepalive_merged_read_and_word_write() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("D100", Kind::Int16);
        t.writable = true;
        let (l, db, mut task) =
            tcp(device("CJ", "TCP"), vec![t, tag("DM101", Kind::Float32)]).await;
        let mut s = handshake(&l, 0).await;
        let r = job(&mut s).await;
        assert_eq!(
            r,
            [
                128, 0, 2, 0, 40, 0, 0, 21, 0, r[9], 1, 1, 130, 0, 100, 0, 0, 3
            ]
        );
        s.write_all(&packet(6, &[])).await.unwrap();
        let reply = packet(2, &response(&r, 0, &[0, 42, 0, 0, 63, 128]));
        for b in reply.chunks(3) {
            s.write_all(b).await.unwrap();
        }
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        let stats = rx.borrow().fins.clone().unwrap();
        assert_eq!((stats.sa1, stats.da1, stats.peer_node), (21, 40, Some(40)));
        assert_eq!(db.get_point("D100").unwrap().value, TagValue::Int(42));
        assert_eq!(db.get_point("DM101").unwrap().value, TagValue::Float(1.0));
        for code in [0x2101, 0] {
            let peer = async {
                let r = job(&mut s).await;
                assert_eq!(&r[10..], &[1, 2, 130, 0, 100, 0, 0, 1, 255, 254]);
                s.write_all(&packet(2, &response(&r, code, &[])))
                    .await
                    .unwrap();
            };
            let (_, result) = tokio::join!(peer, db.write_tag("D100", TagValue::Int(-2)));
            assert_eq!(result.is_ok(), code == 0);
        }
        assert_eq!(rx.borrow().exceptions, 1);
        task.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn tcp_manual_source_and_routed_bank_bit_write() {
    timeout(Duration::from_secs(5), async {
        let mut d = device("CS", "TCP");
        for (k, v) in [
            ("sa1", 21),
            ("sna", 1),
            ("sa2", 16),
            ("dna", 2),
            ("da1", 11),
            ("da2", 17),
            ("gct", 7),
        ] {
            d.config[k] = json!(v);
        }
        let mut t = tag("EM2:10.15", Kind::Bool);
        t.writable = true;
        let (l, db, mut task) = tcp(d, vec![t, tag("EM2:11.0", Kind::Bool)]).await;
        let mut s = handshake(&l, 21).await;
        let r = job(&mut s).await;
        assert_eq!(
            r,
            [
                128, 0, 7, 2, 11, 17, 1, 21, 16, r[9], 1, 1, 34, 0, 10, 15, 0, 2
            ]
        );
        s.write_all(&packet(2, &response(&r, 0, &[0, 1])))
            .await
            .unwrap();
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(
            db.get_point("EM2:11.0").unwrap().value,
            TagValue::Bool(true)
        );
        let peer = async {
            let r = job(&mut s).await;
            assert_eq!(&r[10..], &[1, 2, 34, 0, 10, 15, 0, 1, 1]);
            s.write_all(&packet(2, &response(&r, 0, &[])))
                .await
                .unwrap();
        };
        let (_, result) = tokio::join!(peer, db.write_tag("EM2:10.15", TagValue::Bool(true)));
        result.unwrap();
        task.task.abort();
    })
    .await
    .unwrap()
}
#[tokio::test]
async fn udp_ignores_stale_sid_and_writes_only_target_bit() {
    timeout(Duration::from_secs(5), async {
        let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut d = device("CP", "UDP");
        d.config["port"] = json!(udp.local_addr().unwrap().port());
        d.config["sa1"] = json!(8);
        let mut t = tag("CIO0.03", Kind::Bool);
        t.writable = true;
        let (db, mut task) = launch(d, vec![t]);
        let mut buf = [0; 64];
        let (n, peer) = udp.recv_from(&mut buf).await.unwrap();
        let r = &buf[..n];
        assert_eq!(
            r,
            &[128, 0, 2, 0, 1, 0, 0, 8, 0, r[9], 1, 1, 48, 0, 0, 3, 0, 1]
        );
        let mut stale = response(r, 0, &[1]);
        stale[9] ^= 1;
        udp.send_to(&stale, peer).await.unwrap();
        udp.send_to(&response(r, 0, &[0]), peer).await.unwrap();
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(
            db.get_point("CIO0.03").unwrap().value,
            TagValue::Bool(false)
        );
        assert_eq!(
            rx.borrow().fins.as_ref().unwrap().local_port,
            Some(peer.port())
        );
        let plc = async {
            let (n, dst) = udp.recv_from(&mut buf).await.unwrap();
            assert_eq!(peer, dst);
            assert_eq!(&buf[10..n], &[1, 2, 48, 0, 0, 3, 0, 1, 1]);
            udp.send_to(&response(&buf[..n], 0, &[]), peer)
                .await
                .unwrap();
        };
        let (_, result) = tokio::join!(plc, db.write_tag("CIO0.03", TagValue::Bool(true)));
        result.unwrap();
        task.task.abort();
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn wrong_route_wrong_sid_and_short_data_mark_bad() {
    timeout(Duration::from_secs(6), async {
        for index in [4, 7, 9, 11, 14] {
            let (l, db, mut task) = tcp(device("NX", "TCP"), vec![tag("DM0", Kind::Uint16)]).await;
            let mut s = handshake(&l, 0).await;
            let mut b = response(&job(&mut s).await, 0, &[0, 42]);
            if index == 14 {
                b.pop();
            } else {
                b[index] ^= 1;
            }
            s.write_all(&packet(2, &b)).await.unwrap();
            let rx = task.diagnostics.as_mut().unwrap();
            rx.wait_for(|d| d.status == "offline").await.unwrap();
            assert_eq!(db.get_point("DM0").unwrap().quality, TagQuality::Bad);
            task.task.abort();
        }
    })
    .await
    .unwrap()
}
#[tokio::test]
async fn negative_ack_splits_merged_range() {
    timeout(Duration::from_secs(5), async {
        let (l, db, mut task) = tcp(
            device("NJ", "TCP"),
            vec![tag("WR0", Kind::Uint16), tag("WR1", Kind::Uint16)],
        )
        .await;
        let mut s = handshake(&l, 0).await;
        for (count, code, b) in [
            (2, 0x1103, vec![]),
            (1, 0, vec![0, 42]),
            (1, 0x1103, vec![]),
        ] {
            let r = job(&mut s).await;
            assert_eq!(r[17], count);
            s.write_all(&packet(2, &response(&r, code, &b)))
                .await
                .unwrap();
        }
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "degraded").await.unwrap();
        assert_eq!(rx.borrow().block_count, 2);
        assert_eq!(db.get_point("WR0").unwrap().value, TagValue::Int(42));
        assert_eq!(db.get_point("WR1").unwrap().quality, TagQuality::Bad);
        task.task.abort();
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn reconnect_does_not_repeat_unconfirmed_write() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("HR1", Kind::Int16);
        t.writable = true;
        let (l, db, mut task) = tcp(device("CJ", "TCP"), vec![t]).await;
        let mut s = handshake(&l, 0).await;
        let r = job(&mut s).await;
        s.write_all(&packet(2, &response(&r, 0, &[0, 0])))
            .await
            .unwrap();
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        let (r, result) = tokio::join!(job(&mut s), db.write_tag("HR1", TagValue::Int(9)));
        assert_eq!(r[11], 2);
        assert!(result.is_err());
        rx.wait_for(|d| d.status == "offline").await.unwrap();
        assert_eq!(rx.borrow().timeouts, 1);
        let mut s = handshake(&l, 0).await;
        let r = job(&mut s).await;
        assert_eq!(r[11], 1);
        s.write_all(&packet(2, &response(&r, 0, &[0, 9])))
            .await
            .unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(db.get_point("HR1").unwrap().value, TagValue::Int(9));
        assert!(
            timeout(Duration::from_millis(120), job(&mut s))
                .await
                .is_err()
        );
        task.task.abort();
    })
    .await
    .unwrap()
}
