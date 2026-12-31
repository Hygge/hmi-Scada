use super::*;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Area {
    pub code: u16,
    pub bits: bool,
}
#[derive(Clone, Copy, Debug)]
pub(super) struct Address {
    encoding: scada_core::TextEncoding,
    pub area: Area,
    pub start: u32,
    pub size: usize,
    pub(super) bit: Option<u8>,
    readonly: bool,
}
// Longest prefix first. Hex digits may start with A..F (e.g. BAF, WFE).
const DEVICES: &[(&str, u16, bool)] = &[
    ("SM", 0x91, true),
    ("SD", 0xa9, false),
    ("SB", 0xa1, true),
    ("SW", 0xb5, false),
    ("DX", 0xa2, true),
    ("DY", 0xa3, true),
    ("ZR", 0xb0, false),
    ("TS", 0xc1, true),
    ("TC", 0xc0, true),
    ("TN", 0xc2, false),
    ("CS", 0xc4, true),
    ("CC", 0xc3, true),
    ("CN", 0xc5, false),
    ("X", 0x9c, true),
    ("Y", 0x9d, true),
    ("M", 0x90, true),
    ("L", 0x92, true),
    ("F", 0x93, true),
    ("V", 0x94, true),
    ("B", 0xa0, true),
    ("S", 0x98, true),
    ("D", 0xa8, false),
    ("W", 0xb4, false),
    ("R", 0xaf, false),
    ("Z", 0xcc, false),
];
fn radix(name: &str, cpu: Cpu) -> u32 {
    match name {
        "X" | "Y" if cpu.octal() => 8,
        "X" | "Y" | "DX" | "DY" | "W" | "B" | "SB" | "SW" | "ZR" => 16,
        _ => 10,
    }
}
fn decimal(s: &str) -> Result<usize, &'static str> {
    if s.is_empty() || !s.bytes().all(|v| v.is_ascii_digit()) {
        return Err("需要十进制数");
    }
    s.parse().map_err(|_| "数值过大")
}
fn prefix(s: &str) -> Result<(&'static str, u16, bool), &'static str> {
    DEVICES
        .iter()
        .copied()
        .find(|(k, _, _)| s.starts_with(k))
        .ok_or("未知软元件，请使用 D100、M0、X10、W1A 等格式")
}

impl Address {
    fn parse(cfg: &Config, raw: &str, kind: Kind) -> Result<Self, &'static str> {
        let text = raw.trim().to_ascii_uppercase();
        let (name, mut code, bits) = prefix(&text)?;
        let rest = &text[name.len()..];
        let (n, tail) = rest.split_at(rest.find(['.', '/']).unwrap_or(rest.len()));
        let base = radix(name, cfg.cpu);
        if n.is_empty() || !n.chars().all(|c| c.is_digit(base)) {
            return Err(match base {
                8 => "FX 和 iQ-F 的 X、Y 使用八进制",
                16 => "该软元件使用十六进制编号",
                _ => "该软元件使用十进制编号",
            });
        }
        let start = u32::from_str_radix(n, base).map_err(|_| "软元件编号越界")?;
        let max = if cfg.frame == Frame::One {
            if !matches!(name, "X" | "Y" | "M" | "S" | "D" | "R") {
                return Err("MC 1E 仅支持 X、Y、M、S、D、R");
            }
            code = u16::from_be_bytes([name.as_bytes()[0], b' ']);
            0xffff
        } else if cfg.cpu == Cpu::IQR {
            u32::MAX
        } else {
            0xffffff
        };
        let mut bit = None;
        let size = match kind {
            Kind::Bool if bits && tail.is_empty() => 1,
            Kind::Bool if !bits && tail.starts_with('.') => {
                let i = decimal(&tail[1..])?;
                if i > 15 {
                    return Err("字内位号为 0–15");
                }
                bit = Some(i as u8);
                1
            }
            Kind::Bool => return Err("布尔量请使用 M0、X10 或 D100.3"),
            _ if bits => return Err("位软元件仅支持布尔量"),
            Kind::String => {
                let len = decimal(
                    tail.strip_prefix('/')
                        .ok_or("文本请用 D100/8 指定占用字数")?,
                )?;
                if len == 0 || len > if cfg.frame == Frame::One { 64 } else { 120 } {
                    return Err("文本占 1–120 字，1E 最多 64 字");
                }
                len
            }
            _ if !tail.is_empty() => return Err("数值地址请直接填写字编号"),
            Kind::Datetime | Kind::Struct => return Err("MC 不支持日期或嵌套结构"),
            Kind::Int16 | Kind::Uint16 => 1,
            Kind::Int64 | Kind::Uint64 | Kind::Float64 => 4,
            _ => 2,
        };
        if start > max - (size - 1) as u32 {
            return Err("软元件地址超出帧格式范围");
        }
        let readonly = bit.is_some()
            || matches!(
                name,
                "X" | "DX"
                    | "SM"
                    | "SD"
                    | "SB"
                    | "SW"
                    | "S"
                    | "TS"
                    | "CS"
                    | "TC"
                    | "CC"
                    | "TN"
                    | "CN"
            );
        Ok(Self {
            encoding: Default::default(),
            area: Area { code, bits },
            start,
            size,
            bit,
            readonly,
        })
    }
    pub fn decode(self, k: Kind, b: &[u8]) -> Result<TagValue, &'static str> {
        if b.len() != self.size * if self.area.bits { 1 } else { 2 } {
            return Err("MC 数据长度错误");
        }
        if self.area.bits {
            return Ok(TagValue::Bool(b[0] != 0));
        }
        if let Some(bit) = self.bit {
            return Ok(TagValue::Bool(
                u16::from_le_bytes([b[0], b[1]]) & (1 << bit) != 0,
            ));
        }
        if k == Kind::String {
            let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
            return crate::text_codec::decode(self.encoding, &b[..end]);
        }
        let mut bytes = [0u8; 8];
        for (to, from) in bytes.iter_mut().zip(b.iter().rev()) {
            *to = *from;
        }
        crate::numbers::decode(k, &bytes[..b.len()])
    }
    pub fn encode(self, k: Kind, v: &TagValue) -> Result<Vec<u8>, &'static str> {
        if self.readonly {
            return Err("输入、状态软元件及字内位只读");
        }
        if self.area.bits {
            return match v {
                TagValue::Bool(v) => Ok(vec![if *v { 0x10 } else { 0 }]),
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
        b.reverse();
        Ok(b)
    }
}

