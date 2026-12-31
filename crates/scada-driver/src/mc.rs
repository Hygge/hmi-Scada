//! MELSEC MC binary request/response channels. Only device read/write jobs.
mod address;
#[cfg(test)]
mod tests;
mod wire;
use super::{
    Diagnostics, ProtocolDriver, Reporter,
    polling::{self, Fault, Policy, Polling, Span, invalid},
};
pub use address::Layout;
use address::{Address, Area};
use scada_core::{DeviceConfig, ScadaError, TagDataType as Kind, TagDefinition, TagValue};
use scada_rtdb::RealTimeDb;
use std::time::Duration;
use tokio::task::JoinHandle;
use wire::Session;

#[derive(Copy, Clone, PartialEq, Debug)]
enum Cpu {
    Fx,
    Q,
    L,
    IQF,
    IQR,
}
impl Cpu {
    fn name(self) -> &'static str {
        match self {
            Self::Fx => "FX",
            Self::Q => "Q",
            Self::L => "L",
            Self::IQF => "iQ-F",
            Self::IQR => "iQ-R",
        }
    }
    fn octal(self) -> bool {
        matches!(self, Self::Fx | Self::IQF)
    }
}
#[derive(Copy, Clone, PartialEq, Debug)]
enum Frame {
    One,
    Three,
    Four,
}
impl Frame {
    fn name(self) -> &'static str {
        match self {
            Self::One => "1E",
            Self::Three => "3E",
            Self::Four => "4E",
        }
    }
}

struct Config {
    host: String,
    port: u16,
    cpu: Cpu,
    frame: Frame,
    udp: bool,
    route: [u8; 5],
    timer: u16,
    max_words: usize,
    max_bits: usize,
    policy: Policy,
}
impl Config {
    fn load(dev: &DeviceConfig) -> Result<Self, ScadaError> {
        let c = &dev.config;
        let text = |key: &str, default: &str| {
            c.get(key)
                .map_or(default, |v| v.as_str().unwrap_or(""))
                .trim()
                .to_ascii_uppercase()
        };
        let num = |key: &str, def: u64, min: u64, max: u64| {
            c.get(key)
                .map_or(Some(def), |v| v.as_u64())
                .filter(|n| (min..=max).contains(n))
                .ok_or_else(|| invalid(format!("MC {key} 应为 {min}–{max} 的整数")))
        };
        let host = c["host"].as_str().unwrap_or_default().trim();
        if host.is_empty() || host.contains(char::is_whitespace) || host.contains('/') {
            return Err(invalid("请填写 MC 主机地址"));
        }
        let cpu = match text("plcType", "Q").as_str() {
            "FX" => Cpu::Fx,
            "Q" => Cpu::Q,
            "L" => Cpu::L,
            "IQ-R" | "IQR" => Cpu::IQR,
            "IQ-F" | "IQF" => Cpu::IQF,
            _ => return Err(invalid("未知的三菱 PLC 系列")),
        };
        let frame = match text("frame", if cpu == Cpu::Fx { "1E" } else { "3E" }).as_str() {
            "1E" if cpu.octal() => Frame::One,
            "3E" => Frame::Three,
            "4E" => Frame::Four,
            _ => return Err(invalid("MC 支持 3E、4E，FX 和 iQ-F 另可选 1E")),
        };
        let udp = match text("transport", "TCP").as_str() {
            "UDP" => true,
            "TCP" => false,
            _ => return Err(invalid("MC 传输方式应为 TCP 或 UDP")),
        };
        let io = (num("moduleIo", 1023, 0, 65535)? as u16).to_le_bytes();
        let route = [
            num("networkNo", 0, 0, 255)? as u8,
            num("pcNo", 255, 0, 255)? as u8,
            io[0],
            io[1],
            num("stationNo", 0, 0, 255)? as u8,
        ];
        if frame == Frame::One && route != [0, 255, 255, 3, 0] {
            return Err(invalid("1E 仅支持直连本机，请清除路由设置"));
        }
        let retry = num("reconnectInitialMs", 500, 50, 60000)?;
        let legacy = frame == Frame::One;
        Ok(Self {
            cpu,
            frame,
            udp,
            route,
            host: host.into(),
            port: num("port", 5000, 1, 65535)? as u16,
            timer: num("monitorTimer", 4, 1, 65535)? as u16,
            max_words: num(
                "maxWords",
                if legacy { 64 } else { 240 },
                1,
                if legacy { 64 } else { 960 },
            )? as usize,
            max_bits: num(
                "maxBits",
                if legacy { 128 } else { 512 },
                1,
                if legacy { 255 } else { 3584 },
            )? as usize,
            policy: Policy {
                period: num("pollMs", 1000, 10, 86400000)?,
                gap: num("maxGap", 0, 0, 128)? as usize,
                connect: Duration::from_secs(num("connectTimeoutSec", 3, 1, 120)?),
                response: Duration::from_millis(num("responseTimeoutMs", 1500, 10, 120000)?),
                retry: Duration::from_millis(retry),
                retry_max: Duration::from_millis(num("reconnectMaxMs", 30000, retry, 300000)?),
            },
        })
    }
}
pub(super) fn footprint(
    dev: &DeviceConfig,
    tag: &TagDefinition,
) -> Result<crate::conflicts::Range, ScadaError> {
    let a = Config::load(dev)?.point(tag)?.0;
    Ok(crate::conflicts::range(
        a.area.code.to_string(),
        a.start,
        if a.area.bits { 1 } else { 16 },
        a.size,
        a.bit,
    ))
}

