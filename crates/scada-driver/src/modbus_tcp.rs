mod codec;
mod plan;
#[cfg(test)]
mod tests;
mod transport;

use crate::ProtocolDriver;
use async_trait::async_trait;
use plan::{Area, Block, Plan};
use scada_core::{DeviceConfig, ScadaError, TagDefinition, TagQuality, TagValue};
use scada_rtdb::{RealTimeDb, WriteCommand};
use std::{cmp::Reverse, collections::BinaryHeap, time::Duration};
use tokio::{
    sync::mpsc,
    task::JoinHandle,
    time::{Instant, sleep_until, timeout},
};
use tokio_modbus::{
    ExceptionCode, Request, Response, Slave,
    client::{Client, Context},
    prelude::SlaveContext,
};
use tracing::warn;

pub use crate::Diagnostics;
pub use plan::split_station;
pub struct ModbusDriver(pub crate::Reporter);

pub(super) fn footprint(
    dev: &DeviceConfig,
    tag: &TagDefinition,
) -> Result<crate::conflicts::Range, ScadaError> {
    let a = Plan::build(dev, std::slice::from_ref(tag))?
        .points
        .remove(0);
    Ok(crate::conflicts::range(
        format!("{}:{:?}", a.unit, a.area),
        a.start.into(),
        if a.area.bits() { 1 } else { 16 },
        a.width.into(),
        a.bit,
    ))
}

pub(super) fn validate(device: &DeviceConfig, tags: &[TagDefinition]) -> Result<(), ScadaError> {
    Plan::build(device, tags).map(|_| ())
}

/// Validate encoding before a batch starts, without opening a device connection.
pub fn validate_write(
    device: &DeviceConfig,
    tag: &TagDefinition,
    value: &TagValue,
) -> Result<(), ScadaError> {
    let plan = Plan::build(device, std::slice::from_ref(tag))?;
    plan.points[0]
        .write_request(value)
        .map(|_| ())
        .map_err(|msg| ScadaError::Validation(format!("[{}] {msg}", tag.id)))
}

#[async_trait]
impl ProtocolDriver for ModbusDriver {
    fn spawn(
        &self,
        device: DeviceConfig,
        tags: Vec<TagDefinition>,
        db: RealTimeDb,
    ) -> Result<JoinHandle<()>, ScadaError> {
        let plan = Plan::build(&device, &tags)?;
        let mut stats = Diagnostics {
            tag_count: plan.points.len(),
            block_count: plan.blocks.len(),
            status: if tags.is_empty() {
                "idle"
            } else {
                "connecting"
            },
            ..Default::default()
        };
        for point in &plan.points {
            let station = stats.stations.entry(point.unit).or_default();
            station.unit_id = point.unit;
            station.tag_count += 1;
        }
        self.0.send_replace(stats.clone());
        let engine = Engine {
            id: device.id,
            db,
            updates: self.0.clone(),
            stats,
            pending: Vec::new(),
            active_unit: plan.unit,
            next_frame: Instant::now() + plan.gap,
            retry: Default::default(),
            due: vec![Instant::now(); plan.points.len()],
            quality: vec![None; plan.points.len()],
            plan,
        };
        Ok(tokio::spawn(engine.run()))
    }
}

struct Engine {
    id: String,
    db: RealTimeDb,
    plan: Plan,
    stats: Diagnostics,
    updates: crate::Reporter,
    quality: Vec<Option<TagQuality>>,
    pending: Vec<(usize, TagValue, TagQuality)>,
    due: Vec<Instant>,
    active_unit: u8,
    next_frame: Instant,
    retry: std::collections::HashMap<u8, (Instant, Duration)>,
}

use crate::next_due;

fn unpack(area: Area, count: u16, res: Response) -> Result<Vec<u16>, String> {
    let n = count as usize;
    match (area, res) {
        (Area::Coil, Response::ReadCoils(values))
        | (Area::Discrete, Response::ReadDiscreteInputs(values))
            if values.len() == n.next_multiple_of(8) =>
        {
            Ok(values.into_iter().take(n).map(u16::from).collect())
        }
        (Area::Holding, Response::ReadHoldingRegisters(words))
        | (Area::Input, Response::ReadInputRegisters(words))
            if words.len() == n =>
        {
            Ok(words)
        }
        _ => Err(format!("{area:?} 响应功能码或长度与请求不符，期望 {n} 项")),
    }
}

impl Engine {
    fn publish(&self) {
        self.updates.send_replace(self.stats.clone());
    }

