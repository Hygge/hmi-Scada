import { useState } from 'react';

const cpus = ['CJ','CS','CP','NJ','NX'];
const routing = [
  ['sna','源网络 SNA',127], ['sa1','源节点 SA1',254], ['sa2','源单元 SA2',254],
  ['dna','目标网络 DNA',127], ['da1','目标节点 DA1',254], ['da2','目标单元 DA2',254],
] as const;

export function FinsFields({config,field}:{config:Record<string,unknown>;field:string}) {
  const [cpu,setCpu] = useState(String(config.plcType ?? 'CJ').trim().toUpperCase());
  const [transport,setTransport] = useState(String(config.transport ?? 'TCP').trim().toUpperCase());
  const [route,setRoute] = useState<Record<string,string>>(() =>
    Object.fromEntries(routing.map(([name])=>[name,String(config[name] ?? 0)])));
  const udp = transport==='UDP';
  const node = (s:string)=>Number(s) ? s : '自动';
  const number = (name:string,title:string,def:number,min:number,max:number)=>
    <label>{title}<input name={name} className={field} type="number" required min={min} max={max} defaultValue={Number(config[name] ?? def)}/></label>;
  return <>
    <label>PLC 系列<select name="plcType" className={field} value={cpu} onChange={e=>setCpu(e.target.value)}>
      {cpus.map(name=><option key={name}>{name}</option>)}
    </select></label>
    <label>传输方式<select name="transport" className={field} value={transport} onChange={e=>setTransport(e.target.value)}>
      <option value="TCP">FINS/TCP</option><option value="UDP">FINS/UDP</option>
    </select></label>
    {number('pollMs','默认采集周期 (ms)',1000,10,86400000)}
    <label>多字数值顺序<select name="wordOrder" className={field} defaultValue={String(config.wordOrder ?? '').toLowerCase()==='highfirst'?'highFirst':'lowFirst'}>
      <option value="lowFirst">低字在前</option><option value="highFirst">高字在前</option>
    </select></label>
    {number('gct','网关计数 GCT',2,0,7)}
    <div className="col-span-full grid gap-x-3 gap-y-2 rounded-md border border-zinc-700/80 bg-black/10 p-3 sm:grid-cols-3">
      {routing.map(([name,title,max])=><label key={name}>{title}
        <input className={field} name={name} type="number" required min={name==='da1' && Number(route.dna)>0 ? 1 : 0} max={max}
          value={route[name]} onChange={e=>setRoute({...route,[name]:e.target.value})}/>
      </label>)}
      <p className="col-span-full font-mono text-blue-200">源 {route.sna} / {node(route.sa1)} / {route.sa2}　→　目标 {route.dna} / {node(route.da1)} / {route.da2}</p>
      <p className="col-span-full leading-5 text-zinc-400">
        {udp?'节点填 0 时使用本机和对端 IPv4 地址末段。本地端口填 0 自动分配。':'节点填 0 时通过 TCP 协商。直连时 DA1 须与服务端节点一致。'}
        跨网络请指定目标节点 DA1，CPU 单元号通常为 0。
      </p>
    </div>
    {udp && number('localPort','UDP 本地端口',0,0,65535)}
    {number('connectTimeoutSec','连接超时 (秒)',3,1,120)}
    {number('responseTimeoutMs','响应超时 (ms)',1500,10,120000)}
    {number('maxWords','合并读取上限 (字)',240,1,999)}
    {number('maxBits','合并读取上限 (位)',512,1,1998)}
    {number('maxGap','可合并间隙 (字或位)',0,0,128)}
    {number('reconnectInitialMs','重连初始等待 (ms)',500,50,60000)}
    {number('reconnectMaxMs','重连最长等待 (ms)',30000,50,300000)}
    <div className="col-span-full space-y-1 rounded-md bg-blue-500/10 px-3 py-2 leading-5 text-blue-200">
      <p>CIO100.03、DM100、WR0.0、HR10、EM0:100。位号 0–15，EM 区号使用十六进制。</p>
      {cpu==='NJ'||cpu==='NX'
        ? <p className="text-amber-300">请核对型号及固件的 FINS 支持，仅访问已配置的 CJ 兼容存储区。请指定 EM 区号，不支持 AR 和符号变量名。</p>
        : <p>AR 辅助区只读。{cpu==='CP'?'CP 请确认以太网接口及支持的存储区。':'请核对 CPU 实际存储容量及 EM 区号。'}</p>}
    </div>
  </>;
}
