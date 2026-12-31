use super::*;
use crate::MemberLayout;
use scada_core::TagQuality;
use scada_core::seed;
use serde_json::json;
use tokio::time::timeout;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

fn device(cpu: &str) -> DeviceConfig {
    let mut d = seed::default_devices().remove(1);
    d.enabled = true;
    d.id = "s7_test".into();
    d.driver_type = "siemens_s7".into();
    d.config = json!({"host":"127.0.0.1","plcType":cpu});
    d
}
fn tag(addr: &str, kind: Kind) -> TagDefinition {
    let mut t = seed::default_tags().remove(0);
    t.id = addr.into();
    t.device_id = "s7_test".into();
    t.address = addr.into();
    t.byte_order = "ABCD".into();
    t.data_type = kind;
    t.poll_interval_ms = 5000;
    t.writable = false;
    t
}
#[test]
fn string_header_uses_encoded_bytes() {
    let mut t = tag("DB1.DBS0/4", Kind::String);
    t.format = Some(scada_core::TagFormat {
        encoding: scada_core::TextEncoding::Gbk,
        ..Default::default()
    });
    let a = address::checked(&t, Cpu::S1200).unwrap();
    let text = TagValue::String("中文".into());
    let raw = a.encode(Kind::String, &text).unwrap();
    assert_eq!(raw, [4, 4, 0xd6, 0xd0, 0xce, 0xc4]);
    assert_eq!(a.decode(Kind::String, &raw).unwrap(), text);
}
#[test]
fn presets_and_explicit_connection_parameters() {
    for (cpu, remote, pdu) in [
        ("S7-200 SMART", 0x0300, 240),
        ("S300", 0x0102, 480),
        ("S7-400", 0x0103, 480),
        ("S1200", 0x0101, 480),
        ("S7-1500", 0x0101, 480),
    ] {
        let c = Config::parse(&device(cpu)).unwrap();
        assert_eq!(
            (c.port, c.local, c.remote, c.pdu),
            (102, 0x100, remote, pdu)
        );
    }
    let mut d = device("S400");
    d.config["rack"] = json!(2);
    d.config["slot"] = json!(5);
    assert_eq!(Config::parse(&d).unwrap().remote, 0x0145);
    d.config["remoteTsap"] = json!("03AB");
    assert_eq!(Config::parse(&d).unwrap().remote, 0x03ab);
    for (key, bad) in [
        ("remoteTsap", json!("0000")),
        ("slot", json!(32)),
        ("rack", json!(8)),
        ("requestedPdu", json!(1000)),
        ("plcType", json!("other")),
        ("reconnectMaxMs", json!(100)),
    ] {
        let mut broken = d.clone();
        broken.config[key] = bad;
        assert!(Config::parse(&broken).is_err());
    }
}

#[test]
fn types_ranges_and_endianness() {
    for (addr, kind, value, bytes) in [
        ("DB10.DBX0.7", Kind::Bool, TagValue::Bool(true), vec![128]),
        ("MB4", Kind::Uint16, TagValue::Int(250), vec![250]),
        ("MW2", Kind::Int16, TagValue::Int(-2), vec![255, 254]),
        ("QW12", Kind::Uint16, TagValue::Int(65535), vec![255, 255]),
        (
            "DB1.DBD8",
            Kind::Float32,
            TagValue::Float(1.5),
            vec![63, 192, 0, 0],
        ),
        (
            "DB2.DBL0",
            Kind::Float64,
            TagValue::Float(1.0),
            vec![63, 240, 0, 0, 0, 0, 0, 0],
        ),
        (
            "DB10.DBL0",
            Kind::Uint64,
            TagValue::String(u64::MAX.to_string()),
            vec![255; 8],
        ),
        (
            "DB2.DBS4/3",
            Kind::String,
            TagValue::String("abc".into()),
            vec![3, 3, 97, 98, 99],
        ),
        (
            "DB2.DBB4/4",
            Kind::String,
            TagValue::String("ab".into()),
            vec![97, 98, 0, 0],
        ),
        (
            "VS0/3",
            Kind::String,
            TagValue::String("ab".into()),
            vec![2, 97, 98, 0],
        ),
    ] {
        let a = Address::parse(addr, kind, addr.starts_with('V')).unwrap();
        assert_eq!(a.decode(kind, &bytes).unwrap(), value);
        assert_eq!(
            a.encode(kind, &value).unwrap(),
            if a.bit.is_some() { vec![1] } else { bytes }
        );
    }
    let a = Address::parse("DB1.DBS10/2", Kind::String, false).unwrap();
    assert!(a.decode(Kind::String, &[2, 3, 65, 66]).is_err());
    assert!(
        a.encode(Kind::String, &TagValue::String("泵".into()))
            .is_err()
    );
    assert!(
        Address::parse("MD0", Kind::Float, false)
            .unwrap()
            .decode(Kind::Float, &f32::NAN.to_be_bytes())
            .is_err()
    );
}

