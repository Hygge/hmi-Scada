import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { Volume2, VolumeX } from 'lucide-react';
import { useProjectStore } from '../../stores/useProjectStore';
import type { AlarmEvent, AlarmGroupMeta, ProjectSettings } from '../../types/scada';
import { scadaApi } from '../../transport/api';

type Toast = { event:AlarmEvent; until:number };
type Alerts = { project:string; storms:Record<string,string>; toast?:Toast; enabled:boolean; audioError:boolean };
const useAlerts=create<Alerts>(()=>({project:'',storms:{},enabled:false,audioError:false}));
let context:AudioContext|undefined;
let lastSound=-Infinity;
const seen=new Set<string>();
function tone(urgent:boolean) {
  if (!context || context.state!=='running') return;
  const start=context.currentTime;
  if(start-lastSound<0.4)return;
  lastSound=start;
  const osc=context.createOscillator(), gain=context.createGain();
  osc.frequency.value=urgent?980:690;
  gain.gain.setValueAtTime(0,start);
  gain.gain.linearRampToValueAtTime(0.11,start+0.02);
  gain.gain.exponentialRampToValueAtTime(0.001,start+0.38);
  osc.connect(gain).connect(context.destination);
  osc.start(start);osc.stop(start+0.4);
}
export async function testSound(enable=false){
  try{
    context??=new AudioContext();
    await context.resume();
    if(context.state!=='running') throw Error();
    tone(false);
    useAlerts.setState({audioError:false,...(enable?{enabled:true}:{})});
  }catch{useAlerts.setState({audioError:true,enabled:false});}
}

export function SoundButton(){
  const enabled=useAlerts(s=>s.enabled),failed=useAlerts(s=>s.audioError);
  const Icon=enabled?Volume2:VolumeX;
  return <button type="button" className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
    title="本机声音开关，开启时播放一次测试音。仅对已配置提示音的报警组生效。"
    onClick={()=>enabled?useAlerts.setState({enabled:false}):void testSound(true)}>
    <Icon size={14}/>{enabled?'本机静音':failed?'声音不可用 · 重试':'开启声音'}</button>;
}

export function resetGroupAlerts(project:string){
  seen.clear();
  useAlerts.setState({project,storms:{},toast:undefined,enabled:false,audioError:false});
}
let syncVersion=0;
export async function refreshStorms(project:string){
  const version=++syncVersion;
  const storms=await scadaApi.storms();
  if(useAlerts.getState().project===project && version===syncVersion)useAlerts.setState({storms});
}

// Live messages only. Loading history, confirming and clearing must never replay audio.
export function receiveGroupAlert(project:string,event:AlarmEvent){
  const n=event.detail?.groupNotice;
  if(!n || project!==useAlerts.getState().project || seen.has(event.id) ||
    (event.state!=='active_unacked' && event.detail.clearReason!=='recipe_finished') || event.ackedAt)return;
  seen.add(event.id);
  if(seen.size>4096)seen.delete(seen.values().next().value!);
  if(Object.keys(n.stormUntil).length){
    ++syncVersion;
    useAlerts.setState(s=>({storms:{...s.storms,...n.stormUntil}}));
  }
  if(n.popup)useAlerts.setState({toast:{event,until:Date.now()+8000}});
  if(n.sound && useAlerts.getState().enabled)tone(event.severity==='critical');
}

export function useGroupHolds(settings?:ProjectSettings){
  const holds=settings?.alarmGroupHolds;
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    const next=Math.min(...Object.values(holds??{}).map(h=>Date.parse(h.until)).filter(t=>t>now));
    if(!Number.isFinite(next))return;
    const timer=setTimeout(()=>setNow(Date.now()),Math.max(1,next-Date.now()+5));
    return ()=>clearTimeout(timer);
  },[holds,now]);
  return Object.entries(holds??{}).filter(([,h])=>Date.parse(h.until)>now);
}
export function GroupAlerts({project}:{project:string}){
  const toast=useAlerts(s=>s.toast);
  const storms=useAlerts(s=>s.storms);
  const groups=useProjectStore(s=>s.projects.find(p=>p.id===project)?.settings.alarmGroups);
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    const next=Math.min(toast?.until??Infinity,...Object.values(storms).map(Date.parse).filter(t=>t>now));
    if(!Number.isFinite(next))return;
    const timer=setTimeout(()=>{
      const t=Date.now();
      if(toast && toast.until<=t)useAlerts.setState({toast:undefined});
      setNow(t);
    },Math.max(1,next-Date.now()+5));
    return ()=>clearTimeout(timer);
  },[now,storms,toast]);
  const active=(groups??[]).filter(g=>Date.parse(storms[g.id])>now);
  const names=(list:AlarmGroupMeta[])=>list.map(g=>g.name).join('、');
  const event=toast?.event;
  return <aside className="pointer-events-none fixed right-5 bottom-6 z-50 max-w-sm space-y-2 text-xs shadow-xl" aria-live="polite">
    {active.length>0 && <div role="alert" className="rounded-lg border border-rose-500/60 bg-rose-950 px-4 py-3 text-rose-100">
      <strong>报警风暴 · {active.length} 组</strong><p className="mt-1 line-clamp-3">{names(active)}</p>
    </div>}
    {event && <div className="pointer-events-auto rounded-lg border border-amber-500/60 bg-[#352618] p-4 text-amber-100">
      <button aria-label="收起通知" className="float-right ml-4" onClick={()=>useAlerts.setState({toast:undefined})}>关闭</button>
      <b>{event.ruleName} · {event.triggerValue}</b>
      <p className="mt-1 break-all">{event.tagId} · {event.message}</p>
      <p className="mt-1 text-amber-300">{names((groups??[]).filter(g=>event.detail.groupNotice?.groups.includes(g.id)))}</p>
    </div>}
  </aside>;
}
