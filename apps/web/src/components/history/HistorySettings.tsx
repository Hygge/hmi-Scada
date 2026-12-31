import { useState, type FormEvent } from 'react';
import { DialogSurface, dialogCancel, dialogInput, dialogPrimary } from '../common/DialogHost';
import { dialogs } from '../common/dialogs';
import type { HistoryGroup, TagDefinition } from '../../types/scada';

const sections = ['启用状态','触发模式','归档条件','采样压缩','保留期限'];
const field = 'mt-1 ' + dialogInput;
const box = 'rounded-lg border border-zinc-700/80 bg-black/10 p-3 space-y-2';

export function groupPolicy(g: HistoryGroup) {
  const mode = g.triggerMode === 'scheduled' ? '每日 ' + g.scheduleTimes?.join('、')
    : g.triggerMode === 'cycle' ? '周期 ' + g.archiveIntervalMs + ' ms' : '变化 · 死区 ' + (g.archiveDeadband ?? 0);
  return [g.enabled === false && '已暂停',mode,
    g.conditionTagId && g.conditionTagId + ' = ' + (g.conditionValue ?? true),
    g.compressionEnabled && g.triggerMode !== 'scheduled' && '压缩 ±' + (g.compressionTolerance ?? 0),
    g.retentionDays ? g.retentionDays + ' 天' : '永久'].filter(Boolean).join(' · ');
}

interface Props {
  group: HistoryGroup; groups: HistoryGroup[]; tags: TagDefinition[]; batch: boolean;
  close: () => void; save: (groups: HistoryGroup[]) => Promise<void>;
}

