//! Siemens S7 classic absolute addressing. One serialized session per channel.
mod address;
#[cfg(test)]
mod tests;
mod wire;

use super::{Diagnostics, ProtocolDriver, Reporter};
use crate::polling::{self, Fault, Policy, Polling, Span};
use address::{Address, Area, invalid};
use scada_core::{DeviceConfig, ScadaError, TagDataType as Kind, TagDefinition, TagValue};
use scada_rtdb::RealTimeDb;
use std::{collections::HashMap, time::Duration};
use tokio::task::JoinHandle;
use wire::Session;
type Plan = polling::Plan<Config>;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Cpu {
    Smart,
    S300,
    S400,
    S1200,
    S1500,
}

struct Config {
    host: String,
    port: u16,
    cpu: Cpu,
    local: u16,
    remote: u16,
    pdu: usize,
    max_block: usize,
    gap: usize,
    period: u64,
    connect: Duration,
    response: Duration,
    retry: Duration,
    retry_max: Duration,
}
impl Config {
    fn parse(dev: &DeviceConfig) -> Result<Self, ScadaError> {
        let c = &dev.config;
        let number = |key: &str, default: u64, min: u64, max: u64| {
            let v = c.get(key).map_or(Some(default), |v| v.as_u64());
            v.filter(|n| (min..=max).contains(n))
                .ok_or_else(|| invalid(format!("S7 {key} 应为 {min}–{max} 的整数")))
        };
        let host = c["host"].as_str().unwrap_or_default().trim();
        if host.is_empty() || host.contains(char::is_whitespace) || host.contains('/') {
            return Err(invalid("请填写 S7 主机地址"));
        }
        let cpu = match c
            .get("plcType")
            .or_else(|| c.get("cpuType"))
            .map(|v| v.as_str().unwrap_or(""))
            .unwrap_or("S1200")
            .to_ascii_uppercase()
            .replace(['-', ' ', '_'], "")
            .as_str()
        {
            "S200SMART" | "S7200SMART" => Cpu::Smart,
            "S300" | "S7300" => Cpu::S300,
            "S400" | "S7400" => Cpu::S400,
            "S1200" | "S71200" => Cpu::S1200,
            "S1500" | "S71500" => Cpu::S1500,
            _ => return Err(invalid("未知的 Siemens S7 CPU 型号")),
        };
        let rack = number("rack", 0, 0, 7)?;
        let slot = number(
            "slot",
            match cpu {
                Cpu::Smart => 0,
                Cpu::S300 => 2,
                Cpu::S400 => 3,
                _ => 1,
            },
            0,
            31,
        )?;
        let tsap = |key: &str, default: u16| {
            let Some(value) = c.get(key) else {
                return Ok(default);
            };
            let parsed = if let Some(s) = value.as_str() {
                let hex = s
                    .strip_prefix("0x")
                    .or_else(|| s.strip_prefix("0X"))
                    .unwrap_or(s);
                if hex.len() == 4 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    u16::from_str_radix(hex, 16).ok()
                } else {
                    None
                }
            } else {
                value.as_u64().and_then(|v| u16::try_from(v).ok())
            };
            parsed
                .filter(|v| *v != 0)
                .ok_or_else(|| invalid(format!("{key} 应为非零的 4 位十六进制数")))
        };
        let retry = number("reconnectInitialMs", 500, 50, 60000)?;
        Ok(Self {
            cpu,
            host: host.to_owned(),
            port: number("port", 102, 1, 65535)? as u16,
            local: tsap("localTsap", 0x0100)?,
            remote: tsap(
                "remoteTsap",
                if cpu == Cpu::Smart {
                    0x0300
                } else {
                    0x0100 | (rack * 32 + slot) as u16
                },
            )?,
            pdu: number(
                "requestedPdu",
                if cpu == Cpu::Smart { 240 } else { 480 },
                240,
                960,
            )? as usize,
            max_block: number("maxBlockLength", 200, 1, 942)? as usize,
            gap: number("maxGap", 0, 0, 128)? as usize,
            period: number("pollMs", 1000, 10, 86400000)?,
            connect: Duration::from_secs(number("connectTimeoutSec", 3, 1, 120)?),
            response: Duration::from_millis(number("responseTimeoutMs", 1000, 10, 120000)?),
            retry: Duration::from_millis(retry),
            retry_max: Duration::from_millis(number("reconnectMaxMs", 30000, retry, 300000)?),
        })
    }
}

