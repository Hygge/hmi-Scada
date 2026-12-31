//! Word offsets are decimal. Bank numbers are hexadecimal. A bit position
//! uses a linear offset for polling and is split back into word/bit on wire.
use super::*;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Area {
    pub code: u8,
    pub bits: bool,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Address {
    encoding: scada_core::TextEncoding,
    pub area: Area,
    pub start: u32,
    pub size: usize,
    pub(super) word_code: u8,
    low_first: bool,
}
fn decimal(text: &str) -> Result<u32, &'static str> {
    if text.is_empty() || !text.bytes().all(|c| c.is_ascii_digit()) {
        return Err("字地址、位号及长度请使用十进制");
    }
    text.parse().map_err(|_| "地址超出范围")
}

// Return the word and bit area codes, the last word and the address suffix.
fn region(text: &str, cpu: Cpu) -> Result<(u8, u8, u32, &str), &'static str> {
    for (name, word, bit, last) in [
        ("CIO", 0xb0, 0x30, 6143),
        ("DM", 0x82, 0x02, 32767),
        ("WR", 0xb1, 0x31, 511),
        ("HR", 0xb2, 0x32, 1535),
        ("AR", 0xb3, 0x33, 11535),
        ("D", 0x82, 0x02, 32767),
        ("W", 0xb1, 0x31, 511),
        ("H", 0xb2, 0x32, 1535),
        ("A", 0xb3, 0x33, 11535),
    ] {
        if let Some(rest) = text.strip_prefix(name) {
            if word == 0xb3 && cpu.sysmac() {
                return Err("NJ / NX 的 CJ 兼容存储区不包含 AR");
            }
            return Ok((word, bit, last, rest));
        }
    }
    let em = text.strip_prefix("EM");
    let rest = em
        .or_else(|| text.strip_prefix('E'))
        .ok_or("应使用 CIO、DM、WR、HR、AR 或 EM")?;
    let split = rest.split_once([':', '_']).or_else(|| {
        if em.is_none() {
            rest.split_once('.')
        } else {
            None
        }
    });
    let Some((bank, rest)) = split else {
        if em.is_none() {
            return Err("EM 指定区示例 EM0:100、E0.100 或 E0_100");
        }
        if cpu.sysmac() {
            return Err("NJ / NX 请指定 EM 区号，例如 EM0:100");
        }
        return Ok((0x98, 0x0a, 32767, rest));
    };
    if bank.is_empty() || bank.len() > 2 || !bank.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("EM 区号为十六进制 0–18");
    }
    let bank = u8::from_str_radix(bank, 16).map_err(|_| "EM 区号无效")?;
    match bank {
        0..=15 => Ok((0xa0 + bank, 0x20 + bank, 32767, rest)),
        16..=24 => Ok((0x60 + bank - 16, 0xe0 + bank - 16, 32767, rest)),
        _ => Err("EM 区号超出 0–18H"),
    }
}
impl Address {
    fn parse(cfg: &Config, raw: &str, k: Kind) -> Result<Self, &'static str> {
        let text = raw.trim().to_ascii_uppercase();
        let (word_code, bit_code, last, rest) = region(&text, cfg.cpu)?;
        let (number, tail) = rest.split_at(rest.find(['.', '/']).unwrap_or(rest.len()));
        let word = decimal(number)?;
        let bits = k == Kind::Bool;
        let mut start = word;
        let size = match k {
            Kind::Bool => {
                let bit = decimal(
                    tail.strip_prefix('.')
                        .ok_or("位地址示例 CIO100.03、WR0.0")?,
                )?;
                if bit > 15 {
                    return Err("位号应为 0–15");
                }
                if word_code == 0x98 && cfg.cpu != Cpu::CJ {
                    return Err("当前 EM 区的位访问需 CJ2，或请明确指定 EM 区号");
                }
                start = word
                    .checked_mul(16)
                    .and_then(|v| v.checked_add(bit))
                    .ok_or("位地址越界")?;
                1
            }
            Kind::String => {
                let n = decimal(
                    tail.strip_prefix('/')
                        .ok_or("文本地址示例 DM100/8，长度按字计")?,
                )?;
                if !(1..=240).contains(&n) {
                    return Err("文本长度为 1–240 字");
                }
                n as usize
            }
            _ if !tail.is_empty() => return Err("数值请使用字地址，例如 DM100"),
            Kind::Int16 | Kind::Uint16 => 1,
            Kind::Float64 | Kind::Uint64 | Kind::Int64 => 4,
            Kind::Datetime | Kind::Struct => return Err("FINS 不支持日期或嵌套结构"),
            _ => 2,
        };
        if word > last - (size - 1) as u32 {
            return Err("变量范围超出存储区末尾");
        }
        if word_code == 0xb3 && word < 10000 && word + size as u32 > 1472 {
            return Err("AR 地址范围为 0–1471 或 10000–11535");
        }
        Ok(Self {
            encoding: Default::default(),
            area: Area {
                code: if bits { bit_code } else { word_code },
                bits,
            },
            start,
            size,
            word_code,
            low_first: cfg.low_first,
        })
    }
    fn readonly(self) -> bool {
        self.word_code == 0xb3
    }
    fn order(self, bytes: &mut [u8]) {
        if self.low_first && bytes.len() > 2 {
            bytes.reverse();
            for w in bytes.chunks_exact_mut(2) {
                w.swap(0, 1);
            }
        }
    }
    pub fn decode(self, k: Kind, b: &[u8]) -> Result<TagValue, &'static str> {
        if b.len() != self.size * if self.area.bits { 1 } else { 2 } {
            return Err("FINS 数据长度不符");
        }
        if self.area.bits {
            return match b[0] {
                0 => Ok(TagValue::Bool(false)),
                1 => Ok(TagValue::Bool(true)),
                _ => Err("无效 FINS 位值"),
            };
        }
        if k == Kind::String {
            let n = b.iter().position(|&v| v == 0).unwrap_or(b.len());
            return crate::text_codec::decode(self.encoding, &b[..n]);
        }
        let mut bytes = [0; 8];
        let value = &mut bytes[..b.len()];
        value.copy_from_slice(b);
        self.order(value);
        crate::numbers::decode(k, value)
    }
    pub fn encode(self, k: Kind, v: &TagValue) -> Result<Vec<u8>, &'static str> {
        if self.readonly() {
            return Err("驱动将 AR 辅助区设为只读");
        }
        if self.area.bits {
            return match v {
                TagValue::Bool(b) => Ok(vec![u8::from(*b)]),
                _ => Err("需要布尔值"),
            };
        }
        if k == Kind::String {
            let TagValue::String(s) = v else {
                return Err("需要文本");
            };
            let mut b = vec![0; self.size * 2];
            let bytes = crate::text_codec::encode(self.encoding, s, b.len())?;
            b[..bytes.len()].copy_from_slice(&bytes);
            return Ok(b);
        }
        let mut b = crate::numbers::encode(k, self.size * 2, v)?;
        self.order(&mut b);
        Ok(b)
    }
}

