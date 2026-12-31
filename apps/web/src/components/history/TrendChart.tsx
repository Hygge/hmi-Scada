import {useTagStore} from '../../stores/useTagStore';
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { TrendReport } from '../../types/scada';

export const colors = ['#59b5ff', '#3ed5a2', '#fdb858', '#c697ff', '#fe758e', '#63dae3', '#d9e969', '#e791cf'];
const number = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 7, useGrouping: false });
export const formatValue = (value: number | null, decimals?:number) => value == null ? '—'
  : decimals!=null ? value.toFixed(decimals) : Math.abs(value) >= 1e9 || (value !== 0 && Math.abs(value) < 1e-5) ? value.toExponential(5) : number.format(value);
const left = 80;
const right = 20;
const top = 18;
const bottom = 38;

function nearest<T extends { time: number }>(points: T[], time: number) {
  let l = 0;
  let r = points.length;
  while (l < r) {
    const m = (l + r) >>> 1;
    if (points[m].time < time) l = m + 1;
    else r = m;
  }
  if (l === 0 || (l < points.length && points[l].time - time < time - points[l - 1].time)) return points[l];
  return points[l - 1];
}

interface Props {
  report: TrendReport;
  shared: boolean;
  zoom: (start: number, end: number) => void;
}

export function TrendChart({ report, shared, zoom }: Props) {
  const defs=useTagStore(s=>s.definitions);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 800, height: 300 });
  const [cursor, setCursor] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<number | null>(null);
  const start = Date.parse(report.start);
  const span = Math.max(1, Date.parse(report.end) - start);
  const width = Math.max(1, size.width - left - right);
  const height = Math.max(1, size.height - top - bottom);
  const timeAt = (x: number) => Math.round(start + x * span / width);
  const model = useMemo(() => {
    const series = report.series.map((s) => ({
      ...s,
      points: s.points.map((p) => ({ ...p, time: Date.parse(p.ts) })),
    }));
    const lows = series.flatMap((s) => s.stats.min == null ? [] : [s.stats.min]);
    const highs = series.flatMap((s) => s.stats.max == null ? [] : [s.stats.max]);
    return { series, min: lows.length ? Math.min(...lows) : 0, max: highs.length ? Math.max(...highs) : 1, empty: !lows.length };
  }, [report]);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(canvas.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = canvas.current!;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    el.width = Math.round(size.width * ratio);
    el.height = Math.round(size.height * ratio);
    const ctx = el.getContext('2d');
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillStyle = '#a1a1aa';
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#2b3039';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.beginPath();
    for (let i = 0; i <= 5; i++) {
      const y = top + i * height / 5;
      ctx.moveTo(left, y);
      ctx.lineTo(left + width, y);
      const tick = model.max * (1 - i / 5) + model.min * (i / 5);
      if (!shared || model.min !== model.max || i === 2) {
        ctx.fillText(shared ? formatValue(tick) : (100 - i * 20) + '%', left - 9, y, left - 12);
      }
    }
    const ticks = Math.max(1, Math.floor(width / (span >= 86400000 ? 120 : 94)));
    for (let i = 0; i <= ticks; i++) {
      const x = left + i * width / ticks;
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + height);
      ctx.textAlign = i === 0 ? 'left' : i === ticks ? 'right' : 'center';
      const d = new Date(start + i * span / ticks);
      const clock = d.toTimeString().slice(0, 8);
      const label = span >= 86400000 ? (d.getMonth() + 1) + '/' + d.getDate() + ' ' + clock.slice(0, 5)
        : span < 10000 ? clock + '.' + String(d.getMilliseconds()).padStart(3, '0') : clock;
      ctx.fillText(label, x, top + height + 20);
    }
    ctx.stroke();
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    model.series.forEach((s, i) => {
      const lo = shared ? model.min : s.stats.min;
      const hi = shared ? model.max : s.stats.max;
      if (lo === null || hi === null) return;
      ctx.strokeStyle = colors[i];
      ctx.beginPath();
      let connected = false;
      for (const p of s.points) {
        if (p.value == null) { connected = false; continue; }
        const x = left + width * (p.time - start) / span;
        const frac = hi === lo ? 0.5 : Number.isFinite(hi - lo)
          ? (p.value - lo) / (hi - lo) : (p.value / 2 - lo / 2) / (hi / 2 - lo / 2);
        const y = top + height * (1 - frac);
        if (!connected) ctx.moveTo(x - 0.1, y);
        ctx.lineTo(x, y);
        connected = true;
      }
      ctx.stroke();
    });
  }, [size, width, height, model, shared, start, span]);

  const position = (e: PointerEvent<HTMLCanvasElement>) =>
    Math.min(width, Math.max(0, e.clientX - e.currentTarget.getBoundingClientRect().left - left));
  const at = cursor == null ? null : timeAt(cursor);
  return (
    <div className="relative h-[34vh] min-h-60 select-none overflow-hidden rounded border border-[#30333b] bg-[#14161a]">
      <canvas ref={canvas} aria-label="历史趋势对比图，横向拖动可放大时间段"
        className="absolute inset-0 h-full w-full touch-none cursor-crosshair"
        onPointerMove={(e) => setCursor(position(e))}
        onPointerLeave={() => { if (anchor == null) setCursor(null); }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setCursor(position(e));
          setAnchor(position(e));
        }}
        onPointerCancel={() => { setCursor(null); setAnchor(null); }}
        onPointerUp={(e) => {
          const x = position(e);
          if (anchor != null && Math.abs(anchor - x) > 6) {
            const a = timeAt(Math.min(anchor, x));
            const b = timeAt(Math.max(anchor, x));
            if (a < b) zoom(a, b);
          }
          setAnchor(null);
          setCursor(null);
        }} />
      {model.empty && <div className="pointer-events-none absolute inset-0 grid place-items-center text-zinc-400">当前区间没有质量良好的数值样本</div>}
      {cursor != null && at != null && (
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute border-l border-dashed border-zinc-400" style={{ top, bottom, left: left + cursor }} />
          {anchor != null ? (
            <div className="absolute border-x border-blue-400 bg-blue-400/15" style={{ top, bottom, left: left + Math.min(anchor, cursor), width: Math.abs(cursor - anchor) }} />
          ) : (
            <div className="absolute top-3 max-w-[48%] rounded border border-zinc-600 bg-zinc-950/95 p-2 text-[11px] shadow-lg"
              style={cursor > width / 2 ? { right: size.width - left - cursor + 10 } : { left: left + cursor + 10 }}>
              <div className="mb-1 text-zinc-400">{new Date(at).toLocaleString()} · 最近绘图点</div>
              {model.series.map((s, i) => {
                const point = nearest(s.points, at);
                return (
                  <div className="flex gap-3 font-mono" key={s.tagId}>
                    <span className="min-w-0 flex-1 truncate" style={{ color: colors[i] }}>{s.tagId}</span>
                    <span>{point?.value == null ? point?.quality === 'good' ? '—' : point?.quality ?? '—' : formatValue(point.value,defs[s.tagId]?.numeric?.decimals)}</span>
                    <span className="text-zinc-500">{point && new Date(point.time).toLocaleTimeString()}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
