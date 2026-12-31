import { isModbus } from '../../transport/protocols';
import { useEffect, useState } from 'react';
import { Activity, ChevronDown, History, RefreshCw } from 'lucide-react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { scadaApi } from '../../transport/api';
import { useTagStore } from '../../stores/useTagStore';
import type { DeviceStatus, OfflinePolicy, ConnectionEvent } from '../../types/scada';

const statusLabels: Record<string, string> = {
  stopped: '工程已停止', disabled: '设备已禁用', idle: '无测点', fault: '任务异常',
  connecting: '连接中', offline: '离线', online: '在线', degraded: '采集异常',
  deleted: '设备已删除', restarting: '重启驱动', shutdown: '服务关闭',
};
const levels = { info: '提示', warning: '警告', critical: '严重' };
export const defaultOfflinePolicy: OfflinePolicy = { enabled: false, delaySecs: 10, severity: 'warning' };
const input = 'min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 disabled:opacity-50';
const action = 'inline-flex shrink-0 items-center justify-center gap-1 rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40';
const timestamp = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
const color = (status: string) => ['offline','fault'].includes(status) ? 'text-rose-400' :
  status === 'online' ? 'text-emerald-400' : status === 'degraded' ? 'text-amber-300' : 'text-zinc-400';
const duration = (ms: number) => ms < 1000 ? Math.max(0,ms) + ' ms' : ms < 60000 ?
  (ms / 1000).toFixed(1) + ' 秒' : Math.floor(ms / 60000) + ' 分 ' + Math.floor(ms % 60000 / 1000) + ' 秒';

export function OfflineFields({ value, change }: { value: OfflinePolicy; change: (v: OfflinePolicy) => void }) {
  return <div className="flex flex-wrap items-center gap-4 rounded-lg border border-zinc-700 bg-zinc-900/50 p-3 text-xs text-zinc-300">
    <label className="flex items-center gap-2"><input type="checkbox" checked={value.enabled} onChange={e => change({ ...value, enabled:e.target.checked })} />启用离线报警</label>
    <label>延时（秒）<input type="number" aria-label="离线延时" min={0} max={86400} required disabled={!value.enabled}
      className={input + ' w-20'} value={value.delaySecs} onChange={e => change({ ...value, delaySecs:+e.target.value })}/></label>
    <label>级别 <select className={input} value={value.severity} disabled={!value.enabled}
      onChange={e => change({ ...value, severity:e.target.value as OfflinePolicy['severity'] })}>
      {Object.entries(levels).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
    </select></label>
  </div>;
}

function PolicyEditor({ projectId, device, close, saved }: { projectId: string; device: DeviceStatus; close: () => void; saved: () => void }) {
  const [policy,setPolicy] = useState(device.offlineAlarm);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  return <DialogSurface wide title={'离线报警 · ' + device.name} cancel={() => { if (!busy) close(); }}>
    <form className="space-y-4 p-5 text-sm text-zinc-300" onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      try {
        await scadaApi.setOfflinePolicy(projectId,device.deviceId,policy);
        saved();
      } catch (err) { setBusy(false); setError(String(err)); }
    }}>
      <fieldset disabled={busy}><OfflineFields value={policy} change={setPolicy}/></fieldset>
      <p className="text-xs leading-5 text-zinc-400">首次通信失败开始计时，重试期间连续累计，0 秒表示立即报警。恢复通信后自动解除，未确认记录仍需确认。修改级别从下一次报警生效。</p>
      {device.protocol === 'mqtt' && <p className="text-xs text-amber-300">MQTT 以服务器连接为准。主题长时间没有消息时，请核对最近有效数据时间。</p>}
      {error && <p role="alert" className="text-rose-400">{error}</p>}
      <footer className="flex justify-end gap-2">
        <button type="button" className={dialogCancel} disabled={busy} onClick={close}>取消</button>
        <button className={dialogPrimary} disabled={busy}>保存离线报警</button>
      </footer>
    </form>
  </DialogSurface>;
}

