import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { AlarmGroupMeta, GroupReport } from '../../types/scada';
import { scadaApi } from '../../transport/api';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { alarmTree } from './groups';
import { DialogSurface } from '../common/DialogHost';

const cell='px-3 py-2 text-right tabular-nums';
const stamp=(value:number|string)=>new Date(value).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
export function GroupAnalysis({groups,selected,close}:{groups:AlarmGroupMeta[];selected:string;close:()=>void}){
  const [id,setId]=useState(selected);
  const [hours,setHours]=useState(24);
  const [refresh,setRefresh]=useState(0);
  const [report,setReport]=useState<GroupReport>();
  const [error,setError]=useState('');
  const rows=useMemo(()=>alarmTree(groups).rows,[groups]);
  const rules=useAlarmStore(s=>s.rules);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');setReport(undefined);
    scadaApi.groupReport(hours,controller.signal).then(next=>{if(!controller.signal.aborted)setReport(next);})
      .catch(e=>{if(!controller.signal.aborted)setError(String(e));});
    return ()=>controller.abort();
  },[hours,refresh]);
  const current=rows.find(row=>row.group.id===id);
  const group=current?.group;
  const data=group?report?.groups[group.id]:report?.all;
  const secs=group?.policy?.windowSecs??60;
  const start=Date.parse(report?.start??'');
  const width=hours*150000;
  const max=Math.max(1,...data?.bins??[]);
  const choices=[{key:'all',path:'全工程',value:report?.all},...rows.map(r=>({key:r.group.id,path:r.path,value:report?.groups[r.group.id]}))];
  return <DialogSurface wide="full" title="报警组统计与频次分析" cancel={close}>
    <div className="space-y-4 p-5 text-xs text-zinc-300">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="统计报警组" className="mr-auto max-w-80 rounded border border-zinc-700 bg-zinc-900 px-3 py-2" value={id} onChange={e=>setId(e.target.value)}>
          {choices.map(c=><option key={c.key} value={c.key}>{c.path}</option>)}
        </select>
        {[1,24,168,720].map(h=><button key={h} className={'rounded px-3 py-2 '+(h===hours?'bg-blue-600 text-white':'bg-zinc-800')} onClick={()=>setHours(h)}>
          近 {h<=24?h+' 小时':h/24+' 天'}</button>)}
        <button className="flex items-center gap-1 rounded border border-zinc-700 px-3 py-2" onClick={()=>setRefresh(v=>v+1)}><RefreshCw size={13}/>刷新</button>
      </div>
      {error?<p role="alert" className="text-rose-300">{error}</p>:!data||!report?<p>正在统计…</p>:<>
        <div className="grid grid-cols-3 gap-2 md:grid-cols-6">
          {[['触发次数',data.total],['一级报警',data.critical],['仍在活动',data.active],['待确认',data.unacked],[secs+' 秒峰值',data.peak],['风暴开始次数',data.stormStarts]].map(([k,v])=>
            <div key={k} className="rounded-lg border border-zinc-700/70 bg-zinc-900 p-3"><p>{k}</p><b className="mt-2 block text-xl tabular-nums text-white">{v}</b></div>)}
        </div>
        <div className="grid gap-3 md:grid-cols-[1.45fr_1fr]">
          <div className="rounded-lg border border-zinc-700 p-4">
            <div className="flex justify-between"><b>触发频次 · 每格 {width>=3600000?width/3600000+' 小时':width/60000+' 分钟'}</b>
              <span className="text-sky-300">{(data.total/hours).toFixed(2)} 次 / 小时</span></div>
            <div className="mt-5 flex h-32 items-end gap-1.5">
              {data.bins.map((v,i)=><div key={i} title={stamp(start+i*width)+' – '+stamp(start+(i+1)*width)+' · '+v+' 次'}
                className={'relative min-w-0 flex-1 rounded-t-sm '+(!v?'bg-zinc-700':v===max?'bg-amber-400':'bg-sky-500')}
                style={{height:v?Math.max(4,Math.round(v/max*86))+'%':'2px'}}>
                {v>0 && <span className="absolute -top-4 left-1/2 -translate-x-1/2 text-[10px]">{v}</span>}
              </div>)}
            </div>
            <div className="mt-2 flex justify-between text-zinc-400"><span>{stamp(start)}</span><span>{stamp(report.end)}</span></div>
          </div>
          <div className="max-h-60 space-y-3 overflow-auto rounded-lg border border-zinc-700 p-4">
            <b>高频报警 · 前 10 条</b>
            {!data.top.length && <p className="text-zinc-500">本时段暂无报警</p>}
            {data.top.map(([key,n])=><div key={key} title={key}>
              <div className="flex gap-2"><span className="mr-auto truncate">{rules.find(r=>r.id===key)?.name??key}</span><span>{n} 次 · {(n/data.total*100).toFixed(1)}%</span></div>
              <div className="mt-1 h-1 rounded bg-zinc-800"><div className="h-full rounded bg-blue-400" style={{width:n/data.top[0][1]*100+'%'}}/></div>
            </div>)}
          </div>
        </div>
        <div className="max-h-52 overflow-auto rounded-lg border border-zinc-700">
          <table className="w-full whitespace-nowrap"><thead className="sticky top-0 bg-zinc-800"><tr>
            {['报警组','触发','活动','待确认','一级','风暴次数','风暴检测'].map((h,i)=><th key={h} className={i?cell:'px-3 text-left'}>{h}</th>)}
          </tr></thead><tbody>
          {choices.map(({key,path,value:m})=>{
            const p=groups.find(g=>g.id===key)?.policy;
            return m && <tr key={key} className={'border-t border-zinc-800 '+(key===id?'bg-blue-950/50':'hover:bg-zinc-800')}>
              <td className="px-3 py-2"><button onClick={()=>setId(key)} className="text-sky-300">{path}</button></td>
              {[m.total,m.active,m.unacked,m.critical,m.stormStarts].map((v,i)=><td key={i} className={cell}>{v}</td>)}
              <td className={cell}>{key==='all'?'按组检测':report.storms[key]?<b className="text-rose-300">风暴中</b>:p?.stormEnabled===false?'已关闭':(p?.windowSecs??60)+' 秒 / '+(p?.stormCount??10)+' 次'}</td>
            </tr>;
          })}
          </tbody></table>
        </div>
        <p className="leading-5 text-zinc-400">按触发时间统计，状态截至 {stamp(report.end)}。父组包含子组，组间可能重叠，全工程按事件去重。风暴次数按触发时记录，峰值按当前窗口计算。</p>
      </>}
    </div>
  </DialogSurface>;
}
