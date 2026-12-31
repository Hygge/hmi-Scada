//! Single outstanding S7comm job over ISO-on-TCP. Keep transport faults separate
//! from negative PLC acknowledgements so only a failed item is marked bad.
use super::{Config, address::Area};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

use crate::polling::Fault;
fn require(ok: bool, msg: &str) -> Result<(), Fault> {
    if ok {
        Ok(())
    } else {
        Err(Fault::Link(format!("S7 响应异常 · {msg}")))
    }
}
fn word(s: &[u8], n: usize) -> u16 {
    u16::from_be_bytes([s[n], s[n + 1]])
}

async fn packet(io: &mut TcpStream) -> Result<Vec<u8>, Fault> {
    let mut header = [0u8; 4];
    io.read_exact(&mut header).await?;
    let len = word(&header, 2) as usize;
    require(
        header[..2] == [3, 0] && (7..=1028).contains(&len),
        "TPKT 长度或版本错误",
    )?;
    let mut body = vec![0; len - 4];
    io.read_exact(&mut body).await?;
    Ok(body)
}

async fn send(io: &mut TcpStream, body: &[u8]) -> Result<(), Fault> {
    let mut frame = vec![3, 0];
    frame.extend(((body.len() + 4) as u16).to_be_bytes());
    frame.extend(body);
    io.write_all(&frame).await?;
    Ok(())
}

pub(super) struct Session {
    stream: TcpStream,
    pub pdu: usize,
    seq: u16,
}

impl Session {
    pub async fn connect(cfg: &Config) -> Result<Self, Fault> {
        let mut stream = TcpStream::connect((cfg.host.as_str(), cfg.port)).await?;
        stream.set_nodelay(true)?;
        let mut request = vec![17, 0xe0, 0, 0, 0, 1, 0, 0xc1, 2];
        request.extend(cfg.local.to_be_bytes());
        request.extend([0xc2, 2]);
        request.extend(cfg.remote.to_be_bytes());
        request.extend([0xc0, 1, 10]);
        send(&mut stream, &request).await?;
        let cc = packet(&mut stream).await?;
        require(
            cc.len() >= 7
                && cc[0] as usize + 1 == cc.len()
                && cc[1] == 0xd0
                && word(&cc, 2) == 1
                && cc[6] == 0,
            "COTP 连接被拒绝，请核对 CPU、机架、槽位和 TSAP",
        )?;
        let mut session = Self {
            stream,
            pdu: cfg.pdu,
            seq: 0,
        };
        let mut setup = vec![0xf0, 0, 0, 1, 0, 1];
        setup.extend((cfg.pdu as u16).to_be_bytes());
        let (param, data) = session.job(&setup, &[]).await?;
        require(
            param.len() == 8
                && param[0] == 0xf0
                && word(&param, 2) > 0
                && word(&param, 4) > 0
                && data.is_empty(),
            "PDU 协商失败",
        )?;
        let offered = word(&param, 6) as usize;
        require(offered >= 128 && offered <= cfg.pdu, "协商的 PDU 超出范围")?;
        session.pdu = offered;
        Ok(session)
    }

    async fn job(&mut self, params: &[u8], data: &[u8]) -> Result<(Vec<u8>, Vec<u8>), Fault> {
        require(
            10 + params.len() + data.len() <= self.pdu,
            "请求超过协商长度",
        )?;
        self.seq = self.seq.wrapping_add(1).max(1);
        let mut buf = vec![2, 0xf0, 0x80, 0x32, 1, 0, 0];
        buf.extend(self.seq.to_be_bytes());
        buf.extend((params.len() as u16).to_be_bytes());
        buf.extend((data.len() as u16).to_be_bytes());
        buf.extend(params);
        buf.extend(data);
        send(&mut self.stream, &buf).await?;
        let mut s = Vec::new();
        loop {
            let segment = packet(&mut self.stream).await?;
            require(
                segment.len() > 3
                    && segment[..2] == [2, 0xf0]
                    && s.len() + segment.len() - 3 <= self.pdu,
                "COTP 数据帧或长度不匹配",
            )?;
            s.extend_from_slice(&segment[3..]);
            if segment[2] & 128 != 0 {
                break;
            }
        }
        require(
            s.len() >= 12 && s[0] == 0x32 && s[1] == 3 && word(&s, 4) == self.seq,
            "请求序号或确认类型不匹配",
        )?;
        let end = 12 + word(&s, 6) as usize;
        require(end + word(&s, 8) as usize == s.len(), "参数或数据长度不符")?;
        if word(&s, 10) != 0 {
            return Err(Fault::Plc(format!("PLC 拒绝请求 (0x{:04X})", word(&s, 10))));
        }
        let payload = s.split_off(end);
        Ok((s.split_off(12), payload))
    }

    pub async fn read(&mut self, area: Area, byte: u32, size: usize) -> Result<Vec<u8>, Fault> {
        let mut out = Vec::with_capacity(size);
        while out.len() < size {
            let chunk = (size - out.len()).min(self.pdu - 18);
            let req = item(4, area, byte + out.len() as u32, None, chunk);
            let (param, data) = self.job(&req, &[]).await?;
            require(param == [4, 1] && data.len() >= 4, "读取应答无效")?;
            status(data[0])?;
            require(
                data[1] == 4 && word(&data, 2) as usize == chunk * 8 && data.len() == chunk + 4,
                "读取字节数不符",
            )?;
            out.extend_from_slice(&data[4..]);
        }
        Ok(out)
    }

    pub async fn write(
        &mut self,
        area: Area,
        byte: u32,
        bit: Option<u8>,
        raw: &[u8],
    ) -> Result<(), Fault> {
        let req = item(5, area, byte, bit, raw.len());
        let mut data = vec![0, if bit.is_some() { 3 } else { 4 }];
        let bits = if bit.is_some() {
            1
        } else {
            raw.len() as u16 * 8
        };
        data.extend(bits.to_be_bytes());
        data.extend(raw);
        let (param, reply) = self.job(&req, &data).await?;
        require(param == [5, 1] && reply.len() == 1, "写入应答无效")?;
        status(reply[0])
    }
}

fn item(function: u8, area: Area, byte: u32, bit: Option<u8>, length: usize) -> Vec<u8> {
    let mut p = vec![
        function,
        1,
        0x12,
        10,
        0x10,
        if bit.is_some() { 1 } else { 2 },
    ];
    p.extend((length as u16).to_be_bytes());
    p.extend(area.db.to_be_bytes());
    p.push(area.code);
    let offset = (byte * 8 + u32::from(bit.unwrap_or(0))).to_be_bytes();
    p.extend_from_slice(&offset[1..]);
    p
}

fn status(code: u8) -> Result<(), Fault> {
    let detail = match code {
        0xff => return Ok(()),
        0x03 => "访问被拒绝，请核对 PLC 授权",
        0x05 => "地址或长度越界",
        0x06 => "数据类型不支持",
        0x07 => "数据长度不一致",
        0x0a => "数据块或对象不存在",
        _ => "PLC 返回异常",
    };
    Err(Fault::Plc(format!("{detail} (0x{code:02X})")))
}