function ConnectionLog({ projectId, device, close }: { projectId: string; device?: DeviceStatus; close: () => void }) {
  const [range,setRange] = useState({ start:'',end:'' });
  const [query,setQuery] = useState({ ...range, pages:[] as number[] });
  const [rows,setRows] = useState<ConnectionEvent[]>([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const before = query.pages.at(-1);
  const id = device?.deviceId ?? '';
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const list = await scadaApi.connectionEvents(projectId,id,query.start,query.end,before);
        if (active) { setRows(list); setError(''); }
      } catch (err) { if (active) setError(String(err)); }
      finally {
        if (active) {
          setBusy(false);
          if (!before && !query.end) timer = window.setTimeout(refresh,5000);
        }
      }
    };
    setBusy(true);
    void refresh();
    return () => { active=false; window.clearTimeout(timer); };
  }, [projectId,id,query,before]);
  return <DialogSurface wide="full" title={'连接事件日志 · ' + (device?.name ?? '全部设备')} cancel={close}>
    <div className="space-y-3 p-5 text-xs text-zinc-300">
      <form className="flex flex-wrap items-center gap-3" onSubmit={e => {
        e.preventDefault(); setQuery({ ...range,pages:[] });
      }}>
        <label>从 <input type="datetime-local" className={input} value={range.start} max={range.end || undefined} onChange={e => setRange({...range,start:e.target.value})}/></label>
        <label>至 <input type="datetime-local" className={input} value={range.end} min={range.start || undefined} onChange={e => setRange({...range,end:e.target.value})}/></label>
        <button className={action} disabled={busy}>查询</button>
        <button type="button" className={action} onClick={() => {setRange({start:'',end:''});setQuery({start:'',end:'',pages:[]});}}>重置</button>
        {!before && !query.end && <span className="ml-auto text-zinc-500">每 5 秒刷新</span>}
      </form>
      <div className="max-h-[52vh] min-h-44 overflow-auto rounded-lg border border-zinc-700">
        <table className="w-full text-left tabular-nums [&_th]:px-3 [&_th]:py-2 [&_td]:px-3 [&_td]:py-2.5">
          <thead className="sticky top-0 bg-zinc-800 text-zinc-400"><tr><th>发生时间</th><th>设备</th><th>状态变化</th><th>中断时长</th><th>原因</th></tr></thead>
          <tbody>{!busy && !error && rows.map(row => {
            const p=row.payload;
            return <tr key={row.id} className="border-t border-zinc-800 hover:bg-zinc-800/50">
              <td className="whitespace-nowrap">{timestamp(p.occurredAt)}</td>
              <td className="max-w-48 break-all">{p.deviceName}<div className="text-zinc-500">{p.deviceId}</div></td>
              <td className="whitespace-nowrap"><span className="text-zinc-500">{statusLabels[p.from] ?? '—'} → </span>
                <span className={color(p.to)}>{statusLabels[p.to] ?? p.to}</span></td>
              <td>{p.outageMs == null ? '—' : duration(p.outageMs)}</td><td className="max-w-72 break-words">{row.message}</td>
            </tr>;
          })}</tbody>
        </table>
        {(busy || error || !rows.length) && <p className="p-8 text-center text-zinc-400">{busy ? '加载中…' : error || '此时段没有连接事件'}</p>}
      </div>
      <footer className="flex items-center justify-end gap-2">
        <span className="mr-auto text-zinc-500">第 {query.pages.length + 1} 页 · 每页最多 100 条</span>
        <button className={action} disabled={!before || busy} onClick={() => setQuery({...query,pages:query.pages.slice(0,-1)})}>上一页</button>
        <button className={action} disabled={busy || !!error || rows.length < 100} onClick={() => setQuery({...query,pages:[...query.pages,rows[rows.length-1].id]})}>下一页</button>
      </footer>
    </div>
  </DialogSurface>;
}