    fn sample(&mut self, index: usize, value: TagValue, q: TagQuality) {
        if self.quality[index] != Some(q) {
            let station = self
                .stats
                .stations
                .get_mut(&self.plan.points[index].unit)
                .unwrap();
            match self.quality[index] {
                Some(TagQuality::Good) => station.good_tags -= 1,
                Some(TagQuality::Bad) => station.bad_tags -= 1,
                _ => {}
            }
            match q {
                TagQuality::Good => station.good_tags += 1,
                TagQuality::Bad => station.bad_tags += 1,
                _ => {}
            }
            match self.quality[index] {
                Some(TagQuality::Good) => self.stats.good_tags -= 1,
                Some(TagQuality::Bad) => self.stats.bad_tags -= 1,
                _ => {}
            }
            match q {
                TagQuality::Good => self.stats.good_tags += 1,
                TagQuality::Bad => self.stats.bad_tags += 1,
                _ => {}
            }
            self.quality[index] = Some(q);
        }
        self.pending.push((index, value, q));
    }

    async fn flush(&mut self) {
        self.flush_reason("communication").await
    }
    async fn flush_reason(&mut self, reason: &str) {
        let samples = std::mem::take(&mut self.pending);
        self.db
            .update_driver_batch(
                samples
                    .into_iter()
                    .map(|(i, v, q)| (self.plan.points[i].id.as_str(), v, q)),
                reason,
            )
            .await;
    }

    async fn run(mut self) {
        if self.plan.points.is_empty() {
            std::future::pending::<()>().await;
            return;
        }
        let mut backoff = self.plan.retry_min;
        loop {
            if self.retry.is_empty() {
                self.stats.status = "connecting";
            }
            self.stats.retry_in_ms = None;
            self.stats.block_count = self.plan.blocks.len();
            self.publish();
            let before = self.stats.successful_requests;
            let mut failed_unit = None;
            let error = match timeout(
                self.plan.connect_timeout,
                self.plan.link.connect(self.plan.unit),
            )
            .await
            {
                Ok(Ok(mut ctx)) => {
                    // New writer per session, so queued commands never cross reconnects.
                    let (tx, rx) = mpsc::channel(64);
                    self.db.register_device_writer(self.id.clone(), tx);
                    let err = self.session(&mut ctx, rx).await;
                    self.db.unregister_device_writer(&self.id);
                    failed_unit = Some(self.active_unit);
                    format!("从站 {} · {err}", self.active_unit)
                }
                Ok(Err(e)) => format!("连接失败: {e}"),
                Err(_) => {
                    self.stats.timeouts += 1;
                    "连接超时".into()
                }
            };
            if let Some(unit) = failed_unit {
                self.station_error(unit, &error);
                if self.stats.stations.len() > 1 {
                    // Drop the stream on ambiguous responses, but preserve healthy station
                    // samples and deadlines. A slow slave cannot monopolize the bus.
                    let delay = self.retry.get(&unit).map_or(self.plan.retry_min, |(_, d)| {
                        (*d * 2).min(self.plan.retry_max)
                    });
                    self.retry.insert(unit, (Instant::now() + delay, delay));
                    self.stats.transport_errors += 1;
                    self.stats.error(error);
                    for i in 0..self.plan.points.len() {
                        if self.plan.points[i].unit == unit {
                            self.due[i] = Instant::now();
                            if self.quality[i] != Some(TagQuality::Bad) {
                                self.sample(i, TagValue::Null, TagQuality::Bad);
                            }
                        }
                    }
                    self.stats.status = if self.retry.len() == self.stats.stations.len() {
                        "offline"
                    } else {
                        "degraded"
                    };
                    self.flush().await;
                    self.publish();
                    self.stats.reconnects += 1;
                    continue;
                }
            } else {
                self.retry.clear();
                for station in self.stats.stations.values_mut() {
                    station.failures += 1;
                    station.last_error = Some(error.clone());
                }
            }
            self.due.fill(Instant::now());
            if self.stats.successful_requests > before {
                backoff = self.plan.retry_min;
            }
            self.stats.transport_errors += 1;
            self.stats.status = "offline";
            self.stats.retry_in_ms = Some(backoff.as_millis() as u64);
            warn!(device=%self.id,%error,?backoff,"Modbus link down");
            self.stats.error(error);
            for i in 0..self.plan.points.len() {
                if self.quality[i] != Some(TagQuality::Bad) {
                    self.sample(i, TagValue::Null, TagQuality::Bad);
                }
            }
            self.publish();
            self.flush().await;
            tokio::time::sleep(backoff).await;
            self.stats.reconnects += 1;
            backoff = (backoff * 2).min(self.plan.retry_max);
        }
    }

