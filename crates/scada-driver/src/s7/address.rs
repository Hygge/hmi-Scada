use super::Cpu;
use scada_core::{ScadaError, TagDataType as Kind, TagDefinition, TagValue};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialOrd, PartialEq)]
pub struct Area {
    pub code: u8,
    pub db: u16,
}

#[derive(Clone, Copy, Debug)]
pub struct Address {
    encoding: scada_core::TextEncoding,
    pub area: Area,
    pub byte: u32,
    pub bit: Option<u8>,
    pub width: usize,
    pub header: usize,
}
pub(super) fn invalid(s: impl Into<String>) -> ScadaError {
    ScadaError::Validation(s.into())
}

fn decimal(s: &str) -> Result<u32, &'static str> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err("需要十进制地址");
    }
    s.parse().map_err(|_| "偏移超出范围")
}

fn area(s: &str, smart: bool) -> Result<(Area, &str), &'static str> {
    if let Some(db) = s.strip_prefix("DB") {
        let (n, rest) = db.split_once('.').ok_or("数据块地址示例 DB1.DBW2")?;
        let n = decimal(n)?;
        if !(1..=65535).contains(&n) || smart && n != 1 {
            return Err("DB 号范围 1–65535，SMART V 区仅映射到 DB1");
        }
        return Ok((
            Area {
                code: 0x84,
                db: n as u16,
            },
            rest.strip_prefix("DB").unwrap_or(rest),
        ));
    }
    let code = match s.as_bytes().first() {
        Some(b'I' | b'E') => 0x81,
        Some(b'Q' | b'A') => 0x82,
        Some(b'M') => 0x83,
        Some(b'V') if smart => 0x84,
        Some(b'V') => return Err("V 区只适用于 S7-200 SMART"),
        _ => return Err("区域应为 DB、M、I、Q 或 SMART 的 V 区"),
    };
    Ok((
        Area {
            code,
            db: u16::from(code == 0x84),
        },
        &s[1..],
    ))
}

impl Address {
    pub fn parse(raw: &str, kind: Kind, smart: bool) -> Result<Self, &'static str> {
        let text = raw.trim().to_ascii_uppercase();
        let (area, rest) = area(&text, smart)?;
        let (suffix, rest) = match rest.as_bytes().first().copied() {
            Some(c @ (b'X' | b'B' | b'W' | b'D' | b'L' | b'S')) => (c, &rest[1..]),
            _ => (0, rest),
        };
        let mut header = 0;
        let mut bit = None;
        let (offset, width) = match kind {
            Kind::Bool => {
                if !matches!(suffix, 0 | b'X') {
                    return Err("布尔量使用 DB1.DBX0.0、M0.0 等位地址");
                }
                let (n, b) = rest.split_once('.').ok_or("布尔量必须提供位号 .0–.7")?;
                let b = decimal(b)?;
                if b > 7 {
                    return Err("位号应为 0–7");
                }
                bit = Some(b as u8);
                (n, 1)
            }
            Kind::String => {
                if !matches!(suffix, b'B' | b'S') {
                    return Err("字符串使用 DB1.DBS0/20 或 DB1.DBB0/20");
                }
                let (n, size) = rest.split_once('/').ok_or("请用 /容量 指定字符串字节数")?;
                let size = decimal(size)? as usize;
                if !(1..=254).contains(&size) {
                    return Err("字符串容量应为 1–254 字节");
                }
                if suffix == b'S' {
                    header = if smart { 1 } else { 2 };
                }
                (n, size + header)
            }
            Kind::Struct | Kind::Datetime => return Err("S7 不支持嵌套结构或日期类型"),
            _ => {
                let bytes = match kind {
                    Kind::Int | Kind::Uint16 if suffix == b'B' => 1,
                    Kind::Int if suffix == b'W' => 2,
                    Kind::Int16 | Kind::Uint16 => 2,
                    Kind::Int64 | Kind::Uint64 | Kind::Float64 => 8,
                    _ => 4,
                };
                if suffix != 0
                    && !matches!(
                        (bytes, suffix),
                        (1, b'B') | (2, b'W') | (4, b'D') | (8, b'L')
                    )
                {
                    return Err("地址宽度与变量类型不符，B/W/D/L 分别为 1/2/4/8 字节");
                }
                (rest, bytes)
            }
        };
        let byte = decimal(offset)?;
        if byte as usize > 0x200000 - width {
            return Err("地址超出 S7 24 位位偏移");
        }
        Ok(Self {
            encoding: Default::default(),
            area,
            byte,
            bit,
            width,
            header,
        })
    }

    pub fn decode(self, kind: Kind, data: &[u8]) -> Result<TagValue, &'static str> {
        if data.len() != self.width {
            return Err("字节数不符");
        }
        if let Some(bit) = self.bit {
            return Ok(TagValue::Bool(data[0] & (1 << bit) != 0));
        }
        if kind == Kind::String {
            let end = match self.header {
                0 => data.iter().position(|&v| v == 0).unwrap_or(data.len()),
                1 => 1 + usize::from(data[0]),
                _ => {
                    if data[0] as usize != self.width - 2 || data[1] > data[0] {
                        return Err("STRING 声明的容量或实际长度不符");
                    }
                    2 + usize::from(data[1])
                }
            };
            let bytes = data.get(self.header..end).ok_or("字符串实际长度超出容量")?;
            return crate::text_codec::decode(self.encoding, bytes);
        }
        crate::numbers::decode(kind, data)
    }
    pub fn encode(self, kind: Kind, value: &TagValue) -> Result<Vec<u8>, &'static str> {
        match (kind, value) {
            (Kind::Bool, TagValue::Bool(b)) => Ok(vec![u8::from(*b)]),
            (Kind::String, TagValue::String(s)) => {
                let s = crate::text_codec::encode(self.encoding, s, self.width - self.header)?;
                let mut buf = vec![0; self.width];
                if self.header == 2 {
                    buf[0] = (self.width - 2) as u8;
                }
                if self.header > 0 {
                    buf[self.header - 1] = s.len() as u8;
                }
                buf[self.header..self.header + s.len()].copy_from_slice(&s);
                Ok(buf)
            }
            _ => crate::numbers::encode(kind, self.width, value),
        }
    }
}

pub(super) fn checked(tag: &TagDefinition, cpu: Cpu) -> Result<Address, ScadaError> {
    let err = |msg: &str| invalid(format!("{} ({}): {msg}", tag.id, tag.address));
    let mut addr = Address::parse(&tag.address, tag.data_type, cpu == Cpu::Smart).map_err(err)?;
    addr.encoding = crate::text_codec::of(tag);
    if tag.writable && addr.area.code == 0x81 {
        return Err(err("输入区 I/E 只读"));
    }
    if !matches!(
        tag.byte_order.to_ascii_uppercase().as_str(),
        "" | "ABCD" | "DEVICE" | "1234" | "AB" | "ABCDEFGH" | "12345678"
    ) {
        return Err(err("S7 使用大端字节序 ABCD，请核对点表"));
    }
    if let Some(s) = tag.scale() {
        for raw in [s.raw_min, s.raw_max] {
            let v = if matches!(tag.data_type, Kind::Float | Kind::Float32 | Kind::Float64) {
                TagValue::Float(raw)
            } else {
                TagValue::Int(raw as i64)
            };
            addr.encode(tag.data_type, &v).map_err(err)?;
        }
        if tag.data_type == Kind::Float && s.raw_min as f32 == s.raw_max as f32 {
            return Err(err("Float32 原始量程端点相同"));
        }
    }
    Ok(addr)
}