pub(super) fn footprint(
    dev: &DeviceConfig,
    tag: &TagDefinition,
) -> Result<crate::conflicts::Range, ScadaError> {
    let a = Config::parse(dev)?.point(tag)?.0;
    Ok(crate::conflicts::range(
        format!("{}:{}", a.area.code, a.area.db),
        a.byte,
        8,
        a.width,
        a.bit,
    ))
}

pub(super) fn validate(dev: &DeviceConfig, tags: &[TagDefinition]) -> Result<(), ScadaError> {
    Plan::build(dev, tags).map(|_| ())
}
pub fn validate_write(
    dev: &DeviceConfig,
    t: &TagDefinition,
    value: &TagValue,
) -> Result<(), ScadaError> {
    if !t.writable {
        return Err(invalid("S7 变量只读"));
    }
    let cfg = Config::parse(dev)?;
    let a = address::checked(t, cfg.cpu)?;
    a.encode(t.data_type, value).map_err(invalid)?;
    if a.width + 28 > cfg.pdu {
        return Err(invalid("S7 写入超过 PDU 容量"));
    }
    Ok(())
}
pub fn integer_bits(t: &TagDefinition) -> Option<u8> {
    Address::parse(&t.address, t.data_type, true)
        .or_else(|_| Address::parse(&t.address, t.data_type, false))
        .ok()
        .map(|a| (a.width * 8) as u8)
}

/// S7 structure member offsets are measured in bytes; bits may share a byte.
pub struct Layout {
    smart: bool,
    prefix: String,
    base: Address,
    used: HashMap<(u8, u16, u32), u8>,
}
impl Layout {
    pub fn new(device: &DeviceConfig, raw: &str, writable: bool) -> Result<Self, ScadaError> {
        let smart = Config::parse(device)?.cpu == Cpu::Smart;
        let text = raw.trim().to_ascii_uppercase();
        let (prefix, byte) = text
            .rsplit_once('B')
            .ok_or_else(|| invalid("S7 起始字节示例 DB1.DBB0、MB0、VB0"))?;
        if byte.is_empty() || !byte.bytes().all(|c| c.is_ascii_digit()) {
            return Err(invalid("请指定 S7 起始字节"));
        }
        let base = Address::parse(&text, Kind::Uint16, smart).map_err(invalid)?;
        if base.width != 1 {
            return Err(invalid("S7 结构体必须从字节地址开始"));
        }
        if writable && base.area.code == 0x81 {
            return Err(invalid("S7 输入区只读"));
        }
        Ok(Self {
            smart,
            prefix: prefix.to_owned(),
            base,
            used: HashMap::new(),
        })
    }
}
impl crate::MemberLayout for Layout {
    fn reserve(&mut self, raw: &str, kind: Kind) -> Result<(), ScadaError> {
        let a = Address::parse(raw, kind, self.smart).map_err(invalid)?;
        let mask = a.bit.map_or(255, |bit| 1u8 << bit);
        for b in a.byte..a.byte + a.width as u32 {
            let used = self.used.entry((a.area.code, a.area.db, b)).or_default();
            if *used & mask != 0 {
                return Err(invalid(format!("S7 地址 {raw} 与其他成员重叠")));
            }
            *used |= mask;
        }
        Ok(())
    }
    fn member(&mut self, kind: Kind, offset: &str) -> Result<String, ScadaError> {
        let raw = offset.trim().strip_prefix('+').unwrap_or(offset.trim());
        let (n, tail) = raw.split_at(raw.find(['.', '/']).unwrap_or(raw.len()));
        let delta = if n.is_empty() && tail.starts_with('.') {
            0
        } else {
            n.parse::<u32>()
                .map_err(|_| invalid("S7 偏移示例 +0.0、+2、+6/16"))?
        };
        let offset = self
            .base
            .byte
            .checked_add(delta)
            .ok_or_else(|| invalid("S7 偏移越界"))?;
        let size = match kind {
            Kind::Bool => "X",
            Kind::Int16 | Kind::Uint16 => "W",
            Kind::Int64 | Kind::Uint64 | Kind::Float64 => "L",
            Kind::String => "S",
            _ => "D",
        };
        let addr = format!("{}{size}{offset}{tail}", self.prefix);
        self.reserve(&addr, kind)?;
        Ok(addr)
    }
}

