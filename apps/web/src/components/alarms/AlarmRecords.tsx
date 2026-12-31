import { conditionText } from './conditions';
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { connection, scadaApi, hasPermission, restrictedScreens } from '../../transport/api';
import { useAlarmStore } from '../../stores/useAlarmStore';
import type { AlarmEvent, AlarmHistory, AlarmRule, AlarmSeverity, AlarmState, AuditLogRecord } from '../../types/scada';

const levels = { critical: '一级', warning: '二级', info: '三级' };
const colors = { critical: 'text-red-400', warning: 'text-amber-300', info: 'text-sky-300' };
const states: Record<AlarmState, string> = {
  active_unacked: '活动 · 待确认', active_acked: '活动 · 已确认',
  cleared_unacked: '已恢复 · 待确认', cleared_acked: '已恢复 · 已确认',
};
const reasons: Record<string, string> = { stopped: '工程停止', idle: '无采集测点', recovered: '信号恢复', disabled: '已禁用', deleted: '已删除', rule_changed: '规则调整' };
const actions: Record<string, string> = { save_alarm_rule: '保存规则', delete_alarm_rule: '删除规则', ack_alarm: '确认报警', suppress_alarm: '抑制报警', release_alarm: '解除抑制' };
const field = 'rounded border border-zinc-700 bg-[#17171c] px-2 py-1.5 text-zinc-200 [color-scheme:dark]';
const btn = 'rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 hover:bg-zinc-700 disabled:opacity-40';
const time = (ts?: string | null) => ts ? new Date(ts).toLocaleString() : '—';
const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19);
const duration = (n: number | null) => n == null ? '—' : n < 60 ? n.toFixed(1) + ' 秒' : (n / 60).toFixed(1) + ' 分';

export function AlarmTrace({ ruleId, event, close }: { ruleId: string; event?: AlarmEvent; close: () => void }) {
  const [logs, setLogs] = useState<AuditLogRecord[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    scadaApi.alarmTrace(ruleId, event?.id).then((rows) => { if (current) setLogs(rows); })
      .catch((e) => { if (current) setError(String(e)); });
    return () => { current = false; };
  }, [ruleId, event?.id, event?.state]);
  const rule = event?.detail?.rule;
  const timeline = event ? [
    { at: event.triggeredAt, text: '触发 · ' + event.triggerValue },
    { at: event.ackedAt, text: '确认 · ' + event.ackedBy + ' ' + (event.detail?.ackNote || '') },
    { at: event.clearedAt, text: (reasons[event.detail?.clearReason ?? ''] ?? '已恢复') + ' · ' + (event.detail?.clearValue ?? '—') },
  ].filter((step) => step.at).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!)) : [];
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={close}>
      <aside role="dialog" aria-label="事件追溯" className="h-full w-[570px] max-w-full space-y-4 overflow-auto border-l border-zinc-700 bg-[#1b1b21] p-5 text-xs text-zinc-200 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between text-sm font-semibold">
          {event ? '事件追溯' : '规则操作审计'}<button aria-label="关闭追溯" onClick={close}><X size={16} /></button>
        </div>
        <div className="break-all font-mono text-zinc-400">规则 {ruleId}{event && <p>事件 {event.id}</p>}</div>
        {event && (
          <div className="space-y-2 rounded border border-zinc-700 bg-[#16161b] p-3">
            <div className={colors[event.severity]}>{levels[event.severity]} · {event.ruleName} · {states[event.state]}</div>
            <p>{event.tagId} · {event.message}</p>
            {rule && <p className="text-zinc-400">触发时配置 · {conditionText(rule)} · 延时 {rule.delaySecs} 秒 · 恢复死区 {rule.deadband}</p>}
            {!!event.detail?.groupNotice?.stormStarts.length && <p className="text-rose-300">触发报警风暴 · {event.detail.groupNotice.stormStarts.length} 组</p>}
            {event.detail?.groupNotice && (event.detail.groupNotice.sound||event.detail.groupNotice.popup) && <p>通知策略 · {event.detail.groupNotice.popup?'弹窗 ':''}{event.detail.groupNotice.sound?'提示音':''}</p>}
            {rule?.thresholdTagId && <p>触发时阈值 · {event.detail.effectiveThreshold ?? '—'}</p>}
            {rule?.inhibitTagId && <p>条件抑制变量 · {rule.inhibitTagId}</p>}
            {rule && (rule.condition==='bit' || rule.condition.startsWith('rate_')) &&
              <p>{rule.condition==='bit'?'原始字':'触发时工程值'} · {event.detail.sourceValue ?? '—'}</p>}
            {timeline.map((step, i) => <div className="break-words" key={i}><span className="mr-3 font-mono text-blue-300">{time(step.at)}</span>{step.text}</div>)}
          </div>
        )}
        <h4 className="font-semibold">{event ? '本事件确认及关联规则操作' : '规则和相关事件操作'} · 最近 200 条</h4>
        {error ? <p role="alert" className="text-red-300">{error}</p> : !logs ? '正在读取…' : !logs.length ? '暂无关联操作' : logs.map((a) => {
          const sup = a.payload.suppression as AlarmRule['suppression'];
          return (
            <details key={a.id} className="border-b border-zinc-700 pb-3">
              <summary className="cursor-pointer">
                {time(a.ts)} · {a.operator} · {actions[a.action] || a.action}
                <span className={a.success ? 'text-emerald-400' : 'text-red-400'}>{a.success ? ' 成功' : ' 失败'}</span>
                {sup && <p className="mt-1 break-words text-amber-300">{sup.reason} · 计划截止 {time(sup.until)}</p>}
              </summary>
              <pre className="mt-2 whitespace-pre-wrap break-all rounded bg-zinc-950 p-2 text-zinc-400">{a.target} · {a.message}{'\n'}{JSON.stringify(a.payload, null, 2)}</pre>
            </details>
          );
        })}
      </aside>
    </div>
  );
}

