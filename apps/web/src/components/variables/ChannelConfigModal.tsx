import { OpcUaFields } from './OpcUaFields';
import { FinsFields } from './FinsFields';
import { McFields } from './McFields';
import { S7Fields } from './S7Fields';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Cable, Network, RefreshCw, Radio, Cpu } from 'lucide-react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { OfflineFields, defaultOfflinePolicy } from './DeviceDiagnostics';
import { scadaApi } from '../../transport/api';
import { useTagStore } from '../../stores/useTagStore';
import type { DeviceConfig, DriverSpec, OfflinePolicy } from '../../types/scada';

interface Props {
  projectId: string;
  initialDevice?: DeviceConfig | null;
  onClose: () => void;
  onSubmit: (device: DeviceConfig) => Promise<void>;
}

const field='mt-1 h-8 w-full min-w-0 rounded-md border border-zinc-700 bg-[#13151a] px-2.5 text-xs text-zinc-100 outline-none focus:border-blue-500 disabled:text-zinc-500';
const section='rounded-lg border border-zinc-700/80 bg-black/10 p-3';
const grid='grid gap-x-3 gap-y-2 sm:grid-cols-2 lg:grid-cols-4';
const orders = ['bo16','boInt32','boUint32','boInt64','boUint64','boFloat32','boFloat64','boString'];
const descriptions:Record<DriverSpec['transport'],string>={
  tcp_udp:'二进制 · TCP / UDP',
  tcp:'以太网 · MBAP 帧头',serial:'串口 · RS-232 / RS-485',rtu_over_tcp:'透明网关 · RTU 帧与 CRC',
  broker:'消息订阅与发布',local:'本机模拟采集',
};

function SerialFields({config}:{config:DeviceConfig['config']}) {
  const [ports,setPorts]=useState<string[]>();
  const [error,setError]=useState('');
  const [version,refresh]=useState(0);
  const [port,setPort]=useState(String(config.serialPort ?? ''));
  useEffect(()=>{
    const ctl=new AbortController();
    scadaApi.serialPorts(ctl.signal).then(names=>{
      if(ctl.signal.aborted)return;
      setPorts(names);
    }).catch(e=>{if(!ctl.signal.aborted)setError(String(e));});
    return ()=>ctl.abort();
  },[version]);
  return <>
    <label>串口号
      <div className="flex items-end gap-1">
        <input className={field} name="serialPort" required placeholder="COM3" list="server-ports" value={port} onChange={e=>setPort(e.target.value)}/>
        <datalist id="server-ports">{ports?.map(p=><option key={p} value={p}/>)}</datalist>
        <button type="button" title="刷新采集主机串口" className="rounded border border-zinc-700 p-2 text-blue-300" onClick={()=>{setPorts(undefined);setError('');refresh(n=>n+1);}}><RefreshCw size={14}/></button>
      </div>
    </label>
    <label>波特率<input className={field} name="baudRate" type="number" min={300} max={4000000} required defaultValue={Number(config.baudRate ?? 9600)} list="baud-list"/>
      <datalist id="baud-list">{[1200,2400,4800,9600,19200,38400,57600,115200,230400].map(n=><option key={n} value={n}/>)}</datalist>
    </label>
    <label>数据位<input className={field} value="8 位" disabled/></label>
    <label>校验位<select className={field} name="parity" defaultValue={String(config.parity ?? 'none')}>
      <option value="none">无校验</option><option value="even">偶校验</option><option value="odd">奇校验</option>
    </select></label>
    <label>停止位<select className={field} name="stopBits" defaultValue={Number(config.stopBits ?? 1)}>
      <option value="1">1 位</option><option value="2">2 位</option>
    </select></label>
    <label>流量控制<select className={field} name="flowControl" defaultValue={String(config.flowControl ?? 'none')}>
      <option value="none">无流控</option><option value="hardware">RTS / CTS</option>
    </select></label>
    <div className="col-span-full flex flex-wrap items-center gap-2 text-zinc-400">
      {error ? <span className="text-amber-300">无法获取串口，可手动输入 · {error}</span> :
        !ports ? '正在读取采集主机串口…' : ports.length ? <>采集主机串口 {ports.map(p=>
          <button type="button" key={p} onClick={()=>setPort(p)} className="rounded bg-blue-500/10 px-2 py-1 text-blue-300">{p}</button>)}</> :
          '采集主机未列出串口，可手动填写。保存配置不会自动发送测试指令。'}
    </div>
  </>;
}

