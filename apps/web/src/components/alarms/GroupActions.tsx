import { useMemo, useState } from 'react';
import type { AlarmGroupMeta, AlarmGroupPolicy, AlarmRule, TagDefinition } from '../../types/scada';
import { scadaApi } from '../../transport/api';
import { useProjectStore } from '../../stores/useProjectStore';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { alarmTree } from './groups';
import { testSound } from './GroupAlerts';

const input='mt-1 block w-full min-w-0 rounded-md border border-zinc-700 bg-[#111318] px-2.5 py-2 text-zinc-100 focus:border-blue-500 disabled:text-zinc-500';
const section='rounded-lg border border-zinc-700 bg-zinc-900/50 p-3 space-y-3';
const button='rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs hover:bg-zinc-700';
const defaults:AlarmGroupPolicy={windowSecs:60,stormCount:10,stormEnabled:true,minSeverity:'warning',popup:false,sound:false,cooldownSecs:30};
function toggle(list:Set<string>,id:string){
  const next=new Set(list);
  if(next.has(id))next.delete(id);else next.add(id);
  return next;
}
export function GroupBatch({groups,tags,selected,save,close}:{
  groups:AlarmGroupMeta[]; tags:TagDefinition[]; selected?:AlarmGroupMeta;
  save:(groups:AlarmGroupMeta[])=>Promise<void>;close:()=>void;
}){
  const [chosen,setChosen]=useState(()=>new Set([selected?.id??groups[0].id]));
  const [policy,setPolicy]=useState({...defaults,...(selected??groups[0]).policy});
  const [storm,setStorm]=useState(false);
  const [notice,setNotice]=useState(false);
  const [mode,setMode]=useState('keep');
  const [picks,setPicks]=useState(new Set<string>());
  const [query,setQuery]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const tree=useMemo(()=>alarmTree(groups),[groups]);
  const shown=tags.filter(t=>[t.id,t.name,t.deviceId,t.groupName].some(s=>s?.toLowerCase().includes(query.toLowerCase())));
  const patch=(v:Partial<AlarmGroupPolicy>)=>setPolicy(p=>({...p,...v}));
  const next=groups.map(g=>{
    if(!chosen.has(g.id))return g;
    const ids=new Set(g.tagIds);
    if(mode!=='keep')for(const id of picks){if(mode==='add')ids.add(id);else ids.delete(id);}
    const p={...defaults,...g.policy};
    if(storm){p.stormCount=policy.stormCount;p.windowSecs=policy.windowSecs;p.stormEnabled=policy.stormEnabled;}
    if(notice){p.minSeverity=policy.minSeverity;p.sound=policy.sound;p.popup=policy.popup;p.cooldownSecs=policy.cooldownSecs;}
    if(ids.size===(g.tagIds?.length??0) && JSON.stringify(p)===JSON.stringify({...defaults,...g.policy}))return g;
    return {...g,tagIds:[...ids],policy:p};
  });
  const changed=next.filter((g,i)=>g!==groups[i]);
  return <DialogSurface title="批量配置报警组" wide="full" cancel={()=>{if(!busy)close();}}>
    <form className="space-y-4 p-5 text-xs text-zinc-300" onSubmit={async e=>{
      e.preventDefault();if(!changed.length||busy)return;
      setBusy(true);try{await save(next);close();}catch(e){setError(String(e));setBusy(false);}
    }}>
      <p>只修改勾选的配置项。策略初始值取自「{(selected??groups[0]).name}」。父组策略覆盖其子组成员，各组策略独立判断。</p>
      <div className="grid max-h-[63vh] gap-3 overflow-auto md:grid-cols-[1fr_2fr_1fr]">
        <div className={section}>
          <div className="flex items-center justify-between"><b>选择组 · {chosen.size}</b><button type="button" className={button} onClick={()=>setChosen(chosen.size===groups.length?new Set():new Set(groups.map(g=>g.id)))}>{chosen.size===groups.length?'清空':'全选组'}</button></div>
          {tree.rows.map(({group:g,path,level})=><label key={g.id} title={path} className="flex items-center gap-2 py-1" style={{paddingLeft:Math.min(level,6)*10}}>
            <input type="checkbox" checked={chosen.has(g.id)} onChange={()=>setChosen(toggle(chosen,g.id))}/><span className="truncate">{g.name}</span>
            <span className="ml-auto text-zinc-500">{tree.members.get(g.id)?.size}</span>
          </label>)}
        </div>
        <div className="space-y-3">
          <div className={section}>
            <div className="flex items-center gap-3"><b className="shrink-0">直接关联变量</b>
              <select aria-label="成员操作" className={input} value={mode} onChange={e=>setMode(e.target.value)}>
                <option value="keep">保持不变</option><option value="add">添加变量</option><option value="remove">移除变量</option>
              </select>
            </div>
            {mode!=='keep' && <>
              <div className="flex items-center gap-2"><input className={input} placeholder="按变量、设备、变量组筛选" value={query} onChange={e=>setQuery(e.target.value)}/>
                <button type="button" className={button+' shrink-0'} onClick={()=>setPicks(new Set([...picks,...shown.map(t=>t.id)]))}>选中筛选结果</button>
                <button type="button" className={button+' shrink-0'} onClick={()=>setPicks(new Set())}>清空 ({picks.size})</button></div>
              <div className="max-h-36 overflow-auto">{shown.map(t=><label key={t.id} className="flex gap-2 py-1.5">
                <input type="checkbox" checked={picks.has(t.id)} onChange={()=>setPicks(toggle(picks,t.id))}/>{t.id} · {t.name}
              </label>)}</div>
            </>}
          </div>
          <div className={section}>
            <label className="flex gap-2 font-semibold text-sky-300"><input type="checkbox" checked={storm} onChange={e=>setStorm(e.target.checked)}/>应用风暴检测设置</label>
            <fieldset disabled={!storm} className="grid grid-cols-3 items-end gap-3 disabled:opacity-50">
              <label>检测<select aria-label="风暴检测" className={input} value={Number(policy.stormEnabled)} onChange={e=>patch({stormEnabled:e.target.value==='1'})}>
                <option value="1">开启</option><option value="0">关闭</option></select></label>
              <label>窗口（秒）<input aria-label="窗口秒数" className={input} type="number" min={1} max={3600} required value={policy.windowSecs} onChange={e=>patch({windowSecs:+e.target.value})}/></label>
              <label>触发次数<input aria-label="风暴次数" className={input} type="number" min={2} max={10000} required value={policy.stormCount} onChange={e=>patch({stormCount:+e.target.value})}/></label>
            </fieldset>
            <p className="text-zinc-400">滚动窗口内达到指定次数提示风暴。只统计新事件，确认和恢复不计数。</p>
          </div>
          <div className={section}>
            <label className="flex gap-2 font-semibold text-sky-300"><input type="checkbox" checked={notice} onChange={e=>setNotice(e.target.checked)}/>应用声音和通知策略</label>
            <fieldset disabled={!notice} className="grid grid-cols-2 gap-3 disabled:opacity-50">
              <label>最低报警级别<select className={input} value={policy.minSeverity} onChange={e=>patch({minSeverity:e.target.value as AlarmGroupPolicy['minSeverity']})}>
                <option value="critical">仅一级</option><option value="warning">一级和二级</option><option value="info">全部级别</option>
              </select></label>
              <label>通知间隔（秒）<input className={input} type="number" required min={0} max={3600} value={policy.cooldownSecs} onChange={e=>patch({cooldownSecs:+e.target.value})}/></label>
              <label className="flex gap-2"><input type="checkbox" checked={policy.popup} onChange={e=>patch({popup:e.target.checked})}/>客户端弹窗提示</label>
              <label className="flex gap-2"><input type="checkbox" checked={policy.sound} onChange={e=>patch({sound:e.target.checked})}/>报警提示音</label>
            </fieldset>
            <div className="flex items-center gap-2"><button type="button" className={button+' shrink-0'} onClick={()=>void testSound()}>试听</button>
              <span className="text-zinc-400">播放前请在值班端开启声音。风暴开始时可突破通知间隔。</span></div>
          </div>
        </div>
        <div className={section}>
          <b>变更预览 · {changed.length} 组</b>
          {changed.map(g=><div key={g.id} className="space-y-1 border-t border-zinc-700 pt-2">
            <b className="break-all text-sky-300">{tree.rows.find(x=>x.group.id===g.id)?.path}</b>
            <p>直接成员 {groups.find(x=>x.id===g.id)?.tagIds?.length??0} → {g.tagIds?.length}</p>
            {storm && <p>{policy.stormEnabled?policy.windowSecs+' 秒内 '+policy.stormCount+' 次':'关闭风暴检测'}</p>}
            {notice && <p>弹窗{policy.popup?'开':'关'} · 声音{policy.sound?'开':'关'} · 间隔 {policy.cooldownSecs} 秒</p>}
          </div>)}
          {!changed.length && <p className="text-zinc-500">暂无变更</p>}
        </div>
      </div>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <footer className="flex items-center justify-end gap-3">
        <button type="button" className={dialogCancel} disabled={busy} onClick={close}>取消</button>
        <button className={dialogPrimary} disabled={!changed.length||busy}>保存 {changed.length} 个报警组</button>
      </footer>
    </form>
  </DialogSurface>;
}

