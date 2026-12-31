import { useEffect, useState } from 'react';
import { scadaApi, type NodeAccess, type ScreenAccess, type ScreenGrant } from '../../transport/api';
import type { Project, Screen } from '../../types/scada';

const field='min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5';
const levels: Record<NodeAccess,string> = {hidden:'隐藏',view:'只读',operate:'可操作'};
const options = Object.entries(levels).map(([value,label])=><option key={value} value={value}>{label}</option>);

export function ScreenAccessEditor({projects,value,change}:{
  projects:Project[]; value:ScreenAccess; change:(next:ScreenAccess)=>void;
}) {
  const [selected,setSelected]=useState(Object.keys(value)[0] ?? '');
  const project=selected || projects[0]?.id || '';
  const [screenId,setScreenId]=useState('');
  const [query,setQuery]=useState('');
  const [data,setData]=useState<{id:string; screens:Screen[]}>();
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  const policy=value[project];
  const enabled=!!policy;
  const known=projects.some(p=>p.id===project);
  const screens=data?.id===project ? data.screens : undefined;
  const screen=screens?.find(s=>s.id===screenId) ?? screens?.find(s=>policy?.[s.id]) ?? screens?.[0];
  const grant=screen && policy?.[screen.id];
  const missing=Object.keys(value).filter(id=>!projects.some(p=>p.id===id));

  useEffect(()=>{
    setError('');
    setData(undefined);
    if(!known || !enabled) return;
    let active=true;
    scadaApi.listScreens(project).then(rows=>{
      if(active) setData({id:project,screens:rows});
    }).catch(e=>{if(active) setError(String(e));});
    return ()=>{active=false;};
  },[project,enabled,known,reload]);

  function setPolicy(next?:Record<string,ScreenGrant>){
    const result={...value};
    if(next) result[project]=next;
    else delete result[project];
    change(result);
  }
  function edit(id:string,next?:ScreenGrant){
    const result={...policy};
    if(next) result[id]=next;
    else delete result[id];
    setPolicy(result);
  }
  const obsolete = screens && policy && Object.entries(policy).some(([id,g])=>{
    const s=screens.find(item=>item.id===id);
    const ids=new Set(s?.content.nodes.map(n=>n.id));
    return !s || Object.keys(g.nodes).some(k=>!ids.has(k));
  });
  function clean(){
    if(!screens || !policy) return;
    const result:Record<string,ScreenGrant>={};
    for(const s of screens){
      const g=policy[s.id];
      if(!g) continue;
      const ids=new Set(s.content.nodes.map(n=>n.id));
      result[s.id]={...g,nodes:Object.fromEntries(Object.entries(g.nodes).filter(([id])=>ids.has(id)))};
    }
    setPolicy(result);
  }
  const nodes=screen?.content.nodes.filter(n=>[n.id,n.name,n.type,n.tagId].join(' ').toLowerCase().includes(query.trim().toLowerCase())) ?? [];

  return <section className="space-y-3 rounded-lg border border-zinc-700 bg-zinc-900 p-4">
    <div className="flex flex-wrap items-center gap-3">
      <h4 className="mr-auto text-sm font-semibold">画面与图元权限</h4>
      <select aria-label="授权工程" className={field+' max-w-72'} value={project} onChange={e=>{
        setSelected(e.target.value); setQuery(''); setScreenId('');
      }}>
        {projects.map(p=><option key={p.id} value={p.id}>{p.name}{value[p.id]?' · 已配置':''}</option>)}
        {missing.map(id=><option key={id} value={id}>已删除工程 · {id}</option>)}
      </select>
      <label className="flex items-center gap-2"><input type="checkbox" disabled={!project} checked={enabled}
        onChange={e=>setPolicy(e.target.checked?{}:undefined)}/>限制本工程画面</label>
    </div>
    <p className="leading-5 text-zinc-400">未配置时沿用原权限。启用后只能访问勾选的画面，新增画面默认不可见。多个角色在同一工程的授权取并集，全局安全管理员不受限制。</p>
    {enabled && <>
      <p className="leading-5 text-amber-300">受限工程不开放画面设计、工程配置、导出及版本管理。直接写入和确认报警需通过可操作图元，并满足功能、点位授权。设备模板按整台实例授权。取消限制会清除此工程的配置。</p>
      {!known ? <p>工程已删除，请取消此工程的限制。</p> : error ?
        <p role="alert" className="text-red-300">{error} <button type="button" onClick={()=>setReload(reload+1)}>重试</button></p> :
        !screens ? <p>正在加载画面…</p> : <>
          {obsolete && <button type="button" className="text-amber-300 underline" onClick={clean}>清理已删除的画面或图元授权</button>}
          <div className="grid gap-3 md:grid-cols-[13rem_minmax(0,1fr)]">
            <div className="max-h-80 overflow-auto rounded border border-zinc-700">
              <div className="sticky top-0 bg-zinc-800 p-2">允许访问 · {Object.keys(policy).length} / {screens.length}
                <div className="mt-2 flex gap-3 text-sky-300">
                  <button type="button" onClick={()=>setPolicy(Object.fromEntries(screens.map(s=>[s.id,policy[s.id]??{defaultAccess:'view',nodes:{}}])))}>全选当前画面</button>
                  <button type="button" onClick={()=>setPolicy({})}>全部取消</button>
                </div>
              </div>
              {screens.map(s=><div key={s.id} className={'flex items-center gap-2 px-2 py-2 '+(s.id===screen?.id?'bg-blue-500/15 text-blue-300':'')}>
                <input type="checkbox" aria-label={'允许访问 '+s.name} checked={!!policy[s.id]} onChange={e=>{
                  setScreenId(s.id); setQuery('');
                  edit(s.id,e.target.checked?{defaultAccess:'view',nodes:{}}:undefined);
                }}/>
                <button type="button" className="min-w-0 flex-1 break-all text-left" onClick={()=>{setScreenId(s.id);setQuery('');}}>
                  <span className="text-zinc-500">{s.folder} / </span>{s.name}
                </button>
              </div>)}
              {!screens.length && <p className="p-3 text-zinc-400">工程暂无画面</p>}
            </div>
            {screen && grant ? <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <label>默认权限 <select className={field} value={grant.defaultAccess}
                  onChange={e=>edit(screen.id,{...grant,defaultAccess:e.target.value as NodeAccess})}>{options}</select></label>
                <button type="button" className="ml-auto text-blue-300" onClick={()=>edit(screen.id,{...grant,nodes:{}})}>全部恢复默认</button>
              </div>
              <input className={field+' w-full'} placeholder="搜索图元名称、类型、ID 或变量" value={query} onChange={e=>setQuery(e.target.value)}/>
              <div className="max-h-60 overflow-auto">
                {nodes.map(n=><label key={n.id} className="flex items-center gap-2 border-b border-zinc-800 py-2">
                  <span className="min-w-0 flex-1 break-all">{n.name || n.type} {n.hidden && '（设计时隐藏）'}
                    <span className="block text-[11px] text-zinc-500">{[n.type,n.tagId,n.id].filter(Boolean).join(' · ')}</span></span>
                  <select className={field} aria-label={n.name+' 图元权限'} value={Object.hasOwn(grant.nodes,n.id)?grant.nodes[n.id]:''}
                    onChange={e=>{
                      const overrides={...grant.nodes};
                      if(!e.target.value) delete overrides[n.id];
                      edit(screen.id,{...grant,nodes:e.target.value?{...overrides,[n.id]:e.target.value as NodeAccess}:overrides});
                    }}>
                    <option value="">默认 · {levels[grant.defaultAccess]}</option>{options}
                  </select>
                </label>)}
                {!nodes.length && <p className="p-3 text-zinc-400">没有匹配的图元</p>}
              </div>
            </div> : <p className="m-auto py-6 text-zinc-400">{Object.keys(policy).length===0?'未勾选画面，本角色在该工程不授予任何画面访问权。':'勾选左侧画面后配置图元权限'}</p>}
          </div>
        </>}
    </>}
  </section>;
}
