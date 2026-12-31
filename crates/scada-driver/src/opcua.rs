//! One supervised SDK session per channel. Only the host supplies the PKI root.
//! Secrets are passed via anonymous pipes, never command arguments or project data.
use super::{Diagnostics, ProtocolDriver, Reporter};
use scada_core::{DeviceConfig, ScadaError, TagDataType, TagDefinition, TagQuality, TagValue};
use scada_rtdb::{RealTimeDb, WriteCommand};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{Semaphore, mpsc},
    time::{Instant, timeout},
};

fn invalid(msg: impl Into<String>) -> ScadaError {
    ScadaError::Validation(msg.into())
}
fn failure(msg: impl ToString) -> ScadaError {
    ScadaError::Driver(msg.to_string())
}

fn settings(c: &Value) -> Result<(), ScadaError> {
    if c.as_object().is_none_or(|o| {
        o.keys().any(|k| {
            !matches!(
                k.as_str(),
                "endpoint"
                    | "securityMode"
                    | "securityPolicy"
                    | "identity"
                    | "username"
                    | "pollMs"
                    | "description"
                    | "offlineAlarm"
            )
        })
    }) {
        return Err(invalid("OPC UA 参数无效，密码只能在采集主机单独保存"));
    }
    let endpoint = c["endpoint"].as_str().unwrap_or_default();
    if !endpoint.starts_with("opc.tcp://")
        || endpoint.len() > 2048
        || endpoint.contains(['@', '?', '#', '\\'])
        || endpoint.chars().any(char::is_whitespace)
        || url::Url::parse(endpoint).map_or(true, |u| u.host().is_none() || u.port() == Some(0))
    {
        return Err(invalid("请输入有效的 opc.tcp://主机:端口/路径"));
    }
    let encrypted = c["securityMode"] == "SignAndEncrypt";
    if !((c["securityMode"] == "None" && c["securityPolicy"] == "None")
        || ((encrypted || c["securityMode"] == "Sign")
            && matches!(
                c["securityPolicy"].as_str(),
                Some("Basic256Sha256" | "Aes128_Sha256_RsaOaep" | "Aes256_Sha256_RsaPss")
            )))
    {
        return Err(invalid("OPC UA 安全模式和策略不匹配"));
    }
    if c["identity"] != "Anonymous"
        && !(encrypted
            && c["identity"] == "UserName"
            && c["username"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= 256))
    {
        return Err(invalid("用户名认证需填写用户名并启用签名加密"));
    }
    if c.get("pollMs")
        .is_some_and(|v| !matches!(v.as_u64(), Some(10..=86400000)))
    {
        return Err(invalid("订阅采样间隔超出范围"));
    }
    Ok(())
}

fn node(address: &str) -> Result<(), ScadaError> {
    let bad = || invalid("NodeId 无效，请使用 i=85 或 ns=2;s=Temperature 等格式");
    if address.len() > 4096 || address.chars().any(char::is_control) {
        return Err(bad());
    }
    let key = if let Some(s) = address.strip_prefix("ns=") {
        let (ns, key) = s.split_once(';').ok_or_else(bad)?;
        ns.parse::<u16>().map_err(|_| bad())?;
        key
    } else {
        address
    };
    let valid = match key.split_once('=') {
        Some(("i", v)) => v.parse::<u32>().is_ok() && address != "i=0" && address != "ns=0;i=0",
        Some(("s", v)) => !v.is_empty(),
        Some(("g", v)) => {
            v.len() == 36
                && v.bytes().enumerate().all(|(i, c)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        c == b'-'
                    } else {
                        c.is_ascii_hexdigit()
                    }
                })
        }
        Some(("b", v)) => {
            !v.is_empty()
                && v.len() % 4 == 0
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        }
        _ => false,
    };
    valid.then_some(()).ok_or_else(bad)
}

