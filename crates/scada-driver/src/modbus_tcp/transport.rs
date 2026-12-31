use super::plan::number;
use crate::Transport;
use scada_core::{DeviceConfig, ScadaError};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_modbus::{
    Slave,
    client::{Context, rtu, tcp},
};
use tokio_serial::{
    ClearBuffer, DataBits, FlowControl, Parity, SerialPort, SerialPortBuilderExt, StopBits,
};

pub(super) enum Link {
    Network {
        host: String,
        port: u16,
        rtu: bool,
    },
    Serial {
        port: String,
        baud: u32,
        parity: Parity,
        stop: StopBits,
        flow: FlowControl,
    },
}

impl Link {
    pub fn parse(device: &DeviceConfig) -> Result<(Self, Duration), ScadaError> {
        let cfg = &device.config;
        let spec = crate::driver(&device.driver_type)?;
        let requested = Duration::from_millis(number(cfg, "frameGapMs", 0, 0, 60_000)?);
        let invalid = |s: &str| ScadaError::Validation(s.to_string());
        if spec.transport != Transport::Serial {
            let host = cfg["host"].as_str().unwrap_or("127.0.0.1").trim();
            if host.is_empty()
                || host.contains(char::is_whitespace)
                || host.contains('/')
                || (cfg.get("host").is_some() && !cfg["host"].is_string())
            {
                return Err(invalid("无效的 Modbus 主机"));
            }
            let rtu = spec.transport == Transport::RtuOverTcp;
            let port = number(cfg, "port", spec.default_port.into(), 1, 65535)? as u16;
            let gap = if rtu {
                requested.max(Duration::from_micros(1750))
            } else {
                requested
            };
            return Ok((
                Self::Network {
                    host: host.to_owned(),
                    port,
                    rtu,
                },
                gap,
            ));
        }
        let port = cfg["serialPort"].as_str().unwrap_or_default().trim();
        let upper = port.to_ascii_uppercase();
        let com = upper.strip_prefix("COM").is_some_and(|n| {
            !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit()) && n.parse::<u16>().is_ok()
        });
        let tty = port.strip_prefix("/dev/").is_some_and(|n| {
            !n.contains('/')
                && ["tty", "cu.", "rfcomm"]
                    .iter()
                    .any(|prefix| n.starts_with(prefix))
        });
        if !(com || cfg!(unix) && tty) {
            return Err(invalid("请输入有效串口号，如 COM3"));
        }
        let port = if com { upper } else { port.to_owned() };
        let baud = number(cfg, "baudRate", 9600, 300, 4_000_000)? as u32;
        number(cfg, "dataBits", 8, 8, 8)?;
        let parity = match cfg
            .get("parity")
            .map(|v| v.as_str().unwrap_or(""))
            .unwrap_or("none")
        {
            "none" => Parity::None,
            "odd" => Parity::Odd,
            "even" => Parity::Even,
            _ => return Err(invalid("串口校验应为 none、odd 或 even")),
        };
        let stop_bits = number(cfg, "stopBits", 1, 1, 2)?;
        let stop = if stop_bits == 1 {
            StopBits::One
        } else {
            StopBits::Two
        };
        let flow = match cfg
            .get("flowControl")
            .map(|v| v.as_str().unwrap_or(""))
            .unwrap_or("none")
        {
            "none" => FlowControl::None,
            "hardware" => FlowControl::Hardware,
            _ => return Err(invalid("串口流控应为 none 或 hardware")),
        };
        // At least 3.5 character times. Fast RTU links use the fixed 1.75 ms minimum.
        let bits = 9 + u64::from(parity != Parity::None) + stop_bits;
        let micros = if baud > 19200 {
            1750
        } else {
            (bits * 3_500_000).div_ceil(baud.into())
        };
        Ok((
            Self::Serial {
                port,
                baud,
                parity,
                stop,
                flow,
            },
            requested.max(Duration::from_micros(micros)),
        ))
    }

    pub fn is_rtu(&self) -> bool {
        !matches!(self, Self::Network { rtu: false, .. })
    }

    pub async fn connect(&self, unit: u8) -> Result<Context, String> {
        let slave = Slave(unit);
        match self {
            Self::Network {
                host,
                port,
                rtu: framed,
            } => {
                let stream = TcpStream::connect((host.as_str(), *port))
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = stream.set_nodelay(true);
                Ok(if *framed {
                    rtu::attach_slave(stream, slave)
                } else {
                    tcp::attach_slave(stream, slave)
                })
            }
            Self::Serial {
                port,
                baud,
                parity,
                stop,
                flow,
            } => {
                let builder = tokio_serial::new(port, *baud)
                    .data_bits(DataBits::Eight)
                    .parity(*parity)
                    .stop_bits(*stop)
                    .flow_control(*flow);
                let serial = tokio::task::spawn_blocking(move || {
                    let serial = builder.open_native_async()?;
                    serial.clear(ClearBuffer::Input)?;
                    Ok::<_, tokio_serial::Error>(serial)
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| format!("{port} · {e}"))?;
                Ok(rtu::attach_slave(serial, slave))
            }
        }
    }
}
