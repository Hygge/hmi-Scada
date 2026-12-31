//! Omron FINS memory area client for Ethernet.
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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Cpu {
    CJ,
    CS,
    CP,
    NJ,
    NX,
}
impl Cpu {
    fn name(self) -> &'static str {
        match self {
            Self::CJ => "CJ",
            Self::CS => "CS",
            Self::CP => "CP",
            Self::NJ => "NJ",
            Self::NX => "NX",
        }
    }
    fn sysmac(self) -> bool {
        matches!(self, Self::NJ | Self::NX)
    }
}

#[derive(Clone, Copy, Debug)]
struct Route {
    destination: [u8; 3],
    source: [u8; 3],
    gct: u8,
}

struct Config {
    host: String,
    port: u16,
    cpu: Cpu,
    udp: bool,
    local_port: u16,
    route: Route,
    max_words: usize,
    max_bits: usize,
    low_first: bool,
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
                .ok_or_else(|| invalid(format!("FINS {key} 应为 {min}–{max} 的整数")))
        };
        let host = c["host"].as_str().unwrap_or_default().trim();
        if host.is_empty() || host.contains(char::is_whitespace) || host.contains('/') {
            return Err(invalid("请填写 FINS 主机地址"));
        }
        let cpu = match text("plcType", "CJ").as_str() {
            "CJ" => Cpu::CJ,
            "CS" => Cpu::CS,
            "CP" => Cpu::CP,
            "NJ" => Cpu::NJ,
            "NX" => Cpu::NX,
            _ => return Err(invalid("FINS 支持 CJ、CS、CP、NJ 和 NX 系列")),
        };
        let udp = match text("transport", "TCP").as_str() {
            "UDP" => true,
            "TCP" => false,
            _ => return Err(invalid("FINS 传输方式应为 TCP 或 UDP")),
        };
        let low_first = match text("wordOrder", "lowFirst").as_str() {
            "LOWFIRST" => true,
            "HIGHFIRST" => false,
            _ => return Err(invalid("FINS 字序应为 lowFirst 或 highFirst")),
        };
        let destination = [
            num("dna", 0, 0, 127)? as u8,
            num("da1", 0, 0, 254)? as u8,
            num("da2", 0, 0, 254)? as u8,
        ];
        let source = [
            num("sna", 0, 0, 127)? as u8,
            num("sa1", 0, 0, 254)? as u8,
            num("sa2", 0, 0, 254)? as u8,
        ];
        if destination[0] != 0 && destination[1] == 0 {
            return Err(invalid("跨网络路由请指定目标节点 DA1"));
        }
        if destination[0] == source[0] && destination[1] != 0 && destination[1] == source[1] {
            return Err(invalid("同一网络的源和目标节点不能相同"));
        }
        let route = Route {
            destination,
            source,
            gct: num("gct", 2, 0, 7)? as u8,
        };
        let retry = num("reconnectInitialMs", 500, 50, 60000)?;
        Ok(Self {
            cpu,
            udp,
            host: host.to_owned(),
            port: num("port", 9600, 1, 65535)? as u16,
            route,
            low_first,
            local_port: num("localPort", 0, 0, 65535)? as u16,
            max_words: num("maxWords", 240, 1, 999)? as usize,
            max_bits: num("maxBits", 512, 1, 1998)? as usize,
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
        a.word_code.to_string(),
        a.start,
        if a.area.bits { 1 } else { 16 },
        a.size,
        None,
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
        return Err(invalid("FINS 变量只读"));
    }
    let cfg = Config::load(dev)?;
    let (addr, _) = cfg.point(t)?;
    addr.encode(t.data_type, v).map_err(invalid)?;
    Ok(())
}

pub struct FinsDriver(pub Reporter);
impl ProtocolDriver for FinsDriver {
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
    const NAME: &'static str = "FINS";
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
    fn connected(&self, stats: &mut Diagnostics, link: Option<&Session>) {
        let route = link.map_or(self.route, |s| s.route);
        let [dna, da1, da2] = route.destination;
        let [sna, sa1, sa2] = route.source;
        stats.fins = Some(crate::FinsDiagnostics {
            cpu: self.cpu.name(),
            transport: if self.udp { "UDP" } else { "TCP" },
            dna,
            da1,
            da2,
            sna,
            sa1,
            sa2,
            gct: route.gct,
            local_port: link.map(|s| s.local_port),
            peer_node: link.and_then(|s| s.peer_node),
            max_words: self.max_words,
            max_bits: self.max_bits,
            word_order: if self.low_first {
                "lowFirst"
            } else {
                "highFirst"
            },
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
