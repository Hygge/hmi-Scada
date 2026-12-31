import {displayValue} from '../../tagNumbers';
import { useCallback, useEffect, useState } from 'react';
import { Copy, History, Plus, Save, Send, Trash2 } from 'lucide-react';
import { restrictedScreens, canWrite, connection, scadaApi, hasPermission } from '../../transport/api';
import { useTagStore } from '../../stores/useTagStore';
import { dialogs, uniqueName } from '../common/dialogs';
import type { RecipeConfig, RecipeVersion, RecipeAction, RecipeParam, RecipeRun, TagDefinition, TagValue } from '../../types/scada';

const button = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 hover:bg-zinc-700 disabled:opacity-40';
const field = 'min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-200 focus:border-blue-500 focus:outline-none';
const show = (value: TagValue | undefined) => value == null ? '—' : String(value);
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
const actionNames = {apply:'批量下发', restore:'恢复原值', retry:'重试失败批次'};
const states: Record<string,string> = {running:'执行中',success:'成功',pending:'等待',writing:'写入中',verifying:'回读中',verified:'回读通过',failed:'失败',unknown:'结果未知',retrying:'重试中',skipped:'已跳过'};

type Props = {
  recipes: RecipeConfig[]; recipe: RecipeConfig; tags: TagDefinition[]; versions: RecipeVersion[];
  persist: (next: RecipeConfig[]) => Promise<void>; select: (id:string) => void;
};

