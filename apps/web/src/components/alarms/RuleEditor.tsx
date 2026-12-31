import { isModbus, s7IntegerWidth } from '../../transport/protocols';
import { useState, type FormEvent } from 'react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { useTagStore } from '../../stores/useTagStore';
import { isNumeric } from '../../tagNumbers';
import type { AlarmCondition, AlarmRule, TagDefinition } from '../../types/scada';
import { allowedConditions, conditions, conditionText, discrete, isRate, limits } from './conditions';

const input = 'mt-1 block w-full min-w-0 rounded-md border border-zinc-700 bg-[#111318] px-2.5 py-2 text-zinc-100 focus:border-blue-500 disabled:text-zinc-600';
const option = (t:TagDefinition) => <option key={t.id} value={t.id}>{t.id} · {t.name}{t.unit?' ('+t.unit+')':''}</option>;

export function RuleSignals({rule:r}:{rule:AlarmRule}) {
  const t = useTagStore(s=>r.thresholdTagId ? s.points[r.thresholdTagId] : undefined);
  const gate = useTagStore(s=>r.inhibitTagId ? s.points[r.inhibitTagId] : undefined);
  const blocked = gate?.quality==='good' && gate.value===true;
  const invalid = t?.quality!=='good' || t.value==null ||
    (isRate(r.condition) && Number(t.value)<=r.deadband);
  return <>
    {r.thresholdTagId && <span className={'mt-1 block '+(invalid?'text-amber-300':'text-sky-300')}>
      {invalid?'阈值无效，暂停判断':'当前阈值 '+t?.value}
    </span>}
    {r.inhibitTagId && <span className={'mt-1 block '+(blocked?'text-amber-300':'text-zinc-400')}>
      {r.enabled && blocked?'条件抑制中':gate?.quality==='good'?'条件抑制未生效':'信号无效，未抑制'} · {r.inhibitTagId}
    </span>}
  </>;
}

type Props = {
  rule:AlarmRule; tags:TagDefinition[]; available:TagDefinition[]; rules:AlarmRule[];
  error:string; change:(next:AlarmRule)=>void; cancel:()=>void; save:(e:FormEvent)=>Promise<void>;
};

