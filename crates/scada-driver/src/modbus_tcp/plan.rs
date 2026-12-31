use super::codec::{Order, Point};
use scada_core::{DeviceConfig, ScadaError, TagDataType as Kind, TagDefinition};
use serde_json::Value;
use std::{collections::HashMap, time::Duration};
use tokio_modbus::Request;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Area {
    Coil,
    Discrete,
    Holding,
    Input,
}

impl Area {
    pub fn bits(self) -> bool {
        matches!(self, Self::Coil | Self::Discrete)
    }
}

#[derive(Debug, Clone)]
pub(super) struct Block {
    pub unit: u8,
    pub area: Area,
    pub start: u16,
    pub count: u16,
    pub period_ms: u64,
    pub points: Vec<usize>,
}
impl Block {
    pub fn request(&self) -> Request<'static> {
        match self.area {
            Area::Coil => Request::ReadCoils(self.start, self.count),
            Area::Discrete => Request::ReadDiscreteInputs(self.start, self.count),
            Area::Holding => Request::ReadHoldingRegisters(self.start, self.count),
            Area::Input => Request::ReadInputRegisters(self.start, self.count),
        }
    }
    pub fn single(i: usize, p: &Point) -> Self {
        Self {
            unit: p.unit,
            area: p.area,
            start: p.start,
            count: p.width,
            period_ms: p.period_ms,
            points: vec![i],
        }
    }
}

pub(super) struct Plan {
    pub link: super::transport::Link,
    pub gap: Duration,
    pub unit: u8,
    pub connect_timeout: Duration,
    pub response_timeout: Duration,
    pub retry_min: Duration,
    pub retry_max: Duration,
    pub points: Vec<Point>,
    pub blocks: Vec<Block>,
    pub index: HashMap<String, usize>,
    pub isolate_exceptions: bool,
}

pub(super) fn number(
    cfg: &Value,
    key: &str,
    default: u64,
    min: u64,
    max: u64,
) -> Result<u64, ScadaError> {
    match cfg.get(key) {
        Some(n) => n
            .as_u64()
            .filter(|v| (min..=max).contains(v))
            .ok_or_else(|| ScadaError::Validation(format!("{key} 应为 {min} 到 {max} 的整数"))),
        None => Ok(default),
    }
}

fn address(raw: &str, base: u32) -> Result<(Area, u16, Option<u8>, Option<u16>), &'static str> {
    let raw = raw.trim();
    let (addr, len) = match raw.split_once('/') {
        Some((a, n)) => (a, Some(n.parse::<u16>().map_err(|_| "无效的字符串长度")?)),
        None => (raw, None),
    };
    let (addr, bit) = match addr.split_once('.') {
        Some((a, b)) => (
            a,
            Some(
                b.parse::<u8>()
                    .ok()
                    .filter(|n| *n < 16)
                    .ok_or("位号范围为 0–15")?,
            ),
        ),
        None => (addr, None),
    };
    let (area, num, base) = if let Some((kind, n)) = addr.split_once(':') {
        let area = match kind.trim().to_ascii_lowercase().as_str() {
            "coil" => Area::Coil,
            "di" => Area::Discrete,
            "hr" => Area::Holding,
            "ir" => Area::Input,
            _ => return Err("未知地址区，请用 coil、di、hr 或 ir"),
        };
        (area, n.trim(), base)
    } else if matches!(addr.len(), 5 | 6) && addr.bytes().all(|b| b.is_ascii_digit()) {
        let area = match addr.as_bytes()[0] {
            b'0' => Area::Coil,
            b'1' => Area::Discrete,
            b'3' => Area::Input,
            b'4' => Area::Holding,
            _ => return Err("无效的 Modbus 参考地址"),
        };
        // Conventional 4xxxx / 4xxxxx notation is always one-based.
        (area, &addr[1..], 1)
    } else {
        return Err("地址示例 coil:0、hr:10、hr:10.3、400001.0");
    };
    let start = num
        .parse::<u32>()
        .ok()
        .and_then(|n| n.checked_sub(base))
        .and_then(|n| u16::try_from(n).ok())
        .ok_or("地址超出范围，请检查首地址")?;
    Ok((area, start, bit, len))
}

pub fn split_station(raw: &str, default_unit: u8, rtu: bool) -> Result<(u8, &str), &'static str> {
    let (unit, addr) = if let Some((n, addr)) = raw.trim().split_once('@') {
        let n = n.trim();
        if !n.bytes().all(|b| b.is_ascii_digit()) {
            return Err("从站地址格式应为 2@hr:10");
        }
        (n.parse::<u8>().map_err(|_| "从站号无效")?, addr.trim())
    } else {
        (default_unit, raw.trim())
    };
    if rtu && !(1..=247).contains(&unit) {
        return Err("RTU 从站号必须为 1–247，不支持广播");
    }
    Ok((unit, addr))
}

