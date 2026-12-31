import { useEffect, useState, type FormEvent } from 'react';
import { connection, scadaApi } from '../../transport/api';
import type { Project, HistoryGroup, HistoryUsage } from '../../types/scada';
import { DialogSurface, dialogInput, dialogPrimary } from '../common/DialogHost';
import { dialogs } from '../common/dialogs';
import { ArchivePanel } from './ArchivePanel';

const size = (n:number) => n >= 2**30 ? (n/2**30).toFixed(2)+' GiB' : n >= 2**20 ? (n/2**20).toFixed(2)+' MiB'
  : n >= 1024 ? (n/1024).toFixed(1)+' KiB' : n+' B';

export function ArchiveCapacity({ project, groups, close, save }: {
  project: Project; groups: HistoryGroup[]; close: () => void; save: (settings:Project['settings']) => Promise<void>;
}) {
  const [rows,setRows] = useState<HistoryUsage[]>();
  const [revision,refresh] = useState(0);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const { settings } = project;
  const budget = (settings.archiveBudgetMiB ?? 0) * 2**20;
  const [expanded,expand] = useState<string>();
  const [query,search] = useState('');
  useEffect(()=>{
    const ctl = new AbortController();
    scadaApi.historyUsage(ctl.signal).then(data=>{if(!ctl.signal.aborted) setRows(data);})
      .catch(e=>{if(!ctl.signal.aborted)setError(String(e));});
    return ()=>ctl.abort();
  },[revision]);
  const list = [...groups, {id:'',name:'未分组及已移除',tagIds:[],retentionDays:settings.retentionDays ?? 0}]
    .map(g=>({...g,points:0,bytes:0,members:[] as HistoryUsage[]}));
  const owners = new Map(list.flatMap(g=>g.tagIds.map(id=>[id,g] as const)));
  let bytes=0, points=0;
  for (const row of rows ?? []) {
    const group=owners.get(row.tagId) ?? list[list.length-1];
    group.members.push(row);
    group.bytes+=row.bytes;
    group.points+=row.points;
    bytes+=row.bytes;
    points+=row.points;
  }
  const submit=async(e:FormEvent<HTMLFormElement>)=>{
    e.preventDefault();
    const data=new FormData(e.currentTarget);
    const retentionDays=Number(data.get('days'));
    setBusy(true);
    try {
      if (retentionDays && (!settings.retentionDays || retentionDays<settings.retentionDays) &&
          !await dialogs.decide('沿用工程默认值的历史数据将仅保留最近 '+retentionDays+' 天。过期记录会被清理，无法撤销。','缩短默认保留期','确认缩短',true)) return;
      await save({...settings,retentionDays,diskWarningPercent:Number(data.get('warning')),archiveBudgetMiB:Number(data.get('budget'))});
      close();
    }catch(e){setError(String(e));}finally{setBusy(false);}
  };
  return <DialogSurface wide="full" title="归档容量管理" cancel={()=>!busy && close()}>
    <div className="space-y-4 p-5 text-xs text-zinc-300">
      <ArchivePanel projectId={project.id}/>
      <div className="flex flex-wrap items-center gap-4 rounded-xl bg-zinc-950/40 p-4">
        <span>工程历史估算 <strong className="ml-2 text-lg text-blue-300">{rows ? size(bytes) : '—'}</strong></span>
        <span>{rows ? points.toLocaleString()+' 条 · '+rows.length+' 个变量' : error ? '未取得统计' : '正在统计…'}</span>
        <span className={budget && bytes>=budget ? 'text-amber-300' : ''}>{budget ?
          (bytes>=budget?'超过预算 · ':'预算 ') + size(budget) + (rows?' · '+(bytes/budget*100).toFixed(1)+'%':'') : '未设置工程预算'}</span>
        <button className="ml-auto text-blue-300" disabled={!rows && !error} onClick={()=>{setRows(undefined);setError('');refresh(n=>n+1);}}>重新统计</button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <input className={dialogInput+' max-w-72'} placeholder="按变量 ID 查找占用" value={query} onChange={e=>search(e.target.value)}/>
        <span>展开历史组可按容量从大到小查看变量，搜索不改变组内总计。</span>
      </div>
      <div className="max-h-[35vh] overflow-auto rounded-lg border border-zinc-700">
        <table className="w-full text-left [&_td]:p-3 [&_th]:p-3">
          <thead className="sticky top-0 bg-zinc-800"><tr><th>历史组 / 变量</th><th>记录数</th><th>估算容量</th><th>占比</th><th>保留期</th></tr></thead>
          <tbody>{list.flatMap(g=>[
            <tr key={g.id} className="border-t border-zinc-800">
              <td><button disabled={!g.members.length} className="text-blue-300" onClick={()=>expand(expanded===g.id?undefined:g.id)}>{g.members.length ? expanded===g.id?'▾ ':'▸ ':''}{g.name}</button></td>
              <td>{g.points.toLocaleString()}</td><td>{size(g.bytes)}</td>
              <td><div className="flex items-center gap-2"><progress className="w-24 accent-blue-500" value={g.bytes} max={bytes || 1}/>{(100*g.bytes/(bytes || 1)).toFixed(1)}%</div></td>
              <td>{g.retentionDays ? g.retentionDays+' 天' : '永久'}</td>
            </tr>,
            ...(expanded===g.id || query.trim() ? g.members.filter(r=>r.tagId.toLowerCase().includes(query.trim().toLowerCase())).sort((a,b)=>b.bytes-a.bytes).map(r=><tr key={g.id+'/'+r.tagId} className="bg-black/20 font-mono text-zinc-400">
              <td className="indent-4">{r.tagId}</td><td>{r.points.toLocaleString()}</td><td colSpan={3}>{size(r.bytes)}</td>
            </tr>) : [])
          ])}</tbody>
        </table>
      </div>
      <p>按需统计已入库记录，估算值不含索引和待传队列。工程预算仅在此页提示，超预算不会停采或提前删除数据。</p>
      {connection.user?.role==='admin' && <form onSubmit={submit} className="grid gap-3 border-t border-zinc-700 pt-4 sm:grid-cols-3">
        <label>工程预算 (MiB) · 0 不限<input className={'mt-2 '+dialogInput} required type="number" min={0} max={1000000000} name="budget" defaultValue={settings.archiveBudgetMiB ?? 0}/></label>
        <label>本地磁盘预警 (%)<input className={'mt-2 '+dialogInput} required type="number" min={1} max={100} name="warning" defaultValue={settings.diskWarningPercent ?? 85}/></label>
        <label>默认保留天数 · 0 永久<input className={'mt-2 '+dialogInput} required type="number" min={0} max={36500} name="days" defaultValue={settings.retentionDays ?? 0}/></label>
        <div className="flex items-center justify-between gap-3 sm:col-span-3"><span>各组保留期在归档配置中修改。磁盘预警会加快清理已过期的记录。</span>
          <button disabled={busy} type="submit" className={dialogPrimary}>保存存储设置</button></div>
      </form>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
    </div>
  </DialogSurface>;
}
