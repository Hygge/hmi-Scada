use super::{ProjectRuntime, Script, User};
use rquickjs::{CatchResultExt, Context, Function, Promise, Runtime};
use scada_core::TagValue;
use scada_rtdb::RealTimeDb;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

static SLOTS: Semaphore = Semaphore::const_new(4);
pub const TIMEOUT: &str = "脚本执行超时";
const COMPILE: &str = r#"(code) => new (Object.getPrototypeOf(async function(){}).constructor)("scada", '"use strict";\n' + code)"#;

#[derive(Default)]
pub struct Output {
    pub writes: Vec<(String, TagValue)>,
    pub lines: Vec<String>,
    pub error: Option<String>,
    calls: usize,
    queries: usize,
}

fn context(until: Instant) -> Result<Context, String> {
    let rt = Runtime::new().map_err(|e| e.to_string())?;
    rt.set_memory_limit(16 * 1024 * 1024);
    rt.set_max_stack_size(256 * 1024);
    rt.set_interrupt_handler(Some(Box::new(move || Instant::now() >= until)));
    Context::full(&rt).map_err(|e| e.to_string())
}

pub fn syntax(code: &str) -> Result<(), String> {
    let ctx = context(Instant::now() + Duration::from_millis(250))?;
    ctx.with(|ctx| {
        let compile: Function = ctx.eval(COMPILE).map_err(|e| e.to_string())?;
        compile
            .call::<_, Function>((code,))
            .catch(&ctx)
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
}

struct Host {
    project: Arc<ProjectRuntime>,
    script: Script,
    user: User,
    until: Instant,
    result: Output,
}
impl Host {
    fn call(&mut self, op: &str, id: &str, arg: &str) -> Result<Value, String> {
        self.result.calls += 1;
        if Instant::now() >= self.until {
            return Err(TIMEOUT.into());
        }
        if self.result.calls > 1024 || id.len() > 512 || arg.len() > 8192 {
            return Err("脚本调用次数或参数超过限制".into());
        }
        if op == "log" {
            let line: String = serde_json::from_str(arg).map_err(|_| "日志格式错误")?;
            if self.result.lines.len() < 64 {
                self.result.lines.push(line.chars().take(512).collect());
            }
            return Ok(Value::Null);
        }
        let rt = &self.project;
        if op == "write" {
            if !self.user.can_write(rt.id, id) || !self.script.write_tags.contains(id) {
                return Err(format!("未授权写入 [{id}]"));
            }
            if self.result.writes.len() >= 32 {
                return Err("单次最多写入 32 个变量".into());
            }
            let t = rt
                .db
                .get_definition(id)
                .ok_or_else(|| format!("变量 [{id}] 不存在"))?;
            let value: TagValue = serde_json::from_str(arg).map_err(|_| "写入值格式错误")?;
            if matches!(value,TagValue::Int(i) if i.unsigned_abs()>9_007_199_254_740_991) {
                return Err("大整数请用十进制字符串传递".into());
            }
            RealTimeDb::validate_write(&t, &value).map_err(|e| format!("[{id}] {e}"))?;
            self.result.writes.push((id.into(), value));
            return Ok(Value::Null);
        }
        if op != "audits" && (!self.script.can_read(id) || rt.db.get_definition(id).is_none()) {
            return Err(format!("未授权读取或不存在 [{id}]"));
        }
        if op == "read" {
            if let Some((_, v)) = self.result.writes.iter().rev().find(|(key, _)| key == id) {
                return Ok(json!(v));
            }
            return Ok(rt
                .db
                .get_point(id)
                .filter(|p| p.quality == scada_core::TagQuality::Good)
                .map(|p| json!(p.value))
                .unwrap_or(Value::Null));
        }
        self.result.queries += 1;
        if self.result.queries > 4 {
            return Err("单次最多查询 4 次".into());
        }
        let n: i64 = arg.parse().map_err(|_| "请输入有效整数")?;
        let query = async {
            match op {
                "history" if (1..=1440).contains(&n) => {
                    let end = chrono::Utc::now();
                    rt.storage
                        .query_history(rt.id, id, end - chrono::Duration::minutes(n), end, 120)
                        .await
                        .map(|rows| json!(rows))
                        .map_err(|e| e.to_string())
                }
                "audits" if self.script.read_tags.is_none() && (1..=100).contains(&n) => {
                    let filter = scada_storage::AuditFilter {
                        limit: Some(n),
                        ..Default::default()
                    };
                    rt.storage
                        .list_audits(Some(rt.id), &filter)
                        .await
                        .map(|rows| json!(rows))
                        .map_err(|e| e.to_string())
                }
                _ => Err("查询参数超限或未获工程全量读取权限".into()),
            }
        };
        tokio::runtime::Handle::current().block_on(async {
            tokio::time::timeout(self.until.saturating_duration_since(Instant::now()), query)
                .await
                .map_err(|_| TIMEOUT.to_string())?
        })
    }

    fn run(self, event: Value) -> Result<Output, String> {
        let until = self.until;
        let context = context(until)?;
        let host = Rc::new(RefCell::new(self));
        let shared = host.clone();
        let result = context.with(|ctx| {
            let bridge = Function::new(ctx.clone(), move |op: String, id: String, arg: String| {
                let mut h = shared.borrow_mut();
                match h.call(&op, &id, &arg) {
                    Ok(v) => json!([null, v]).to_string(),
                    Err(e) => {
                        h.result.error.get_or_insert_with(|| e.clone());
                        json!([e, null]).to_string()
                    }
                }
            })
            .map_err(|e| e.to_string())?;
            let run = || -> rquickjs::Result<()> {
                let compile: Function = ctx.eval(COMPILE)?;
                let f: Function = compile.call((host.borrow().script.code.as_str(),))?;
                let wrap: Function = ctx.eval(include_str!("bridge.js"))?;
                let api: rquickjs::Object =
                    wrap.call((bridge, ctx.json_parse(event.to_string())?))?;
                let promise: Promise = f.call((api,))?;
                promise.finish::<()>()
            };
            run().catch(&ctx).map_err(|e| e.to_string())
        });
        let mut output = std::mem::take(&mut host.borrow_mut().result);
        if Instant::now() >= until {
            output.error = Some(TIMEOUT.into());
        } else if let Err(err) = result {
            output
                .error
                .get_or_insert_with(|| err.chars().take(1024).collect());
        }
        Ok(output)
    }
}

pub async fn evaluate(
    rt: Arc<ProjectRuntime>,
    script: Script,
    user: User,
    event: Value,
    until: Instant,
) -> Result<Output, String> {
    let task = async {
        let slot = SLOTS.acquire().await.map_err(|_| "执行引擎已停止")?;
        tokio::task::spawn_blocking(move || {
            let _slot = slot;
            Host {
                project: rt,
                script,
                user,
                until,
                result: Output::default(),
            }
            .run(event)
        })
        .await
        .map_err(|_| "脚本引擎异常")?
    };
    tokio::time::timeout(until.saturating_duration_since(Instant::now()), task)
        .await
        .map_err(|_| TIMEOUT.to_owned())?
}