export function ChannelConfigModal({projectId,initialDevice:device,onClose,onSubmit}:Props) {
  const config=device?.config ?? {};
  const advanced=(config.advanced ?? {}) as Record<string,unknown>;
  const [specs,setSpecs]=useState<DriverSpec[]>([]);
  const [protocol,choose]=useState(device?.driverType ?? 'modbus_tcp');
  const [offline,updateOffline]=useState((config.offlineAlarm as OfflinePolicy | undefined) ?? defaultOfflinePolicy);
  const [station,setStation]=useState(String(config.unitId ?? 1));
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const [filter,setFilter]=useState('');
  const [loaded,setLoaded]=useState(false);
  const [id,setId]=useState(device?.id ?? '');
  const tags=useTagStore(s=>s.definitionList);
  const devices=useTagStore(s=>s.devices);
  useEffect(()=>{
    const ctl=new AbortController();
    scadaApi.listDrivers(ctl.signal).then(list=>{
      if(!ctl.signal.aborted){setSpecs(list);setLoaded(true);}
    }).catch(e=>{if(!ctl.signal.aborted)setError('无法读取 Server 驱动列表 · '+String(e));});
    return ()=>ctl.abort();
  },[projectId]);
  const spec=specs.find(d=>d.id===protocol);
  const modbus=spec?.family==='modbus';
  const serial=spec?.transport==='serial';
  const rtu=serial || spec?.transport==='rtu_over_tcp';
  const current=protocol===device?.driverType;
  const counts=useMemo(()=>{
    const result=new Map<number,number>();
    if(device) for(const t of tags){
      if(t.scope!=='external'||t.deviceId!==device.id) continue;
      const unit=Number(t.address.match(/^\s*(\d+)\s*@/)?.[1] ?? station);
      result.set(unit,(result.get(unit) ?? 0)+1);
    }
    return Array.from(result.entries()).sort((a,b)=>a[0]-b[0]);
  },[device,tags,station]);
  const number=(key:string,title:string,def:number,min:number,max:number)=>
    <label>{title}<input name={key} className={field} type="number" required min={min} max={max} defaultValue={Number(config[key] ?? def)}/></label>;

  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(!spec || saving)return;
    const data=new FormData(e.currentTarget);
    const text=(key:string)=>String(data.get(key) ?? '').trim();
    const name=text('name');
    if(!name){setError('请填写通道名称');return;}
    const deviceId=id.trim() || protocol+'_'+Date.now().toString(36);
    if(!device && devices.some(d=>d.id===deviceId)){setError('设备 ID 已存在');return;}
    if(deviceId.includes('/')){setError('设备 ID 不能含斜杠');return;}
    const next:DeviceConfig['config']={...(current?config:{}),description:text('description'),offlineAlarm:offline};
    for(const key of ['host','serialPort','parity','flowControl','clientId']){
      if(data.has(key))next[key]=text(key);
    }
    if(protocol==='opc_ua'){
      if(text('uaBusy')){setError('请等待当前 OPC UA 操作完成');return;}
      if(text('pendingPassword')){setError('请先单独保存密码，或清空密码输入框');return;}
      for(const key of ['endpoint','securityMode','securityPolicy','identity','username'])next[key]=text(key);
    }
    if(next.clientId==='')delete next.clientId;
    for(const key of ['port','unitId','baseAddr','connectTimeoutSec','responseTimeoutMs','pollMs','reconnectInitialMs','reconnectMaxMs',
      'baudRate','stopBits','frameGapMs','tickMs','keepAliveSecs']){
      if(data.has(key))next[key]=Number(text(key));
    }
    if (spec.family==='fins') {
      for(const key of ['plcType','transport','wordOrder']) next[key]=text(key);
      for(const key of ['sna','sa1','sa2','dna','da1','da2','gct','localPort','maxBits','maxWords','maxGap']){
        if(data.has(key)) next[key]=Number(text(key));
        else delete next[key];
      }
      if(next.sna===next.dna && next.sa1 && next.sa1===next.da1){
        setError('同一网络的源节点和目标节点不能相同');return;
      }
    }
    if (spec.family==='mc') {
      for(const key of ['plcType','transport','frame']) next[key]=text(key);
      for(const key of ['networkNo','pcNo','moduleIo','stationNo','monitorTimer','maxBits','maxWords','maxGap']){
        if(data.has(key)) next[key]=Number(text(key));
        else delete next[key];
      }
    }
    if(spec.family==='s7'){
      next.plcType=text('plcType');
      delete next.cpuType;
      for (const key of ['rack','slot','requestedPdu','maxBlockLength','maxGap']){
        if(data.has(key))next[key]=Number(text(key));else delete next[key];
      }
      for(const key of ['localTsap','remoteTsap']){
        if(text(key))next[key]=text(key);else delete next[key];
      }
    }
    if(serial)next.dataBits=8;
    if(modbus){
      next.advanced={...advanced,pduLength:Number(text('pduLength')),pduDiag:data.has('pduDiag'),
        ...Object.fromEntries(orders.map(k=>[k,text(k)]))};
    }
    setError('');setSaving(true);
    try {
      await onSubmit({id:deviceId,projectId,name,driverType:protocol,enabled:data.has('enabled'),config:next});
    }catch(err){setError(String(err));}finally{setSaving(false);}
  }

  return <DialogSurface title={device?'编辑外部设备通道 · '+device.name:'新增外部设备通道'} wide="full" cancel={()=>!saving && onClose()}>
    <form onSubmit={submit} className="flex max-h-[calc(90dvh-60px)] flex-col text-xs text-zinc-300">
      <div className="grid min-h-0 gap-4 overflow-y-auto p-5 md:grid-cols-[235px_minmax(0,1fr)]">
        <aside className={section}>
          <p className="mb-1 font-semibold text-zinc-100">Server 已注册驱动 · {specs.length}</p>
          <input type="search" className={field+' mb-3'} value={filter} placeholder="搜索协议" onChange={e=>setFilter(e.target.value)}/>
          <div className="space-y-1.5">{specs.filter(d=>(d.label+' '+d.id).toLowerCase().includes(filter.trim().toLowerCase())).map(d=>{
            const Icon=d.transport==='serial'?Cable:d.transport==='local'?Cpu:d.transport==='broker'?Radio:Network;
            return <button type="button" key={d.id} aria-pressed={protocol===d.id} disabled={saving}
              className={'flex w-full items-start gap-2 rounded-lg border p-3 text-left '+(protocol===d.id?'border-blue-400/50 bg-blue-500/10 text-blue-200':'border-transparent hover:bg-zinc-800')}
              onClick={()=>{if(d.id==="opc_ua"&&!id)setId("ua_"+Date.now().toString(36));choose(d.id);setError('');}}>
              <Icon className="mt-0.5 shrink-0" size={16}/><span>{d.label}<span className="mt-1 block text-[11px] text-zinc-400">{d.family==='opcua'?'安全会话 · 节点订阅':d.family==='s7'?'ISO-on-TCP · 五种 CPU':descriptions[d.transport]}</span></span>
            </button>;
          })}</div>
          {loaded && !spec && <p className="mt-3 text-amber-300">当前服务未提供 {protocol}，请选择可用驱动。</p>}
        </aside>
        <div className="min-w-0 space-y-3">
          <div className={section+' grid gap-3 sm:grid-cols-3'}>
            <label>通道名称<input name="name" required placeholder="请输入通道名称" className={field} defaultValue={device?.name}/></label>
            <label>设备 ID<input className={field} disabled={!!device} placeholder="留空自动生成" value={id} onChange={e=>setId(e.target.value)}/></label>
            <label>通道描述<input name="description" className={field} defaultValue={String(config.description ?? '')}/></label>
          </div>
          {spec && <div key={protocol} className={section+' space-y-3'}>
            <h3 className="font-semibold text-zinc-100">{spec.label} · 通信参数</h3>
            <div className={grid}>
              {protocol==='opc_ua'?<OpcUaFields key={id} config={current?config:{}} deviceId={!device && devices.some(d=>d.id===id.trim())?'':id} field={field}/>:serial?<SerialFields config={config}/>:spec.transport!=='local' && <>
                <label className="sm:col-span-2">主机名或 IP<input name="host" className={field} required defaultValue={String(config.host ?? '127.0.0.1')}/></label>
                <label>端口号<input name="port" className={field} type="number" required min={1} max={65535} defaultValue={current?Number(config.port ?? spec.defaultPort):spec.defaultPort}/></label>
              </>}
              {spec.family==='fins' && <FinsFields config={current?config:{}} field={field}/>}
              {spec.family==='mc' && <McFields config={current?config:{}} field={field}/>}
              {spec.family==='s7' && <S7Fields config={config} field={field}/>}
              {modbus && <>
                <label>默认从站号<input name="unitId" className={field} required type="number" min={rtu?1:0} max={rtu?247:255} value={station} onChange={e=>setStation(e.target.value)}/></label>
                <label>地址基准<select name="baseAddr" className={field} defaultValue={Number(config.baseAddr ?? 0)}>
                  <option value={0}>0 起始</option><option value={1}>1 起始</option>
                </select></label>
                {number('pollMs','默认采集周期 (ms)',1000,10,86400000)}
                {number('connectTimeoutSec','连接超时 (秒)',3,1,120)}
                {number('responseTimeoutMs','响应超时 (ms)',1000,10,120000)}
                {number('frameGapMs','帧间隔 (ms) · 0 自动',0,0,60000)}
              </>}
              {spec.family==='mqtt' && <>
                {number('keepAliveSecs','心跳间隔 (秒)',30,1,65535)}
                <label className="sm:col-span-2">客户端 ID<input className={field} name="clientId" placeholder="留空自动生成" defaultValue={String(config.clientId ?? '')}/></label>
              </>}
              {spec.family==='simulator' && number('tickMs','仿真周期 (ms)',500,100,86400000)}
            </div>
            {modbus && <div className="space-y-1.5 rounded-md bg-blue-500/10 px-3 py-2 leading-5 text-blue-200">
              <div className="font-medium">多从站 · {rtu?'站号 1–247':'单元号 0–255'}</div>
              <p>变量地址 <code>hr:10</code> 使用默认站 {station}，<code>{station==='2'?3:2}@hr:10</code> 指定 {station==='2'?3:2} 号站。相同通道共用连接，按站号分别合并读取。</p>
              {spec.transport==='rtu_over_tcp' && <p>请选择支持透明传输的网关。数据保留 RTU 校验和，无 MBAP 帧头。</p>}
              {serial && <p>一个串口创建一个通道。自动帧间隔按波特率和串口格式计算。</p>}
              {!!counts.length && <div className="flex flex-wrap gap-2">{counts.map(([n,count])=><span className="rounded bg-black/25 px-2" key={n}>站 {n} · {count} 点</span>)}</div>}
            </div>}
            {modbus && <details className="group">
              <summary className="cursor-pointer py-1 font-medium text-zinc-200">高级配置 · 字节序、分包与断线重连</summary>
              <div className={grid+' mt-2'}>
                {number('reconnectInitialMs','重连初始等待 (ms)',500,50,60000)}
                {number('reconnectMaxMs','重连最长等待 (ms)',30000,50,300000)}
                <label>PDU 上限 (字节)<input type="number" name="pduLength" required min={6} max={253} defaultValue={Number(advanced.pduLength ?? 253)} className={field}/></label>
                <label className="flex items-center gap-2"><input type="checkbox" name="pduDiag" defaultChecked={advanced.pduDiag!==false}/>异常块拆分</label>
                {orders.map(k=><label key={k}>{k==='bo16'?'16 位':k.slice(2)}
                  <select name={k} className={field} defaultValue={String(advanced[k] ?? '1234')}>
                    {Array.from(new Set(['1234','2143','3412','4321',String(advanced[k] ?? '1234')])).map(o=><option key={o}>{o}</option>)}
                  </select>
                </label>)}
              </div>
              <p className="mt-2 text-zinc-400">字节序仅用于选择「随通道」的变量。异常块拆分适用于非法地址和非法数据值响应。</p>
            </details>}
          </div>}
          <div className={section}><OfflineFields value={offline} change={updateOffline}/></div>
        </div>
      </div>
      {error && <p role="alert" className="max-h-20 overflow-auto break-words px-5 pb-2 text-red-300">{error}</p>}
      <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-zinc-700 bg-black/10 px-5 py-3">
        <label className="mr-auto flex items-center gap-2"><input name="enabled" type="checkbox" defaultChecked={device?.enabled ?? true}/>启用通道</label>
        <button type="button" className={dialogCancel} disabled={saving} onClick={onClose}>取消</button>
        <button type="submit" className={dialogPrimary} disabled={saving || !spec}>{saving?'保存中…':'保存通道'}</button>
      </footer>
    </form>
  </DialogSurface>;
}