#[test]
fn reject_bad_addresses_and_unsafe_writes() {
    for (addr, kind) in [
        ("M0.8", Kind::Bool),
        ("V0.1", Kind::Bool),
        ("DB0.DBW1", Kind::Int16),
        ("MD2097151", Kind::Int32),
        ("DB1.DBD0", Kind::Int16),
        ("MW2", Kind::Float),
        ("DB1.DBS0/255", Kind::String),
    ] {
        assert!(validate(&device("S1200"), &[tag(addr, kind)]).is_err());
    }
    let d = device("S200Smart");
    assert!(validate(&d, &[tag("DB2.DBW0", Kind::Int16)]).is_err());
    for addr in ["IB0", "EB0", "VB0"] {
        let mut t = tag(addr, Kind::Uint16);
        t.writable = true;
        assert_eq!(
            validate_write(&d, &t, &TagValue::Int(255)).is_ok(),
            addr == "VB0"
        );
        assert!(validate_write(&d, &t, &TagValue::Int(256)).is_err());
    }
    let mut s = tag("VS0/220", Kind::String);
    assert!(validate(&d, &[s.clone()]).is_ok());
    s.writable = true;
    assert!(validate(&d, &[s]).is_err());
}
#[test]
fn byte_layout_and_alias_conflicts() {
    let mut l = Layout::new(&device("S200Smart"), "VB100", true).unwrap();
    assert_eq!(l.member(Kind::Bool, "+0.7").unwrap(), "VX100.7");
    assert!(l.reserve("DB1.DBX100.7", Kind::Bool).is_err());
    assert!(l.member(Kind::Bool, ".6").is_ok());
    assert_eq!(l.member(Kind::Float32, "+2").unwrap(), "VD102");
    assert!(l.member(Kind::Int16, "+4").is_err());
    let mut l = Layout::new(&device("S1500"), "DB12.DBB4", false).unwrap();
    assert_eq!(l.member(Kind::String, "+2/8").unwrap(), "DB12.DBS6/8");
    assert!(l.member(Kind::Int16, "+11").is_err());
    assert!(l.member(Kind::Int16, "+12").is_ok());
    assert!(Layout::new(&device("S300"), "IB0", true).is_err());
}

#[test]
fn negotiated_size_and_scan_period_bound_merge() {
    let mut d = device("S300");
    d.config["maxBlockLength"] = json!(400);
    let mut slow = tag("DB1.DBW224", Kind::Int16);
    slow.poll_interval_ms = 0;
    let plan = Plan::build(
        &d,
        &[
            tag("DB1.DBB0/220", Kind::String),
            tag("DB1.DBD220", Kind::Float32),
            tag("DB2.DBW0", Kind::Int16),
            slow,
        ],
    )
    .unwrap();
    assert_eq!(plan.blocks(480).len(), 3);
    assert_eq!(plan.blocks(240).len(), 4);
}