export function RuleEditor({rule:r,tags,available,rules,error,change,cancel,save}:Props) {
  const [busy,setBusy]=useState(false);
  const tag=tags.find(t=>t.id===r.tagId);
  const modbus=useTagStore(s=>s.devices.some(d=>d.id===tag?.deviceId && isModbus(d?.driverType)));
  const type=tag?.dataType ?? '';
  const s7=useTagStore(s=>s.devices.some(d=>d.id===tag?.deviceId && d.driverType==='siemens_s7'));
  const s7Width=s7 && tag ? s7IntegerWidth(tag.address) : undefined;
  const bits=s7Width ?? (type==='int' && modbus ? 16 : Number(type.match(/\d+$/)?.[0] ?? 32));
  const targets=tags.filter(t=>t.id!==r.tagId && isNumeric(t));
  const signals=tags.filter(t=>t.id!==r.tagId && t.dataType==='bool');
  const rate=isRate(r.condition);
  const isBit=r.condition==='bit';
  const fixed=r.thresholdTagId===undefined;
  const numeric=!discrete(r.condition);
  const invalidRate=rate && fixed && (r.threshold==null || r.threshold<=r.deadband);
  const patch=(changes:Partial<AlarmRule>)=>change({...r,...changes});
  function select(c:AlarmCondition, next=tag) {
    const switched=next?.id!==r.tagId;
    const binary=c==='bit'||c==='eq_bool';
    const thresholdTagId=discrete(c)||switched ? undefined:r.thresholdTagId;
    patch({
      tagId:next?.id ?? r.tagId, condition:c, thresholdTagId,
      inhibitTagId:r.inhibitTagId===next?.id ? undefined:r.inhibitTagId,
      bitIndex:c==='bit'?r.bitIndex??0:undefined,
      threshold:c==='comm_bad'||thresholdTagId!==undefined?null:binary?1:switched?null:r.threshold,
      deadband:discrete(c)||switched?0:r.deadband,
      severity:c==='high_high'||c==='low_low'?'critical':c==='high'||c==='low'?'warning':r.severity,
    });
  }
  const onSubmit=async(e:FormEvent)=>{
    e.preventDefault();
    if(busy || invalidRate)return;
    setBusy(true);
    try {await save(e);} finally {setBusy(false);}
  };
  return <DialogSurface wide title="报警条件配置" cancel={()=>{if(!busy)cancel();}}>
    <form onSubmit={onSubmit} className="space-y-4 p-5 text-xs text-zinc-300">
      <div className="grid grid-cols-2 gap-3">
        <label>报警名称<input className={input} required value={r.name} onChange={e=>patch({name:e.target.value})}/></label>
        <label>监控变量<select required aria-label="监控变量" className={input} value={r.tagId} onChange={e=>{
          const t=available.find(t=>t.id===e.target.value);
          if(t)select(allowedConditions(t.dataType)[0],t);
        }}>{available.map(option)}</select></label>
        {tag && isNumeric(tag) && <div className="col-span-2 grid grid-cols-4 gap-2">
          {limits.map(c=>{
            const existing=rules.filter(x=>x.id!==r.id && x.tagId===r.tagId && x.condition===c);
            return <button type="button" key={c} aria-pressed={c===r.condition} onClick={()=>select(c)}
              className={'rounded-lg border px-3 py-2 text-left '+(c===r.condition?'border-sky-500 bg-sky-950/60':'border-zinc-700 bg-zinc-900 hover:border-zinc-500')}>
              <b className={c==='high_high'||c==='low_low'?'text-rose-300':'text-amber-300'}>{conditions[c]}</b>
              <span className="mt-1 block truncate text-[11px] text-zinc-400">{c===r.condition?'本条规则':existing.length?'已有 '+existing.map(x=>x.thresholdTagId??x.threshold).join('、'):'未设置'}</span>
            </button>;
          })}
          <p className="col-span-4 text-zinc-400">每次保存一条独立规则。四限可同时触发，建议按 HH ＞ H ＞ L ＞ LL 设置。</p>
        </div>}
        <label>触发条件<select aria-label="触发条件" className={input} value={r.condition} onChange={e=>select(e.target.value as AlarmCondition)}>
          {allowedConditions(type).map(c=><option key={c} value={c}>{conditions[c]}</option>)}
        </select></label>
        <label>报警级别<select className={input} value={r.severity} onChange={e=>patch({severity:e.target.value as AlarmRule['severity']})}>
          <option value="critical">一级报警</option><option value="warning">二级报警</option><option value="info">三级报警</option>
        </select></label>
        {numeric && <>
          <label>阈值来源<select aria-label="阈值来源" className={input} value={fixed?'fixed':'tag'} onChange={e=>patch({thresholdTagId:e.target.value==='tag'?'':undefined,threshold:null})}>
            <option value="fixed">固定阈值</option><option value="tag" disabled={!targets.length}>动态阈值 · 引用变量</option>
          </select></label>
          <label>{fixed?'触发阈值':'阈值变量'} {tag?.unit}{rate?' /秒':''}
            {fixed?<input required type="number" step="any" className={input} aria-label="触发阈值" value={r.threshold??''}
              onChange={e=>patch({threshold:e.target.value===''?null:+e.target.value})}/>:
              <select required aria-label="阈值变量" className={input} value={r.thresholdTagId} onChange={e=>patch({thresholdTagId:e.target.value})}>
                <option value="">请选择同量纲的数值变量</option>{targets.map(option)}
              </select>}
          </label>
        </>}
        {isBit && <label>位号 · 原始整数的最低位为 0<input required aria-label="位号" type="number" min={0} max={bits-1} className={input} value={r.bitIndex??''} onChange={e=>patch({bitIndex:e.target.value===''?undefined:+e.target.value})}/></label>}
        {(r.condition==='eq_bool'||isBit) && <label>触发状态<select aria-label="触发状态" className={input} value={r.threshold??1} onChange={e=>patch({threshold:+e.target.value})}>
          <option value={1}>{isBit?'置位 · 1':'开启 · true'}</option><option value={0}>{isBit?'复位 · 0':'关闭 · false'}</option>
        </select></label>}
        <label>触发延时（秒）<input className={input} required type="number" min={0} max={86400} value={r.delaySecs} onChange={e=>patch({delaySecs:+e.target.value})}/></label>
        {numeric && <label>恢复死区<input className={input} required type="number" min={0} step="any" value={r.deadband} onChange={e=>patch({deadband:+e.target.value})}/></label>}
        <label className="col-span-2">条件抑制 · 布尔变量为真时暂停新报警<select aria-label="条件抑制" className={input} value={r.inhibitTagId??''} onChange={e=>patch({inhibitTagId:e.target.value||undefined})}>
          <option value="">不启用条件抑制</option>{signals.map(option)}
        </select></label>
        <label className="col-span-2">报警提示信息<input className={input} value={r.message} onChange={e=>patch({message:e.target.value})}/></label>
      </div>
      <div className="rounded-lg border border-sky-900/60 bg-sky-950/20 px-3 py-2 leading-5">
        <b className="break-all text-sky-300">{r.tagId} · {conditionText(r)}</b>
        <RuleSignals rule={r}/>
        {rate?<p>相邻有效采样按实际秒数计算。阈值必须大于死区。设有延时时，须由到期后的新采样确认。</p>:
          numeric && <p>高限按阈值减死区恢复，低限按阈值加死区恢复。仅对质量正常的数值判断。</p>}
        {r.inhibitTagId && <p>已有报警仍可恢复和确认。抑制信号质量异常时不阻止新报警。</p>}
      </div>
      {(error||invalidRate) && <p role="alert" className="text-rose-300">{error||'变化率阈值必须为正且大于恢复死区'}</p>}
      <footer className="flex items-center justify-end gap-3">
        <label className="mr-auto flex items-center gap-2"><input type="checkbox" checked={r.enabled} onChange={e=>patch({enabled:e.target.checked})}/>启用规则</label>
        <button type="button" disabled={busy} className={dialogCancel} onClick={cancel}>取消</button>
        <button className={dialogPrimary} disabled={busy||invalidRate}>{busy?'保存中…':'保存生效'}</button>
      </footer>
    </form>
  </DialogSurface>;
}