export function GroupHold({group,count,hold,close}:{group:AlarmGroupMeta;count:number;hold?:AlarmRule['suppression'];close:()=>void}){
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const release=!!hold;
  return <DialogSurface title={(release?'解除整组抑制':'整组抑制')+' · '+group.name} cancel={()=>{if(!busy)close();}}>
    <form className="space-y-4 p-5 text-sm text-zinc-300" onSubmit={async e=>{
      e.preventDefault();if(busy)return;
      const data=new FormData(e.currentTarget);
      setBusy(true);
      try{
        await scadaApi.groupSuppression(group.id,release?undefined:{reason:String(data.get('reason')).trim(),durationSecs:Number(data.get('minutes'))*60});
        await useProjectStore.getState().loadProjects();close();
      }catch(e){setBusy(false);setError(String(e));}
    }}>
      <p className="leading-6 text-amber-300">本组及子组共 {count} 条已启用规则。成员变化时抑制范围同步更新。已有报警仍可恢复和确认。</p>
      {hold?<p>{hold.operator} · 至 {new Date(hold.until).toLocaleString()} · {hold.reason}</p>:<>
        <label className="block">抑制时长（分钟）<input name="minutes" className={input} type="number" min={1} max={1440} required defaultValue={15}/></label>
        <label className="block">抑制原因<textarea className={input} required name="reason" maxLength={500} rows={3}/></label>
      </>}
      <p className="text-xs leading-5 text-zinc-400">仅解除本组的抑制时，其他组、单条规则及条件抑制继续有效。全部解除后按最新采样重新判断。</p>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <footer className="flex justify-end gap-2"><button type="button" className={dialogCancel} disabled={busy} onClick={close}>取消</button>
        <button disabled={busy} className={dialogPrimary}>{release?'确认解除':'确认整组抑制'}</button></footer>
    </form>
  </DialogSurface>;
}