pub(super) fn checked(cfg: &Config, t: &TagDefinition) -> Result<Address, ScadaError> {
    let err = |s: &str| invalid(format!("{} ({}): {s}", t.id, t.address));
    let mut a = Address::parse(cfg, &t.address, t.data_type).map_err(err)?;
    if a.readonly() && t.writable {
        return Err(err("驱动将 AR 辅助区设为只读"));
    }
    a.low_first = match t.byte_order.to_ascii_uppercase().as_str() {
        "" | "DEVICE" => cfg.low_first,
        "ABCD" => false,
        "CDAB" => true,
        _ => return Err(err("字序请选择随通道、低字在前或高字在前")),
    };
    if let Some(s) = t.scale() {
        for raw in [s.raw_min, s.raw_max] {
            let v = if matches!(t.data_type, Kind::Float | Kind::Float32 | Kind::Float64) {
                TagValue::Float(raw)
            } else {
                TagValue::Int(raw as i64)
            };
            crate::numbers::encode(t.data_type, a.size * 2, &v).map_err(err)?;
        }
        if matches!(t.data_type, Kind::Float | Kind::Float32)
            && s.raw_min as f32 == s.raw_max as f32
        {
            return Err(err("Float32 原始量程端点相同"));
        }
    }
    a.encoding = crate::text_codec::of(t);
    Ok(a)
}

pub struct Layout {
    cfg: Config,
    prefix: String,
    start: u32,
    used: HashMap<(u8, u32), u16>,
}
impl Layout {
    pub fn new(dev: &DeviceConfig, raw: &str, writable: bool) -> Result<Self, ScadaError> {
        let cfg = Config::load(dev)?;
        let base = Address::parse(&cfg, raw, Kind::Uint16).map_err(invalid)?;
        if writable && base.readonly() {
            return Err(invalid("驱动将 AR 辅助区设为只读"));
        }
        let prefix = raw
            .trim()
            .to_ascii_uppercase()
            .trim_end_matches(|c: char| c.is_ascii_digit())
            .to_owned();
        Ok(Self {
            cfg,
            prefix,
            start: base.start,
            used: HashMap::new(),
        })
    }
}
impl crate::MemberLayout for Layout {
    fn reserve(&mut self, raw: &str, k: Kind) -> Result<(), ScadaError> {
        let a = Address::parse(&self.cfg, raw, k).map_err(invalid)?;
        let (word, mask) = if a.area.bits {
            (a.start / 16, 1u16 << (a.start % 16))
        } else {
            (a.start, u16::MAX)
        };
        for i in 0..a.size as u32 {
            let used = self.used.entry((a.word_code, word + i)).or_default();
            if *used & mask != 0 {
                return Err(invalid(format!("FINS 地址 {raw} 与其他成员重叠")));
            }
            *used |= mask;
        }
        Ok(())
    }
    fn member(&mut self, k: Kind, offset: &str) -> Result<String, ScadaError> {
        let s = offset.trim().strip_prefix('+').unwrap_or(offset.trim());
        let (n, tail) = s.split_at(s.find(['.', '/']).unwrap_or(s.len()));
        let delta = if n.is_empty() && tail.starts_with('.') {
            0
        } else {
            decimal(n).map_err(invalid)?
        };
        let addr = self
            .start
            .checked_add(delta)
            .ok_or_else(|| invalid("FINS 偏移越界"))?;
        let raw = format!("{}{addr}{tail}", self.prefix);
        self.reserve(&raw, k)?;
        Ok(raw)
    }
}
