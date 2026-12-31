import {useState} from 'react';
import {X} from 'lucide-react';
import {isNumeric} from '../../tagNumbers';
import type {CanvasNode, TagDefinition} from '../../types/scada';
import {multiTypes, operations, windows, windowLabel} from '../symbols/dashboard';

const field = 'mt-1 block h-7 w-full rounded border border-zinc-700 bg-zinc-900 px-2 text-zinc-100';

export function DashboardInspector({node, tags, patch}: {
  node:CanvasNode; tags:TagDefinition[]; patch:(data:Record<string,unknown>)=>void;
}) {
  const [filter,setFilter] = useState('');
  const {type,props} = node;
  const multi = multiTypes.includes(type) || type === 'bar_chart';
  const ids = Array.isArray(props.tagIds) ? props.tagIds as string[] : [];
  const binary = type === 'status_grid' || props.aggregate === 'active';
  const quality = props.aggregate === 'quality';
  const options = multi ? tags.filter(t => !ids.includes(t.id) && t.id !== node.tagId &&
    (quality || (binary ? t.dataType === 'bool' : isNumeric(t))) &&
    (t.id+' '+t.name).toLowerCase().includes(filter.trim().toLowerCase())) : [];
  const color = type === 'trend' ? 'lineColor' : 'accentColor';
  const units = new Set(ids.map(id=>tags.find(t=>t.id===id)?.unit?.trim() || ''));
  return <>
    {type === 'trend' && <label className="block">默认时间窗
      <select className={field} value={Number(props.windowSecs ?? 60)} onChange={e=>patch({windowSecs:+e.target.value})}>
        {windows.map(n=><option key={n} value={n}>{windowLabel(n)}</option>)}
      </select>
    </label>}
    {type === 'stat_card' && <label className="block">统计方式
      <select className={field} value={String(props.aggregate)} onChange={e=>patch({aggregate:e.target.value})}>
        {Object.entries(operations).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select>
    </label>}
    {multi && <div className="space-y-1.5 rounded border border-slate-700 p-2">
      <p>多点绑定 · {ids.length} / 12</p>
      {ids.map((id,i)=>{
        const tag = tags.find(t=>t.id===id);
        const valid = tag && (quality || (binary ? tag.dataType==='bool' : isNumeric(tag)));
        return <div key={i} className="flex items-center gap-1">
          <span className={'flex-1 truncate '+(valid?'text-sky-300':'text-amber-300')} title={tag?.name}>{!valid && '请检查 · '}{id} {tag?.unit}</span>
          <button type="button" aria-label={'移除 '+id} onClick={()=>patch({tagIds:ids.filter((_,j)=>j!==i)})}><X size={14}/></button>
        </div>;
      })}
      {ids.length < 12 && <>
        <input className={field} value={filter} placeholder="查找变量名称或 ID" onChange={e=>setFilter(e.target.value)}/>
        <select aria-label="添加统计测点" className={field} value="" onChange={e=>{
          if (e.target.value) patch({tagIds:[...ids,e.target.value]});
          setFilter('');
        }}>
          <option value="">添加{quality?'':binary?'布尔':'数值'}测点…</option>
          {options.map(t=><option key={t.id} value={t.id}>{t.id} · {t.name} {t.unit}</option>)}
        </select>
      </>}
      {!binary && !quality && type !== 'bar_chart' && units.size>1 && <p className="text-amber-300">请使用相同单位的测点</p>}
      {type === 'stat_card' && <p className="text-zinc-400">{quality ? '有效率 = 质量良好且有值的测点数 / 全部所选测点数' : '所有测点有效时统计当前值'}</p>}
    </div>}
    {type === 'status_grid' && <div className="grid grid-cols-2 gap-2">
      {(['onText','offText'] as const).map(key=><label key={key}>{key==='onText'?'真值文本':'假值文本'}
        <input className={field} maxLength={12} value={String(props[key] ?? '')} onChange={e=>patch({[key]:e.target.value})}/>
      </label>)}
    </div>}
    {(color in props || type === 'trend') && <label className="block">主题色
      <input className={field} type="color" value={String(props[color] || '#38bdf8')} onChange={e=>patch({[color]:e.target.value})}/>
    </label>}
    {['metric','ranking','stat_card','trend'].includes(type) && <label className="block">小数位数
      <input className={field} type="number" min={0} max={8} value={Number(props.decimals ?? 2)}
        onChange={e=>patch({decimals:Math.max(0,Math.min(8,Math.trunc(+e.target.value)))})}/>
    </label>}
  </>;
}