interface Props {
  groupId?: string;
  members?: Set<string>;
  history: boolean;
  keyword: string;
  severity: AlarmSeverity | 'all';
  refresh: number;
}

export function AlarmRecords({ groupId, members, history, keyword, severity, refresh }: Props) {
  const live = useAlarmStore((s) => s.activeAlarms);
  const acknowledge = useAlarmStore((s) => s.acknowledge);
  const [state, setState] = useState<AlarmState | ''>('');
  const [from, setFrom] = useState(() => local(Date.now() - 7 * 86400000));
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<AlarmHistory>();
  const [selected, setDetail] = useState<AlarmEvent>();
  const latest = useAlarmStore((s) => selected && s.recentAlarms.find((item) => item.id === selected.id));
  // A transition may arrive while the history table is reloading or the drawer is open.
  const detail = latest && (!selected?.ackedAt || latest.ackedAt) && (!selected?.clearedAt || latest.clearedAt)
    ? latest : selected;
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<AlarmEvent>();
  const [ruleId, setRuleId] = useState('');
  useEffect(() => { setPage(1); }, [keyword, severity, state, from, to, ruleId, refresh, groupId, members]);
  useEffect(() => {
    if (!history) return;
    setError('');
    setResult(undefined);
    const end = to ? Date.parse(to) : Date.now();
    if (!from || !(Date.parse(from) <= end)) { setError('请选择有效的触发时间范围'); return; }
    const params = new URLSearchParams({ page: String(page), pageSize: '50', start: new Date(from).toISOString(), end: new Date(end).toISOString() });
    if (keyword.trim()) params.set('keyword', keyword.trim());
    if (groupId) params.set('groupId', groupId);
    if (ruleId) params.set('ruleId', ruleId);
    if (state) params.set('state', state);
    if (severity !== 'all') params.set('severity', severity);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      scadaApi.alarmHistory(params, controller.signal)
        .then((report) => { if (!controller.signal.aborted) setResult(report); })
        .catch((e) => { if (!controller.signal.aborted) setError(String(e)); });
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [history, keyword, severity, state, from, to, page, ruleId, refresh, reload, groupId, members]);
  const rows = history ? result?.events ?? [] : live.filter((e) =>
    (!members || members.has(e.tagId)) && (!state || state === e.state) && (severity === 'all' || severity === e.severity)
      && [e.id, e.ruleId, e.ruleName, e.tagId, e.message, e.ackedBy].some((v) => v?.toLowerCase().includes(keyword.trim().toLowerCase())));
  const stats = result?.stats;
  const pages = result ? Math.max(1, Math.ceil(result.stats.total / result.pageSize)) : 1;
  async function ack(e: AlarmEvent, note: string) {
    setBusy(true);
    setError('');
    try {
      await acknowledge(e.id, note);
      if (history) setResult(undefined);
      setConfirming(undefined);
      if (history && rows.length === 1 && page > 1 && state) setPage(page - 1);
      else setReload((v) => v + 1);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return (
    <section className="space-y-3 p-3 text-xs text-zinc-300">
      {restrictedScreens() && hasPermission('acknowledge') && <p className="text-amber-300">本工程已限制画面操作。请在获授权画面中通过可操作的报警表确认报警。</p>}
      <div className="flex flex-wrap items-center gap-2">
        {history && <>
          <span>触发时间</span>
          <input aria-label="起始时间" type="datetime-local" step="1" className={field} value={from} onChange={(e) => setFrom(e.target.value)} />
          <span>至</span>
          <input aria-label="截止时间" type="datetime-local" step="1" className={field} value={to} onChange={(e) => setTo(e.target.value)} />
          {!to && <span className="text-zinc-500">当前时间</span>}
          <button className={btn} onClick={() => { setFrom(local(Date.now() - 86400000)); setTo(''); }}>近 24 小时</button>
        </>}
        <select aria-label="报警状态" className={field} value={state} onChange={(e) => setState(e.target.value as AlarmState | '')}>
          <option value="">全部状态</option>
          {Object.entries(states).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
        {ruleId && <button className={btn} onClick={() => setRuleId('')}>{ruleId} ×</button>}
      </div>
      {history && stats && <>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {Object.entries({ '区间报警': stats.total, '仍处于活动状态': stats.active, '待确认（含已恢复）': stats.unacked, '平均确认耗时': duration(stats.avgAckSecs) }).map(([name, value]) =>
            <div key={name} className="rounded border border-zinc-700 bg-[#1b1b22] px-3 py-2 text-zinc-400">{name}<div className="mt-1 text-lg font-semibold text-zinc-100">{value}</div></div>)}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {(['critical','warning','info'] as const).map((s) => <span key={s} className={colors[s]}>{levels[s]} {stats.severity[s] ?? 0}</span>)}
          <span>已结束事件平均持续 {duration(stats.avgDurationSecs)}</span>
          <span className="text-zinc-500">高频规则</span>
          {stats.topRules.map(([id, n]) => <button key={id} className="text-blue-300 hover:underline" onClick={() => setRuleId(id)}>{id} ({n})</button>)}
        </div>
      </>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {history && !result && !error ? <p>正在查询…</p> : !rows.length ? <p className="py-10 text-center text-zinc-400">没有符合条件的报警</p> : (
        <div className="overflow-auto">
          <table className="w-full whitespace-nowrap text-left text-[11px]">
            <thead className="bg-[#23232b] text-zinc-400"><tr>{['触发时间','级别','规则 / 测点','触发值','状态','确认人 / 时间','恢复或结束时间','操作'].map((label) => <th className="px-2 py-2" key={label}>{label}</th>)}</tr></thead>
            <tbody>{rows.map((e) => (
              <tr key={e.id} className="border-b border-zinc-800 hover:bg-zinc-800/60">
                <td className="px-2 py-2">{time(e.triggeredAt)}</td>
                <td className={'px-2 ' + colors[e.severity]}>{levels[e.severity]}</td>
                <td className="max-w-60 px-2"><div className="truncate text-zinc-100">{e.ruleName} · {e.tagId}</div><div className="truncate text-zinc-400" title={e.message}>{e.message}</div></td>
                <td className="max-w-32 truncate px-2" title={e.triggerValue}>{e.triggerValue}</td>
                <td className={e.ackedAt ? 'px-2' : 'px-2 text-amber-300'}>{states[e.state]}</td>
                <td className="px-2">{e.ackedBy || '—'}<div className="text-zinc-500">{time(e.ackedAt)}</div></td>
                <td className="px-2">{time(e.clearedAt)}<div className="text-zinc-500">{reasons[e.detail?.clearReason ?? '']}</div></td>
                <td className="px-2">
                  {!e.ackedAt && !restrictedScreens() && hasPermission('acknowledge') && <button disabled={busy} className="mr-2 rounded bg-amber-700 px-2 py-1 text-white" onClick={() => { setError(''); setConfirming(e); }}>确认</button>}
                  <button className="text-blue-300 hover:underline" onClick={() => setDetail(e)}>追溯</button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {history && result && <div className="flex items-center justify-end gap-3">
        <button className={btn} disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
        {page} / {pages}
        <button className={btn} disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页</button>
      </div>}
      {confirming && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
          <form role="dialog" aria-label="确认报警" className="w-full max-w-md space-y-4 rounded-lg border border-zinc-700 bg-[#202025] p-5 shadow-xl"
            onSubmit={(e) => { e.preventDefault(); void ack(confirming, String(new FormData(e.currentTarget).get('note') ?? '')); }}>
            <h3 className="text-sm font-semibold text-white">确认报警 · {confirming.ruleName}</h3>
            <p>{confirming.tagId} · {time(confirming.triggeredAt)} · {confirming.triggerValue}</p>
            <p>{confirming.message}</p>
            <textarea name="note" aria-label="确认说明" maxLength={500} rows={3} placeholder="现场处理说明（选填）" className={field + ' w-full'} />
            {error && <p role="alert" className="text-red-300">{error}</p>}
            <div className="flex items-center gap-3">
              <span className="mr-auto text-zinc-400">确认人 · {connection.user?.name}</span>
              <button type="button" disabled={busy} onClick={() => setConfirming(undefined)}>取消</button>
              <button type="submit" disabled={busy} className="rounded bg-amber-700 px-3 py-2 text-white">确认报警</button>
            </div>
          </form>
        </div>
      )}
      {detail && <AlarmTrace ruleId={detail.ruleId} event={detail} close={() => setDetail(undefined)} />}
    </section>
  );
}