async fn request(s: &mut TcpStream) -> Vec<u8> {
    let mut h = [0; 4];
    s.read_exact(&mut h).await.unwrap();
    assert_eq!(&h[..2], &[3, 0]);
    let mut b = vec![0; u16::from_be_bytes([h[2], h[3]]) as usize - 4];
    s.read_exact(&mut b).await.unwrap();
    b
}
async fn send(s: &mut TcpStream, body: &[u8]) {
    let n = (body.len() + 4) as u16;
    s.write_all(&[3, 0, (n >> 8) as u8, n as u8]).await.unwrap();
    s.write_all(body).await.unwrap();
}
async fn ack(s: &mut TcpStream, r: &[u8], param: &[u8], data: &[u8]) {
    let mut b = vec![
        2,
        240,
        128,
        0x32,
        3,
        0,
        0,
        r[7],
        r[8],
        0,
        param.len() as u8,
        0,
        data.len() as u8,
        0,
        0,
    ];
    b.extend(param);
    b.extend(data);
    send(s, &b).await;
}
async fn handshake(listener: &TcpListener) -> TcpStream {
    let (mut s, _) = listener.accept().await.unwrap();
    s.set_nodelay(true).unwrap();
    let r = request(&mut s).await;
    assert_eq!(&r[7..15], &[193, 2, 1, 0, 194, 2, 1, 2]);
    send(&mut s, &[6, 208, 0, 1, 0, 1, 0]).await;
    let setup = request(&mut s).await;
    assert_eq!(&setup[13..], &[240, 0, 0, 1, 0, 1, 1, 224]);
    ack(&mut s, &setup, &[240, 0, 0, 1, 0, 1, 0, 240], &[]).await;
    s
}
async fn launch(tags: Vec<TagDefinition>) -> (TcpListener, RealTimeDb, crate::DriverTask) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut d = device("S300");
    d.config["port"] = json!(listener.local_addr().unwrap().port());
    d.config["responseTimeoutMs"] = json!(350);
    d.config["reconnectInitialMs"] = json!(100);
    let db = RealTimeDb::new(None);
    db.register_tags(tags.clone());
    let task = crate::start(d, tags, db.clone()).unwrap();
    (listener, db, task)
}
#[tokio::test]
async fn failure_isolated_to_bad_point() {
    timeout(Duration::from_secs(5), async {
        let (l, db, mut task) = launch(vec![
            tag("DB1.DBW0", Kind::Int16),
            tag("DB1.DBW2", Kind::Int16),
        ])
        .await;
        let mut s = handshake(&l).await;
        for (size, offset, answer) in [
            (4, 0, vec![5, 0, 0, 0]),
            (2, 0, vec![255, 4, 0, 16, 0, 42]),
            (2, 16, vec![5, 0, 0, 0]),
        ] {
            let r = request(&mut s).await;
            assert_eq!(&r[18..], &[2, 0, size, 0, 1, 132, 0, 0, offset]);
            ack(&mut s, &r, &[4, 1], &answer).await;
        }
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "degraded").await.unwrap();
        assert_eq!(rx.borrow().block_count, 2);
        assert_eq!(rx.borrow().s7.as_ref().unwrap().negotiated_pdu, Some(240));
        assert_eq!(db.get_point("DB1.DBW0").unwrap().value, TagValue::Int(42));
        assert_eq!(db.get_point("DB1.DBW2").unwrap().quality, TagQuality::Bad);
        task.task.abort();
    })
    .await
    .unwrap();
}
#[tokio::test]
async fn bit_write_and_no_replay_after_lost_ack() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("DB2.DBX3.5", Kind::Bool);
        t.writable = true;
        let (l, db, mut task) = launch(vec![t]).await;
        let mut s = handshake(&l).await;
        let r = request(&mut s).await;
        assert_eq!(&r[18..], &[2, 0, 1, 0, 2, 132, 0, 0, 24]);
        ack(&mut s, &r, &[4, 1], &[255, 4, 0, 8, 0]).await;
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        for value in [true, false] {
            let peer = async {
                let r = request(&mut s).await;
                assert_eq!(r[13], 5);
                assert_eq!(
                    &r[18..],
                    &[1, 0, 1, 0, 2, 132, 0, 0, 29, 0, 3, 0, 1, u8::from(value)]
                );
                if value {
                    ack(&mut s, &r, &[5, 1], &[255]).await;
                }
            };
            let (_, result) = tokio::join!(peer, db.write_tag("DB2.DBX3.5", TagValue::Bool(value)));
            assert_eq!(result.is_ok(), value);
        }
        rx.wait_for(|d| d.status == "offline").await.unwrap();
        assert_eq!(rx.borrow().timeouts, 1);
        assert_eq!(db.get_point("DB2.DBX3.5").unwrap().quality, TagQuality::Bad);
        let mut s = handshake(&l).await;
        let r = request(&mut s).await;
        assert_eq!(r[13], 4);
        ack(&mut s, &r, &[4, 1], &[255, 4, 0, 8, 32]).await;
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(
            db.get_point("DB2.DBX3.5").unwrap().value,
            TagValue::Bool(true)
        );
        assert!(
            timeout(Duration::from_millis(120), request(&mut s))
                .await
                .is_err()
        );
        task.task.abort();
    })
    .await
    .unwrap();
}
#[tokio::test]
async fn wrong_sequence_cannot_publish_a_sample() {
    timeout(Duration::from_secs(5), async {
        let (l, db, mut task) = launch(vec![tag("MW0", Kind::Int16)]).await;
        let mut s = handshake(&l).await;
        let mut r = request(&mut s).await;
        r[8] ^= 1;
        ack(&mut s, &r, &[4, 1], &[255, 4, 0, 16, 0, 42]).await;
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "offline").await.unwrap();
        assert_eq!(db.get_point("MW0").unwrap().quality, TagQuality::Bad);
        assert_eq!(rx.borrow().successful_requests, 0);
        task.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn long_string_split_at_negotiated_pdu_with_cotp_fragments() {
    timeout(Duration::from_secs(5), async {
        let (l, db, mut task) = launch(vec![tag("DB3.DBS10/254", Kind::String)]).await;
        let mut s = handshake(&l).await;
        let mut raw = vec![254, 254];
        raw.extend([b'A'; 254]);
        for (start, len) in [(0usize, 222usize), (222, 34)] {
            let r = request(&mut s).await;
            assert_eq!(r[13], 4);
            assert_eq!(&r[18..24], &[2, 0, len as u8, 0, 3, 132]);
            assert_eq!(&r[24..], &(((10 + start) as u32 * 8).to_be_bytes()[1..]));
            let n = (len * 8) as u16;
            let mut b = vec![
                2,
                240,
                0,
                50,
                3,
                0,
                0,
                r[7],
                r[8],
                0,
                2,
                0,
                (len + 4) as u8,
                0,
                0,
                4,
                1,
                255,
                4,
                (n >> 8) as u8,
                n as u8,
            ];
            b.extend_from_slice(&raw[start..start + len]);
            send(&mut s, &b[..24]).await;
            let mut rest = vec![2, 240, 128];
            rest.extend(&b[24..]);
            send(&mut s, &rest).await;
        }
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        assert_eq!(
            db.get_point("DB3.DBS10/254").unwrap().value,
            TagValue::String("A".repeat(254))
        );
        task.task.abort();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn denied_word_write_keeps_connection_and_next_job_uses_new_reference() {
    timeout(Duration::from_secs(5), async {
        let mut t = tag("MW32", Kind::Int16);
        t.writable = true;
        let (l, db, mut task) = launch(vec![t]).await;
        let mut s = handshake(&l).await;
        let r = request(&mut s).await;
        ack(&mut s, &r, &[4, 1], &[255, 4, 0, 16, 0, 12]).await;
        let rx = task.diagnostics.as_mut().unwrap();
        rx.wait_for(|d| d.status == "online").await.unwrap();
        let mut prev = r[8];
        for code in [3, 255] {
            let peer = async {
                let r = request(&mut s).await;
                assert_eq!(r[8], prev + 1);
                prev = r[8];
                assert_eq!(
                    &r[18..],
                    &[2, 0, 2, 0, 0, 131, 0, 1, 0, 0, 4, 0, 16, 255, 254]
                );
                ack(&mut s, &r, &[5, 1], &[code]).await;
            };
            let (_, result) = tokio::join!(peer, db.write_tag("MW32", TagValue::Int(-2)));
            assert_eq!(result.is_ok(), code == 255);
        }
        rx.wait_for(|d| d.write_requests == 2).await.unwrap();
        assert_eq!(rx.borrow().exceptions, 1);
        assert_eq!(rx.borrow().reconnects, 0);
        task.task.abort();
    })
    .await
    .unwrap();
}
