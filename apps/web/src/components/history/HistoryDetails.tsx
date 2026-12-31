import { useEffect, useRef, useState } from 'react';
import { DialogSurface, dialogCancel, dialogInput, dialogPrimary } from '../common/DialogHost';
import { scadaApi } from '../../transport/api';
import { downloadCsv } from '../../transport/csv';
import type { HistoryCursor, HistoryFilter, TagDefinition, TagPoint, TagQuality } from '../../types/scada';

export function localTime(ms = Date.now()) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset()*60000).toISOString().slice(0,19);
}

const qualities = { good: '良好', uncertain: '不确定', bad: '异常' };
export const qualityOptions = Object.entries(qualities).map(([k,v])=><option key={k} value={k}>{v}</option>);

export function PointTable({rows,remove}:{rows:TagPoint[];remove?:(i:number)=>void}) {
  return <div className="max-h-[40vh] min-h-28 overflow-auto rounded-lg border border-zinc-700">
    <table className="w-full text-left [&_td]:px-3 [&_td]:py-2 [&_th]:p-3">
      <thead className="sticky top-0 bg-zinc-800 text-zinc-300"><tr>
        <th>变量 ID</th><th>时间 (UTC)</th><th>工程值</th><th>质量</th>{remove && <th>操作</th>}
      </tr></thead>
      <tbody>{rows.map((p,i)=><tr className="border-t border-zinc-800 font-mono hover:bg-white/5" key={i}>
        <td className="max-w-52 break-all">{p.tagId}</td>
        <td className="whitespace-nowrap">{p.ts}</td>
        <td className="max-w-64 break-all whitespace-pre-wrap text-blue-200">{p.value===null?'—':String(p.value)}</td>
        <td className={p.quality==='good'?'text-emerald-400':p.quality==='bad'?'text-red-300':'text-amber-300'}>{qualities[p.quality]}</td>
        {remove && <td><button type="button" className="text-red-300" onClick={()=>remove(i)}>移除</button></td>}
      </tr>)}</tbody>
    </table>
    {!rows.length && <p className="p-6 text-center text-zinc-400">{remove?'请添加记录或导入 CSV 文件':'当前条件下没有历史记录'}</p>}
  </div>;
}

export interface HistoryProps { tags: TagDefinition[]; initialIds: string[]; close:()=>void }

export function HistoryDetails({tags,initialIds,close}: HistoryProps) {
  const [ids,setIds]=useState(()=>initialIds.slice(0,8));
  const [search,setSearch]=useState('');
  const [start,setStart]=useState(()=>localTime(Date.now()-3600000));
  const [end,setEnd]=useState(()=>localTime());
  const [quality,setQuality]=useState<TagQuality|''>('');
  const [result,setResult]=useState<{rows:TagPoint[]; next:HistoryCursor|null; pages:(HistoryCursor|null)[]}>();
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const ctl=useRef<AbortController|null>(null);
  useEffect(()=>()=>ctl.current?.abort(),[]);
  const visible=tags.filter(t=>(t.id+' '+t.name).toLowerCase().includes(search.trim().toLowerCase()));
  const toggle=(id:string)=>setIds(ids.includes(id)?ids.filter(x=>x!==id):[...ids,id]);
  const manual=search.trim();
  const canAdd=manual && ids.length<8 && !ids.includes(manual) && !manual.includes('/') && !tags.some(t=>t.id===manual);
  const run=async(pages:(HistoryCursor|null)[]=[null],download=false)=>{
    const controller=new AbortController();
    ctl.current=controller;
    setError('');
    setBusy(download?'导出中…':'查询中…');
    try {
      if (!ids.length || ids.length>8) throw Error('请选择 1–8 个变量');
      if (!start || !end || Date.parse(start)>=Date.parse(end)) throw Error('请检查起止时间');
      const query:HistoryFilter={tagIds:ids,start:new Date(start).toISOString(),end:new Date(end).toISOString(),quality:quality || undefined};
      if (download) {
        await downloadCsv('history-'+start.replace(/:/g,'-')+'.csv',()=>scadaApi.exportHistory(query,controller.signal),controller.signal);
      } else {
        const data=await scadaApi.historyDetails(query,pages[pages.length-1],controller.signal);
        setResult({...data,pages});
      }
    }catch(e){if(!controller.signal.aborted && !(e instanceof DOMException && e.name==='AbortError'))setError(String(e));}
    finally {setBusy('');}
  };
  return <DialogSurface title="历史明细与导出" wide="full" cancel={close}>
    <div className="space-y-4 p-5 text-xs text-zinc-300">
      <fieldset disabled={!!busy} onChange={()=>setResult(undefined)} className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <span>变量 · {ids.length} / 8</span>
          <input className={dialogInput+' max-w-48'} placeholder="筛选 ID 或名称" value={search} onChange={e=>setSearch(e.target.value)}/>
          <select className={dialogInput+' max-w-72'} aria-label="添加查询变量" value="" disabled={ids.length>=8} onChange={e=>toggle(e.target.value)}>
            <option value="" disabled>添加查询变量</option>
            {visible.filter(t=>!ids.includes(t.id)).map(t=><option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}
          </select>
          {canAdd && <button title="也可输入已移除变量的完整 ID" className="text-blue-300" onClick={()=>{toggle(manual);setSearch('');setResult(undefined);}}>按 ID 添加</button>}
          <button onClick={()=>{setIds([]);setResult(undefined);}} className="text-blue-300">清空选择</button>
          <span className="ml-auto text-zinc-400">按变量和时间排序 · 每页 100 条</span>
        </div>
        <div className="flex flex-wrap gap-2">{ids.map(id=><button className="rounded border border-blue-400/20 bg-blue-500/10 px-2 py-1 text-blue-200" key={id} onClick={()=>{toggle(id);setResult(undefined);}}>{id} ×</button>)}</div>
        <div className="flex flex-wrap items-end gap-2">
          <label>开始（本地时间）<input type="datetime-local" step="1" className={'mt-1 '+dialogInput} value={start} onChange={e=>setStart(e.target.value)}/></label>
          <label>结束（本地时间）<input type="datetime-local" step="1" className={'mt-1 '+dialogInput} value={end} onChange={e=>setEnd(e.target.value)}/></label>
          <label>质量<select name="quality" className={'mt-1 '+dialogInput} value={quality} onChange={e=>setQuality(e.target.value as TagQuality|'')}>
            <option value="">所有质量</option>{qualityOptions}</select></label>
          <button className={dialogPrimary} onClick={()=>void run()}>查询明细</button>
          <button className={dialogCancel} onClick={()=>void run([null],true)}>导出全部匹配 CSV</button>
        </div>
      </fieldset>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {result ? <><PointTable rows={result.rows}/>
        <footer className="flex items-center justify-end gap-3">
          <span className="mr-auto">第 {result.pages.length} 页 · 本页 {result.rows.length} 条</span>
          <button disabled={!!busy||result.pages.length===1} className="text-blue-300 disabled:text-zinc-500" onClick={()=>void run(result.pages.slice(0,-1))}>上一页</button>
          <button disabled={!!busy||!result.next} className="text-blue-300 disabled:text-zinc-500" onClick={()=>void run([...result.pages,result.next])}>下一页</button>
        </footer></> : <p className="rounded-lg bg-black/20 p-5 text-center text-zinc-400">默认带入当前选择或组内前 8 个变量。导出使用相同筛选条件，包含全部匹配的原始记录。</p>}
      {busy && <button className="text-blue-300" onClick={()=>ctl.current?.abort()}>{busy} 取消</button>}
    </div>
  </DialogSurface>;
}