pub(super) fn validate(d: &DeviceConfig, tags: &[TagDefinition]) -> Result<(), ScadaError> {
    settings(&d.config)?;
    for tag in tags {
        node(&tag.address).map_err(|e| invalid(format!("{}: {e}", tag.id)))?;
        if matches!(
            tag.data_type,
            TagDataType::Struct | TagDataType::Datetime | TagDataType::Int | TagDataType::Float
        ) || !matches!(tag.poll_interval_ms, 0 | 10..=86400000)
        {
            return Err(invalid(format!(
                "{}: OPC UA 需要明确位宽的标量类型和有效采样周期",
                tag.id
            )));
        }
    }
    Ok(())
}

pub(super) fn validate_write(
    _: &DeviceConfig,
    t: &TagDefinition,
    v: &TagValue,
) -> Result<(), ScadaError> {
    node(&t.address)?;
    if !t.writable || matches!(v, TagValue::Null) {
        return Err(invalid("OPC UA 变量只读或值为空"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolRequest {
    device_id: String,
    config: Value,
    #[serde(default)]
    node_id: Option<String>,
    #[serde(default)]
    fingerprint: String,
    #[serde(default)]
    password: String,
}
static TOOLS: Semaphore = Semaphore::const_new(4);
pub async fn tool(root: &Path, op: &str, r: ToolRequest) -> Result<Value, ScadaError> {
    if !matches!(
        op,
        "discover"
            | "certificates"
            | "trust"
            | "revoke"
            | "credentials"
            | "forget"
            | "test"
            | "browse"
    ) || r.device_id.trim().is_empty()
        || r.device_id.len() > 256
        || r.password.len() > 4096
        || (op == "credentials") == r.password.is_empty()
    {
        return Err(invalid("OPC UA 工具请求或设备 ID 无效"));
    }
    settings(&r.config)?;
    let id = r.node_id.as_deref().unwrap_or("i=85");
    node(id)?;
    let _permit = TOOLS
        .try_acquire()
        .map_err(|_| failure("OPC UA 工具繁忙，请稍后重试"))?;
    let init = json!({"op":op,"root":root,"deviceId":r.device_id,"config":r.config,"nodeId":id,"fingerprint":r.fingerprint,"password":r.password});
    timeout(Duration::from_secs(35), async {
        let mut worker = Worker::open(&init).await?;
        let reply = worker.receive().await?;
        if reply["type"] != "result" {
            return Err(failure("OPC UA 工具响应无效"));
        }
        Ok(reply["data"].clone())
    })
    .await
    .map_err(|_| failure("OPC UA 请求超时"))?
}

struct Worker {
    _child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
}
impl Worker {
    async fn open(init: &Value) -> Result<Self, ScadaError> {
        let exe = std::env::current_exe()
            .map_err(failure)?
            .with_file_name("scada-opcua.exe");
        let mut command = Command::new(exe);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| {
                failure(format!(
                    "无法启动 scada-opcua.exe，请检查采集主机安装目录 ({e})"
                ))
            })?;
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut this = Self {
            _child: child,
            input,
            output,
        };
        this.send(init).await?;
        Ok(this)
    }
    async fn send(&mut self, data: &Value) -> Result<(), ScadaError> {
        let mut bytes = serde_json::to_vec(data).map_err(failure)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await.map_err(failure)
    }
    async fn receive(&mut self) -> Result<Value, ScadaError> {
        let line = self
            .output
            .next_line()
            .await
            .map_err(failure)?
            .ok_or_else(|| failure("OPC UA 客户端已退出"))?;
        let event: Value = serde_json::from_str(&line).map_err(failure)?;
        if event["type"] == "error" {
            return Err(failure(message(&event)));
        }
        Ok(event)
    }
}
fn message(e: &Value) -> &str {
    e["message"].as_str().unwrap_or("OPC UA 通信失败")
}

#[derive(Clone, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    monitored: usize,
    publishing_ms: f64,
    notifications: u64,
}
pub struct OpcDriver(pub Reporter);
struct Channel {
    reporter: Reporter,
    db: RealTimeDb,
    stats: Diagnostics,
    rx: mpsc::Receiver<WriteCommand>,
    tags: Vec<TagDefinition>,
    init: Value,
}
impl ProtocolDriver for OpcDriver {
    fn spawn(
        &self,
        d: DeviceConfig,
        tags: Vec<TagDefinition>,
        db: RealTimeDb,
    ) -> Result<tokio::task::JoinHandle<()>, ScadaError> {
        validate(&d, &tags)?;
        let stats = Diagnostics {
            status: "connecting",
            tag_count: tags.len(),
            opcua: Some(SessionInfo::default()),
            ..Default::default()
        };
        self.0.send_replace(stats.clone());
        let (tx, rx) = mpsc::channel(32);
        let points=tags.iter().map(|t|json!({"id":t.id,"address":t.address,"dataType":t.data_type,"writable":t.writable,"pollIntervalMs":t.poll_interval_ms,"validityMs":t.acquisition.as_ref().map_or(0,|a|a.validity_ms),
        "feedbackId":t.acquisition.as_ref().and_then(|a|a.feedback.as_ref()).map(|f|if f.tag_id.is_empty(){&t.id}else{&f.tag_id})})).collect::<Vec<_>>();
        let init = json!({"op":"subscribe","config":d.config,"deviceId":d.id,"root":self.0.opcua_root,"tags":points});
        db.register_device_writer(d.id, tx);
        let channel = Channel {
            reporter: self.0.clone(),
            stats,
            rx,
            db,
            tags,
            init,
        };
        Ok(tokio::spawn(channel.run()))
    }
}
impl Channel {
    async fn run(mut self) {
        let mut delay = 1;
        loop {
            let err = self.session().await.unwrap_err();
            if matches!(self.stats.status, "online" | "degraded") {
                delay = 1
            }
            self.stats.status = "offline";
            self.stats.good_tags = 0;
            self.stats.bad_tags = self.tags.len();
            self.stats.opcua.as_mut().unwrap().monitored = 0;
            self.stats.error(err.to_string());
            self.stats.transport_errors += 1;
            self.stats.retry_in_ms = Some(delay * 1000);
            self.reporter.send_replace(self.stats.clone());
            self.db
                .update_batch(
                    self.tags
                        .iter()
                        .map(|t| (t.id.as_str(), TagValue::Null, TagQuality::Bad)),
                )
                .await;
            let until = Instant::now() + Duration::from_secs(delay);
            loop {
                tokio::select! {
                    _=tokio::time::sleep_until(until)=>break,
                    cmd=self.rx.recv()=>if let Some(cmd)=cmd{let _=cmd.reply.send(Err(failure("OPC UA 离线")));}else{return}
                }
            }
            delay = (delay * 2).min(30);
            self.stats.reconnects += 1;
            self.stats.retry_in_ms = None;
            self.stats.status = "connecting";
            self.reporter.send_replace(self.stats.clone());
        }
    }

    async fn session(&mut self) -> Result<(), ScadaError> {
        let mut worker = timeout(Duration::from_secs(10), Worker::open(&self.init))
            .await
            .map_err(|_| failure("OPC UA 启动超时"))??;
        let mut pending: Option<WriteCommand> = None;
        let mut ready = false;
        let mut quality: HashMap<String, TagQuality> = HashMap::new();
        let mut deadline = Instant::now() + Duration::from_secs(35);
        let mut write_deadline = deadline;
        loop {
            tokio::select! {
                _=tokio::time::sleep_until(deadline)=>{ self.stats.timeouts+=1;return Err(failure("OPC UA 心跳超时")) },
                _=tokio::time::sleep_until(write_deadline), if pending.is_some()=>{ self.stats.timeouts+=1;return Err(failure("OPC UA 写入超时，结果未知")) },
                Some(cmd)=self.rx.recv()=>{
                    if cmd.reply.is_closed(){continue}
                    if !ready || pending.is_some(){let _=cmd.reply.send(Err(failure("OPC UA 尚未就绪或正在写入")));continue}
                    self.stats.write_requests+=1;
                    timeout(Duration::from_secs(2),worker.send(&json!({"id":cmd.tag_id,"value":cmd.value}))).await.map_err(|_|failure("OPC UA 发送超时"))??;
                    pending=Some(cmd);
                    write_deadline=Instant::now()+Duration::from_secs(10);
                }
                result=worker.receive()=>{
                    let event=result?;
                    let info=self.stats.opcua.as_mut().unwrap();
                    match event["type"].as_str(){
                        Some("ready"|"heartbeat")=>{
                            if !ready {
                                ready=true;
                                info.monitored=event["count"].as_u64().unwrap_or_default() as usize;
                                info.publishing_ms=event["interval"].as_f64().unwrap_or_default();
                            }
                            deadline=Instant::now()+Duration::from_secs(14);
                            self.stats.success();
                        }
                        Some("sample")=>{
                            info.notifications+=1;
                            self.stats.read_requests+=1;
                            let id=event["id"].as_str().ok_or_else(||failure("OPC UA 点号缺失"))?;

                            let value:TagValue=serde_json::from_value(event["value"].clone()).map_err(failure)?;
                            let q=match event["quality"].as_str(){Some("good")=>TagQuality::Good,Some("uncertain")=>TagQuality::Uncertain,_=>TagQuality::Bad};
                            if quality.insert(id.to_owned(),q)==Some(TagQuality::Good){self.stats.good_tags-=1}
                            if q==TagQuality::Good {self.stats.good_tags+=1;self.stats.success()}else{
                                self.stats.exceptions+=1;
                                self.stats.error(format!("{id}: {}",message(&event)));
                            }
                            let source=event["sourceTs"].as_str().and_then(|s|s.parse().ok());
                            self.db.update_source(id,value,q,source,if q==TagQuality::Good{""}else{message(&event)}).await;
                        }
                        Some("ack")=>{
                            let cmd=pending.take().ok_or_else(||failure("写入应答不匹配"))?;
                            let result=if event["ok"]==true {self.stats.success(); Ok(())}else{
                                self.stats.exceptions+=1;self.stats.error(message(&event).to_owned());Err(failure(message(&event)))
                            };
                            let _=cmd.reply.send(result);
                        }
                        _=>return Err(failure("OPC UA 客户端响应无效"))
                    }
                    if ready {
                        self.stats.bad_tags=self.tags.len()-self.stats.good_tags;
                        self.stats.status=if self.stats.bad_tags>0 {"degraded"}else{"online"};
                        self.reporter.send_replace(self.stats.clone());
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn node_id_forms() {
        for id in [
            "i=85",
            "ns=3;s=Room 1;Sensor",
            "ns=65535;i=1",
            "ns=1;g=9119bc63-e1db-409b-90f5-6467a76e2afb",
            "b=QUJD",
        ] {
            assert!(node(id).is_ok(), "{id}");
        }
        for id in [
            "i=0",
            "ns=65536;s=A",
            "ns=2;i=-1",
            "ns=2;s=",
            "D1",
            "g=x",
            "i=1\n",
        ] {
            assert!(node(id).is_err(), "{id}");
        }
    }
    #[test]
    fn endpoint_and_credential_policy() {
        let mut c = json!({"endpoint":"opc.tcp://localhost:4840/UA","securityMode":"SignAndEncrypt","securityPolicy":"Basic256Sha256","identity":"UserName","username":"operator"});
        assert!(settings(&c).is_ok());
        c["securityMode"] = json!("Sign");
        assert!(settings(&c).is_err());
        c["identity"] = json!("Anonymous");
        assert!(settings(&c).is_ok());
        c["securityMode"] = json!("None");
        assert!(settings(&c).is_err());
        c["securityPolicy"] = json!("None");
        assert!(settings(&c).is_ok());
        for url in [
            "http://localhost",
            "opc.tcp://user:pwd@localhost",
            "opc.tcp://localhost:65536",
        ] {
            c["endpoint"] = json!(url);
            assert!(settings(&c).is_err());
        }
        c["endpoint"] = json!("opc.tcp://localhost");
        c["password"] = json!("secret");
        assert!(settings(&c).is_err());
    }
    #[tokio::test]
    async fn no_arbitrary_worker_commands_or_paths() {
        let arg = json!({"deviceId":"D","config":{}});
        let mut with_path = arg.clone();
        with_path["root"] = json!("injected");
        assert!(serde_json::from_value::<ToolRequest>(with_path).is_err());
        assert!(
            tool(
                Path::new("."),
                "subscribe",
                serde_json::from_value(arg).unwrap()
            )
            .await
            .is_err()
        );
    }
}
