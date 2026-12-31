import { useEffect, useState } from 'react';
import { scadaApi } from '../../transport/api';
import type { AlarmRule, AutomationScript, AutomationStatus, ScriptTrigger, TagDefinition } from '../../types/scada';

const triggers: Record<ScriptTrigger, string> = {
  manual: '手动执行', start: '工程启动', stop: '工程停止', interval: '周期执行', change: '变量变化', alarm: '报警事件', recipe: '配方执行结束',
};
const field = 'ml-1 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-zinc-200';
const ids = (s: string) => [...new Set(s.split(/[,，\n]/).map(x => x.trim()).filter(Boolean))];

export function TaskPanel({ script, tags, edit, sample, setSample }: {
  sample: string; setSample: (value: string) => void;
  script: AutomationScript; tags: TagDefinition[]; edit: (change: Partial<AutomationScript>) => void;
}) {
  const [rules, setRules] = useState<AlarmRule[]>([]);
  const [error, setError] = useState('');
  const trigger = script.trigger ?? 'manual';
  useEffect(() => {
    if (trigger !== 'alarm') return;
    let live = true;
    scadaApi.listAlarmRules().then(list => { if (live) setRules(list); })
      .catch(e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [trigger]);

  return <section className="max-h-52 shrink-0 overflow-y-auto border-b border-zinc-800 bg-[#1c1c22] px-3 py-2 text-[11px] text-zinc-400">
    <div className="flex flex-wrap items-center gap-3">
      <label>触发<select className={field} value={trigger} onChange={e => edit({
        trigger: e.target.value as ScriptTrigger, enabled: false,
      })}>{Object.entries(triggers).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      {trigger === 'interval' && <label>周期 ms<input type="number" min={100} max={86400000} className={field + ' w-24'}
        value={script.intervalMs ?? 1000} onChange={e => edit({ intervalMs: Number(e.target.value) })} /></label>}
      {trigger === 'change' && <label>变量<select className={field + ' max-w-48'} value={script.tagId ?? ''} onChange={e => edit({ tagId: e.target.value })}>
        <option value="">请选择变量</option>{tags.map(t => <option key={t.id}>{t.id}</option>)}</select></label>}
      {trigger === 'recipe' && <label>配方 ID<input className={field} placeholder="空白订阅所有配方" value={script.recipeId ?? ''}
        onChange={e => edit({recipeId: e.target.value.trim()})} /></label>}
      {trigger === 'alarm' && <>
        <select aria-label="报警规则" className={field + ' max-w-44'} value={script.ruleId ?? ''} onChange={e => edit({ ruleId: e.target.value })}>
          <option value="">全部可读规则</option>{rules.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <select aria-label="报警状态" className={field} value={script.alarmState ?? ''} onChange={e => edit({alarmState: e.target.value})}>
          <option value="">全部状态</option><option value="active_unacked">触发未确认</option><option value="active_acked">活动已确认</option>
          <option value="cleared_unacked">恢复未确认</option><option value="cleared_acked">恢复已确认</option>
        </select>
        {error && <span className="text-red-300">{error}</span>}
      </>}
      <label>超时 ms<input type="number" min={20} max={5000} className={field + ' w-20'} value={script.timeoutMs ?? 1000}
        onChange={e => edit({timeoutMs: Number(e.target.value)})} /></label>
      {trigger !== 'manual' && <label className="flex items-center gap-1 text-sky-300">
        <input type="checkbox" checked={script.enabled ?? false} onChange={e => edit({enabled: e.target.checked})} />启用自动任务</label>}
      <span className="ml-auto">保存后生效</span>
    </div>
    <details className="mt-1.5">
      <summary className="cursor-pointer text-blue-300">读写权限　{script.readTags ? '可读 ' + script.readTags.length : '全工程可读'} · 可写 {script.writeTags?.length ?? 0}</summary>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <label><input type="checkbox" checked={!script.readTags} onChange={e => edit({ readTags: e.target.checked ? undefined : [] })} /> 全工程读取（含审计）
          {script.readTags && <textarea aria-label="可读变量" className={field + ' block w-full'} defaultValue={script.readTags.join(', ')} onChange={e => edit({readTags: ids(e.target.value)})} />}</label>
        <label>可写变量，留空禁止写入
          <textarea aria-label="可写变量" className={field + ' block w-full'} defaultValue={script.writeTags?.join(', ')} onChange={e => edit({writeTags: ids(e.target.value)})} /></label>
      </div>
      <p>按变量 ID 填写，用逗号或换行分隔。执行时还会核对账号权限。用 scada.event 读取事件内容。</p>
    </details>
    <details className="mt-1.5">
      <summary className="cursor-pointer text-blue-300">模拟事件 {sample && '· 已设置'}</summary>
      <div className="my-2 flex items-center gap-3">
        <button className={field} onClick={() => setSample(JSON.stringify({
          type: 'change', tagId: script.tagId || 'I', previous: {value: 2, quality: 'good'}, point: {value: 7, quality: 'good'},
        }))}>变量变化示例</button>
        <button className={field} onClick={() => setSample(JSON.stringify({
          type: 'alarm', tagId: 'I', alarm: {ruleId: script.ruleId || 'high', state: script.alarmState || 'active_unacked', severity: 'warning'},
        }))}>报警示例</button>
        <button className={field} onClick={() => setSample(JSON.stringify({type: 'recipe', recipeId: script.recipeId || 'rcp_peak', action: 'apply', status: 'success', version: 1}))}>配方示例</button>
        <button className={field} onClick={() => setSample('')}>清空事件</button>
      </div>
      <textarea className={field + ' w-full font-mono'} aria-label="模拟事件 JSON" value={sample}
        onChange={e => setSample(e.target.value)} placeholder="仅调试时以该 JSON 对象替代 scada.event，不改变实时变量。" />
    </details>
  </section>;
}

export function TaskMonitor() {
  const [status,setStatus] = useState<AutomationStatus>();
  const [error,setError] = useState('');
  const [filter,setFilter] = useState('');
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await scadaApi.automationStatus();
        if (live) {setStatus(data); setError('');}
      } catch (e) {if (live) setError(String(e));}
      if (live) timer = setTimeout(refresh, 2000);
    }
    void refresh();
    return () => {live = false; clearTimeout(timer);};
  }, []);
  if (error) return <p className="text-red-300">{error}</p>;
  if (!status) return <p>正在读取任务状态…</p>;
  return <>
    <div className="flex items-center gap-4 text-zinc-400">
      <span>{status.running ? '工程运行中' : '工程已停止'} · {status.scheduled ? '后台调度中' : '无常驻任务'} · 丢失事件 {status.lagged}</span>
      <select aria-label="筛选任务" className={field} value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="">全部脚本</option>{status.tasks.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </div>
    <table className="my-2 w-full text-left text-zinc-300">
      <thead className="text-zinc-500"><tr>{['任务','授权人','触发','状态','执行','失败','跳过','最近执行','耗时'].map(v => <th key={v}>{v}</th>)}</tr></thead>
      <tbody>{status.tasks.filter(t => !filter || t.id === filter).map(t => <tr key={t.id} title={t.stats?.lastError || ''}>
        <td>{t.name}</td><td>{t.owner || '—'}</td><td>{triggers[t.trigger]}</td>
        <td className={t.stats?.lastError ? 'text-red-300' : 'text-sky-300'}>{!t.enabled ? '未启用' : !status.running ? '停止' : t.stats?.running ? '执行中' : t.stats?.lastError ? '异常' : t.trigger === 'start' ? '已就绪' : '等待'}</td>
        <td>{t.stats?.runs ?? 0}</td><td>{t.stats?.failures ?? 0}</td><td>{t.stats?.skipped ?? 0}</td>
        <td>{t.stats?.lastAt ? new Date(t.stats.lastAt).toLocaleTimeString() : '—'}</td><td>{t.stats?.lastMs ?? 0} ms</td>
      </tr>)}</tbody>
    </table>
    <p className="border-t border-zinc-700 py-1 text-zinc-400">最近执行日志 · 每 2 秒刷新</p>
    {status.logs.filter(r => !filter || r.scriptId === filter).map(r => <details key={r.ts+r.scriptId+r.trigger} className="break-all">
      <summary className={'cursor-pointer ' + (r.success ? 'text-emerald-300' : 'text-red-300')}>
        {new Date(r.ts).toLocaleTimeString()}　{r.name} · {r.trigger} · {r.operator} · {r.elapsedMs} ms · {r.error || '成功'} · 写入 {r.applied}/{r.writes.length}
      </summary>
      <pre className="whitespace-pre-wrap px-4 text-zinc-300">{[...r.lines, ...r.writes.map(([id,v]) => id + ' ← ' + JSON.stringify(v))].join('\n') || '无输出'}</pre>
    </details>)}
  </>;
}
