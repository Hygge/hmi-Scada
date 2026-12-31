use super::*;
use crate::MemberLayout;
use scada_core::{TagQuality, seed};
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream, UdpSocket},
    time::timeout,
};

fn device(cpu: &str, frame: &str, transport: &str) -> DeviceConfig {
    let mut d = seed::default_devices().remove(1);
    d.enabled = true;
    d.id = "mc_test".into();
    d.driver_type = "mitsubishi_mc".into();
    d.config = json!({"host":"127.0.0.1","plcType":cpu,"frame":frame,"transport":transport,"responseTimeoutMs":500,"reconnectInitialMs":80});
    d
}
fn tag(addr: &str, kind: Kind) -> TagDefinition {
    let mut t = seed::default_tags().remove(0);
    t.id = addr.into();
    t.address = addr.into();
    t.device_id = "mc_test".into();
    t.data_type = kind;
    t.poll_interval_ms = 5000;
    t.writable = false;
    t.byte_order = "device".into();
    t
}
fn point(cpu: &str, addr: &str, kind: Kind) -> Address {
    let cfg = Config::load(&device(cpu, "3E", "TCP")).unwrap();
    cfg.point(&tag(addr, kind)).unwrap().0
}

#[test]
fn model_radices_and_device_widths() {
    for cpu in ["Q", "L", "iQ-R", "FX", "iQ-F"] {
        let fx = cpu == "FX" || cpu == "iQ-F";
        assert_eq!(point(cpu, "X10", Kind::Bool).start, if fx { 8 } else { 16 });
        assert_eq!(
            point(cpu, "y17", Kind::Bool).start,
            if fx { 15 } else { 23 }
        );
        assert_eq!(point(cpu, "D100", Kind::Int16).start, 100);
        assert_eq!(point(cpu, "W1A", Kind::Uint16).start, 26);
        assert_eq!(point(cpu, "BFF", Kind::Bool).start, 255);
        assert_eq!(point(cpu, "ZR10", Kind::Float64).size, 4);
        assert_eq!(point(cpu, "D10", Kind::Int).size, 2);
    }
    assert_eq!(
        point("Q", "D100.15", Kind::Bool)
            .decode(Kind::Bool, &[0, 128])
            .unwrap(),
        TagValue::Bool(true)
    );
}
#[test]
fn registry_guards_and_config_limits() {
    let d = device("iQ-F", "3E", "udp");
    for (addr, kind) in [
        ("X8", Kind::Bool),
        ("D12.16", Kind::Bool),
        ("D1", Kind::Bool),
        ("M0", Kind::Uint16),
        ("W0/0", Kind::String),
        ("D16777215", Kind::Float32),
        ("D1/121", Kind::String),
    ] {
        assert!(crate::validate(&d, &[tag(addr, kind)]).is_err(), "{addr}");
    }
    for (key, v) in [
        ("plcType", json!("unknown")),
        ("frame", json!("5E")),
        ("transport", json!("serial")),
        ("moduleIo", json!(65536)),
        ("pcNo", json!(256)),
        ("networkNo", json!(-1)),
        ("maxBits", json!(3585)),
        ("monitorTimer", json!(0)),
    ] {
        let mut bad = d.clone();
        bad.config[key] = v;
        assert!(crate::validate(&bad, &[]).is_err(), "{key}");
    }
    assert!(validate(&device("L", "1E", "TCP"), &[]).is_err());
    assert!(validate(&device("FX", "1E", "TCP"), &[tag("W1", Kind::Int16)]).is_err());
    let spec = crate::driver("mitsubishi_mc").unwrap();
    assert_eq!(spec.family, "mc");
    for addr in ["X0", "DX0", "M0", "D10.0", "SM0", "Y10"] {
        let mut t = tag(addr, Kind::Bool);
        t.writable = true;
        assert_eq!(
            (spec.validate_write.unwrap())(&d, &t, &TagValue::Bool(true)).is_ok(),
            matches!(addr, "M0" | "Y10")
        );
    }
}
#[test]
fn numeric_and_utf8_codec() {
    for (k, v, bytes) in [
        (Kind::Int16, TagValue::Int(-2), vec![254, 255]),
        (
            Kind::Uint32,
            TagValue::Int(0x12345678),
            vec![120, 86, 52, 18],
        ),
        (
            Kind::Int64,
            TagValue::String(i64::MIN.to_string()),
            i64::MIN.to_le_bytes().to_vec(),
        ),
        (
            Kind::Uint64,
            TagValue::String(u64::MAX.to_string()),
            vec![255; 8],
        ),
        (Kind::Float32, TagValue::Float(1.5), vec![0, 0, 192, 63]),
        (
            Kind::Float64,
            TagValue::Float(-0.25),
            (-0.25f64).to_le_bytes().to_vec(),
        ),
        (
            Kind::String,
            TagValue::String("泵".into()),
            vec![230, 179, 181, 0],
        ),
    ] {
        let a = point("Q", if k == Kind::String { "D2/2" } else { "D2" }, k);
        assert_eq!(a.encode(k, &v).unwrap(), bytes);
        assert_eq!(a.decode(k, &bytes).unwrap(), v);
    }
    assert!(
        point("Q", "D2", Kind::Float)
            .decode(Kind::Float, &f32::INFINITY.to_le_bytes())
            .is_err()
    );
    assert!(
        point("Q", "D2", Kind::Int16)
            .encode(Kind::Int16, &TagValue::Int(32768))
            .is_err()
    );
    assert!(
        point("Q", "D2/1", Kind::String)
            .encode(Kind::String, &TagValue::String("泵".into()))
            .is_err()
    );
}
#[test]
fn layout_retains_removed_members_and_word_offsets() {
    let d = device("Q", "3E", "TCP");
    let mut l = Layout::new(&d, "WFE", false).unwrap();
    l.reserve("WFE.1", Kind::Bool).unwrap();
    assert_eq!(l.member(Kind::Bool, ".2").unwrap(), "WFE.2");
    assert!(l.member(Kind::Bool, ".1").is_err());
    assert_eq!(l.member(Kind::Float32, "+2").unwrap(), "W100");
    assert!(l.member(Kind::Int16, "+3").is_err());
    assert_eq!(l.member(Kind::String, "+4/8").unwrap(), "W102/8");
    assert!(
        Layout::new(&d, "D100", true)
            .unwrap()
            .member(Kind::Bool, ".0")
            .is_err()
    );
}
#[test]
fn separate_blocks_by_area_cycle_and_merge_limits() {
    let mut d = device("Q", "4E", "TCP");
    d.config["maxGap"] = json!(1);
    let mut slow = tag("D4", Kind::Int16);
    slow.poll_interval_ms = 0;
    let tags = [
        tag("D0", Kind::Int16),
        tag("D2", Kind::Float32),
        tag("M0", Kind::Bool),
        tag("M1", Kind::Bool),
        tag("W0", Kind::Uint16),
        slow,
    ];
    let plan = polling::Plan::<Config>::build(&d, &tags).unwrap();
    assert_eq!(plan.blocks(4).len(), 4);
    assert_eq!(plan.blocks(3).len(), 5);
    d.config["maxBits"] = json!(1);
    assert_eq!(
        polling::Plan::<Config>::build(&d, &tags)
            .unwrap()
            .blocks(4)
            .len(),
        5
    );
}

