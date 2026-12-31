import {memo, useContext, useEffect, useId, useMemo, useState} from 'react';
import {useTagStore} from '../../stores/useTagStore';
import {scadaApi} from '../../transport/api';
import type {CanvasNode, TagPoint} from '../../types/scada';
import {RuntimeMode} from '../runtime/RuntimeCanvas';
import {windows, windowLabel, numericPoint} from './dashboard';
import {LiveSeries, mergeSeries, plotSeries, type Sample} from './timeSeries';
import {subscribeDisplayTick} from '../runtime/displayClock';

const time = (t: number) => new Date(t).toTimeString().slice(0,8);

const Curves = memo(function Curves({plot,gradient,color}:{
  plot:ReturnType<typeof plotSeries>;gradient:string;color:string;
}) {
  return plot?.lines.map(group => {
    const path = 'M'+group.map(p=>p.x.toFixed(2)+','+p.y.toFixed(2)).join(' L');
    return <g key={group[0].ts}>
      <path d={path+' V100 H'+group[0].x+' Z'} fill={'url(#'+gradient+')'}/>
      <path d={path} fill="none" stroke={color} vectorEffect="non-scaling-stroke" strokeWidth="2.5" strokeLinejoin="round"/>
    </g>;
  }) ?? null;
});

export const TrendSymbol = memo(function TrendSymbol({node, point, preview, interactive}: {
  node: CanvasNode; point?: TagPoint; preview: boolean; interactive: boolean;
}) {
  const id = node.tagId ?? '';
  const mode = useContext(RuntimeMode);
  const definition = useTagStore(s => s.definitions[id]);
  const buffer = useMemo(()=>new LiveSeries(),[id,preview]);
  const initial = Number(node.props.windowSecs);
  const [override,setOverride] = useState<number>();
  const seconds = (!mode?.display ? override : undefined) ?? (windows.includes(initial) ? initial : 60);
  const [now,setNow] = useState(Date.now);
  const [history,setHistory] = useState<Sample[]>([]);
  const [recent,setRecent] = useState<Sample[]>([]);
  const [failed,setFailed] = useState(false);
  const [cursor,setCursor] = useState<number>();
  const gradient = useId();
  const archived = !!mode?.online && !preview && !!definition?.archive;
  const decimals = Math.min(8,Math.max(0,Number(node.props.decimals ?? definition?.numeric?.decimals ?? 2) || 0));
  const color = String(node.props.lineColor ?? '#38bdf8');
  const label = String(node.props.label ?? node.name);
  const value = numericPoint(point);
  const unit = String(node.props.unit || definition?.unit || '');
  const canBrowse = interactive && !!mode?.online && !mode.display;

  useEffect(() => {
    if (preview || !id) return;
    const ingest = (live:Sample[] | undefined) => {
      if (live) buffer.append(live);
    };
    ingest(useTagStore.getState().trends[id]);
    const detach = useTagStore.subscribe((state,before)=>{
      if (state.trends[id]!==before.trends[id]) ingest(state.trends[id]);
    });
    return detach;
  },[preview,id,buffer]);

  useEffect(()=>{
    if (preview || !id) return;
    return subscribeDisplayTick(now=>{
      setNow(now);
      setRecent(buffer.snapshot(now,seconds));
    });
  },[preview,id,seconds,buffer]);

  useEffect(() => {
    setHistory([]);
    setFailed(false);
    if (!archived || !id) return;
    const ctl = new AbortController();
    const timeout = window.setTimeout(()=>{
      ctl.abort();
      setFailed(true);
    },15000);
    const end = Date.now();
    void scadaApi.queryTrends({tagIds:[id], start:new Date(end-seconds*1000).toISOString(),
      end:new Date(end).toISOString(), mode:'minmax', maxPoints:1200},ctl.signal)
      .then(report => {
        if (ctl.signal.aborted) return;
        const series = report.series.find(s => s.tagId === id);
        setHistory((series?.points ?? []).map(p => ({ts:Date.parse(p.ts),val:p.quality === 'good' ? p.value : null})));
      })
      .catch(() => { if (!ctl.signal.aborted) setFailed(true); })
      .finally(()=>window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      ctl.abort();
    };
  },[id,seconds,archived]);

  const samples = useMemo(() => history.length ? mergeSeries(history,recent,now-seconds*1000) : recent,
    [history,recent,now,seconds]);
  const end = Math.max(now, samples.at(-1)?.ts ?? 0);
  const plot = useMemo(() => plotSeries(samples,end,seconds,Math.max(10000,(definition?.pollIntervalMs ?? 0)*4)),
    [samples,end,seconds,definition?.pollIntervalMs]);
  const nearest = cursor == null || !plot ? undefined : plot.lines.flat().reduce((a,b) =>
    Math.abs(a.x-cursor) < Math.abs(b.x-cursor) ? a : b);
  const ticks = node.width < 500 ? [0,.5,1] : [0,.25,.5,.75,1];
  const axisDigits = plot ? Math.min(8,Math.max(decimals,Math.ceil(-Math.log10((plot.max-plot.min)/2)))) : decimals;
  const fontSize = Math.min(19,Math.max(11,Math.min(node.width/34,node.height/15)));
  return <div className="board-panel flex h-full w-full flex-col gap-[.5em] overflow-hidden rounded-xl border p-[.95em] text-slate-200" style={{fontSize}}>
    <div className="flex items-center gap-[.7em]">
      <span className="h-[1em] w-[.23em] shrink-0 rounded-sm" style={{background:color}}/>
      <strong className="flex-1 truncate">{label}</strong>
      <b className="font-mono text-[1.12em]" style={{color}}>{value?.toFixed(decimals) ?? '—'} {unit}</b>
      {canBrowse ? <select aria-label={label+'时间窗'} className="rounded border border-slate-700 bg-slate-800 px-1 py-0.5 text-[.9em]"
        value={seconds} onClick={e=>e.stopPropagation()} onChange={e=>setOverride(+e.target.value)}>
        {windows.map(v=><option key={v} value={v}>{windowLabel(v)}</option>)}
      </select> : <span className="text-[.9em] text-slate-400">{windowLabel(seconds)}</span>}
    </div>
    <div className="flex min-h-0 flex-1 gap-[.65em] pt-[.35em] pb-[1.5em]">
      {plot && <div className="-my-[.5em] flex flex-col justify-between text-right font-mono text-[.85em] leading-none text-slate-400">
        {[plot.max,(plot.min+plot.max)/2,plot.min].map((v,i)=><span key={i}>{v.toFixed(axisDigits)}</span>)}
      </div>}
      <div className="relative min-w-0 flex-1" onPointerLeave={()=>setCursor(undefined)}
        onPointerMove={canBrowse ? e=>{ const r=e.currentTarget.getBoundingClientRect();setCursor((e.clientX-r.left)*1000/r.width); } : undefined}>
        <svg width="100%" height="100%" viewBox="0 0 1000 100" preserveAspectRatio="none" className="absolute inset-0 overflow-visible">
          <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor={color} stopOpacity=".32"/><stop offset="1" stopColor={color} stopOpacity=".015"/>
          </linearGradient></defs>
          {[0,25,50,75,100].map(y=><line key={y} x2="1000" y1={y} y2={y} stroke="var(--board-border, #26384e)" strokeWidth=".65"/>)}
          {ticks.map(t=><line key={t} x1={1000*t} x2={1000*t} y2="100" stroke="var(--board-border, #26384e)" vectorEffect="non-scaling-stroke" strokeDasharray="3 5"/>)}
          <Curves plot={plot} gradient={gradient} color={color}/>
        </svg>
        {plot?.lines.map(group=>{
          const p=group[group.length-1];
          return <i key={p.ts} className="absolute size-[.48em] -translate-1/2 rounded-full" style={{backgroundColor:color,left:p.x/10+'%',top:p.y+'%'}}/>;
        })}
        {!plot && <div className="absolute inset-0 grid place-items-center text-slate-400">{!id ? '未绑定测点' : preview ? '草稿模拟值' : '等待窗口内有效采样'}</div>}
        {canBrowse && nearest && <div className="pointer-events-none absolute inset-y-0 border-l border-white/60" style={{left:nearest.x/10+'%'}}>
          <span className={'absolute top-0 rounded bg-slate-950 px-2 py-1 whitespace-nowrap '+(nearest.x>500?'right-1':'left-1')}>
            {time(nearest.ts)} · {nearest.val.toFixed(decimals)} {unit}
          </span>
        </div>}
        {ticks.map(t=><span key={t} className="absolute top-full mt-[.5em] font-mono text-[.83em] text-slate-400"
          style={{left:100*t+'%',transform:'translateX('+(t===0?0:t===1?-100:-50)+'%)'}}>{time(end-(1-t)*seconds*1000)}</span>)}
      </div>
    </div>
    <div className="flex justify-between gap-2 text-[.85em] text-slate-400">
      <span className={failed?'text-amber-300':'truncate'}>{failed?'历史不可用 · 仅实时':id || '未绑定'}</span>
      {plot && <span className="shrink-0">最低 {plot.low.toFixed(decimals)}　最高 {plot.high.toFixed(decimals)}</span>}
    </div>
  </div>;
});
