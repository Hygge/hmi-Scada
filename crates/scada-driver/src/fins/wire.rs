//! FINS/TCP envelopes and FINS/UDP datagrams carry the same 0101 / 0102 jobs.
use super::*;
use std::{
    net::SocketAddr,
    sync::atomic::{AtomicU8, Ordering},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpStream, UdpSocket},
};

const MAX_FRAME: usize = 2012;
static NEXT_SESSION: AtomicU8 = AtomicU8::new(0);

enum Socket {
    Tcp(TcpStream),
    Udp(UdpSocket),
}
pub(super) struct Session {
    socket: Socket,
    sid: u8,
    pub route: Route,
    pub local_port: u16,
    pub peer_node: Option<u8>,
}
fn check(ok: bool, s: &str) -> Result<(), Fault> {
    if ok {
        Ok(())
    } else {
        Err(Fault::Link(format!("FINS · {s}")))
    }
}
fn dword(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}
fn envelope(cmd: u32, payload: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(16 + payload.len());
    b.extend(b"FINS");
    b.extend((payload.len() as u32 + 8).to_be_bytes());
    b.extend(cmd.to_be_bytes());
    b.extend([0; 4]);
    b.extend(payload);
    b
}
async fn receive(s: &mut TcpStream, expected: u32) -> Result<Vec<u8>, Fault> {
    loop {
        let mut h = [0; 16];
        s.read_exact(&mut h).await?;
        let len = dword(&h[4..]) as usize;
        check(
            &h[..4] == b"FINS" && (8..=MAX_FRAME + 8).contains(&len),
            "TCP 帧头或长度异常",
        )?;
        let cmd = dword(&h[8..]);
        let error = dword(&h[12..]);
        if error != 0 || cmd == 3 {
            return Err(Fault::Link(format!(
                "FINS/TCP 命令 {cmd} 错误 0x{error:08X}，请核对节点号和连接资源"
            )));
        }
        // A server can interleave a connection confirmation with client traffic.
        if expected == 2 && cmd == 6 && len == 8 {
            continue;
        }
        check(cmd == expected, "TCP 命令不匹配")?;
        let mut buf = vec![0; len - 8];
        s.read_exact(&mut buf).await?;
        return Ok(buf);
    }
}
fn node(n: u32) -> Result<u8, Fault> {
    check((1..=254).contains(&n), "节点号应为 1–254，请手动设置节点")?;
    Ok(n as u8)
}
fn rejected(code: u16) -> Fault {
    let reason = match code {
        0x0105 => "节点地址超出范围",
        0x0201 => "目标节点不在网络中",
        0x0205 => "目标响应超时",
        0x0401 => "命令不支持",
        0x0501..=0x0504 => "请核对网络号及路由表",
        0x1001..=0x1005 => "命令格式或长度错误",
        0x1101 => "存储区代码不支持",
        0x1102..=0x1104 => "地址或访问范围错误",
        0x2101..=0x2108 => "禁止写入或受保护",
        _ => "请核对 PLC 状态、访问授权及存储区配置",
    };
    Fault::Plc(format!("FINS 结束码 0x{code:04X} · {reason}"))
}
impl Route {
    fn request(
        self,
        sid: u8,
        area: Area,
        start: u32,
        count: usize,
        write: Option<&[u8]>,
    ) -> Vec<u8> {
        let (word, bit) = if area.bits {
            (start / 16, start % 16)
        } else {
            (start, 0)
        };
        let mut b = vec![0x80, 0, self.gct];
        b.extend(self.destination);
        b.extend(self.source);
        b.extend([sid, 1, if write.is_some() { 2 } else { 1 }, area.code]);
        b.extend((word as u16).to_be_bytes());
        b.push(bit as u8);
        b.extend((count as u16).to_be_bytes());
        if let Some(raw) = write {
            b.extend(raw);
        }
        b
    }
    fn reply(self, req: &[u8], buf: &[u8], expected: usize) -> Result<Vec<u8>, Fault> {
        check((14..=MAX_FRAME).contains(&buf.len()), "应答长度异常")?;
        check(buf[0] & 0xc1 == 0xc0 && buf[1] == 0, "应答标志无效")?;
        check(buf[9..12] == req[9..12], "服务编号 SID 或命令不匹配")?;
        // Local network 0 can be resolved to the real network number by a bridge.
        for (actual, wanted) in [(&buf[3..6], self.source), (&buf[6..9], self.destination)] {
            check(
                actual[1..] == wanted[1..] && (wanted[0] == 0 || actual[0] == wanted[0]),
                "应答路由与源或目标节点不一致",
            )?;
        }
        let code = u16::from_be_bytes([buf[12], buf[13]]);
        if code != 0 {
            return Err(rejected(code));
        }
        check(buf.len() == 14 + expected, "应答数据长度与点数不一致")?;
        Ok(buf[14..].to_vec())
    }
}
impl Session {
    pub async fn connect(cfg: &Config) -> Result<Self, Fault> {
        let mut route = cfg.route;
        let host = (cfg.host.as_str(), cfg.port);
        let (socket, local_port, peer_node) = if cfg.udp {
            let peer = tokio::net::lookup_host(host)
                .await?
                .find_map(|addr| {
                    if let SocketAddr::V4(a) = addr {
                        Some(a)
                    } else {
                        None
                    }
                })
                .ok_or_else(|| Fault::Link("FINS/UDP 需要 IPv4 地址".into()))?;
            let s = UdpSocket::bind((std::net::Ipv4Addr::UNSPECIFIED, cfg.local_port)).await?;
            s.connect(peer).await?;
            let local = s.local_addr()?;
            if route.source[1] == 0
                && let SocketAddr::V4(a) = local
            {
                route.source[1] = node(a.ip().octets()[3] as u32)?;
            }
            if route.destination[1] == 0 {
                route.destination[1] = node(peer.ip().octets()[3] as u32)?;
            }
            (Socket::Udp(s), local.port(), None)
        } else {
            let mut s = TcpStream::connect(host).await?;
            s.set_nodelay(true)?;
            let local = s.local_addr()?.port();
            let request = envelope(0, &u32::from(route.source[1]).to_be_bytes());
            s.write_all(&request).await?;
            let hello = receive(&mut s, 1).await?;
            check(hello.len() == 8, "TCP 节点协商数据不完整")?;
            let client = node(dword(&hello))?;
            let server = node(dword(&hello[4..]))?;
            check(
                client != server && (route.source[1] == 0 || client == route.source[1]),
                "TCP 客户端节点冲突或分配不一致",
            )?;
            route.source[1] = client;
            if route.destination[1] == 0 {
                route.destination[1] = server;
            }
            check(
                route.destination[0] != 0 || route.destination[1] == server,
                "直连 DA1 与 TCP 服务器协商节点不一致",
            )?;
            (Socket::Tcp(s), local, Some(server))
        };
        check(
            route.source[..2] != route.destination[..2],
            "同一网络源和目标节点冲突",
        )?;
        Ok(Self {
            socket,
            sid: NEXT_SESSION.fetch_add(97, Ordering::Relaxed),
            route,
            local_port,
            peer_node,
        })
    }
    async fn exchange(
        &mut self,
        area: Area,
        start: u32,
        size: usize,
        data: Option<&[u8]>,
    ) -> Result<Vec<u8>, Fault> {
        self.sid = self.sid.wrapping_add(1);
        let req = self.route.request(self.sid, area, start, size, data);
        let expected = if data.is_some() {
            0
        } else if area.bits {
            size
        } else {
            size * 2
        };
        match &mut self.socket {
            Socket::Tcp(s) => {
                s.write_all(&envelope(2, &req)).await?;
                self.route.reply(&req, &receive(s, 2).await?, expected)
            }
            Socket::Udp(s) => {
                check(s.send(&req).await? == req.len(), "UDP 数据发送不完整")?;
                let mut b = [0; MAX_FRAME + 1];
                loop {
                    let n = s.recv(&mut b).await?;
                    // Connected socket checks IP and port. Drop delayed SIDs within the
                    // original response deadline rather than restarting the timeout.
                    if n >= 10 && b[9] != self.sid {
                        continue;
                    }
                    return self.route.reply(&req, &b[..n], expected);
                }
            }
        }
    }
    pub async fn read(&mut self, area: Area, start: u32, size: usize) -> Result<Vec<u8>, Fault> {
        self.exchange(area, start, size, None).await
    }
    pub async fn write(&mut self, a: Address, buf: &[u8]) -> Result<(), Fault> {
        self.exchange(a.area, a.start, a.size, Some(buf))
            .await
            .map(|_| ())
    }
}
