import {useEffect,useState} from 'react';
import {useTagStore} from '../../stores/useTagStore';
import {scadaApi} from '../../transport/api';
import {isNumeric} from '../../tagNumbers';
import type {TrendReport} from '../../types/scada';
import {TrendChart,formatValue,colors} from '../history/TrendChart';
import type {OperationPanel} from './panels';

const select='min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-slate-200';
const recent=(minutes:number)=>{
  const end=Date.now();
  return {start:end-minutes*60000,end,minutes};
};

export function PanelTrends({panel,initial}:{panel:OperationPanel;initial?:string}) {
  const tags=useTagStore(s=>s.definitions);
  const ids=[...new Set(panel.fields.map(f=>f.tagId))].filter(id=>tags[id] && (isNumeric(tags[id])||tags[id].dataType==='bool'));
  const [selected,setSelected]=useState(initial);
  const id=selected && ids.includes(selected) ? selected : ids.find(k=>tags[k].archive && isNumeric(tags[k]))
    ?? ids.find(k=>tags[k].archive) ?? ids[0];
  const [other,setOther]=useState('');
  const compare=other!==id && ids.includes(other) ? other : '';
  const [range,setRange]=useState(()=>recent(15));
  const [report,setReport]=useState<TrendReport>();
  const [error,setError]=useState('');
  const shared=!compare || (tags[id]?.unit===tags[compare]?.unit && tags[id]?.dataType===tags[compare]?.dataType);
  useEffect(()=>{
    if(!id) return;
    const ctl=new AbortController();
    const timer=window.setTimeout(()=>{
      ctl.abort();
      setError('历史查询超时，请缩短时间范围或重试');
    },15000);
    setReport(undefined);
    setError('');
    void scadaApi.queryTrends({tagIds:compare?[id,compare]:[id],mode:'minmax',maxPoints:1000,
      start:new Date(range.start).toISOString(),end:new Date(range.end).toISOString()},ctl.signal)
      .then(data=>{if(!ctl.signal.aborted) setReport(data);})
      .catch(e=>{if(!ctl.signal.aborted) setError(String(e));})
      .finally(()=>window.clearTimeout(timer));
    return ()=>{window.clearTimeout(timer);ctl.abort();};
  },[id,compare,range]);
  if(!id) return <p className="p-5 text-slate-400">设备尚未绑定数值或开关量测点。</p>;
  const option=(key:string)=><option value={key} key={key}>{tags[key].name} · {key}</option>;
  return <div className="space-y-3">
    <div className="flex flex-wrap gap-3">
      <select className={select} aria-label="趋势测点" value={id} onChange={e=>setSelected(e.target.value)}>{ids.map(option)}</select>
      <select className={select} aria-label="对比测点" value={compare} onChange={e=>setOther(e.target.value)}>
        <option value="">添加对比测点</option>{ids.filter(k=>k!==id).map(option)}
      </select>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      {[15,60,360,1440].map(m=><button key={m} aria-pressed={range.minutes===m}
        className="rounded-md border border-slate-700 px-3 py-1.5 text-slate-300 aria-pressed:border-sky-600 aria-pressed:bg-sky-950 aria-pressed:text-sky-200"
        onClick={()=>setRange(recent(m))}>{m===15?'近 15 分钟':'近 '+m/60+' 小时'}</button>)}
      <button className="ml-auto text-sky-300" onClick={()=>setRange(range.minutes ? recent(range.minutes) : {...range})}>刷新</button>
    </div>
    <p className="text-xs text-slate-400">{new Date(range.start).toLocaleString()} — {new Date(range.end).toLocaleString()}
      {shared ? ' · 拖动放大' : ' · 按各自范围归一化至 0–100%'}</p>
    {[id,compare].filter(k=>k && !tags[k].archive).map(k=><p key={k} className="text-xs text-amber-300">{k} 未启用归档，仅查询已有历史。</p>)}
    {error ? <p role="alert" className="text-rose-300">{error}</p> : !report ? <p>正在查询历史数据…</p> :
      <><TrendChart report={report} shared={shared} zoom={(start,end)=>setRange({start,end,minutes:0})}/>
        {report.series.map(({tagId,stats},i)=><div key={tagId} className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-300">
          <strong style={{color:colors[i]}}>{tagId} {tags[tagId]?.unit}</strong>
          <span>有效 {stats.validCount} / {stats.count}</span>
          <span>最低 {formatValue(stats.min)}</span><span>最高 {formatValue(stats.max)}</span>
          <span>平均 {formatValue(stats.avg)}</span>
        </div>)}
      </>}
  </div>;
}
