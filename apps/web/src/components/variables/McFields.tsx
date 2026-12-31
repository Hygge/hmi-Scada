import { useState } from 'react';

const models = ['FX','Q','L','iQ-R','iQ-F'];

export function McFields({config,field}:{config:Record<string, unknown>;field:string}) {
  const model = String(config.plcType ?? 'Q').toUpperCase().replace('-','');
  const initial = models.find(m => m.toUpperCase().replace('-','') === model) ?? 'Q';
  const [cpu,setCpu] = useState(initial);
  const [frame,setFrame] = useState(String(config.frame ?? (initial==='FX'?'1E':'3E')).toUpperCase());
  const [transport,setTransport] = useState(String(config.transport ?? 'TCP').toUpperCase());
  const legacy = frame==='1E';
  const fx = cpu==='FX' || cpu==='iQ-F';
  const number = (name:string,title:string,def:number,min:number,max:number,reset=false) =>
    <label key={name+(reset?frame:'')}>{title}
      <input className={field} type="number" name={name} min={min} max={max} required
        defaultValue={Number((reset && frame!==String(config.frame ?? '').toUpperCase() ? null : config[name]) ?? def)}/>
    </label>;
  return <>
    <label>PLC 系列<select name="plcType" className={field} value={cpu} onChange={e=>{
      setCpu(e.target.value);
      setFrame(e.target.value==='FX'?'1E':'3E');
    }}>{models.map(name=><option key={name}>{name}</option>)}</select></label>
    <label>帧格式 · 二进制<select name="frame" className={field} value={frame} onChange={e=>setFrame(e.target.value)}>
      {fx && <option value="1E">1E · A 兼容</option>}
      <option value="3E">3E · 标准</option><option value="4E">4E · 带序列号</option>
    </select></label>
    <label>传输方式<select name="transport" className={field} value={transport} onChange={e=>setTransport(e.target.value)}>
      <option>TCP</option><option>UDP</option>
    </select></label>
    {number('pollMs','默认采集周期 (ms)',1000,10,86400000)}
    {number('monitorTimer','监视定时器 (×250 ms)',4,1,65535)}
    {!legacy && <>
      {number('networkNo','网络号',0,0,255)}
      {number('pcNo','PC 号',255,0,255)}
      {number('moduleIo','模块 I/O 号 (十进制)',1023,0,65535)}
      {number('stationNo','模块站号',0,0,255)}
    </>}
    {number('connectTimeoutSec','连接超时 (秒)',3,1,120)}
    {number('responseTimeoutMs','响应超时 (ms)',1500,10,120000)}
    {number('maxWords','合并读取上限 (字)',legacy?64:240,1,legacy?64:960,true)}
    {number('maxBits','合并读取上限 (位)',legacy?128:512,1,legacy?255:3584,true)}
    {number('maxGap','可合并间隙 (字或位)',0,0,128)}
    {number('reconnectInitialMs','重连初始等待 (ms)',500,50,60000)}
    {number('reconnectMaxMs','重连最长等待 (ms)',30000,50,300000)}
    <div className="col-span-full space-y-1 rounded-md bg-blue-500/10 px-3 py-2 leading-5 text-blue-200">
      <p className="font-medium">MELSEC {cpu} · {frame} / {transport} · {legacy?'本机直连':cpu==='iQ-R'?'扩展软元件格式':'标准软元件格式'}</p>
      <p>X / Y 编号为{fx?'八':'十六'}进制。M0 为位，D100 为字，D100.3 只读，D120/8 为 8 字文本。数值按小端解析。</p>
      <p>端口、帧格式及传输方式须与 PLC 以太网配置一致。{transport==='UDP'?'使用动态本地端口，收到有效应答后更新通信质量。':''}</p>
      {fx && <p className="text-amber-300">{cpu==='FX'?'老款 FX 以太网模块通常使用 1E。':'FX5 常用 3E。'}其他帧需确认模块、固件或网关支持。</p>}
    </div>
  </>;
}