async fn request(s: &mut TcpStream) -> Vec<u8> {
    let mut r = vec![0; 2];
    s.read_exact(&mut r).await.unwrap();
    let h = match r[0] {
        0x50 => 9,
        0x54 => 13,
        0..=3 => 12,
        _ => panic!("bad MC header"),
    };
    r.resize(h, 0);
    s.read_exact(&mut r[2..]).await.unwrap();
    let n = if h != 12 {
        u16::from_le_bytes([r[h - 2], r[h - 1]]) as usize
    } else {
        match r[0] {
            2 => 1,
            3 => r[10] as usize * 2,
            _ => 0,
        }
    };
    r.resize(h + n, 0);
    s.read_exact(&mut r[h..]).await.unwrap();
    r
}
fn ack(req: &[u8], code: u16, data: &[u8]) -> Vec<u8> {
    let mut b = if req[0] < 4 {
        vec![req[0] + 128, code as u8]
    } else {
        let mut b = req[..if req[0] == 0x50 { 7 } else { 11 }].to_vec();
        b[0] += 128;
        b.extend((2 + data.len() as u16).to_le_bytes());
        b.extend(code.to_le_bytes());
        b
    };
    b.extend(data);
    b
}
async fn tcp(
    cpu: &str,
    frame: &str,
    tags: Vec<TagDefinition>,
) -> (TcpListener, RealTimeDb, crate::DriverTask, TcpStream) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut d = device(cpu, frame, "TCP");
    d.config["port"] = json!(l.local_addr().unwrap().port());
    let db = RealTimeDb::new(None);
    db.register_tags(tags.clone());
    let task = crate::start(d, tags, db.clone()).unwrap();
    let (s, _) = l.accept().await.unwrap();
    (l, db, task, s)
}