export function HistorySettings({ group, groups, tags, batch, close, save }: Props) {
  const [mode, setMode] = useState(group.triggerMode);
  const [selected, setSelected] = useState([group.id]);
  const [apply, setApply] = useState(sections.map(() => !batch));
  const [gate, setGate] = useState(group.conditionTagId ?? '');
  const [compress, setCompress] = useState(group.compressionEnabled ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const timed = apply[1] && mode === 'scheduled';
  const targets = groups.filter(g => selected.includes(g.id));
  const section = (i:number) => <label className="flex items-center gap-2 font-medium text-zinc-100">
    {batch && <input type="checkbox" checked={apply[i]} onChange={e => setApply(apply.map((b,k) => k === i ? e.target.checked : b))} />}
    {sections[i]}
  </label>;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const patch: Partial<HistoryGroup> = {};
    if (apply[0]) patch.enabled = data.has('enabled');
    if (apply[1]) {
      patch.triggerMode = mode;
      if (mode === 'cycle') patch.archiveIntervalMs = Number(data.get('interval'));
      if (mode === 'cov') patch.archiveDeadband = Number(data.get('band'));
      if (timed) patch.scheduleTimes = String(data.get('times')).trim().split(/[,，、\s]+/).filter(Boolean);
    }
    if (apply[2]) {
      patch.conditionTagId = gate || undefined;
      patch.conditionValue = gate ? data.get('value') === 'true' : undefined;
    }
    if (apply[3] && !timed) {
      patch.compressionEnabled = compress;
      if (compress) {
        patch.compressionTolerance = Number(data.get('tolerance'));
        patch.compressionMaxSecs = Number(data.get('heartbeat'));
      }
    }
    if (apply[4]) patch.retentionDays = Number(data.get('days'));
    const next = groups.map(g => selected.includes(g.id) ? { ...g, ...patch } : g);
    const shorter = targets.filter(g => patch.retentionDays && (!g.retentionDays || patch.retentionDays < g.retentionDays));
    setBusy(true);
    try {
      if (shorter.length && !await dialogs.decide(shorter.map(g=>g.name).join('、') +
        ' 将只保留最近 ' + patch.retentionDays + ' 天的数据。过期记录会被后台清理，无法撤销。','缩短历史保留期','确认缩短',true)) return;
      await save(next);
      close();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  return <DialogSurface title={batch ? '批量配置归档组' : '归档配置 · ' + group.name} wide={batch ? 'full' : true} cancel={() => !busy && close()}>
    <form className="space-y-4 p-5 text-xs text-zinc-300" onSubmit={submit}>
      <div className={batch ? 'grid gap-4 md:grid-cols-[31%_1fr]' : ''}>
        {batch && <aside className={box}>
          <div className="flex items-center justify-between font-semibold text-zinc-100">历史组 · {targets.length} / {groups.length}
            <button type="button" className="text-blue-400" onClick={() => setSelected(targets.length === groups.length ? [] : groups.map(g=>g.id))}>{targets.length === groups.length ? '清空' : '全选'}</button>
          </div>
          <div className="max-h-[49vh] space-y-1 overflow-y-auto">{groups.map(g=>
            <label key={g.id} className="flex cursor-pointer items-start gap-2 rounded bg-zinc-800/70 p-2">
              <input className="mt-1" type="checkbox" checked={selected.includes(g.id)} onChange={e=>setSelected(e.target.checked ? [...selected,g.id] : selected.filter(id=>id!==g.id))}/>
              <span className="min-w-0 break-words">{g.name} · {g.tagIds.length} 点<span className="mt-1 block leading-5 text-zinc-400">{groupPolicy(g)}</span></span>
            </label>)}</div>
          <p className="leading-5 text-blue-300">初始值来自「{group.name}」。仅勾选的配置项会覆盖所选组，成员保持不变。</p>
        </aside>}
        <div className="min-w-0 space-y-3">
          <div className={box}>{section(0)}
            <label className="flex items-center gap-2"><input type="checkbox" name="enabled" defaultChecked={group.enabled !== false} disabled={!apply[0]} /> 启用归档 · 暂停期间保留期限仍生效</label>
          </div>
          <div className={box}>{section(1)}
            <fieldset disabled={!apply[1]} className="grid grid-cols-[38%_1fr] items-end gap-3 disabled:opacity-50">
              <select aria-label="触发模式" className={field} value={mode} onChange={e=>setMode(e.target.value as HistoryGroup['triggerMode'])}>
                <option value="cycle">周期归档</option><option value="cov">变化归档</option><option value="scheduled">每日定时归档</option>
              </select>
              {mode==='cycle' ? <label>周期 (ms)<input name="interval" className={field} type="number" min={100} max={86400000} required defaultValue={group.archiveIntervalMs}/></label>
                : mode==='cov' ? <label>变化死区（工程值）<input name="band" className={field} type="number" step="any" min={0} required defaultValue={group.archiveDeadband ?? 0}/></label>
                : <label>北京时间 · 最多 24 个时刻<input name="times" required className={field} defaultValue={group.scheduleTimes?.join(', ') ?? '08:00, 20:00'}/></label>}
            </fieldset>
            {timed && <p>时刻用逗号分隔，可精确到秒。按时保存最新快照，跳过无样本变量。</p>}
          </div>
          <div className={box}>{section(2)}
            <fieldset disabled={!apply[2]} className="flex gap-2 disabled:opacity-50">
              <select aria-label="布尔条件变量" className={field} value={gate} onChange={e=>setGate(e.target.value)}>
                <option value="">无条件</option>{tags.filter(t=>t.dataType==='bool').map(t=><option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}
              </select>
              <select className={field + ' max-w-36'} aria-label="条件值" disabled={!gate} name="value" defaultValue={String(group.conditionValue ?? true)}>
                <option value="true">为真时归档</option><option value="false">为假时归档</option>
              </select>
            </fieldset>
            {gate && <p>条件变量质量良好且值匹配时才允许采样。</p>}
          </div>
          <div className={box}>{section(3)}
            <fieldset disabled={!apply[3] || timed} className="grid grid-cols-3 items-end gap-3 disabled:opacity-50">
              <label className="flex items-center gap-2 pb-3"><input type="checkbox" checked={compress} onChange={e=>setCompress(e.target.checked)}/> 启用压缩</label>
              <label>工程值容差<input className={field} type="number" step="any" min={0} name="tolerance" required disabled={!compress} defaultValue={group.compressionTolerance ?? 0}/></label>
              <label>最大间隔 (秒)<input className={field} type="number" min={1} max={86400} name="heartbeat" required disabled={!compress} defaultValue={group.compressionMaxSecs ?? 300}/></label>
            </fieldset>
            <p className="leading-5 text-zinc-400">定时快照不压缩。其他模式按容差和死区中较大值过滤，质量及开关量变化保留，达到最大间隔后记录下一次采样。</p>
          </div>
          <div className={box}>{section(4)}
            <label className="flex items-center gap-2"><input name="days" className={field+' max-w-32'} type="number" required min={0} max={36500} disabled={!apply[4]} defaultValue={group.retentionDays}/> 天 · 0 永久保留，过期数据自动清理</label>
          </div>
        </div>
      </div>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <footer className="flex items-center justify-end gap-2">
        <span className="mr-auto">涉及 {targets.length} 组 · {targets.reduce((n,g)=>n+g.tagIds.length,0)} 个变量</span>
        <button type="button" disabled={busy} className={dialogCancel} onClick={close}>取消</button>
        <button type="submit" disabled={busy || !targets.length || !apply.some(Boolean)} className={dialogPrimary}>{busy ? '保存中…' : '保存配置'}</button>
      </footer>
    </form>
  </DialogSurface>;
}
