import { useState } from 'react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import type { AlarmCondition, AlarmTemplate, ArchiveTemplate, UdtField } from '../../types/scada';

import { conditions, allowedConditions, discrete, isRate } from '../alarms/conditions';
export const severities = { info: '提示', warning: '警告', critical: '严重' };
const input = 'mt-1 block w-full min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-2 text-zinc-100 focus:border-blue-500';
const defaultPolicy: ArchiveTemplate = { enabled: true, triggerMode: 'cycle', archiveIntervalMs: 1000, archiveDeadband: 0, retentionDays: 0 };

export function MemberTemplates({ field, close, save }: {
  field: UdtField; close: () => void; save: (field: UdtField) => void;
}) {
  const [rules, setRules] = useState(field.alarmTemplates ?? []);
  const [mode, setMode] = useState(!field.archive ? 'off' : field.archiveTemplate?.triggerMode ?? 'default');
  const [policy, setPolicy] = useState(field.archiveTemplate ?? defaultPolicy);
  const allowed = allowedConditions(field.dataType);
  const update = (id: string, patch: Partial<AlarmTemplate>) =>
    setRules(items => items.map(item => item.id === id ? { ...item, ...patch } : item));
  const custom = mode === 'cycle' || mode === 'cov';
  const invalid = rules.some(r => !allowed.includes(r.condition) || !r.name.trim()) ||
    new Set(rules.map(r => r.name.trim())).size !== rules.length;

  return <DialogSurface wide="full" title={'成员模板 · ' + field.name + ' (' + field.dataType + ')'} cancel={close}>
    <form className="space-y-4 p-5 text-xs text-zinc-300" onSubmit={e => {
      e.preventDefault();
      if (!invalid) save({ ...field, alarmTemplates: rules, archive: mode !== 'off',
        archiveTemplate: custom ? { ...policy, triggerMode: mode } : undefined });
    }}>
      <section className="rounded-lg border border-zinc-700 bg-zinc-900/60 p-4">
        <h3 className="mb-3 text-sm font-semibold text-zinc-100">归档模板</h3>
        <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-4">
          <label>归档方式<select value={mode} className={input} onChange={e => setMode(e.target.value)}>
            <option value="off">不归档</option><option value="default">默认变化归档</option>
            <option value="cycle">周期归档</option><option value="cov">变化归档（死区）</option>
          </select></label>
          {custom && <>
            {mode === 'cycle' ? <label>周期 (ms)<input className={input} type="number" required min={100} max={86400000}
              value={policy.archiveIntervalMs} onChange={e => setPolicy({ ...policy, archiveIntervalMs: +e.target.value })}/></label> :
              <label>变化死区<input className={input} type="number" required min={0} step="any"
                value={policy.archiveDeadband} onChange={e => setPolicy({ ...policy, archiveDeadband: +e.target.value })}/></label>}
            <label>保留天数（0 为永久）<input className={input} type="number" required min={0} max={36500}
              value={policy.retentionDays} onChange={e => setPolicy({ ...policy, retentionDays: +e.target.value })}/></label>
            <label className="flex gap-2 py-2"><input type="checkbox" checked={policy.enabled}
              onChange={e => setPolicy({ ...policy, enabled: e.target.checked })}/>启用采样</label>
          </>}
        </div>
        <p className="mt-3 text-zinc-400">{custom ? '每个实例成员生成独立历史组。暂停采样后仍执行保留策略。' :
          mode === 'off' ? '该成员不记录历史值。' : '沿用工程默认保留天数，不创建独立历史组。'}</p>
      </section>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-zinc-100">报警模板 · {rules.length} / 16</h3>
        <button type="button" className="rounded border border-blue-800 px-3 py-1.5 text-blue-300 hover:bg-blue-950 disabled:opacity-50"
          disabled={rules.length >= 16} onClick={() => {
            const condition = allowed[0];
            setRules([...rules, {
              id: Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8,'0')).join(''),
              name: '{tag} 报警 ' + (rules.length + 1), condition, severity: 'warning',
              threshold: condition === 'comm_bad' ? null : condition === 'eq_bool' ? 1 : 0,
              message: '', enabled: true, delaySecs: 0, deadband: 0,
            }]);
          }}>添加报警</button>
      </div>
      <p className="text-zinc-400">{'名称和消息支持 {instance} 实例名、{field} 字段名、{tag} 完整变量 ID。'}</p>
      <div className="max-h-[40vh] space-y-3 overflow-auto">
        {rules.map(r => <div key={r.id} className="grid grid-cols-2 items-end gap-3 rounded-lg border border-zinc-700 bg-zinc-900/60 p-3 md:grid-cols-6">
          <label className="col-span-2">报警名称<input className={input} required value={r.name} onChange={e => update(r.id,{ name:e.target.value })}/></label>
          <label>条件<select className={input} value={r.condition} onChange={e => {
            const condition = e.target.value as AlarmCondition;
            update(r.id, { condition, bitIndex:condition==='bit'?0:undefined, threshold: condition === 'comm_bad' ? null : discrete(condition) ? 1 : r.threshold ?? 0,
              deadband: discrete(condition) ? 0 : r.deadband });
          }}>
            {!allowed.includes(r.condition) && <option disabled value={r.condition}>不兼容，请调整</option>}
            {allowed.map(c => <option key={c} value={c}>{conditions[c]}</option>)}
          </select></label>
          {r.condition==='bit' && <label>位号<input className={input} type="number" required min={0} max={Number(field.dataType.match(/\d+$/)?.[0]??32)-1}
            value={r.bitIndex??''} onChange={e=>update(r.id,{bitIndex:e.target.value===''?undefined:+e.target.value})}/></label>}
          <label>{isRate(r.condition)?'阈值 /秒':'阈值'}{r.condition === 'eq_bool'||r.condition==='bit' ?
            <select className={input} value={r.threshold ?? 1} onChange={e => update(r.id,{ threshold:+e.target.value })}>
              <option value="1">1 · 真</option><option value="0">0 · 假</option>
            </select> :
            <input className={input} type="number" step="any" required disabled={r.condition === 'comm_bad'} value={r.threshold ?? ''}
              onChange={e => update(r.id,{ threshold:e.target.value === '' ? null : +e.target.value })}/>}</label>
          <label>级别<select className={input} value={r.severity} onChange={e => update(r.id,{ severity:e.target.value as AlarmTemplate['severity'] })}>
            {Object.entries(severities).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
          </select></label>
          <label>延时 (s)<input className={input} type="number" min={0} max={86400} required value={r.delaySecs} onChange={e => update(r.id,{ delaySecs:+e.target.value })}/></label>
          <label>恢复死区<input className={input} type="number" min={0} step="any" required disabled={discrete(r.condition)}
            value={r.deadband} onChange={e => update(r.id,{ deadband:+e.target.value })}/></label>
          <label className="md:col-span-3">报警消息<input className={input} value={r.message} onChange={e => update(r.id,{ message:e.target.value })}/></label>
          <label className="flex gap-2 py-2"><input type="checkbox" checked={r.enabled} onChange={e => update(r.id,{ enabled:e.target.checked })}/>启用报警</label>
          <button type="button" className="py-2 text-red-300 hover:bg-red-950" onClick={() => setRules(rules.filter(a => a.id !== r.id))}>移除模板</button>
        </div>)}
      </div>
      {invalid && <p role="alert" className="text-red-300">请确认报警名称非空且不重复，并选择与字段类型匹配的条件。</p>}
      <footer className="flex items-center justify-end gap-3">
        <span className="mr-auto text-zinc-400">应用后请保存结构体。已有实例需另行同步。</span>
        <button type="button" className={dialogCancel} onClick={close}>取消</button>
        <button className={dialogPrimary} disabled={invalid}>应用到成员</button>
      </footer>
    </form>
  </DialogSurface>;
}
