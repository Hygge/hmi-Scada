mod conflicts;
mod text_codec;
pub use conflicts::{AddressConflict, address_conflicts};
pub mod fins;
pub mod mc;
pub mod modbus_tcp;
pub mod mqtt;
mod numbers;
pub mod opcua;
mod polling;
pub mod s7;
pub mod simulator;
use std::time::Duration;
use tokio::time::Instant;

use async_trait::async_trait;
use scada_core::{DeviceConfig, ScadaError, TagDefinition};
use scada_rtdb::RealTimeDb;
use tokio::task::JoinHandle;

// Advance relative to the scheduled instant. Skip missed slots instead of replaying
// a burst when the PLC is slower than its configured scan rate.
fn next_due(due: Instant, now: Instant, period_ms: u64) -> (Instant, u64) {
    let missed = now.saturating_duration_since(due).as_millis() as u64 / period_ms;
    (
        due + Duration::from_millis((missed + 1) * period_ms),
        missed,
    )
}

#[async_trait]
pub trait ProtocolDriver: Send + Sync {
    fn spawn(
        &self,
        device: DeviceConfig,
        tags: Vec<TagDefinition>,
        rtdb: RealTimeDb,
    ) -> Result<JoinHandle<()>, ScadaError>;
}

pub trait MemberLayout {
    fn reserve(&mut self, raw: &str, kind: scada_core::TagDataType) -> Result<(), ScadaError>;
    fn member(&mut self, kind: scada_core::TagDataType, offset: &str)
    -> Result<String, ScadaError>;
}

// The registry is shared by configuration validation, discovery and runtime startup.
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    TcpUdp,
    Tcp,
    Serial,
    RtuOverTcp,
    Broker,
    Local,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub family: &'static str,
    pub transport: Transport,
    pub default_port: u16,
    #[serde(skip)]
    pub validate_write:
        Option<fn(&DeviceConfig, &TagDefinition, &scada_core::TagValue) -> Result<(), ScadaError>>,
    #[serde(skip)]
    validate: fn(&DeviceConfig, &[TagDefinition]) -> Result<(), ScadaError>,
    #[serde(skip)]
    create: fn(Reporter) -> Box<dyn ProtocolDriver>,
}

const fn modbus(
    id: &'static str,
    label: &'static str,
    transport: Transport,
    default_port: u16,
) -> DriverSpec {
    DriverSpec {
        id,
        label,
        family: "modbus",
        transport,
        default_port,
        validate_write: Some(modbus_tcp::validate_write),
        validate: modbus_tcp::validate,
        create: |r| Box::new(modbus_tcp::ModbusDriver(r)),
    }
}
pub static DRIVERS: &[DriverSpec] = &[
    DriverSpec {
        id: "opc_ua",
        label: "OPC UA",
        family: "opcua",
        transport: Transport::Tcp,
        default_port: 4840,
        validate_write: Some(opcua::validate_write),
        validate: opcua::validate,
        create: |r| Box::new(opcua::OpcDriver(r)),
    },
    DriverSpec {
        id: "omron_fins",
        label: "Omron FINS",
        family: "fins",
        transport: Transport::TcpUdp,
        default_port: 9600,
        validate_write: Some(fins::validate_write),
        validate: fins::validate,
        create: |r| Box::new(fins::FinsDriver(r)),
    },
    DriverSpec {
        id: "mitsubishi_mc",
        label: "Mitsubishi MC",
        family: "mc",
        transport: Transport::TcpUdp,
        default_port: 5000,
        validate_write: Some(mc::validate_write),
        validate: mc::validate,
        create: |r| Box::new(mc::McDriver(r)),
    },
    DriverSpec {
        id: "siemens_s7",
        label: "Siemens S7",
        family: "s7",
        transport: Transport::Tcp,
        default_port: 102,
        validate_write: Some(s7::validate_write),
        validate: s7::validate,
        create: |r| Box::new(s7::S7Driver(r)),
    },
    modbus("modbus_tcp", "Modbus TCP", Transport::Tcp, 502),
    modbus("modbus_rtu", "Modbus RTU", Transport::Serial, 0),
    modbus(
        "modbus_rtu_tcp",
        "Modbus RTU over TCP",
        Transport::RtuOverTcp,
        502,
    ),
    DriverSpec {
        id: "mqtt",
        label: "MQTT",
        family: "mqtt",
        transport: Transport::Broker,
        default_port: 1883,
        validate_write: None,
        validate: mqtt::validate,
        create: |r| Box::new(mqtt::MqttDriver(r)),
    },
    DriverSpec {
        id: "simulator",
        label: "内置物理仿真 PLC",
        family: "simulator",
        transport: Transport::Local,
        default_port: 0,
        validate_write: None,
        validate: |_, _| Ok(()),
        create: |r| Box::new(simulator::SimulatorDriver(r)),
    },
];