fn point(
    t: &TagDefinition,
    adv: &Value,
    base: u32,
    default_ms: u64,
    pdu: u16,
    default_unit: u8,
    rtu: bool,
) -> Result<Point, &'static str> {
    let (unit, raw) = split_station(&t.address, default_unit, rtu)?;
    let (area, start, bit, len) = address(raw, base)?;
    let kind = t.data_type;
    if area.bits() && (kind != Kind::Bool || bit.is_some()) {
        return Err("线圈和离散输入只支持布尔类型，不能附加位号");
    }
    if !area.bits() && (kind == Kind::Bool) != bit.is_some() {
        return Err("寄存器布尔点必须指定 .0–.15 位号，其他类型不允许位号");
    }
    if t.writable && matches!(area, Area::Discrete | Area::Input) {
        return Err("di 和 ir 区域只能配置为只读");
    }
    if bit.is_some() && t.writable && pdu < 7 {
        return Err("位写入需至少 7 字节 PDU");
    }
    let width = Point::width(t, len)?;
    if start.checked_add(width - 1).is_none() {
        return Err("多寄存器范围超过 65535");
    }
    if !area.bits()
        && (width > limit(area, pdu)
            || (t.writable && width > 1 && width > ((pdu - 6) / 2).min(123)))
    {
        return Err("数据宽度超出通道 PDU 限制");
    }
    let period_ms = match t.poll_interval_ms {
        0 => default_ms,
        10..=86_400_000 => t.poll_interval_ms as u64,
        _ => return Err("采集周期应为 10–86400000 ms 或 0（继承设备）"),
    };
    let key = match kind {
        Kind::Int32 => "boInt32",
        Kind::Uint32 => "boUint32",
        Kind::Int64 => "boInt64",
        Kind::Uint64 => "boUint64",
        Kind::Float32 | Kind::Float => "boFloat32",
        Kind::Float64 => "boFloat64",
        Kind::String => "boString",
        _ => "bo16",
    };
    let raw = if t.byte_order.eq_ignore_ascii_case("device") || t.byte_order.is_empty() {
        adv.get(key).and_then(Value::as_str).unwrap_or("ABCD")
    } else {
        &t.byte_order
    };
    let order = Order::parse(raw)?;
    Ok(Point {
        encoding: crate::text_codec::of(t),
        id: t.id.clone(),
        unit,
        area,
        start,
        width,
        period_ms,
        bit,
        order,
        kind,
        writable: t.writable,
    })
}

fn limit(area: Area, pdu: u16) -> u16 {
    // PDU includes function code and byte count. Also respect FC01–04 quantity limits.
    if area.bits() {
        ((pdu - 2) * 8).min(2000)
    } else {
        ((pdu - 2) / 2).min(125)
    }
}

impl Plan {
    pub fn build(dev: &DeviceConfig, tags: &[TagDefinition]) -> Result<Self, ScadaError> {
        let cfg = &dev.config;
        let adv = &cfg["advanced"];
        let (link, gap) = super::transport::Link::parse(dev)?;
        let rtu = link.is_rtu();
        let unit = number(
            cfg,
            "unitId",
            1,
            if rtu { 1 } else { 0 },
            if rtu { 247 } else { 255 },
        )? as u8;
        let base = number(cfg, "baseAddr", 0, 0, 1)? as u32;
        let default_ms = number(cfg, "pollMs", 1000, 10, 86_400_000)?;
        let pdu = number(adv, "pduLength", 253, 6, 253)? as u16;
        let retry_min = number(cfg, "reconnectInitialMs", 500, 50, 60_000)?;
        let retry_max = number(cfg, "reconnectMaxMs", 30_000, retry_min, 300_000)?;
        if retry_max < retry_min {
            return Err(ScadaError::Validation(
                "重连上限不能小于首次等待时间".into(),
            ));
        }
        let mut points: Vec<_> = tags
            .iter()
            .map(|t| {
                point(t, adv, base, default_ms, pdu, unit, rtu)
                    .map_err(|e| ScadaError::Validation(format!("{} ({}): {e}", t.id, t.address)))
            })
            .collect::<Result<_, _>>()?;
        points.sort_by_key(|p| (p.period_ms, p.unit, p.area, p.start, p.width));
        let mut blocks = Vec::<Block>::new();
        let mut index = HashMap::new();
        for (i, p) in points.iter().enumerate() {
            index.insert(p.id.clone(), i);
            if let Some(last) = blocks.last_mut()
                && last.unit == p.unit
                && last.area == p.area
                && last.period_ms == p.period_ms
            {
                // End is exclusive and may equal 65536.
                let offset = u32::from(p.start - last.start);
                let end = offset + u32::from(p.width);
                if offset <= u32::from(last.count) && end <= u32::from(limit(p.area, pdu)) {
                    last.count = last.count.max(end as u16);
                    last.points.push(i);
                    continue;
                }
            }
            blocks.push(Block::single(i, p));
        }
        Ok(Self {
            link,
            gap,
            unit,
            connect_timeout: Duration::from_secs(number(cfg, "connectTimeoutSec", 3, 1, 120)?),
            response_timeout: Duration::from_millis(number(
                cfg,
                "responseTimeoutMs",
                1000,
                10,
                120_000,
            )?),
            retry_min: Duration::from_millis(retry_min),
            retry_max: Duration::from_millis(retry_max),
            isolate_exceptions: adv["pduDiag"].as_bool().unwrap_or(true),
            points,
            blocks,
            index,
        })
    }
}