export function RecipePanel({recipe,recipes,tags,versions,persist,select}: Props) {
  const [draft,setDraft] = useState(recipe);
  const [info,setInfo] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [view,setView] = useState<'edit'|'versions'|'runs'>('edit');
  const [filter,setFilter] = useState('');
  const [history,setHistory] = useState<{runs:RecipeRun[];epoch:number}>({runs:[],epoch:0});
  const [selected,setSelected] = useState('');
  const points = useTagStore(s => s.points);
  const admin = connection.user?.role === 'admin' && !restrictedScreens();
  const available = tags.filter(t => t.writable && !['system','calculated'].includes(t.scope) && t.dataType !== 'struct');
  const saved = versions.filter(v => v.recipe.id === recipe.id).reverse();
  const latest = saved[0];
  const changed = JSON.stringify(draft) !== JSON.stringify(recipe);
  const runs = history.runs.filter(r => r.recipeId === recipe.id);
  const run = runs.find(r => r.id === selected) ?? runs[0];
  const active = history.runs.some(r => !r.finishedAt);
  const editable = admin && !busy && !active;
  const ready = !!latest && !changed && !draft.template && draft.params.length > 0 && !active && !busy;
  const allowed = hasPermission('recipe') && draft.params.every(p => canWrite(p.tagId));
  const groups = [...new Set(draft.params.map(p => p.group || '未分组'))];
  const refresh = useCallback(async () => {
    const data = await scadaApi.recipeRuns();
    setHistory(data);
  }, []);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const data = await scadaApi.recipeRuns();
        if (live) setHistory(data);
      } catch (e) { if (live) setError(reason(e)); }
      if (live) timer = setTimeout(update, active ? 400 : 3000);
    };
    void update();
    return () => { live = false; clearTimeout(timer); };
  }, [active]);
  const edit = (patch:Partial<RecipeConfig>) => {
    setDraft(prev => ({...prev,...patch})); setError(''); setInfo('');
  };
  const param = (idx:number,patch:Partial<RecipeParam>) =>
    edit({params:draft.params.map((p,i) => i === idx ? {...p,...patch} : p)});
  async function action(work:()=>Promise<void>) {
    setBusy(true); setError(''); setInfo('');
    try { await work(); } catch (e) { setError(reason(e)); } finally { setBusy(false); }
  }
  async function add() {
    const options=available.filter(t => !draft.params.some(p => p.tagId===t.id));
    if (!options.length) throw new Error('没有更多可写变量。');
    const id=await dialogs.input('添加配方参数',options[0].id,{label:'目标变量',action:'添加',
      options:options.map(t => ({value:t.id,label:t.id+' · '+t.name}))});
    const t=options.find(tag=>tag.id===id);
    if (!t) return;
    const value=points[t.id]?.value ?? (t.dataType==='bool' ? false : t.dataType==='string' ? '' : t.minValue ?? 0);
    edit({params:[...draft.params,{id:'rp_'+Date.now(),tagId:t.id,label:t.name,group:filter || t.groupName || '默认',unit:t.unit,value}]});
  }
  async function save() {
    if (!draft.name.trim() || recipes.some(r=>r.id!==recipe.id && r.name===draft.name.trim())) throw new Error('请输入唯一的配方名称。');
    const next={...draft,name:draft.name.trim()};
    await persist(recipes.map(r=>r.id===recipe.id ? next : r));
    setDraft(next); setInfo('已保存，版本记录可在「版本」中查看。');
  }
  async function copy(template:boolean) {
    const name=await dialogs.input(template?'另存为模板':'从当前参数新建配方',draft.name+(template?'模板':'副本'),{validate:uniqueName(recipes.map(r=>r.name))});
    if (!name) return;
    const next={...draft,template,id:'rcp_'+Date.now().toString(36),name};
    await persist([...recipes,next]); select(next.id);
  }
  async function dispatch(op:RecipeAction | 'preview') {
    const preview=await scadaApi.recipePreview(recipe.id);
    if (preview.versionId!==latest?.id) throw new Error('版本已变化，请刷新工程。');
    if (op==='preview') {
      setInfo('校验通过 · V'+preview.version+' · '+preview.items.length+' 项均可写，原值可恢复。');
      return;
    }
    const values = op==='apply'? preview.items : run.items;
    const planned=op==='restore' ? [...values].reverse() : op==='retry' ? values.filter(p=>p.status!=='verified') : values;
    const summary=planned.map(p=>p.tagId+'　'+show(preview.items.find(it=>it.tagId===p.tagId)?.before)+' → '+show(op==='restore'?p.before:p.target)).join('\n');
    const submitted=await scadaApi.runRecipe(recipe.id,latest.id,preview.epoch,op,
      '确认'+actionNames[op]+'「'+recipe.name+'」V'+preview.version+'？\n'+summary+
      '\n将按顺序执行并校验回读。遇到失败会停止，已完成项不会自动撤销。',op==='apply'?undefined:run.id);
    setSelected(submitted.id); setView('runs'); await refresh();
  }
  function move(i:number,delta:number) {
    const list=draft.params.slice();
    [list[i],list[i+delta]]=[list[i+delta],list[i]];
    edit({params:list});
  }
  return <div className="flex min-w-0 flex-1 flex-col overflow-hidden text-xs text-zinc-300">
    <header className="space-y-3 border-b border-zinc-800 bg-[#1d1d22] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="max-w-64 truncate text-sm text-zinc-100">{recipe.name}</strong>
        <span className="rounded bg-blue-500/10 px-2 py-1 text-blue-300">{latest ? 'V'+latest.number : '尚未保存'}</span>
        {changed && <span className="text-amber-300">未保存</span>}
        <span className="mr-auto text-zinc-500">{draft.params.length} 项 · {groups.length} 组</span>
        <button className={button} disabled={!editable} onClick={()=>void action(()=>copy(true))}><Copy size={13}/>另存为模板</button>
        <button className={button} disabled={!editable} onClick={()=>void action(()=>copy(false))}>{draft.template?'使用模板':'复制配方'}</button>
        <button className={button} disabled={!editable || (!changed && !!latest)} onClick={()=>void action(save)}><Save size={13}/>保存版本</button>
        <button className={button} disabled={!ready || !allowed} onClick={()=>void action(()=>dispatch('preview'))}>校验</button>
        <button className={button+' border-blue-600 bg-blue-600 text-white hover:bg-blue-500'} disabled={!ready || !allowed} onClick={()=>void action(()=>dispatch('apply'))}><Send size={13}/>批量下发</button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(['edit','versions','runs'] as const).map((v,i)=><button key={v} onClick={()=>setView(v)} className={view===v?'rounded bg-blue-500/15 px-3 py-1.5 text-blue-300':'px-3 py-1.5 hover:text-white'}>
          {['参数配置','版本 ('+saved.length+')','执行记录 ('+runs.length+')'][i]}</button>)}
        <span className="ml-auto select-text font-mono text-[11px] text-zinc-500">{recipe.id}</span>
      </div>
      {error && <p role="alert" className="break-all text-red-300">{error}</p>}
      {info && <p className="text-emerald-300">{info}</p>}
      {draft.template ? <p className="text-amber-300">模板用于复用参数，点击「使用模板」生成独立配方。</p> :
        !allowed ? <p className="text-amber-300">请检查配方下发权限和目标变量写入权限。</p> :
        !latest && <p className="text-zinc-400">请先保存版本，再校验和下发。</p>}
    </header>
    {view==='edit' && <div className="min-h-0 flex-1 overflow-auto p-3">
      <fieldset disabled={!editable} className="flex flex-wrap items-center gap-3">
        <label>名称 <input aria-label="配方名称" className={field+' w-44'} value={draft.name} onChange={e=>edit({name:e.target.value})}/></label>
        <label>回读超时 ms <input className={field+' w-20'} type="number" min={100} max={30000} value={draft.timeoutMs??3000} onChange={e=>edit({timeoutMs:Number(e.target.value)})}/></label>
        <label>重试次数 <input className={field+' w-14'} type="number" min={0} max={3} value={draft.retries??0} onChange={e=>edit({retries:Number(e.target.value)})}/></label>
        <input aria-label="配方说明" placeholder="配方说明" className={field+' flex-1'} value={draft.description??''} onChange={e=>edit({description:e.target.value})}/>
      </fieldset>
      <div className="my-3 flex flex-wrap items-center gap-2">
        <select aria-label="筛选分组" className={field} value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">全部分组</option>{groups.map(g=><option key={g}>{g}</option>)}</select>
        <span className="text-zinc-500">分组仅用于筛选，按序号下发全部参数。</span>
        <button className={button+' ml-auto'} disabled={!editable} onClick={()=>void action(add)}><Plus size={14}/>添加参数</button>
      </div>
      <datalist id="recipe-groups">{groups.map(g=><option key={g} value={g}/>)}</datalist>
      <table className="w-full whitespace-nowrap text-left">
        <thead className="bg-zinc-800 text-zinc-400"><tr>{['顺序','分组 / 参数名称','目标变量 / 实时值','配方设定值','下限 / 上限','回读变量 / 容差',''].map(h=><th key={h} className="p-2">{h}</th>)}</tr></thead>
        <tbody>{draft.params.map((p,i)=>{
          const tag=tags.find(t=>t.id===p.tagId);
          if(filter && (p.group||'未分组')!==filter)return null;
          return <tr className="border-b border-zinc-800 align-middle" key={p.id||i}>
            <td className="p-2">{i+1} <button disabled={!editable||i===0} onClick={()=>move(i,-1)}>↑</button> <button disabled={!editable||i===draft.params.length-1} onClick={()=>move(i,1)}>↓</button></td>
            <td className="p-2"><input className={field+' block w-32'} disabled={!editable} aria-label="参数分组" list="recipe-groups" value={p.group??''} placeholder="未分组" onChange={e=>{setFilter('');param(i,{group:e.target.value});}}/>
              <input className={field+' mt-1 w-32'} disabled={!editable} aria-label="参数名称" value={p.label??''} onChange={e=>param(i,{label:e.target.value})}/></td>
            <td className="p-2"><span className={tag?'font-mono text-sky-300':'text-red-300'}>{p.tagId}</span><p className="mt-2 text-zinc-400">{displayValue(tag,points[p.tagId]?.value)} {tag?.unit} · {points[p.tagId]?.quality??'无样本'}</p></td>
            <td className="p-2">{tag?.dataType==='bool'?<select disabled={!editable} value={String(p.value)} className={field} onChange={e=>param(i,{value:e.target.value==='true'})}><option>true</option><option>false</option></select>:
              <input disabled={!editable} aria-label="设定值" className={field+' w-28'} value={String(p.value)} onChange={e=>param(i,{value:e.target.value})}/>}
              <p className="mt-1 text-zinc-500">{tag?.dataType} · {p.unit || tag?.unit}</p></td>
            <td className="p-2">{(['min','max'] as const).map(k=><input key={k} className={field+' my-1 block w-20'} type="number" step="any" aria-label={k==='min'?'参数下限':'参数上限'}
              disabled={!editable || ['string','datetime','bool','int64','uint64'].includes(tag?.dataType??'')} placeholder={String((k==='min'?tag?.minValue:tag?.maxValue)??'不限')} value={p[k]??''} onChange={e=>param(i,{[k]:e.target.value===''?undefined:Number(e.target.value)})}/>)}</td>
            <td className="p-2"><select className={field+' block max-w-40'} aria-label="回读变量" disabled={!editable} value={p.readbackTagId??''} onChange={e=>param(i,{readbackTagId:e.target.value})}>
              <option value="">目标变量自身</option>{tags.filter(t=>t.scope==='external'&&t.dataType===tag?.dataType&&t.id!==p.tagId).map(t=><option key={t.id}>{t.id}</option>)}</select>
              <input className={field+' mt-1 w-24'} disabled={!editable || (!tag?.numeric?.scale && tag?.processing?.[0]?.kind!=='curve' && !tag?.dataType.startsWith('float'))} type="number" step="any" min={0} aria-label="回读容差" placeholder="容差 0" value={p.tolerance??''} onChange={e=>param(i,{tolerance:Number(e.target.value)})}/></td>
            <td><button aria-label="删除参数" disabled={!editable} onClick={()=>edit({params:draft.params.filter((_,idx)=>idx!==i)})}><Trash2 size={14}/></button></td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
    {view==='versions' && <div className="flex-1 overflow-auto p-4">
      <p className="mb-3 text-zinc-400">保留最近 20 个版本。载入只修改草稿，保存后生成新版本，不会向设备下发。</p>
      {saved.map(v=><details key={v.id} className="mb-2 rounded border border-zinc-800 bg-zinc-900 p-3">
        <summary className="cursor-pointer">V{v.number}　{v.recipe.name}　·　{v.recipe.params.length} 项　·　{v.author}　·　{new Date(v.at).toLocaleString()}</summary>
        <p className="my-2 text-zinc-400">{v.recipe.description}　回读 {v.recipe.timeoutMs??3000} ms　重试 {v.recipe.retries??0} 次</p>
        {v.recipe.params.map((p,i)=><div key={i} className="py-1 font-mono">{p.group||'未分组'}　{p.tagId}　→　{show(p.value)} {p.unit}　反馈 {p.readbackTagId||p.tagId} ± {p.tolerance??0}</div>)}
        <button className={button+' mt-2'} disabled={!editable} onClick={async()=>{
          if(changed && !await dialogs.decide('载入历史版本会替换当前未保存的参数，继续？')) return;
          setDraft(v.recipe);setFilter('');setView('edit');setInfo('已载入 V'+v.number+'，请核对参数后保存。');setError('');
        }}><History size={13}/>载入此版本</button>
      </details>)}
    </div>}
    {view==='runs' && <div className="min-h-0 flex-1 overflow-auto p-4">
      {!run ? <p>还没有执行记录。</p> : <>
        <div className="flex flex-wrap items-center gap-3">
          <select aria-label="执行批次" className={field} value={run.id} onChange={e=>setSelected(e.target.value)}>
            {runs.map(r=><option key={r.id} value={r.id}>{new Date(r.startedAt).toLocaleString()} · V{r.version} · {actionNames[r.action]} · {states[r.status]}</option>)}
          </select>
          <span>{run.operator} · {states[run.status]}</span>
          <span className="ml-auto"/>
          {run.id===history.runs[0]?.id && run.epoch===history.epoch && run.versionId===latest?.id && !run.items.some(p=>p.status==='unknown') && <>
            {run.status==='failed' && run.action!=='restore' && <button className={button} disabled={!ready||!allowed} onClick={()=>void action(()=>dispatch('retry'))}>重试失败批次</button>}
            {(run.action!=='restore' || run.status==='failed') && <button className={button+' text-amber-300'} disabled={!ready||!allowed} onClick={()=>void action(()=>dispatch('restore'))}>恢复原值</button>}
          </>}
        </div>
        <div className="my-3 flex items-center gap-3 text-zinc-400">
          <progress className="h-2 flex-1 accent-blue-500" max={run.items.length} value={run.items.filter(i=>['verified','failed','unknown','skipped'].includes(i.status)).length}/>
          回读通过 {run.items.filter(i=>i.status==='verified').length} / {run.items.length}　跳过 {run.items.filter(i=>i.status==='skipped').length}
        </div>
        <p className="select-text text-zinc-400">批次 {run.id} {run.alarmId && ' · 报警 '+run.alarmId}</p>
        {run.error && <p className="mt-2 text-red-300">{run.error}</p>}
        <table className="mt-3 w-full text-left">
          <thead className="bg-zinc-800 text-zinc-400"><tr>{['分组','变量','下发前原值','目标值','实际回读','尝试次数','结果'].map(h=><th key={h} className="p-2">{h}</th>)}</tr></thead>
          <tbody>{run.items.map(p=><tr key={p.tagId} className="border-b border-zinc-800">
            <td className="p-2">{p.group||'未分组'}</td><td className="p-2">{p.tagId}</td><td className="p-2">{show(p.before)}</td>
            <td className="p-2 text-sky-300">{show(p.target)}</td><td className="p-2" title={p.feedback}>{show(p.actual)}</td><td className="p-2">{p.attempts}</td>
            <td className={'p-2 '+(p.error?'text-red-300':p.status==='verified'?'text-emerald-300':'text-zinc-400')}>{states[p.status]} {p.error}</td>
          </tr>)}</tbody>
        </table>
        <p className="mt-4 text-zinc-500">只允许恢复本次工程运行中最近一次批次。回读结果未知时需人工核实，禁止直接重发。长期记录请查操作审计。</p>
      </>}
    </div>}
  </div>;
}