function Details({ d }: { d: DeviceStatus }) {
  const mqtt = d.protocol === 'mqtt';
  const fins = d.protocol === 'omron_fins';
  const mc = d.protocol === 'mitsubishi_mc';
  const s7 = d.protocol === 'siemens_s7';
  const modbus = isModbus(d?.protocol);
  return <div className="space-y-2 border-t border-zinc-800 bg-black/15 px-4 py-3 text-xs leading-5 text-zinc-400">
    <div className="flex flex-wrap gap-x-5">
      <span>状态开始 {timestamp(d.statusSince)}</span>
      <span>最近有效数据 {timestamp(d.lastSuccess)}</span>
      <span>通信失败 {d.transportErrors}</span>
      {d.retryInMs != null && <span>本次等待 {d.retryInMs} ms</span>}
    </div>
    <div className="flex flex-wrap gap-x-5">
      <span>坏质量 {d.badTags} 点</span>
      <span>{d.protocol==='opc_ua'?'采样更新':mqtt ? '接收消息' : '读取请求'} {d.readRequests}</span>
      <span>写入请求 {d.writeRequests}</span>
      <span>成功 {d.successfulRequests}</span>
      {(mqtt || modbus || s7 || mc || fins) && <>
        <span>{mqtt ? '订阅主题' : '读取块'} {d.blockCount}</span>
        <span>协议异常 {d.exceptions}</span>
        <span>解码错误 {d.decodeErrors}</span>
      </>}
      {(modbus || s7 || mc || fins) && <span>跳过周期 {d.skippedPolls}</span>}
    </div>
    {d.opcua && <div className="flex flex-wrap gap-x-6 rounded-md bg-blue-500/10 px-3 py-2 text-blue-200">
      <strong>OPC UA 订阅</strong><span>监视节点 {d.opcua.monitored} / {d.tagCount}</span>
      <span>发布间隔 {d.opcua.publishingMs || '—'} ms</span><span>重连 {d.reconnects} 次</span><span>异常 {d.exceptions}</span>
    </div>}
    {d.fins && <div className="flex flex-wrap gap-x-6 gap-y-1 rounded-md bg-blue-500/10 px-3 py-2 text-blue-200">
      <strong>Omron {d.fins.cpu} · FINS/{d.fins.transport}</strong>
      <span>节点路由　{d.fins.sna} / {d.fins.sa1||'自动'} / {d.fins.sa2} → {d.fins.dna} / {d.fins.da1||'自动'} / {d.fins.da2}</span>
      <span>GCT {d.fins.gct}</span>
      {d.status!=='offline' && d.fins.peerNode && <span>TCP 对端节点 {d.fins.peerNode}</span>}
      {d.status!=='offline' && d.fins.localPort && <span>本地端口 {d.fins.localPort}</span>}
      <span>{d.fins.wordOrder==='highFirst'?'高字在前':'低字在前'} · 合并上限 {d.fins.maxWords} 字 / {d.fins.maxBits} 位</span>
    </div>}
    {d.mc && <div className="flex flex-wrap gap-x-6 gap-y-1 rounded-md bg-blue-500/10 px-3 py-2 text-blue-200">
      <strong>MELSEC {d.mc.cpu}</strong><span>{d.mc.frame} · {d.mc.transport} · 二进制</span>
      {d.mc.frame==='1E' ? <span>本机直连</span> : <span>网络 {d.mc.networkNo}　PC {d.mc.pcNo}　I/O {d.mc.moduleIo}　站号 {d.mc.stationNo}</span>}
      <span>合并上限 {d.mc.maxWords} 字 / {d.mc.maxBits} 位</span>
    </div>}
    {d.s7 && <div className="flex flex-wrap gap-x-6 gap-y-1 rounded-md bg-blue-500/10 px-3 py-2 text-blue-200">
      <strong>{d.s7.cpu}</strong><span>ISO-on-TCP</span>
      <span>TSAP　{d.s7.localTsap} → {d.s7.remoteTsap}</span>
      <span>请求 PDU　{d.s7.requestedPdu} B</span>
      <span>协商 PDU　{d.status==='offline'||!d.s7.negotiatedPdu?'—':d.s7.negotiatedPdu+' B'}</span>
    </div>}
    {modbus && d.stations && <div className="max-h-52 overflow-auto rounded border border-zinc-700">
      <table className="w-full text-left [&_td]:px-3 [&_td]:py-1 [&_th]:px-3 [&_th]:py-1.5">
        <thead className="sticky top-0 bg-zinc-800 text-zinc-300"><tr><th>从站</th><th>良好 / 总点</th><th>坏质量</th><th>请求</th><th>异常</th><th>最近成功</th><th>最近异常</th></tr></thead>
        <tbody>{Object.values(d.stations).map(s=><tr key={s.unitId} className="border-t border-zinc-800">
          <td className="font-mono text-blue-300">#{s.unitId}</td><td>{s.goodTags} / {s.tagCount}</td>
          <td className={s.badTags?'text-amber-300':''}>{s.badTags}</td><td>{s.requests}</td><td>{s.failures}</td>
          <td>{timestamp(s.lastSuccess)}</td><td className="max-w-64 break-words">{s.lastError ?? '—'}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {d.lastError && <p className="break-all text-amber-300">最近异常 {timestamp(d.lastErrorAt)}　{d.lastError}</p>}
    <p className="text-zinc-500">统计自本次驱动启动，每 2 秒刷新。{d.protocol==='opc_ua'?'订阅中断后自动重建会话和监视项。异常点请核对 NodeId、数据类型和访问权限。':mqtt ? '在线表示已连接 MQTT 服务器，现场数据是否更新请参考最近有效数据时间。' : modbus ? '指定站 2@hr:10　默认站 coil:0　di:0　hr:10　ir:20　hr:10.3（位号）　hr:30/8（文本）' : fins ? '路由按网络 / 节点 / 单元显示。FINS 结束码表示设备已应答，请核对存储区、地址及权限。' : mc ? '按软元件类型和周期合并读取。收到 MC 结束码时请核对帧格式、路由、地址范围和权限。' : s7 ? '按区域、DB 号和周期分组读取。PLC 拒绝访问时请核对权限、绝对地址和数据块长度。' : '仿真状态仅表示本地采集任务状态。'}</p>
  </div>;
}

type Props = { projectId: string; id?: string; editable?: boolean };
export function DeviceDiagnostics({ projectId, id, editable }: Props) {
  const [stats,setStats] = useState<DeviceStatus[]>([]);
  const [error,setError] = useState('');
  const [expanded,setExpanded] = useState('');
  const [filter,setFilter] = useState('');
  const [refresh,setRefresh] = useState(0);
  const [log,setLog] = useState<DeviceStatus | 'all'>();
  const [editing,setEditing] = useState<DeviceStatus>();
  const [message,setMessage] = useState('');
  useEffect(() => {
    let active=true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const data = id ? [await scadaApi.deviceDiagnostics(id,projectId)] : await scadaApi.deviceOverview(projectId);
        if (active) {setStats(data); setError('');}
      } catch (err) {if (active) setError(String(err));}
      finally { if (active) timer=window.setTimeout(poll,2000); }
    };
    void poll();
    return () => { active=false; window.clearTimeout(timer); };
  }, [projectId,id,refresh]);
  const visible = stats.filter(d => [d.deviceId,d.name,d.protocol].some(v => v.toLowerCase().includes(filter.toLowerCase().trim())));
  return <section className={'text-xs text-zinc-300 ' + (id ? 'shrink-0 border-b border-zinc-800' : 'space-y-3')}>
    {!id && <div className="flex flex-wrap items-center gap-3">
      <b className="text-sm text-zinc-100">通信诊断</b>
      {!error && <>
        <span className="text-emerald-400">在线 {stats.filter(d => d.status === 'online').length}</span>
        <span className="text-amber-300">采集异常 {stats.filter(d => d.status === 'degraded').length}</span>
        <span className="text-rose-400">离线或故障 {stats.filter(d => ['offline','fault'].includes(d.status)).length}</span>
      </>}
      <input className={input + ' ml-auto w-48'} placeholder="搜索设备、ID 或协议" value={filter} onChange={e => setFilter(e.target.value)}/>
      <button className={action} onClick={() => setLog('all')}><History size={14}/>全部连接日志</button>
      <button className={action} title="刷新诊断" onClick={() => setRefresh(v => v+1)}><RefreshCw size={14}/></button>
    </div>}
    {error ? <p className="p-3 text-rose-400" role="alert">读取诊断失败 · {error}</p> :
      visible.map(d => {
        const open=expanded===d.deviceId;
        const p=d.offlineAlarm;
        const isDown=d.status==='offline' || d.status==='fault';
        return <div key={d.deviceId} className={'bg-[#1a1c22] ' + (id ? '' : 'rounded-lg border border-zinc-800')}>
          <div className="flex flex-wrap items-center gap-3 px-4 py-2.5">
            <button className="flex min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-2 text-left tabular-nums hover:text-white"
              aria-expanded={open} title={'查看通信详情 · ' + d.name} onClick={() => setExpanded(open ? '' : d.deviceId)}>
              <span className="flex min-w-40 max-w-64 items-center gap-2">
                <Activity size={15} className={color(d.status) + ' shrink-0'}/>
                <span className="truncate"><b className="font-medium text-zinc-100">{d.name}{id && ' · 通信诊断'}</b>
                  {!id && <span className="mt-1 block truncate font-mono text-[11px] text-zinc-500">{d.deviceId} · {d.protocol}</span>}</span>
              </span>
              <span className={'min-w-16 ' + color(d.status)}>{statusLabels[d.status] ?? d.status}</span>
              <span>正常 {d.goodTags}/{d.tagCount} 点</span>
              {(isModbus(d.protocol)||d.protocol==='siemens_s7'||d.protocol==='mitsubishi_mc'||d.protocol==='omron_fins') && <><span>响应 {d.lastRttMs == null ? '—' : d.lastRttMs + ' ms'}</span><span>超时 {d.timeouts}</span></>}
              {d.protocol !== 'simulator' && <span>重连 {d.reconnects}</span>}
              {isDown && d.statusSince && <span className="text-rose-300">已中断 {duration(Date.now()-Date.parse(d.statusSince))}</span>}
              <span className="ml-auto flex items-center gap-1 text-zinc-400">{open ? '收起' : '详情'}<ChevronDown size={14} className={open ? 'rotate-180' : ''}/></span>
            </button>
            {d.alarmActive && <b className="text-rose-400">离线报警中</b>}
            {isDown && p.enabled && !d.alarmActive && <span className="text-amber-300">报警延时中</span>}
            <button className={editable ? action : 'text-zinc-400'} disabled={!editable} onClick={() => {setMessage('');setEditing(d);}}>
              离线报警 · {p.enabled ? levels[p.severity] + ' ' + p.delaySecs + ' s' : '关闭'}
            </button>
            <button className={action} onClick={() => setLog(d)}><History size={14}/>连接日志</button>
          </div>
          {open && <Details d={d}/>}
        </div>;
      })}
    {!id && !error && !visible.length && <p className="p-6 text-center text-zinc-500">没有匹配的设备</p>}
    {message && <p className="px-4 py-1.5 text-blue-300" role="status">{message}</p>}
    {log && <ConnectionLog projectId={projectId} device={log==='all' ? undefined : log} close={() => setLog(undefined)}/>}
    {editing && <PolicyEditor projectId={projectId} device={editing} close={() => setEditing(undefined)} saved={() => {
      setMessage(editing.name + ' 的离线报警设置已保存');
      setEditing(undefined); setRefresh(v => v+1);
      void useTagStore.getState().loadMetadata().catch(() => setMessage('已保存，请刷新设备配置。'));
    }}/>}
  </section>;
}

