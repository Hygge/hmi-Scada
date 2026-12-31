import { downloadCsv } from '../../transport/csv';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, RefreshCw, Search, Undo2, X } from 'lucide-react';
import { useTagStore } from '../../stores/useTagStore';
import { scadaApi } from '../../transport/api';
import type { TrendReport, TrendRequest } from '../../types/scada';
import { colors, formatValue, TrendChart } from './TrendChart';

type Range = { start: number; end: number };
const recent = (minutes: number) => {
  const end = Date.now();
  return { end, start: end - 60000 * minutes };
};
function localInput(ms: number) {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, -1);
}
const field = 'rounded border border-[#393b44] bg-[#15161a] px-2 py-1.5 text-zinc-200 [color-scheme:dark]';
const button = 'inline-flex items-center gap-1 rounded border border-[#3a3d46] bg-[#25272d] px-2 py-1.5 text-zinc-200 hover:bg-[#31343b] disabled:opacity-45';
const presets = [[5, '5 分钟'], [15, '15 分钟'], [60, '1 小时'], [1440, '24 小时'], [10080, '7 天']] as const;

export function HistoryModule({ initialIds }: { initialIds: string[] }) {
  const tags = useTagStore((s) => s.definitionList);
  const byId = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);
  const [ids, setIds] = useState(() => {
    const candidates = initialIds.length ? initialIds : tags.filter((tag) => tag.archive).map((tag) => tag.id);
    return candidates.slice(0, 8);
  });
  const [search, setSearch] = useState('');
  const [range, setRange] = useState(() => recent(15));
  const [prior, setPrior] = useState<Range[]>([]);
  const [from, setFrom] = useState(localInput(range.start));
  const [to, setTo] = useState(localInput(range.end));
  const [mode, setMode] = useState<TrendRequest['mode']>('minmax');
  const [maxPoints, setBudget] = useState(1200);
  const [shared, setShared] = useState(false);
  const [report, setReport] = useState<TrendReport | null>(null);
  const [error, setError] = useState('');
  const [rangeError, setRangeError] = useState('');
  const [csvError, setCsvError] = useState('');
  const [exporting, setExporting] = useState(false);
  const download = useRef<AbortController | null>(null);
  const request = useMemo<TrendRequest>(() => ({
    tagIds: ids, mode, maxPoints, start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString(),
  }), [ids, range, mode, maxPoints]);
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tags.filter((t) => !q || t.id.toLowerCase().includes(q) || t.name.toLowerCase().includes(q));
  }, [tags, search]);
  useEffect(() => () => download.current?.abort(), []);
  useEffect(() => {
    setError('');
    setReport(null);
    if (!request.tagIds.length) return;
    const ctl = new AbortController();
    const timer = window.setTimeout(() => {
      void scadaApi.queryTrends(request, ctl.signal)
        .then((data) => { if (!ctl.signal.aborted) setReport(data); })
        .catch((e) => { if (!ctl.signal.aborted) setError(String(e)); });
    }, 160);
    return () => { window.clearTimeout(timer); ctl.abort(); };
  }, [request]);

  function setWindow(next: Range, previous: Range[] = []) {
    setFrom(localInput(next.start));
    setTo(localInput(next.end));
    setRangeError('');
    setRange(next);
    setPrior(previous);
  }
  function submitRange() {
    const start = Date.parse(from);
    const end = Date.parse(to);
    if (!(start < end)) {
      setRangeError('请选择有效的起止时间，结束时间须晚于开始时间');
      return;
    }
    setWindow({ start, end });
  }
  const toggle = (id: string) => setIds((prev) => prev.includes(id)
    ? prev.filter((t) => t !== id) : prev.length >= 8 ? prev : [...prev, id]);
  async function exportRaw() {
    if (exporting) { download.current?.abort(); return; }
    const ctl = new AbortController();
    download.current = ctl;
    setExporting(true);
    setCsvError('');
    try {
      await downloadCsv('history-' + request.start.replace(/[:.]/g, '-') + '.csv', () => scadaApi.exportHistory(request, ctl.signal), ctl.signal);
    } catch (e) {
      if (!ctl.signal.aborted && !(e instanceof DOMException && e.name === 'AbortError')) setCsvError(String(e));
    } finally {
      setExporting(false);
      download.current = null;
    }
  }
  // Use original sample timestamps, even when the plot contains only bucket averages.
  const starts = report?.series.flatMap(({ stats }) => stats.firstSample ? [Date.parse(stats.firstSample)] : []) ?? [];
  const ends = report?.series.flatMap(({ stats }) => stats.lastSample ? [Date.parse(stats.lastSample)] : []) ?? [];
  const fitStart = Math.max(range.start, Math.min(...starts) - 1);
  const fitEnd = Math.min(range.end, Math.max(...ends) + 1);
  const dirty = Date.parse(from) !== range.start || Date.parse(to) !== range.end;

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-auto bg-[#15161a] p-3 text-xs text-zinc-300">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-zinc-400">最近</span>
        {presets.map(([m, label]) => <button type="button" key={m} className={button} onClick={() => setWindow(recent(m))}>{label}</button>)}
        <span className="ml-2 text-zinc-400">本地时间</span>
        <input aria-label="开始时间" type="datetime-local" step="0.001" className={field} value={from} onChange={(e) => setFrom(e.target.value)} />
        <span>至</span>
        <input aria-label="结束时间" type="datetime-local" step="0.001" className={field} value={to} onChange={(e) => setTo(e.target.value)} />
        <button className={button} onClick={submitRange}><RefreshCw size={13} /> 查询</button>
        <button disabled={!exporting && (!ids.length || dirty)} className="ml-auto inline-flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 text-white hover:bg-blue-500 disabled:opacity-40" onClick={exportRaw}>
          {exporting ? <X size={14} /> : <Download size={14} />}{exporting ? '取消导出' : '导出原始 CSV'}
        </button>
      </div>
      {dirty && !rangeError && <p className="text-amber-300">时间范围尚未应用，点击查询更新曲线。</p>}
      {(rangeError || csvError || error) && <p role="alert" className="break-all text-amber-300">{rangeError || csvError || error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search size={13} className="absolute left-2 top-2 text-zinc-500" />
          <input className={field + ' w-48 pl-7'} placeholder="搜索变量名或 ID" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <span className="text-zinc-400">已选 {ids.length}/8</span>
        {ids.map((id, i) => <button key={id} className="inline-flex max-w-56 items-center gap-1 rounded border border-current/30 px-2 py-1" style={{ color: colors[i] }} title={id + ' · 移除'} onClick={() => toggle(id)}>
          <span className="truncate">{byId.get(id)?.name || id}</span><X className="shrink-0" size={12} />
        </button>)}
        {ids.length > 0 && <button onClick={() => setIds([])} className="text-zinc-400 hover:text-white">清空</button>}
      </div>
      <div className="flex max-h-20 flex-wrap gap-1 overflow-auto">
        {visible.slice(0, 80).map((t) => (
          <button key={t.id} title={t.id} aria-pressed={ids.includes(t.id)} disabled={ids.length >= 8 && !ids.includes(t.id)}
            className="rounded border border-zinc-700 px-2 py-1 hover:bg-zinc-800 disabled:opacity-40 aria-pressed:border-blue-500 aria-pressed:bg-blue-950" onClick={() => toggle(t.id)}>
            {t.name || t.id}{t.unit ? ' · ' + t.unit : ''}
          </button>
        ))}
        {visible.length > 80 && <span className="p-1 text-zinc-500">共 {visible.length} 个变量，请搜索更多</span>}
        {!visible.length && <span className="text-zinc-500">未找到变量</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="降采样策略" className={field} value={mode} onChange={(e) => setMode(e.target.value as TrendRequest['mode'])}>
          <option value="minmax">自动保峰</option><option value="avg">分桶均值</option>
          <option value="min">分桶最小值</option><option value="max">分桶最大值</option>
        </select>
        <select aria-label="绘图点数上限" className={field} value={maxPoints} onChange={(e) => setBudget(Number(e.target.value))}>
          {[500, 1200, 2400, 4096].map((n) => <option key={n} value={n}>每条最多 {n} 点</option>)}
        </select>
        <select aria-label="纵轴范围" className={field} value={shared ? 'shared' : 'independent'} onChange={(e) => setShared(e.target.value === 'shared')}>
          <option value="independent">各变量独立量程 (%)</option><option value="shared">共用数值轴</option>
        </select>
        <span className="text-zinc-400">横向拖动放大 · 悬停读数</span>
        {fitStart < fitEnd && (fitStart > range.start || fitEnd < range.end) &&
          <button className={button} onClick={() => setWindow({ start: fitStart, end: fitEnd }, [...prior, range])}>适配数据范围</button>}
        {prior.length > 0 && <button className={button} onClick={() => setWindow(prior[prior.length - 1], prior.slice(0, -1))}><Undo2 size={14} /> 上一级</button>}
      </div>
      {!ids.length ? <p className="p-8 text-center text-zinc-400">选择变量开始对比</p> : report ? (
        <>
          <TrendChart report={report} shared={shared} zoom={(start, end) => setWindow({ start, end }, [...prior, range])} />
          <div className="overflow-auto rounded border border-[#30333b]">
            <table className="w-full whitespace-nowrap text-right text-[11px] tabular-nums">
              <thead className="bg-[#202229] text-zinc-400"><tr>
                {['变量 / 单位', '原始点', '有效点', '坏 / 不确定', '最小值', '最大值', '均值', '首值', '末值', '绘图点', '桶宽'].map((t) => <th className="px-3 py-2 font-medium first:text-left" key={t}>{t}</th>)}
              </tr></thead>
              <tbody>{report.series.map(({ tagId, stats, points, bucketMs }, i) => (
                <tr key={tagId} className="border-t border-[#2d3038]">
                  <td className="px-3 py-2 text-left font-mono" style={{ color: colors[i] }}>{tagId} {byId.get(tagId)?.unit}</td>
                  <td className="px-3">{stats.count.toLocaleString()}</td><td className="px-3">{stats.validCount.toLocaleString()}</td>
                  <td className={stats.badCount || stats.uncertainCount ? 'px-3 text-amber-300' : 'px-3'}>{stats.badCount} / {stats.uncertainCount}</td>
                  {[stats.min, stats.max, stats.avg, stats.first, stats.last].map((v, j) => <td className="px-3" key={j}>{formatValue(v,byId.get(tagId)?.numeric?.decimals)}</td>)}
                  <td className="px-3">{points.length}</td><td className="px-3">{bucketMs == null ? '原始' : formatValue(bucketMs) + ' ms'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <p className="text-[11px] leading-5 text-zinc-400">统计使用完整时间范围内质量良好的有效数值，均值按样本计算。非数值和异常质量处断线。CSV 包含该区间全部原始记录，时间为 UTC。</p>
        </>
      ) : !error && <p className="p-8 text-center text-zinc-400" role="status">正在查询完整时间范围…</p>}
    </div>
  );
}
