//! Shared scan scheduler for request/response PLCs. Addresses stay in native
//! units (bytes, words or bits). The transport returns stride bytes per unit.
use crate::{Diagnostics, Reporter};
use scada_core::{
    DeviceConfig, ScadaError, TagDataType as Kind, TagDefinition, TagQuality, TagValue,
};
use scada_rtdb::{RealTimeDb, WriteCommand};
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap},
    time::Duration,
};
use tokio::{
    sync::mpsc,
    task::JoinHandle,
    time::{Instant, sleep_until, timeout},
};
#[derive(Debug)]
pub(crate) enum Fault {
    Link(String),
    Plc(String),
}
impl From<std::io::Error> for Fault {
    fn from(e: std::io::Error) -> Self {
        Self::Link(e.to_string())
    }
}
impl Fault {
    pub fn message(self) -> String {
        match self {
            Self::Link(s) | Self::Plc(s) => s,
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Policy {
    pub period: u64,
    pub gap: usize,
    pub retry: Duration,
    pub retry_max: Duration,
    pub connect: Duration,
    pub response: Duration,
}
pub(crate) struct Span<R> {
    pub area: R,
    pub start: u32,
    pub size: usize,
    pub stride: usize,
}
pub(crate) fn invalid(msg: impl Into<String>) -> ScadaError {
    ScadaError::Validation(msg.into())
}

#[async_trait::async_trait]
pub(crate) trait Polling: Sized + Send + Sync + 'static {
    const NAME: &'static str;
    type Region: Copy + Ord + Send + Sync;
    type Address: Copy + Send + Sync;
    type Link: Send;
    fn parse(device: &DeviceConfig) -> Result<Self, ScadaError>;
    fn policy(&self) -> Policy;
    fn point(&self, t: &TagDefinition) -> Result<(Self::Address, Span<Self::Region>), ScadaError>;
    fn budget(&self, link: Option<&Self::Link>) -> usize;
    fn limit(&self, _: Self::Region, budget: usize) -> usize {
        budget
    }
    fn connected(&self, stats: &mut Diagnostics, link: Option<&Self::Link>);
    fn fits(_: &Self::Link, _: usize) -> bool {
        true
    }
    fn decode(addr: Self::Address, kind: Kind, buf: &[u8]) -> Result<TagValue, &'static str>;
    fn encode(addr: Self::Address, kind: Kind, value: &TagValue) -> Result<Vec<u8>, &'static str>;
    async fn connect(&self) -> Result<Self::Link, Fault>;
    async fn read(
        link: &mut Self::Link,
        area: Self::Region,
        start: u32,
        size: usize,
    ) -> Result<Vec<u8>, Fault>;
    async fn write(link: &mut Self::Link, addr: Self::Address, buf: &[u8]) -> Result<(), Fault>;
}
struct Point<C: Polling> {
    id: String,
    addr: C::Address,
    span: Span<C::Region>,
    period: u64,
    kind: Kind,
    writable: bool,
}
pub(crate) struct Plan<C: Polling> {
    cfg: C,
    policy: Policy,
    points: Vec<Point<C>>,
    index: HashMap<String, usize>,
}

#[derive(Clone, Debug)]
pub(crate) struct Block<R> {
    area: R,
    start: u32,
    size: usize,
    period: u64,
    ids: Vec<usize>,
}
impl<R: Copy> Block<R> {
    fn one<C: Polling<Region = R>>(i: usize, p: &Point<C>) -> Self {
        Self {
            area: p.span.area,
            start: p.span.start,
            size: p.span.size,
            period: p.period,
            ids: vec![i],
        }
    }
}
impl<C: Polling> Plan<C> {
    pub(crate) fn build(device: &DeviceConfig, tags: &[TagDefinition]) -> Result<Self, ScadaError> {
        let cfg = C::parse(device)?;
        let policy = cfg.policy();
        let mut points = Vec::with_capacity(tags.len());
        for tag in tags {
            let (addr, span) = cfg.point(tag)?;
            let period = match tag.poll_interval_ms {
                0 => policy.period,
                10..=86400000 => tag.poll_interval_ms as u64,
                _ => {
                    return Err(invalid(format!(
                        "{}: 周期应为 10–86400000 ms 或 0 继承通道",
                        tag.id
                    )));
                }
            };
            points.push(Point {
                id: tag.id.clone(),
                addr,
                span,
                period,
                kind: tag.data_type,
                writable: tag.writable,
            });
        }
        points.sort_by_key(|p| (p.period, p.span.area, p.span.start));
        let index = points
            .iter()
            .enumerate()
            .map(|(i, p)| (p.id.clone(), i))
            .collect();
        Ok(Self {
            cfg,
            policy,
            points,
            index,
        })
    }
    pub(crate) fn blocks(&self, budget: usize) -> Vec<Block<C::Region>> {
        let mut result = Vec::<Block<C::Region>>::new();

        for (i, p) in self.points.iter().enumerate() {
            if let Some(prev) = result.last_mut()
                && prev.area == p.span.area
                && prev.period == p.period
            {
                let offset = (p.span.start - prev.start) as usize;
                if offset <= prev.size + self.policy.gap
                    && offset + p.span.size <= self.cfg.limit(prev.area, budget)
                {
                    prev.size = prev.size.max(offset + p.span.size);
                    prev.ids.push(i);
                    continue;
                }
            }
            result.push(Block::one(i, p));
        }
        result
    }
}

pub(crate) fn spawn<C: Polling>(
    device: DeviceConfig,
    tags: Vec<TagDefinition>,
    db: RealTimeDb,
    report: Reporter,
) -> Result<JoinHandle<()>, ScadaError> {
    let plan = Plan::<C>::build(&device, &tags)?;
    let mut stats = Diagnostics {
        status: if tags.is_empty() {
            "idle"
        } else {
            "connecting"
        },
        tag_count: tags.len(),
        block_count: plan.blocks(plan.cfg.budget(None)).len(),
        ..Default::default()
    };
    plan.cfg.connected(&mut stats, None);
    report.send_replace(stats.clone());
    let engine = Engine {
        id: device.id,
        plan,
        db,
        stats,
        report,
        quality: vec![None; tags.len()],
    };
    Ok(tokio::spawn(engine.run()))
}
struct Engine<C: Polling> {
    id: String,
    plan: Plan<C>,
    db: RealTimeDb,
    stats: Diagnostics,
    report: Reporter,
    quality: Vec<Option<TagQuality>>,
}
impl<C: Polling> Engine<C> {
    fn publish(&self) {
        self.report.send_replace(self.stats.clone());
    }
    fn mark(&mut self, i: usize, quality: TagQuality) {
        if self.quality[i] == Some(quality) {
            return;
        }
        if self.quality[i] == Some(TagQuality::Good) {
            self.stats.good_tags -= 1;
        }
        if self.quality[i] == Some(TagQuality::Bad) {
            self.stats.bad_tags -= 1;
        }
        if quality == TagQuality::Good {
            self.stats.good_tags += 1;
        } else {
            self.stats.bad_tags += 1;
        }
        self.quality[i] = Some(quality);
    }

    async fn run(mut self) {
        if self.plan.points.is_empty() {
            std::future::pending::<()>().await;
            return;
        }
        let mut backoff = self.plan.policy.retry;
        loop {
            self.stats.status = "connecting";
            self.stats.retry_in_ms = None;
            self.plan.cfg.connected(&mut self.stats, None);
            self.publish();
            let successes = self.stats.successful_requests;
            let error = match timeout(self.plan.policy.connect, self.plan.cfg.connect()).await {
                Ok(Ok(mut link)) => {
                    self.plan.cfg.connected(&mut self.stats, Some(&link));
                    let (tx, rx) = mpsc::channel(64);
                    self.db.register_device_writer(self.id.clone(), tx);
                    let err = self.session(&mut link, rx).await;
                    self.db.unregister_device_writer(&self.id);
                    err
                }
                Ok(Err(e)) => format!("{} 连接失败 · {}", C::NAME, e.message()),
                Err(_) => {
                    self.stats.timeouts += 1;
                    format!("{} 连接或协商超时", C::NAME)
                }
            };
            if self.stats.successful_requests > successes {
                backoff = self.plan.policy.retry;
            }
            self.stats.status = "offline";
            self.stats.transport_errors += 1;
            self.stats.retry_in_ms = Some(backoff.as_millis() as u64);
            self.stats.error(error);
            let mut failed = Vec::new();
            for i in 0..self.quality.len() {
                if self.quality[i] != Some(TagQuality::Bad) {
                    self.mark(i, TagQuality::Bad);
                    failed.push(i);
                }
            }
            self.publish();
            if !failed.is_empty() {
                self.db
                    .update_batch(failed.into_iter().map(|i| {
                        (
                            self.plan.points[i].id.as_str(),
                            TagValue::Null,
                            TagQuality::Bad,
                        )
                    }))
                    .await;
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(self.plan.policy.retry_max);
            self.stats.reconnects += 1;
        }
    }

    fn response<T>(
        &mut self,
        start: Instant,
        reply: Result<Result<T, Fault>, tokio::time::error::Elapsed>,
    ) -> Result<Result<T, String>, String> {
        self.stats.last_rtt_ms = Some(start.elapsed().as_millis() as u64);
        match reply {
            Ok(Ok(data)) => {
                self.stats.success();
                Ok(Ok(data))
            }
            Ok(Err(Fault::Plc(msg))) => {
                self.stats.exceptions += 1;
                Ok(Err(msg))
            }
            Ok(Err(Fault::Link(e))) => Err(e),
            Err(_) => {
                self.stats.timeouts += 1;
                Err(format!("{} 响应超时", C::NAME))
            }
        }
    }

    async fn poll(&mut self, link: &mut C::Link, block: &Block<C::Region>) -> Result<bool, String> {
        self.stats.read_requests += 1;
        let now = Instant::now();
        let reply = timeout(
            self.plan.policy.response,
            C::read(link, block.area, block.start, block.size),
        )
        .await;
        let data = match self.response(now, reply)? {
            Ok(bytes) => Some(bytes),
            Err(e) => {
                self.stats
                    .error(format!("{} · {e}", self.plan.points[block.ids[0]].id));
                if block.ids.len() > 1 {
                    return Ok(true);
                }
                None
            }
        };
        let mut points = Vec::with_capacity(block.ids.len());
        for &i in &block.ids {
            let p = &self.plan.points[i];
            let mut value = TagValue::Null;
            if let Some(buf) = &data {
                let offset = (p.span.start - block.start) as usize * p.span.stride;
                match C::decode(
                    p.addr,
                    p.kind,
                    &buf[offset..offset + p.span.size * p.span.stride],
                ) {
                    Ok(v) => value = v,
                    Err(e) => {
                        self.stats.decode_errors += 1;
                        self.stats.error(format!("{} · {e}", p.id));
                    }
                }
            }
            let q = if matches!(value, TagValue::Null) {
                TagQuality::Bad
            } else {
                TagQuality::Good
            };
            self.mark(i, q);
            points.push((i, value, q));
        }
        self.db
            .update_driver_batch(
                points
                    .into_iter()
                    .map(|(i, v, q)| (self.plan.points[i].id.as_str(), v, q)),
                if data.is_some() {
                    "decode_error"
                } else {
                    "device_error"
                },
            )
            .await;
        Ok(false)
    }

    async fn write(&mut self, link: &mut C::Link, cmd: WriteCommand) -> Result<(), String> {
        if cmd.reply.is_closed() {
            return Ok(());
        }
        let Some(&i) = self.plan.index.get(&cmd.tag_id) else {
            let _ = cmd.reply.send(Err(ScadaError::NotFound(cmd.tag_id)));
            return Ok(());
        };
        let point = &self.plan.points[i];
        let addr = point.addr;
        let raw = match C::encode(addr, point.kind, &cmd.value) {
            Ok(bytes) if point.writable && C::fits(link, bytes.len()) => bytes,
            result => {
                let msg = result.err().unwrap_or("变量只读或写入长度超过协议上限");
                let _ = cmd.reply.send(Err(invalid(msg)));
                return Ok(());
            }
        };
        self.stats.write_requests += 1;
        let now = Instant::now();
        let res = timeout(self.plan.policy.response, C::write(link, addr, &raw)).await;
        match self.response(now, res) {
            Ok(Ok(())) => {
                let _ = cmd.reply.send(Ok(()));
            }
            Ok(Err(e)) => {
                let msg = format!("{} · {e}", cmd.tag_id);
                self.stats.error(msg.clone());
                let _ = cmd.reply.send(Err(ScadaError::Driver(msg)));
            }
            Err(e) => {
                let msg = format!("{} · {e}，写入结果未知", cmd.tag_id);
                let _ = cmd.reply.send(Err(ScadaError::Driver(msg.clone())));
                return Err(msg);
            }
        }
        Ok(())
    }

    async fn session(
        &mut self,
        link: &mut C::Link,
        mut rx: mpsc::Receiver<WriteCommand>,
    ) -> String {
        let mut blocks = self.plan.blocks(self.plan.cfg.budget(Some(link)));
        // A gated point must not piggyback on an unconditional adjacent read.
        if self.plan.points.iter().any(|p| self.db.selective(&p.id)) {
            blocks = blocks
                .into_iter()
                .flat_map(|block| {
                    if block
                        .ids
                        .iter()
                        .any(|&i| self.db.selective(&self.plan.points[i].id))
                    {
                        block
                            .ids
                            .into_iter()
                            .map(|i| Block::one(i, &self.plan.points[i]))
                            .collect::<Vec<_>>()
                    } else {
                        vec![block]
                    }
                })
                .collect();
        }
        self.stats.block_count = blocks.len();
        self.publish();
        let start = Instant::now();
        let mut queue: BinaryHeap<_> = (0..blocks.len()).map(|i| Reverse((start, i))).collect();
        loop {
            let Reverse((due, i)) = *queue.peek().unwrap();
            tokio::select! {
                _=sleep_until(due)=>{}
                Some(cmd)=rx.recv()=>{
                    if let Err(e)=self.write(link,cmd).await{return e;}
                    self.publish();
                    continue;
                }
            }
            queue.pop();
            if blocks[i].ids.len() == 1 {
                let point = &self.plan.points[blocks[i].ids[0]];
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
            match self.poll(link, &blocks[i]).await {
                Err(e) => return e,
                Ok(false) => {
                    let (mut next, missed) = crate::next_due(due, Instant::now(), blocks[i].period);
                    if blocks[i].ids.len() == 1
                        && self.db.manual(&self.plan.points[blocks[i].ids[0]].id)
                    {
                        next = Instant::now() + Duration::from_millis(100);
                    }
                    self.stats.skipped_polls += missed;
                    queue.push(Reverse((next, i)));
                }
                Ok(true) => {
                    for (k, id) in std::mem::take(&mut blocks[i].ids).into_iter().enumerate() {
                        let single = Block::one(id, &self.plan.points[id]);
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