pub struct S7Driver(pub Reporter);
impl ProtocolDriver for S7Driver {
    fn spawn(
        &self,
        device: DeviceConfig,
        tags: Vec<TagDefinition>,
        db: RealTimeDb,
    ) -> Result<JoinHandle<()>, ScadaError> {
        polling::spawn::<Config>(device, tags, db, self.0.clone())
    }
}

#[async_trait::async_trait]
impl Polling for Config {
    const NAME: &'static str = "S7";
    type Region = Area;
    type Address = Address;
    type Link = Session;
    fn parse(device: &DeviceConfig) -> Result<Self, ScadaError> {
        Config::parse(device)
    }
    fn policy(&self) -> Policy {
        Policy {
            period: self.period,
            gap: self.gap,
            retry: self.retry,
            retry_max: self.retry_max,
            connect: self.connect,
            response: self.response,
        }
    }
    fn point(&self, tag: &TagDefinition) -> Result<(Address, Span<Area>), ScadaError> {
        let addr = address::checked(tag, self.cpu)?;
        if tag.writable && addr.width + 28 > self.pdu {
            return Err(invalid(format!("{} 写入长度超过请求 PDU", tag.id)));
        }
        Ok((
            addr,
            Span {
                area: addr.area,
                start: addr.byte,
                size: addr.width,
                stride: 1,
            },
        ))
    }
    fn budget(&self, link: Option<&Session>) -> usize {
        link.map_or(self.pdu, |l| l.pdu)
    }
    fn limit(&self, _: Area, pdu: usize) -> usize {
        (pdu - 18).min(self.max_block)
    }
    fn connected(&self, stats: &mut Diagnostics, link: Option<&Session>) {
        stats.s7 = Some(crate::S7Diagnostics {
            cpu: match self.cpu {
                Cpu::Smart => "S7-200 SMART",
                Cpu::S300 => "S7-300",
                Cpu::S400 => "S7-400",
                Cpu::S1200 => "S7-1200",
                Cpu::S1500 => "S7-1500",
            },
            local_tsap: format!("{:04X}", self.local),
            remote_tsap: format!("{:04X}", self.remote),
            requested_pdu: self.pdu,
            negotiated_pdu: link.map(|l| l.pdu),
        });
    }
    fn fits(link: &Session, len: usize) -> bool {
        len + 28 <= link.pdu
    }
    fn decode(addr: Address, kind: Kind, buf: &[u8]) -> Result<TagValue, &'static str> {
        addr.decode(kind, buf)
    }
    fn encode(addr: Address, kind: Kind, value: &TagValue) -> Result<Vec<u8>, &'static str> {
        addr.encode(kind, value)
    }
    async fn connect(&self) -> Result<Session, Fault> {
        Session::connect(self).await
    }
    async fn read(
        link: &mut Session,
        area: Area,
        start: u32,
        size: usize,
    ) -> Result<Vec<u8>, Fault> {
        link.read(area, start, size).await
    }
    async fn write(link: &mut Session, addr: Address, buf: &[u8]) -> Result<(), Fault> {
        link.write(addr.area, addr.byte, addr.bit, buf).await
    }
}
