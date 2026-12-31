use std::time::Duration;

use async_trait::async_trait;
use scada_core::{DeviceConfig, ScadaError, TagDefinition, TagQuality, TagValue};
use scada_rtdb::{RealTimeDb, WriteCommand};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::info;

use crate::ProtocolDriver;

/// 工业泵站物理过程仿真驱动
/// 无需外接 PLC 硬件，即可驱动组态画面中的水泵、阀门、液位、流量、压力和电流联动变化，并响应前端反控写值。
pub struct SimulatorDriver(pub crate::Reporter);

struct StationState {
    pump1_run: bool,
    pump1_freq: f64,
    pump1_fault: bool,
    pump2_run: bool,
    valve1_open: bool,
    valve2_open: bool,
    tank_level: f64,
    tank_temp: f64,
    step: u64,
}

impl Default for StationState {
    fn default() -> Self {
        Self {
            pump1_run: true,
            pump1_freq: 42.5,
            pump1_fault: false,
            pump2_run: false,
            valve1_open: true,
            valve2_open: true,
            tank_level: 62.0,
            tank_temp: 21.4,
            step: 0,
        }
    }
}

#[async_trait]
impl ProtocolDriver for SimulatorDriver {
    fn spawn(
        &self,
        device: DeviceConfig,
        tags: Vec<TagDefinition>,
        rtdb: RealTimeDb,
    ) -> Result<JoinHandle<()>, ScadaError> {
        let tick_ms = device
            .config
            .get("tickMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(500)
            .max(100);

        let (write_tx, mut write_rx) = mpsc::channel::<WriteCommand>(64);
        rtdb.register_device_writer(device.id.clone(), write_tx);

        let updates = self.0.clone();
        let mut stats = crate::Diagnostics {
            tag_count: tags.len(),
            status: if tags.is_empty() {
                "idle"
            } else {
                "connecting"
            },
            ..Default::default()
        };
        updates.send_replace(stats.clone());
        let dev_id = device.id.clone();
        let handle = tokio::spawn(async move {
            info!(device_id = %dev_id, tick_ms, "starting industrial simulator driver");
            let mut state = StationState::default();
            let mut ticker = tokio::time::interval(Duration::from_millis(tick_ms));

            loop {
                tokio::select! {
                    _ = ticker.tick() => {
                        state.step = state.step.wrapping_add(1);
                        let t = state.step as f64 * (tick_ms as f64 / 1000.0);
                        let wave = (t * 0.35).sin();
                        let micro_noise = (t * 1.9).cos() * 0.08 + (t * 3.1).sin() * 0.05;

                        // 1# 主泵若发生故障自动停泵
                        if state.pump1_fault {
                            state.pump1_run = false;
                        }

                        // 计算供水流量与母管压力
                        let p1_contrib = if state.pump1_run && state.valve2_open {
                            (state.pump1_freq / 50.0) * 145.0
                        } else {
                            0.0
                        };
                        let p2_contrib = if state.pump2_run && state.valve2_open {
                            95.0
                        } else {
                            0.0
                        };

                        let flow = (p1_contrib + p2_contrib + if p1_contrib + p2_contrib > 0.0 { wave * 3.8 + micro_noise * 2.5 } else { 0.0 }).max(0.0);
                        let pressure = if state.valve2_open && (state.pump1_run || state.pump2_run) {
                            (0.28 + (flow / 240.0) * 0.72 + wave * 0.025 + micro_noise * 0.015).clamp(0.0, 1.55)
                        } else if state.pump1_run || state.pump2_run {
                            // 闷泵憋压模拟
                            (1.18 + micro_noise * 0.03).clamp(0.0, 1.55)
                        } else {
                            (0.04 + micro_noise.abs() * 0.01).max(0.0)
                        };

                        let p1_current = if state.pump1_run {
                            (8.5 + (state.pump1_freq / 50.0) * 32.0 + wave * 1.1 + micro_noise * 0.8).max(0.0)
                        } else {
                            0.0
                        };

                        let p2_current = if state.pump2_run {
                            (24.5 + wave * 0.9 + micro_noise * 0.6).max(0.0)
                        } else {
                            0.0
                        };

                        // 液位动态平衡：进水阀开启进水，泵运行抽水
                        let inflow = if state.valve1_open { 0.32 } else { 0.0 };
                        let outflow = (flow / 240.0) * 0.36;
                        state.tank_level = (state.tank_level + inflow - outflow + micro_noise * 0.05).clamp(8.0, 96.0);
                        // 防止演示过程液位长期停在极值，做温和自动补水循环
                        if state.tank_level < 22.0 && !state.valve1_open {
                            state.valve1_open = true;
                        }

                        state.tank_temp = 21.2 + (t * 0.08).sin() * 1.4 + micro_noise * 0.15;

                        // 上报内存实时库
                        let samples = [
                        ("PUMP01.RUN", TagValue::Bool(state.pump1_run), TagQuality::Good),
                        ("PUMP01.FREQ", TagValue::Float(round2(state.pump1_freq)), TagQuality::Good),
                        ("PUMP01.CURRENT", TagValue::Float(round2(p1_current)), TagQuality::Good),
                        ("PUMP01.FAULT", TagValue::Bool(state.pump1_fault), TagQuality::Good),
                        ("PUMP02.RUN", TagValue::Bool(state.pump2_run), TagQuality::Good),
                        ("PUMP02.CURRENT", TagValue::Float(round2(p2_current)), TagQuality::Good),
                        ("VALVE01.OPEN", TagValue::Bool(state.valve1_open), TagQuality::Good),
                        ("VALVE02.OPEN", TagValue::Bool(state.valve2_open), TagQuality::Good),
                        ("TANK01.LEVEL", TagValue::Float(round2(state.tank_level)), TagQuality::Good),
                        ("TANK01.TEMP", TagValue::Float(round2(state.tank_temp)), TagQuality::Good),
                        ("PIPE.PRESSURE", TagValue::Float(round3(pressure)), TagQuality::Good),
                        ("PIPE.FLOW", TagValue::Float(round2(flow)), TagQuality::Good),
                        ].into_iter().filter(|(id,_,_)|tags.iter().any(|tag|tag.id==*id) && rtdb.should_poll(id)).collect::<Vec<_>>();
                        stats.good_tags=samples.len();
                        if !tags.is_empty() {
                            stats.read_requests+=1;
                            stats.status=if samples.len()==tags.len() || tags.iter().all(|t|rtdb.selective(&t.id)||samples.iter().any(|(id,_,_)|*id==t.id)) {"online"} else {"degraded"};
                            if !samples.is_empty(){ stats.success(); }
                            updates.send_replace(stats.clone());
                        }
                        rtdb.update_batch(samples).await;
                    }
                    Some(cmd) = write_rx.recv() => {
                        if cmd.reply.is_closed() { continue; }
                        stats.write_requests+=1;
                        let result = apply_write(&mut state, &cmd.tag_id, &cmd.value);
                        if result.is_ok() {
                            rtdb.update_tag(&cmd.tag_id, cmd.value.clone(), TagQuality::Good).await;
                        }
                        let _ = cmd.reply.send(result);
                    }
                }
            }
        });

        Ok(handle)
    }
}

fn apply_write(state: &mut StationState, tag_id: &str, value: &TagValue) -> Result<(), ScadaError> {
    match tag_id {
        "PUMP01.RUN" => {
            let v = value
                .as_bool()
                .ok_or_else(|| ScadaError::Validation("expected boolean for PUMP01.RUN".into()))?;
            if v && state.pump1_fault {
                return Err(ScadaError::Validation(
                    "1# 主泵处于故障状态，请先复位故障再启动".into(),
                ));
            }
            state.pump1_run = v;
            Ok(())
        }
        "PUMP01.FREQ" => {
            let v = value
                .as_f64()
                .ok_or_else(|| ScadaError::Validation("expected number for PUMP01.FREQ".into()))?;
            state.pump1_freq = v.clamp(0.0, 50.0);
            Ok(())
        }
        "PUMP01.FAULT" => {
            let v = value.as_bool().ok_or_else(|| {
                ScadaError::Validation("expected boolean for PUMP01.FAULT".into())
            })?;
            state.pump1_fault = v;
            if v {
                state.pump1_run = false;
            }
            Ok(())
        }
        "PUMP02.RUN" => {
            let v = value
                .as_bool()
                .ok_or_else(|| ScadaError::Validation("expected boolean for PUMP02.RUN".into()))?;
            state.pump2_run = v;
            Ok(())
        }
        "VALVE01.OPEN" => {
            let v = value.as_bool().ok_or_else(|| {
                ScadaError::Validation("expected boolean for VALVE01.OPEN".into())
            })?;
            state.valve1_open = v;
            Ok(())
        }
        "VALVE02.OPEN" => {
            let v = value.as_bool().ok_or_else(|| {
                ScadaError::Validation("expected boolean for VALVE02.OPEN".into())
            })?;
            state.valve2_open = v;
            Ok(())
        }
        other => Err(ScadaError::NotFound(format!(
            "simulator has no writable register for '{other}'"
        ))),
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}
