//! Binary MC 3E/4E and FX A-compatible 1E. Only one outstanding request per channel.
use super::*;
use std::net::SocketAddr;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpStream, UdpSocket},
};

enum Socket {
    Tcp(TcpStream),
    Udp(UdpSocket),
}
pub(super) struct Session {
    socket: Socket,
    wire: Format,
    seq: u16,
}
#[derive(Copy, Clone)]
struct Format {
    frame: Frame,
    extended: bool,
    route: [u8; 5],
    timer: u16,
}
const MAX: usize = 4096;
fn check(ok: bool, msg: &str) -> Result<(), Fault> {
    if ok {
        Ok(())
    } else {
        Err(Fault::Link(format!("MC 响应异常 · {msg}")))
    }
}
fn word(b: &[u8]) -> u16 {
    u16::from_le_bytes([b[0], b[1]])
}
fn rejected(code: u16) -> Fault {
    let detail = match code {
        0xc051..=0xc054 => "点数超出允许范围",
        0xc056 => "软元件范围越界",
        0xc059 => "命令或子命令不支持",
        0xc05b => "软元件类型不支持",
        0xc061 => "请求长度不匹配",
        _ => "请核对型号、路由、地址及访问权限",
    };
    Fault::Plc(format!("MC 结束码 0x{code:04X} · {detail}"))
}
impl Format {
    fn request(
        self,
        seq: u16,
        area: Area,
        start: u32,
        count: usize,
        data: Option<&[u8]>,
    ) -> Vec<u8> {
        let mut b = Vec::with_capacity(25 + data.map_or(0, <[u8]>::len));
        if self.frame == Frame::One {
            let op = u8::from(!area.bits) + 2 * u8::from(data.is_some());
            b.extend([op, 0xff]);
            b.extend(self.timer.to_le_bytes());
            b.extend(start.to_le_bytes());
            b.extend(area.code.to_le_bytes());
            b.extend([count as u8, 0]);
        } else {
            if self.frame == Frame::Four {
                b.extend([0x54, 0]);
                b.extend(seq.to_le_bytes());
                b.extend([0, 0]);
            } else {
                b.extend([0x50, 0]);
            }
            b.extend(self.route);
            let size = (if self.extended { 14 } else { 12 }) + data.map_or(0, <[u8]>::len);
            b.extend((size as u16).to_le_bytes());
            b.extend(self.timer.to_le_bytes());
            b.extend([
                1,
                if data.is_some() { 0x14 } else { 4 },
                u8::from(area.bits) + 2 * u8::from(self.extended),
                0,
            ]);
            if self.extended {
                b.extend(start.to_le_bytes());
                b.extend(area.code.to_le_bytes());
            } else {
                b.extend(&start.to_le_bytes()[..3]);
                b.push(area.code as u8);
            }
            b.extend((count as u16).to_le_bytes());
        }
        if let Some(data) = data {
            b.extend(data);
        }
        b
    }
    fn head(self) -> usize {
        match self.frame {
            Frame::One => 2,
            Frame::Three => 9,
            Frame::Four => 13,
        }
    }
    fn body_size(self, header: &[u8], expected: usize) -> Result<usize, Fault> {
        let len = if self.frame == Frame::One {
            match header[1] {
                0 => expected,
                0x5b => 2,
                _ => 0,
            }
        } else {
            let n = word(&header[self.head() - 2..]) as usize;
            check(n >= 2, "缺少结束码")?;
            n
        };
        check(len + self.head() <= MAX, "帧长度超限")?;
        Ok(len)
    }
    fn parse<'a>(self, b: &'a [u8], request: &[u8], expected: usize) -> Result<&'a [u8], Fault> {
        let h = self.head();
        check(b.len() >= h, "帧头不完整")?;
        check(
            self.body_size(b, expected)? + h == b.len(),
            "声明与实际帧长不符",
        )?;
        check(b[0] == (request[0] | 0x80), "响应帧类型不符")?;
        let data = if self.frame == Frame::One {
            if b[1] != 0 {
                if b[1] == 0x5b {
                    return Err(Fault::Plc(format!(
                        "MC 1E 结束码 0x5B · 异常码 0x{:02X}",
                        b[2]
                    )));
                }
                return Err(rejected(b[1] as u16));
            }
            &b[h..]
        } else {
            check(b[1..h - 2] == request[1..h - 2], "路由或序列号不匹配")?;
            let code = word(&b[h..]);
            if code != 0 {
                return Err(rejected(code));
            }
            &b[h + 2..]
        };
        check(data.len() == expected, "响应数据长度不符")?;
        Ok(data)
    }
}
async fn udp(peer: SocketAddr) -> Result<UdpSocket, Fault> {
    let s = UdpSocket::bind(if peer.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    })
    .await?;
    s.connect(peer).await?;
    Ok(s)
}
impl Session {
    pub async fn connect(cfg: &Config) -> Result<Self, Fault> {
        let addr = (cfg.host.as_str(), cfg.port);
        let socket = if cfg.udp {
            let peer = tokio::net::lookup_host(addr)
                .await?
                .next()
                .ok_or_else(|| Fault::Link("无法解析 MC 主机".into()))?;
            Socket::Udp(udp(peer).await?)
        } else {
            let s = TcpStream::connect(addr).await?;
            s.set_nodelay(true)?;
            Socket::Tcp(s)
        };
        Ok(Self {
            socket,
            seq: 0,
            wire: Format {
                frame: cfg.frame,
                extended: cfg.cpu == Cpu::IQR,
                route: cfg.route,
                timer: cfg.timer,
            },
        })
    }
    async fn exchange(
        &mut self,
        area: Area,
        start: u32,
        size: usize,
        data: Option<&[u8]>,
    ) -> Result<Vec<u8>, Fault> {
        let wire = self.wire;
        let expected = if data.is_some() {
            0
        } else if area.bits {
            size.div_ceil(2)
        } else {
            size * 2
        };
        let h = wire.head();
        let first = self.seq == 0;
        self.seq = self.seq.wrapping_add(1).max(1);
        let req = wire.request(self.seq, area, start, size, data);
        let mut buf = vec![0; MAX + 1];
        let n = match &mut self.socket {
            Socket::Tcp(s) => {
                s.write_all(&req).await?;
                s.read_exact(&mut buf[..h]).await?;
                let total = h + wire.body_size(&buf[..h], expected)?;
                s.read_exact(&mut buf[h..total]).await?;
                total
            }
            Socket::Udp(s) => {
                // 1E and 3E have no transaction ID. Do not let a delayed datagram
                // from the preceding request satisfy a different read or write.
                if wire.frame != Frame::Four && !first {
                    *s = udp(s.peer_addr()?).await?;
                }
                check(s.send(&req).await? == req.len(), "UDP 发送不完整")?;
                loop {
                    let n = s.recv(&mut buf).await?;
                    if wire.frame == Frame::Four
                        && n >= 4
                        && buf[..2] == [0xd4, 0]
                        && buf[2..4] != req[2..4]
                    {
                        continue;
                    }
                    break n;
                }
            }
        };
        Ok(wire.parse(&buf[..n], &req, expected)?.to_vec())
    }
    pub async fn read(&mut self, area: Area, start: u32, size: usize) -> Result<Vec<u8>, Fault> {
        let data = self.exchange(area, start, size, None).await?;
        if !area.bits {
            return Ok(data);
        }
        let mut bits = Vec::with_capacity(size);
        for i in 0..size {
            let bit = if i % 2 == 0 {
                data[i / 2] >> 4
            } else {
                data[i / 2] & 15
            };
            check(bit <= 1, "位数据必须为 0 或 1")?;
            bits.push(bit);
        }
        Ok(bits)
    }
    pub async fn write(&mut self, addr: Address, buf: &[u8]) -> Result<(), Fault> {
        self.exchange(addr.area, addr.start, addr.size, Some(buf))
            .await?;
        Ok(())
    }
}
