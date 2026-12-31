import { useState } from 'react';

const cpus = [
  { id: 'S200Smart', label:'S7-200 SMART', slot:0 },
  { id: 'S300', label:'S7-300', slot:2 },
  { id: 'S400', label:'S7-400', slot:3 },
  { id: 'S1200', label:'S7-1200', slot:1 },
  { id: 'S1500', label:'S7-1500', slot:1 },
];

const hex = (n:number) => n.toString(16).toUpperCase().padStart(4,'0');
function initialTsap(v:unknown) {
  return typeof v==='number' ? hex(v) : String(v??'').replace(/^0x/i,'');
}

export function S7Fields({config,field}:{config:Record<string,unknown>;field:string}) {
  const model=String(config.plcType ?? config.cpuType ?? 'S1200').replace(/[- _]/g,'').toLowerCase();
  const initial=cpus.find(c=>c.id.toLowerCase()===model||c.label.replace(/[- ]/g,'').toLowerCase()===model) ?? cpus[3];
  const [cpu,choose]=useState(initial);
  const [rack,setRack]=useState(String(config.rack ?? 0));
  const [slot,setSlot]=useState(String(config.slot ?? cpu.slot));
  const [remote,setRemote]=useState(()=>initialTsap(config.remoteTsap));
  const [local,setLocal]=useState(()=>initialTsap(config.localTsap));
  const smart=cpu.id==='S200Smart';
  const auto=smart?'0300':hex(256+Number(rack)*32+Number(slot));
  const [pdu,setPdu]=useState(String(config.requestedPdu ?? (smart?240:480)));
  const number=(name:string,title:string,def:number,min:number,max:number)=>
    <label>{title}<input className={field} type="number" name={name} min={min} max={max} required defaultValue={Number(config[name] ?? def)}/></label>;
  return <>
    <label>CPU 型号<select className={field} value={cpu.id} name="plcType" onChange={e=>{
      const next=cpus.find(c=>c.id===e.target.value)!;
      choose(next);setSlot(String(next.slot));setRack('0');setLocal('');setRemote('');setPdu(next.id==='S200Smart'?'240':'480');
    }}>{cpus.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
    {!smart && <>
      <label>机架号 Rack<input type="number" className={field} name="rack" min={0} max={7} required value={rack} onChange={e=>setRack(e.target.value)}/></label>
      <label>槽位号 Slot<input type="number" className={field} name="slot" min={0} max={31} required value={slot} onChange={e=>setSlot(e.target.value)}/></label>
    </>}
    <label>本地 TSAP · 十六进制<input name="localTsap" className={field} placeholder="自动 0100" pattern="[0-9a-fA-F]{4}" maxLength={4} value={local} onChange={e=>setLocal(e.target.value.toUpperCase())}/></label>
    <label>远端 TSAP · 十六进制<input name="remoteTsap" className={field} placeholder={'自动 '+auto} pattern="[0-9a-fA-F]{4}" maxLength={4} value={remote} onChange={e=>setRemote(e.target.value.toUpperCase())}/></label>
    {number('pollMs','默认采集周期 (ms)',1000,10,86400000)}
    {number('connectTimeoutSec','连接超时 (秒)',3,1,120)}
    {number('responseTimeoutMs','响应超时 (ms)',1000,10,120000)}
    <label>请求 PDU (字节)<input name="requestedPdu" type="number" min={240} max={960} className={field} required value={pdu} onChange={e=>setPdu(e.target.value)}/></label>
    {number('maxBlockLength','合并读取上限 (字节)',200,1,942)}
    {number('maxGap','可合并间隙 (字节)',0,0,128)}
    {number('reconnectInitialMs','重连初始等待 (ms)',500,50,60000)}
    {number('reconnectMaxMs','重连最长等待 (ms)',30000,50,300000)}
    <div className="col-span-full space-y-1 rounded-md bg-blue-500/10 px-3 py-2 leading-5 text-blue-200">
      <p className="font-medium">{cpu.label} · ISO-on-TCP · TSAP {local||'0100'} → {remote||auto}</p>
      <p>{smart?'V 区对应 DB1。示例 V0.0、VB1、VW2、VD4。':'绝对地址示例 DB1.DBX0.0、DB1.DBW2、DB1.DBD4、M0.0。'} 输入区 I 只读，数据按大端解析。</p>
      <p>{remote?'已指定远端 TSAP，优先使用手动值。':'TSAP 留空使用型号预设，切换型号会重置连接参数。'} 请核对实际硬件组态。</p>
      {(cpu.id==='S1200'||cpu.id==='S1500') && <p className="text-amber-300">经典 S7 访问需要 PLC 已授权 PUT/GET，目标 DB 需支持标准绝对寻址。请使用经授权的通信数据块。</p>}
    </div>
  </>;
}
