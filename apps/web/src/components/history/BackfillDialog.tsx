import { useState, type FormEvent } from 'react';
import { DialogSurface, dialogCancel, dialogInput, dialogPrimary } from '../common/DialogHost';
import { dialogs } from '../common/dialogs';
import { csvRows } from '../../transport/csv';
import { scadaApi } from '../../transport/api';
import type { TagDefinition, TagPoint, TagValue } from '../../types/scada';
import { localTime, PointTable, qualityOptions, type HistoryProps } from './HistoryDetails';

function parseValue(t:TagDefinition, text:string, bad:boolean):TagValue {
  if (bad && text==='') return null;
  const v=text.trim();
  if (t.dataType==='string' || t.dataType==='datetime') return text;
  if (t.dataType==='bool') {
    if (/^(true|1)$/i.test(v)) return true;
    if (/^(false|0)$/i.test(v)) return false;
    throw Error('布尔值应填 true、false、1 或 0');
  }
  if (!t.processing?.length && !t.numeric?.scale && /^(u?int)/.test(t.dataType)) {
    if (!/^[+-]?\d+$/.test(v)) throw Error('需要整数');
    if (t.dataType.endsWith('64')) return v;
    if (!Number.isSafeInteger(Number(v))) throw Error('整数超出范围');
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(Number(v))) throw Error('工程值格式无效');
  return Number(v);
}

export function BackfillDialog({tags,initialIds,close}:HistoryProps) {
  const available=tags.filter(t=>t.archive && t.dataType!=='struct');
  const [points,setPoints]=useState<TagPoint[]>([]);
  const [reason,setReason]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [tagId,select]=useState(()=>available.find(t=>initialIds.includes(t.id))?.id ?? available[0]?.id ?? '');
  const tag=available.find(t=>t.id===tagId);

  function stage(rows:string[][]) {
    try {
      if(!rows.length || rows.length+points.length>500) throw Error('每批限 1–500 条');
      const byId=new Map(available.map(t=>[t.id,t]));
      const next=rows.map((row,i):TagPoint=>{
        try {
          const [id,ts,value,q]=row;
          if(row.length!==4) throw Error('应有 4 列');
          const t=byId.get(id);
          if(!t) throw Error('变量不存在或未开启归档 · '+id);
          if(!/(Z|[+-]\d\d:\d\d)$/i.test(ts) || !Number.isFinite(Date.parse(ts))) throw Error('时间应为包含时区的 ISO 日期时间');
          if(q!=='good' && q!=='bad' && q!=='uncertain') throw Error('未知质量码');
          return {tagId:id,ts,value:parseValue(t,value,q==='bad'),quality:q};
        } catch(e) { throw Error('第 '+(i+1)+' 条 · '+String(e)); }
      });
      const all=[...points,...next];
      if(new Set(all.map(p=>p.tagId+'/'+p.ts)).size!==all.length) throw Error('同一变量存在重复时间点');
      setPoints(all);
      setError('');
    } catch(e){ setError(String(e)); }
  }
  function manual(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data=new FormData(e.currentTarget);
    stage([[tagId,new Date(String(data.get('time'))).toISOString(),String(data.get('value')),String(data.get('quality'))]]);
  }
  async function load(file:File) {
    setBusy(true);
    try {
      if(file.size>1500000) throw Error('CSV 文件请控制在 1.5 MB 内');
      const rows=csvRows((await file.text()).replace(/^\uFEFF/,''));
      if(rows.shift()?.join(',')!=='tag_id,timestamp_utc,value,quality') throw Error('表头应为 tag_id,timestamp_utc,value,quality');
      stage(rows);
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  async function save() {
    setBusy(true);
    try {
      const res=await scadaApi.backfillHistory(points,reason.trim());
      close();
      void dialogs.notice('已写入 '+res.inserted+' 条历史记录。可在历史明细中查询。','补录完成');
    }catch(e){setError(String(e));}finally{setBusy(false);}
  }
  return <DialogSurface wide="full" title="历史补录" cancel={()=>!busy && close()}>
    <div className="space-y-4 p-5 text-xs text-zinc-300">
      <p className="rounded-lg bg-amber-500/10 px-3 py-2 leading-5 text-amber-200">只写入已开启归档变量的历史工程值，不影响实时值与报警。时间须在保留期内，重复时间点或无效数据将取消整批写入。</p>
      <form onSubmit={manual}>
        <fieldset disabled={busy} className="flex flex-wrap items-end gap-2">
          <label className="min-w-48 flex-1">变量<select className={'mt-1 '+dialogInput} value={tagId} onChange={e=>select(e.target.value)}>{available.map(t=>
            <option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}</select></label>
          <label>本地时间<input name="time" className={'mt-1 '+dialogInput} type="datetime-local" required step="0.001" defaultValue={localTime(Date.now()-60000)}/></label>
          <label className="w-36">工程值 · {tag?.dataType}<input name="value" className={'mt-1 '+dialogInput}/></label>
          <label>质量<select className={'mt-1 '+dialogInput} name="quality">{qualityOptions}</select></label>
          <button className={dialogCancel} type="submit" disabled={!tag}>加入预览</button>
        </fieldset>
      </form>
      <div className="flex flex-wrap items-center gap-3">
        <label className="cursor-pointer rounded border border-blue-400/40 px-3 py-2 text-blue-300">导入 CSV
          <input type="file" className="sr-only" disabled={busy} accept=".csv,text/csv" onChange={e=>{
            const file=e.target.files?.[0];e.target.value='';if(file)void load(file);
          }}/></label>
        <span>UTF-8 表头 <code className="text-zinc-100">tag_id,timestamp_utc,value,quality</code> · 时间示例 2026-01-02T03:00:00Z</span>
        <span className="ml-auto">{points.length} / 500 条</span>
      </div>
      <PointTable rows={points} remove={busy?undefined:i=>setPoints(points.filter((_,k)=>i!==k))}/>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <footer className="flex items-center gap-3">
        <input disabled={busy} className={dialogInput+' flex-1'} maxLength={200} placeholder="填写补录原因，将记入操作审计" value={reason} onChange={e=>setReason(e.target.value)}/>
        <button disabled={busy} className={dialogCancel} onClick={close}>取消</button>
        <button disabled={busy || !points.length || !reason.trim()} className={dialogPrimary} onClick={()=>void save()}>提交补录</button>
      </footer>
    </div>
  </DialogSurface>;
}