    fn station_error(&mut self, unit: u8, error: &str) {
        let station = self.stats.stations.get_mut(&unit).unwrap();
        station.failures += 1;
        station.last_error = Some(error.to_owned());
    }
    fn station_success(&mut self) {
        self.stats.success();
        self.stats
            .stations
            .get_mut(&self.active_unit)
            .unwrap()
            .last_success = self.stats.last_success;
    }

    async fn exchange(
        &mut self,
        ctx: &mut Context,
        unit: u8,
        req: Request<'_>,
    ) -> Result<Result<Response, ExceptionCode>, String> {
        self.active_unit = unit;
        ctx.set_slave(Slave(unit));
        self.stats.stations.get_mut(&unit).unwrap().requests += 1;
        let start = Instant::now();
        let reply = timeout(self.plan.response_timeout, ctx.call(req)).await;
        self.next_frame = Instant::now() + self.plan.gap;
        if matches!(&reply, Ok(Ok(_))) {
            self.retry.remove(&unit);
        }
        self.stats.last_rtt_ms = Some(start.elapsed().as_millis() as u64);
        match reply {
            Ok(Ok(res)) => Ok(res),
            // tokio-modbus may report EOF as last_os_error (code 0 on Windows).
            Ok(Err(tokio_modbus::Error::Transport(e)))
                if e.raw_os_error() == Some(0) || e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                Err("连接已断开，未收到完整的 Modbus 响应".into())
            }
            Ok(Err(err)) => Err(format!("通信失败: {err}")),
            Err(_) => {
                self.stats.timeouts += 1;
                Err("响应超时".into())
            }
        }
    }

    async fn poll(&mut self, ctx: &mut Context, block: &Block) -> Result<bool, String> {
        self.stats.read_requests += 1;
        let response = self
            .exchange(ctx, block.unit, block.request())
            .await
            .map_err(|e| format!("{:?}:{} × {} · {e}", block.area, block.start, block.count))?;
        let reason = if response.is_ok() {
            "decode_error"
        } else {
            "device_error"
        };
        match response {
            Ok(res) => {
                let values = unpack(block.area, block.count, res)?;
                self.station_success();
                for &i in &block.points {
                    let point = &self.plan.points[i];
                    let offset = (point.start - block.start) as usize;
                    match point.decode(&values[offset..offset + point.width as usize]) {
                        Ok(val) => self.sample(i, val, TagQuality::Good),
                        Err(e) => {
                            self.stats.decode_errors += 1;
                            let msg = format!("从站 {} · {}: {e}", point.unit, point.id);
                            self.station_error(block.unit, &msg);
                            self.stats.error(msg);
                            self.sample(i, TagValue::Null, TagQuality::Bad);
                        }
                    }
                }
            }
            Err(code) => {
                self.stats.exceptions += 1;
                let msg = format!(
                    "从站 {} · {:?}:{} × {} · {code:?}",
                    block.unit, block.area, block.start, block.count
                );
                self.station_error(block.unit, &msg);
                self.stats.error(msg);
                if self.plan.isolate_exceptions
                    && block.points.len() > 1
                    && matches!(
                        code,
                        ExceptionCode::IllegalDataAddress | ExceptionCode::IllegalDataValue
                    )
                {
                    return Ok(true);
                }
                for &i in &block.points {
                    self.sample(i, TagValue::Null, TagQuality::Bad);
                }
            }
        }
        self.flush_reason(reason).await;
        Ok(false)
    }

    async fn write(&mut self, ctx: &mut Context, cmd: WriteCommand) -> Result<(), String> {
        if cmd.reply.is_closed() {
            return Ok(());
        }
        let Some(&i) = self.plan.index.get(&cmd.tag_id) else {
            let _ = cmd.reply.send(Err(ScadaError::NotFound(cmd.tag_id)));
            return Ok(());
        };
        let req = match self.plan.points[i].write_request(&cmd.value) {
            Ok(req) => req,
            Err(e) => {
                let _ = cmd.reply.send(Err(ScadaError::Validation(e.into())));
                return Ok(());
            }
        };
        let unit = self.plan.points[i].unit;
        if self.retry.contains_key(&unit) {
            let _ = cmd
                .reply
                .send(Err(ScadaError::Driver(format!("从站 {unit} 尚未恢复通信"))));
            return Ok(());
        }
        self.stats.write_requests += 1;
        let fault = match self.exchange(ctx, unit, req.clone()).await {
            Ok(Ok(res)) if codec::write_confirmed(&req, &res) => {
                self.station_success();
                let _ = cmd.reply.send(Ok(()));
                return Ok(());
            }
            Ok(Err(code)) => {
                self.stats.exceptions += 1;
                let msg = format!("从站 {unit} · {} 写入异常 {code:?}", cmd.tag_id);
                self.station_error(unit, &msg);
                self.stats.error(msg.clone());
                let _ = cmd.reply.send(Err(ScadaError::Driver(msg)));
                return Ok(());
            }
            Ok(Ok(_)) => "写入确认与请求不匹配".to_string(),
            Err(e) => e,
        };
        let msg = format!("{}: {fault}，写入结果未知", cmd.tag_id);
        let _ = cmd.reply.send(Err(ScadaError::Driver(msg.clone())));
        Err(msg)
    }

    async fn session(&mut self, ctx: &mut Context, mut rx: mpsc::Receiver<WriteCommand>) -> String {
        let mut blocks = self.plan.blocks.clone();
        // A gated point must not piggyback on an unconditional adjacent read.
        if self.plan.points.iter().any(|p| self.db.selective(&p.id)) {
            blocks = blocks
                .into_iter()
                .flat_map(|block| {
                    if block
                        .points
                        .iter()
                        .any(|&i| self.db.selective(&self.plan.points[i].id))
                    {
                        block
                            .points
                            .into_iter()
                            .map(|i| Block::single(i, &self.plan.points[i]))
                            .collect::<Vec<_>>()
                    } else {
                        vec![block]
                    }
                })
                .collect();
            self.stats.block_count = blocks.len();
        }
        let mut queue: BinaryHeap<_> = blocks
            .iter()
            .enumerate()
            .map(|(i, b)| {
                let due = b.points.iter().map(|&n| self.due[n]).min().unwrap();
                Reverse((
                    self.retry
                        .get(&b.unit)
                        .map_or(due, |(retry, _)| due.max(*retry)),
                    i,
                ))
            })
            .collect();
        loop {
            if self.next_frame > Instant::now() {
                sleep_until(self.next_frame).await;
            }
            let Reverse((due, i)) = *queue.peek().expect("at least one scan block");
            // Never cancel an in-flight transaction to service a write: that would
            // leave a delayed reply on the same connection for the next request.
            tokio::select! {
                _ = sleep_until(due) => {}
                Some(cmd) = rx.recv() => {
                    if let Err(e) = self.write(ctx, cmd).await { return e; }
                    self.publish();
                    continue;
                }
            }
            queue.pop();
            if blocks[i].points.len() == 1 {
                let point = &self.plan.points[blocks[i].points[0]];
                if !self.db.should_poll(&point.id) {
                    if self.stats.status == "connecting"
                        && self.stats.tag_count
                            == self
                                .plan
                                .points
                                .iter()
                                .filter(|p| self.db.selective(&p.id))
                                .count()
                    {
                        self.stats.status = "idle";
                        self.publish();
                    }
                    queue.push(Reverse((Instant::now() + Duration::from_millis(100), i)));
                    continue;
                }
            }
            match self.poll(ctx, &blocks[i]).await {
                Ok(true) => {
                    // Keep the split for this connection only.
                    let ids = std::mem::take(&mut blocks[i].points);
                    for (k, index) in ids.into_iter().enumerate() {
                        let single = Block::single(index, &self.plan.points[index]);
                        let slot = if k == 0 {
                            blocks[i] = single;
                            i
                        } else {
                            blocks.push(single);
                            blocks.len() - 1
                        };
                        queue.push(Reverse((due, slot)));
                    }
                    self.stats.block_count = blocks.len();
                }
                Ok(false) => {
                    let (mut next, skipped) = next_due(due, Instant::now(), blocks[i].period_ms);
                    if blocks[i].points.len() == 1
                        && self.db.manual(&self.plan.points[blocks[i].points[0]].id)
                    {
                        next = Instant::now() + Duration::from_millis(100);
                    }
                    for &n in &blocks[i].points {
                        self.due[n] = next;
                    }
                    self.stats.skipped_polls += skipped;
                    queue.push(Reverse((next, i)));
                }
                Err(e) => return e,
            }
            self.stats.status = if self.stats.bad_tags > 0 {
                "degraded"
            } else if self.stats.good_tags == self.stats.tag_count
                || self
                    .plan
                    .points
                    .iter()
                    .enumerate()
                    .all(|(n, p)| self.quality[n].is_some() || self.db.selective(&p.id))
            {
                "online"
            } else {
                "connecting"
            };
            self.publish();
        }
    }
}