#[tokio::test]
async fn three_e_tcp_reference_frame_fragmented_reply_and_word_write() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("D100", Kind::Uint16);
        t.writable = true;
        let (_l, db, mut task, mut s) = tcp("Q", "3E", vec![t, tag("D101", Kind::Float32)]).await;
        let r = request(&mut s).await;
        assert_eq!(
            r,
            [
                0x50, 0, 0, 255, 255, 3, 0, 12, 0, 4, 0, 1, 4, 0, 0, 100, 0, 0, 0xa8, 3, 0
            ]
        );
        let reply = ack(&r, 0, &[42, 0, 0, 0, 128, 63]);
        for b in reply.chunks(3) {
            s.write_all(b).await.unwrap();
        }
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(db.get_point("D100").unwrap().value, TagValue::Int(42));
        assert_eq!(db.get_point("D101").unwrap().value, TagValue::Float(1.0));
        for code in [0xc056, 0] {
            let peer = async {
                let r = request(&mut s).await;
                assert_eq!(
                    &r[7..],
                    &[14, 0, 4, 0, 1, 20, 0, 0, 100, 0, 0, 168, 1, 0, 52, 18]
                );
                s.write_all(&ack(&r, code, &[])).await.unwrap();
            };
            let (_, result) = tokio::join!(peer, db.write_tag("D100", TagValue::Int(0x1234)));
            assert_eq!(result.is_ok(), code == 0);
        }
        assert_eq!(rx.borrow().exceptions, 1);
        task.task.abort();
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn four_e_tcp_extended_address_nibbles_and_bad_serial() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("M100", Kind::Bool);
        t.writable = true;
        let (_l, db, mut task, mut s) = tcp(
            "iQ-R",
            "4E",
            vec![t, tag("M101", Kind::Bool), tag("M102", Kind::Bool)],
        )
        .await;
        let r = request(&mut s).await;
        assert_eq!(
            r,
            [
                84, 0, 1, 0, 0, 0, 0, 255, 255, 3, 0, 14, 0, 4, 0, 1, 4, 3, 0, 100, 0, 0, 0, 144,
                0, 3, 0
            ]
        );
        s.write_all(&ack(&r, 0, &[0x10, 0x10])).await.unwrap();
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        for (id, b) in [("M100", true), ("M101", false), ("M102", true)] {
            assert_eq!(db.get_point(id).unwrap().value, TagValue::Bool(b));
        }
        let peer = async {
            let r = request(&mut s).await;
            assert_eq!(r[2], 2);
            assert_eq!(&r[15..], &[1, 20, 3, 0, 100, 0, 0, 0, 144, 0, 1, 0, 16]);
            let mut bad = ack(&r, 0, &[]);
            bad[2] = 1;
            s.write_all(&bad).await.unwrap();
        };
        let (_, result) = tokio::join!(peer, db.write_tag("M100", TagValue::Bool(true)));
        assert!(result.is_err());
        rx.wait_for(|d| d.status == "offline").await.unwrap();
        assert_eq!(db.get_point("M100").unwrap().quality, TagQuality::Bad);
        task.task.abort();
    })
    .await
    .unwrap()
}
#[tokio::test]
async fn fx_legacy_read_and_bit_write() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("Y10", Kind::Bool);
        t.writable = true;
        let (_l, db, mut task, mut s) = tcp("FX", "1E", vec![t]).await;
        let r = request(&mut s).await;
        assert_eq!(r, [0, 255, 4, 0, 8, 0, 0, 0, 32, 89, 1, 0]);
        s.write_all(&[128, 0, 0]).await.unwrap();
        task.diagnostics
            .as_mut()
            .unwrap()
            .wait_for(|d| d.status == "online")
            .await
            .unwrap();
        let peer = async {
            let r = request(&mut s).await;
            assert_eq!(r, [2, 255, 4, 0, 8, 0, 0, 0, 32, 89, 1, 0, 16]);
            s.write_all(&[130, 0]).await.unwrap();
        };
        let (_, result) = tokio::join!(peer, db.write_tag("Y10", TagValue::Bool(true)));
        result.unwrap();
        task.task.abort();
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn udp_binary_frames_and_stale_datagrams() {
    timeout(Duration::from_secs(6), async {
        for (cpu, frame) in [("FX", "1E"), ("iQ-F", "3E"), ("L", "4E")] {
            let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let mut d = device(cpu, frame, "UDP");
            d.config["port"] = json!(s.local_addr().unwrap().port());
            if frame != "1E" {
                d.config["networkNo"] = json!(3);
                d.config["stationNo"] = json!(2);
            }
            let mut t = tag("D100", Kind::Int16);
            t.writable = true;
            let db = RealTimeDb::new(None);
            db.register_tags(vec![t.clone()]);
            let mut task = crate::start(d, vec![t], db.clone()).unwrap();
            let rx = task.diagnostics.as_mut().unwrap();
            let mut buf = [0; 100];
            let (n, peer) = s.recv_from(&mut buf).await.unwrap();
            let r = &buf[..n];
            match frame {
                "1E" => assert_eq!(r, &[1, 255, 4, 0, 100, 0, 0, 0, 32, 68, 1, 0]),
                "3E" => assert_eq!(&r[..7], &[80, 0, 3, 255, 255, 3, 2]),
                _ => {
                    assert_eq!(&r[..11], &[84, 0, 1, 0, 0, 0, 3, 255, 255, 3, 2]);
                    let mut stale = ack(r, 0, &[0, 0]);
                    stale[2] = 0;
                    s.send_to(&stale, peer).await.unwrap();
                }
            }
            s.send_to(&ack(r, 0, &[42, 0]), peer).await.unwrap();
            rx.wait_for(|d| d.status == "online").await.unwrap();
            assert_eq!(db.get_point("D100").unwrap().value, TagValue::Int(42));
            let plc = async {
                let (n, dst) = s.recv_from(&mut buf).await.unwrap();
                assert_eq!(peer == dst, frame == "4E");
                assert_eq!(&buf[n - 2..n], &[254, 255]);
                s.send_to(&ack(&buf[..n], 0, &[]), dst).await.unwrap();
            };
            let (_, result) = tokio::join!(plc, db.write_tag("D100", TagValue::Int(-2)));
            result.unwrap();
            task.task.abort();
        }
    })
    .await
    .unwrap();
}
#[tokio::test]
async fn negative_ack_splits_merged_range() {
    timeout(Duration::from_secs(4), async {
        let (_l, db, mut task, mut s) = tcp(
            "L",
            "3E",
            vec![tag("D0", Kind::Uint16), tag("D1", Kind::Uint16)],
        )
        .await;
        for (count, code, b) in [
            (2, 0xc056, vec![]),
            (1, 0, vec![42, 0]),
            (1, 0xc056, vec![]),
        ] {
            let r = request(&mut s).await;
            assert_eq!(r[19], count);
            s.write_all(&ack(&r, code, &b)).await.unwrap();
        }
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "degraded").await.unwrap();
        assert_eq!(rx.borrow().block_count, 2);
        assert_eq!(db.get_point("D0").unwrap().value, TagValue::Int(42));
        assert_eq!(db.get_point("D1").unwrap().quality, TagQuality::Bad);
        task.task.abort();
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn reconnect_does_not_repeat_ambiguous_write() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("D0", Kind::Int16);
        t.writable = true;
        let (l, db, mut task, mut s) = tcp("Q", "3E", vec![t]).await;
        let r = request(&mut s).await;
        s.write_all(&ack(&r, 0, &[0, 0])).await.unwrap();
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        let (r, result) = tokio::join!(request(&mut s), db.write_tag("D0", TagValue::Int(9)));
        assert_eq!(r[12], 20);
        assert!(result.is_err());
        rx.wait_for(|d| d.status == "offline").await.unwrap();
        assert_eq!(rx.borrow().timeouts, 1);
        let (mut s, _) = l.accept().await.unwrap();
        let r = request(&mut s).await;
        assert_eq!(r[12], 4);
        s.write_all(&ack(&r, 0, &[9, 0])).await.unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(db.get_point("D0").unwrap().value, TagValue::Int(9));
        assert!(
            timeout(Duration::from_millis(100), request(&mut s))
                .await
                .is_err()
        );
        task.task.abort();
    })
    .await
    .unwrap()
}