pub fn driver(id: &str) -> Result<&'static DriverSpec, ScadaError> {
    DRIVERS
        .iter()
        .find(|spec| spec.id == id)
        .ok_or_else(|| ScadaError::Validation(format!("unsupported driver {id}")))
}
pub fn is_modbus(id: &str) -> bool {
    driver(id).is_ok_and(|spec| spec.family == "modbus")
}

pub fn validate(device: &DeviceConfig, tags: &[TagDefinition]) -> Result<(), ScadaError> {
    if !device.enabled && device.driver_type != "opc_ua" {
        return Ok(());
    }
    let spec = driver(&device.driver_type)?;
    if spec.default_port != 0
        && let Some(port) = device.config.get("port")
        && !matches!(port.as_u64(), Some(1..=65535))
    {
        return Err(ScadaError::Validation(format!(
            "{}: invalid port",
            device.id
        )));
    }
    (spec.validate)(device, tags)
}

pub fn serial_ports() -> Result<Vec<String>, ScadaError> {
    let mut ports = tokio_serial::available_ports()
        .map_err(|e| ScadaError::Driver(e.to_string()))?
        .into_iter()
        .map(|p| p.port_name)
        .collect::<Vec<_>>();
    ports.sort();
    ports.dedup();
    Ok(ports)
}

pub fn validate_channels<'a>(
    devices: impl Iterator<Item = &'a DeviceConfig>,
) -> Result<(), ScadaError> {
    let mut owners = std::collections::HashMap::new();
    let mut udp_ports = std::collections::HashMap::new();
    for device in devices.filter(|d| d.enabled) {
        if device.driver_type == "omron_fins"
            && device.config["transport"]
                .as_str()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("udp"))
            && let Some(port) = device.config["localPort"].as_u64().filter(|&n| n > 0)
            && let Some(owner) = udp_ports.insert(port, &device.id)
        {
            return Err(ScadaError::Validation(format!(
                "{owner} 和 {} 重复绑定 FINS/UDP 本地端口 {port}，请分配不同端口或填 0 自动分配",
                device.id
            )));
        }
        if device.driver_type != "modbus_rtu" {
            continue;
        }
        let port = device.config["serialPort"].as_str().unwrap_or("").trim();
        let key = if cfg!(windows) {
            port.to_ascii_uppercase()
        } else {
            port.to_string()
        };
        if let Some(owner) = owners.insert(key, &device.id) {
            return Err(ScadaError::Validation(format!(
                "{owner} 和 {} 重复使用串口 {port}，请在同一通道用 站号@地址 配置多从站",
                device.id
            )));
        }
    }
    Ok(())
}