pub(super) fn validate(dev: &DeviceConfig, tags: &[TagDefinition]) -> Result<(), ScadaError> {
    polling::Plan::<Config>::build(dev, tags).map(|_| ())
}
pub fn validate_write(
    dev: &DeviceConfig,
    t: &TagDefinition,
    v: &TagValue,
) -> Result<(), ScadaError> {
    if !t.writable {
        return Err(invalid("MC 变量只读"));
    }
    let cfg = Config::load(dev)?;
    let (addr, _) = cfg.point(t)?;
    addr.encode(t.data_type, v).map_err(invalid)?;
    Ok(())
}

pub struct McDriver(pub Reporter);
impl ProtocolDriver for McDriver {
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
    const NAME: &'static str = "MC";
    type Region = Area;
    type Address = Address;
    type Link = Session;
    fn parse(device: &DeviceConfig) -> Result<Self, ScadaError> {
        Self::load(device)
    }
    fn policy(&self) -> Policy {
        self.policy
    }
    fn point(&self, t: &TagDefinition) -> Result<(Address, Span<Area>), ScadaError> {
        let a = address::checked(self, t)?;
        Ok((
            a,
            Span {
                area: a.area,
                start: a.start,
                size: a.size,
                stride: if a.area.bits { 1 } else { 2 },
            },
        ))
    }
    fn budget(&self, _: Option<&Session>) -> usize {
        self.max_words
    }
    fn limit(&self, area: Area, budget: usize) -> usize {
        if area.bits { self.max_bits } else { budget }
    }
    fn connected(&self, stats: &mut Diagnostics, _: Option<&Session>) {
        stats.mc = Some(crate::McDiagnostics {
            cpu: self.cpu.name(),
            frame: self.frame.name(),
            transport: if self.udp { "UDP" } else { "TCP" },
            network_no: self.route[0],
            pc_no: self.route[1],
            module_io: u16::from_le_bytes([self.route[2], self.route[3]]),
            station_no: self.route[4],
            max_words: self.max_words,
            max_bits: self.max_bits,
        });
    }
    fn decode(a: Address, k: Kind, b: &[u8]) -> Result<TagValue, &'static str> {
        a.decode(k, b)
    }
    fn encode(a: Address, k: Kind, v: &TagValue) -> Result<Vec<u8>, &'static str> {
        a.encode(k, v)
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
        link.write(addr, buf).await
    }
}