pub(super) fn checked(cfg: &Config, t: &TagDefinition) -> Result<Address, ScadaError> {
    let err = |s: &str| invalid(format!("{} ({}): {s}", t.id, t.address));
    let mut a = Address::parse(cfg, &t.address, t.data_type).map_err(err)?;
    if a.readonly && t.writable {
        return Err(err(
            "输入、状态软元件及字内位只读。可写位请使用 M、Y 等位软元件",
        ));
    }
    if !matches!(
        t.byte_order.to_ascii_uppercase().as_str(),
        "" | "ABCD" | "DEVICE"
    ) {
        return Err(err("MC 采用原生小端顺序，请选择随通道"));
    }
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
    name: &'static str,
    start: u32,
    writable: bool,
    used: HashMap<(u16, u32), u16>,
}
impl Layout {
    pub fn new(dev: &DeviceConfig, raw: &str, writable: bool) -> Result<Self, ScadaError> {
        let cfg = Config::load(dev)?;
        let base = Address::parse(&cfg, raw, Kind::Uint16).map_err(invalid)?;
        let (name, _, _) = prefix(&raw.trim().to_ascii_uppercase()).map_err(invalid)?;
        if !matches!(name, "D" | "W" | "R" | "ZR") {
            return Err(invalid("MC 结构体基址请使用 D100、W10、R0 或 ZR0"));
        }
        Ok(Self {
            cfg,
            name,
            start: base.start,
            writable,
            used: HashMap::new(),
        })
    }
}
impl crate::MemberLayout for Layout {
    fn reserve(&mut self, raw: &str, k: Kind) -> Result<(), ScadaError> {
        let a = Address::parse(&self.cfg, raw, k).map_err(invalid)?;
        let mask = a.bit.map_or(u16::MAX, |n| 1 << n);
        for i in 0..a.size as u32 {
            let used = self.used.entry((a.area.code, a.start + i)).or_default();
            if *used & mask != 0 {
                return Err(invalid(format!("MC 地址 {raw} 与其他成员重叠")));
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
        let addr = u32::try_from(delta)
            .ok()
            .and_then(|d| self.start.checked_add(d))
            .ok_or_else(|| invalid("MC 地址越界"))?;
        let digits = if radix(self.name, self.cfg.cpu) == 16 {
            format!("{addr:X}")
        } else {
            addr.to_string()
        };
        let raw = format!("{}{digits}{tail}", self.name);
        if self.writable && k == Kind::Bool {
            return Err(invalid("字内位只读，含布尔成员的 MC 结构体请用只读模式"));
        }
        self.reserve(&raw, k)?;
        Ok(raw)
    }
}
