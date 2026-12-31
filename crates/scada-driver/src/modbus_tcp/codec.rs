use super::plan::Area;
use scada_core::{TagDataType as Kind, TagDefinition, TagValue};
use tokio_modbus::{Request, Response};

#[derive(Clone, Copy, Debug)]
pub(super) struct Order {
    swap_bytes: bool,
    reverse_words: bool,
}

impl Order {
    pub fn parse(raw: &str) -> Result<Self, &'static str> {
        let (swap_bytes, reverse_words) = match raw.trim().to_ascii_uppercase().as_str() {
            "ABCD" | "1234" | "AB" | "ABCDEFGH" | "12345678" => (false, false),
            "BADC" | "2143" | "BA" | "BADCFEHG" | "21436587" => (true, false),
            "CDAB" | "3412" | "GHEFCDAB" | "78563412" => (false, true),
            "DCBA" | "4321" | "HGFEDCBA" | "87654321" => (true, true),
            _ => return Err("字节序应为 ABCD、BADC、CDAB、DCBA 或 device"),
        };
        Ok(Self {
            swap_bytes,
            reverse_words,
        })
    }

    // Both permutations are involutions and commute. Encode and decode share the same mapping.
    fn arrange(self, words: &mut [u16]) {
        if self.reverse_words {
            words.reverse();
        }
        if self.swap_bytes {
            for word in words {
                *word = word.swap_bytes();
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct Point {
    pub encoding: scada_core::TextEncoding,
    pub id: String,
    pub unit: u8,
    pub area: Area,
    pub start: u16,
    pub width: u16,
    pub period_ms: u64,
    pub bit: Option<u8>,
    pub order: Order,
    pub kind: Kind,
    pub writable: bool,
}

fn precise_integer(value: i128) -> TagValue {
    // JSON numbers are consumed by JavaScript. Keep large integers lossless.
    if value.abs() <= (1_i128 << 53) - 1 {
        TagValue::Int(value as i64)
    } else {
        TagValue::String(value.to_string())
    }
}

fn integer(value: &TagValue) -> Result<i128, &'static str> {
    match value {
        TagValue::Int(n) => Ok(*n as i128),
        TagValue::String(text) => text.parse::<i128>().map_err(|_| "无效的十进制整数"),
        _ => Err("需要整数"),
    }
}

impl Point {
    pub fn width(tag: &TagDefinition, len: Option<u16>) -> Result<u16, &'static str> {
        if len.is_some() && tag.data_type != Kind::String {
            return Err("仅字符串允许 /寄存器数");
        }
        Ok(match tag.data_type {
            Kind::Bool | Kind::Int | Kind::Int16 | Kind::Uint16 => 1,
            Kind::Int32 | Kind::Uint32 | Kind::Float | Kind::Float32 => 2,
            Kind::Int64 | Kind::Uint64 | Kind::Float64 => 4,
            Kind::String => len
                .filter(|n| *n > 0)
                .ok_or("字符串地址需指定长度，例如 hr:10/8")?,
            _ => return Err("Modbus 暂不支持该数据类型"),
        })
    }

    pub fn decode(&self, raw: &[u16]) -> Result<TagValue, &'static str> {
        if raw.len() != usize::from(self.width) {
            return Err("返回长度不匹配");
        }
        if let Some(bit) = self.bit {
            return Ok(TagValue::Bool(raw[0] & (1 << bit) != 0));
        }
        if self.kind == Kind::String {
            let mut words = raw.to_vec();
            self.order.arrange(&mut words);
            let bytes: Vec<_> = words
                .into_iter()
                .flat_map(u16::to_be_bytes)
                .take_while(|&b| b != 0)
                .collect();
            return crate::text_codec::decode(self.encoding, &bytes);
        }
        let mut buf = [0_u16; 4];
        let words = &mut buf[..raw.len()];
        words.copy_from_slice(raw);
        self.order.arrange(words);
        let n = words.iter().fold(0_u64, |n, &w| (n << 16) | w as u64);
        let val = match self.kind {
            Kind::Bool => TagValue::Bool(n != 0),
            Kind::Int16 => TagValue::Int(n as i16 as i64),
            Kind::Int | Kind::Uint16 | Kind::Uint32 => TagValue::Int(n as i64),
            Kind::Int32 => TagValue::Int(n as i32 as i64),
            Kind::Int64 => precise_integer(n as i64 as i128),
            Kind::Uint64 => precise_integer(n as i128),
            Kind::Float | Kind::Float32 => TagValue::Float(f32::from_bits(n as u32) as f64),
            Kind::Float64 => TagValue::Float(f64::from_bits(n)),
            _ => return Err("不支持的寄存器类型"),
        };
        if matches!(val,TagValue::Float(v) if !v.is_finite()) {
            return Err("浮点值为 NaN 或无穷大");
        }
        Ok(val)
    }

    pub fn write_request(&self, value: &TagValue) -> Result<Request<'static>, &'static str> {
        if !self.writable || !matches!(self.area, Area::Coil | Area::Holding) {
            return Err("只读测点");
        }
        let addr = self.start;
        if let TagValue::Bool(v) = value {
            if self.area == Area::Coil {
                return Ok(Request::WriteSingleCoil(addr, *v));
            }
            if let Some(bit) = self.bit {
                // FC22 avoids an unsafe read-modify-write of neighbouring PLC bits.
                let mask = 1_u16 << bit;
                return Ok(Request::MaskWriteRegister(
                    addr,
                    !mask,
                    if *v { mask } else { 0 },
                ));
            }
        }
        const RANGE: &str = "写入值超出寄存器类型范围";
        let bits = match self.kind {
            Kind::Int | Kind::Uint16 => u16::try_from(integer(value)?).map_err(|_| RANGE)? as u64,
            Kind::Int16 => i16::try_from(integer(value)?).map_err(|_| RANGE)? as u64,
            Kind::Uint32 => u32::try_from(integer(value)?).map_err(|_| RANGE)? as u64,
            Kind::Int32 => i32::try_from(integer(value)?).map_err(|_| RANGE)? as u64,
            Kind::Int64 => i64::try_from(integer(value)?).map_err(|_| RANGE)? as u64,
            Kind::Uint64 => u64::try_from(integer(value)?).map_err(|_| RANGE)?,
            Kind::Float | Kind::Float32 => {
                let f = value.as_f64().ok_or(RANGE)? as f32;
                if !f.is_finite() {
                    return Err(RANGE);
                }
                f.to_bits() as u64
            }
            Kind::Float64 => value
                .as_f64()
                .filter(|n| n.is_finite())
                .ok_or(RANGE)?
                .to_bits(),
            Kind::String => {
                let TagValue::String(s) = value else {
                    return Err("需要字符串");
                };
                let mut bytes =
                    crate::text_codec::encode(self.encoding, s, self.width as usize * 2)?;
                bytes.resize(self.width as usize * 2, 0);
                return Ok(self.register_request(
                    bytes
                        .chunks_exact(2)
                        .map(|p| u16::from_be_bytes([p[0], p[1]]))
                        .collect(),
                ));
            }
            _ => return Err("写入类型不匹配"),
        };
        Ok(self.register_request(
            (0..self.width)
                .rev()
                .map(|i| (bits >> (i * 16)) as u16)
                .collect(),
        ))
    }

    fn register_request(&self, mut words: Vec<u16>) -> Request<'static> {
        self.order.arrange(&mut words);
        if words.len() == 1 {
            Request::WriteSingleRegister(self.start, words[0])
        } else {
            Request::WriteMultipleRegisters(self.start, words.into())
        }
    }
}

pub(super) fn write_confirmed(req: &Request<'_>, res: &Response) -> bool {
    match (req, res) {
        (Request::WriteSingleCoil(a, v), Response::WriteSingleCoil(b, w)) => a == b && v == w,
        (Request::WriteSingleRegister(a, v), Response::WriteSingleRegister(b, w)) => {
            a == b && v == w
        }
        (Request::WriteMultipleRegisters(a, vs), Response::WriteMultipleRegisters(b, n)) => {
            a == b && vs.len() == *n as usize
        }
        (Request::MaskWriteRegister(a, v, w), Response::MaskWriteRegister(b, x, y)) => {
            a == b && v == x && w == y
        }
        _ => false,
    }
}