use chrono::{DateTime, Utc};
use serde::Serialize;
#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StationDiagnostics {
    pub unit_id: u8,
    pub tag_count: usize,
    pub good_tags: usize,
    pub bad_tags: usize,
    pub requests: u64,
    pub failures: u64,
    pub last_success: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinsDiagnostics {
    pub cpu: &'static str,
    pub transport: &'static str,
    pub dna: u8,
    pub da1: u8,
    pub da2: u8,
    pub sna: u8,
    pub sa1: u8,
    pub sa2: u8,
    pub gct: u8,
    pub peer_node: Option<u8>,
    pub local_port: Option<u16>,
    pub max_words: usize,
    pub max_bits: usize,
    pub word_order: &'static str,
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McDiagnostics {
    pub cpu: &'static str,
    pub frame: &'static str,
    pub transport: &'static str,
    pub network_no: u8,
    pub pc_no: u8,
    pub module_io: u16,
    pub station_no: u8,
    pub max_words: usize,
    pub max_bits: usize,
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S7Diagnostics {
    pub cpu: &'static str,
    pub local_tsap: String,
    pub remote_tsap: String,
    pub requested_pdu: usize,
    pub negotiated_pdu: Option<usize>,
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opcua: Option<opcua::SessionInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fins: Option<FinsDiagnostics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mc: Option<McDiagnostics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub s7: Option<S7Diagnostics>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub stations: std::collections::BTreeMap<u8, StationDiagnostics>,
    pub status: &'static str,
    pub status_since: Option<DateTime<Utc>>,
    pub tag_count: usize,
    pub block_count: usize,
    pub good_tags: usize,
    pub bad_tags: usize,
    pub read_requests: u64,
    pub write_requests: u64,
    pub successful_requests: u64,
    pub exceptions: u64,
    pub decode_errors: u64,
    pub timeouts: u64,
    pub transport_errors: u64,
    pub reconnects: u64,
    pub skipped_polls: u64,
    pub retry_in_ms: Option<u64>,
    pub last_rtt_ms: Option<u64>,
    pub last_success: Option<DateTime<Utc>>,
    pub last_error_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
}

impl Diagnostics {
    fn error(&mut self, message: String) {
        self.last_error = Some(message);
        self.last_error_at = Some(Utc::now());
    }
    fn success(&mut self) {
        self.successful_requests += 1;
        self.last_success = Some(Utc::now());
    }
}

/// Snapshots serve live diagnostics. The separate edge stream preserves short
/// outages when several samples arrive before the monitor can read a snapshot.
#[derive(Clone)]
pub struct Reporter {
    opcua_root: std::path::PathBuf,
    latest: tokio::sync::watch::Sender<Diagnostics>,
    changes: tokio::sync::broadcast::Sender<Diagnostics>,
}
impl Reporter {
    fn send_replace(&self, mut stats: Diagnostics) {
        let (previous, since) = {
            let old = self.latest.borrow();
            (old.status, old.status_since)
        };
        // A retry is still the same outage until there is a protocol response.
        if previous == "offline" && stats.status == "connecting" {
            stats.status = "offline";
        }
        let changed = previous != stats.status;
        stats.status_since = if changed {
            Some(chrono::Utc::now())
        } else {
            since
        };
        if changed {
            let _ = self.changes.send(stats.clone());
        }
        self.latest.send_replace(stats);
    }
}

pub struct DriverTask {
    pub task: JoinHandle<()>,
    pub diagnostics: Option<tokio::sync::watch::Receiver<Diagnostics>>,
    pub transitions: Option<tokio::sync::broadcast::Receiver<Diagnostics>>,
}

pub fn start(
    device: DeviceConfig,
    tags: Vec<TagDefinition>,
    db: RealTimeDb,
) -> Result<DriverTask, ScadaError> {
    start_in(device, tags, db, std::path::PathBuf::from("opcua"))
}
pub fn start_in(
    device: DeviceConfig,
    tags: Vec<TagDefinition>,
    db: RealTimeDb,
    opcua_root: std::path::PathBuf,
) -> Result<DriverTask, ScadaError> {
    let (latest, rx) = tokio::sync::watch::channel(Diagnostics::default());
    let (changes, edges) = tokio::sync::broadcast::channel(64);
    let reporter = Reporter {
        latest,
        changes,
        opcua_root,
    };
    let spec = driver(&device.driver_type)?;
    let task = (spec.create)(reporter).spawn(device, tags, db)?;
    Ok(DriverTask {
        task,
        diagnostics: Some(rx),
        transitions: Some(edges),
    })
}
