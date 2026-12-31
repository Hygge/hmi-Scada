import {memo, useContext, useMemo, type ReactNode} from 'react';
import {useShallow} from 'zustand/react/shallow';
import {Activity, ChartNoAxesCombined, CircleAlert, LayoutGrid, ListOrdered} from 'lucide-react';
import type {CanvasNode, TagPoint} from '../../types/scada';
import {useTagStore} from '../../stores/useTagStore';
import {useAlarmStore} from '../../stores/useAlarmStore';
import {RuntimeMode} from '../runtime/RuntimeCanvas';
import {pointIssue, usable} from '../runtime/display';
import {aggregate, alarmCounts, numericPoint, operations, pointIds, units, type Operation} from './dashboard';

function AlertTotals() {
  const events = useAlarmStore(s => s.activeAlarms);
  const totals = alarmCounts(events);
  const entries = [
    ['活动报警', totals.active, '#e2e8f0'], ['其中严重', totals.critical, '#fb7185'],
    ['未确认', totals.unacked, '#fbbf24'], ['恢复待确认', totals.recovered, '#60a5fa'],
  ] as const;
  return <div className="grid min-h-0 flex-1 grid-cols-4 items-center divide-x divide-slate-700/70">
    {entries.map(([name, count, color]) => <div key={name} className="flex flex-col items-center gap-[.25em]">
      <b className="font-mono text-[min(6cqw,25cqh)] leading-none" style={{color: count ? color : '#cbd5e1'}}>{count}</b>
      <span className="text-[min(3cqw,12cqh)] whitespace-nowrap text-slate-400">{name}</span>
    </div>)}
  </div>;
}

export const DashboardWidget = memo(function DashboardWidget({node, preview}: {
  node: CanvasNode; preview: Record<string,TagPoint> | null;
}) {
  const mode = useContext(RuntimeMode);
  const online = mode?.online !== false;
  const ids = useMemo(() => pointIds(node), [node]);
  const definitions = useTagStore(s => s.definitions);
  const points = useTagStore(useShallow(s => ids.map(id => online ? (preview ?? s.points)[id] : undefined)));
  const props = node.props;
  const title = String(props.label ?? node.name);
  const accent = String(props.accentColor ?? '#38bdf8');
  const decimals = Math.min(8, Math.max(0, Math.floor(Number(props.decimals) || 0)));
  const unitList = units(ids, definitions);
  const unit = String(props.unit || unitList[0] || '');
  const label = (id: string) => definitions[id]?.name || id;
  const operation = Object.hasOwn(operations, String(props.aggregate)) ? props.aggregate as Operation : 'sum';
  const compare = node.type === 'ranking' || (node.type === 'stat_card' && !['active','quality'].includes(operation));
  const Icon = node.type === 'alarm_summary' ? CircleAlert : node.type === 'status_grid' ? LayoutGrid
    : node.type === 'ranking' ? ListOrdered : node.type === 'metric' ? Activity : ChartNoAxesCombined;
  const warning = (text: string) => <div className="grid flex-1 place-items-center text-amber-300">{text}</div>;
  let body: ReactNode;
  let note = '';
  if (!online) body = warning('数据中断');
  else if (node.type === 'alarm_summary') body = <AlertTotals/>;
  else if (!ids.length) body = warning('未绑定测点');
  else if ((compare || node.type === 'metric') && (unitList.length > 1 || (unitList[0] && unitList[0] !== unit.trim()))) body = warning('测点单位不一致');
  else if (node.type === 'metric') {
    const min = Number(props.min ?? 0), max = Number(props.max ?? 100);
    const value = numericPoint(points[0]);
    const ratio = value == null ? 0 : (value-min)/(max-min);
    const color = ratio > 1 || ratio < 0 ? '#fbbf24' : accent;
    body = value === null ? warning(pointIssue(points[0]) || '需要数值测点')
      : !Number.isFinite(max-min) || max <= min ? warning('量程无效')
      : <div className="flex min-h-0 flex-1 items-center justify-between gap-[.5em]">
          <div className="min-w-0">
            <div className="flex items-baseline gap-[.45em]">
              <b className="truncate font-mono text-[min(12cqw,30cqh)] leading-none text-slate-50">{value.toFixed(decimals)}</b>
              <span className="text-slate-400">{unit}</span>
            </div>
            <p className="mt-[.5em] text-[.82em] text-slate-400">量程 {min} – {max}</p>
          </div>
          <svg viewBox="0 0 100 100" className="h-[96%] max-w-[34%] shrink-0">
            <circle cx="50" cy="50" r="43" fill="none" stroke="var(--board-border, #24384f)" strokeWidth="8"/>
            <circle cx="50" cy="50" r="43" fill="none" stroke={color} strokeWidth="8" pathLength="100"
              strokeDasharray={Math.max(0,Math.min(100,ratio*100))+' 100'} transform="rotate(-90 50 50)"/>
            <text x="50" y="57" textAnchor="middle" fontWeight="bold" fontSize="20" fill={color}>
              {ratio > 1 ? '超上限' : ratio < 0 ? '低于量程' : Math.round(100*ratio)+'%'}
            </text>
          </svg>
        </div>;
  } else if (node.type === 'stat_card') {
    const {result, valid} = aggregate(points, operation);
    note = operations[operation];
    body = <div className="flex min-h-0 flex-1 flex-col justify-center gap-[.55em]">
      <div className="flex items-baseline gap-[.55em]">
        <b className="truncate font-mono text-[min(12cqw,30cqh)] leading-none" style={{color:result === null ? '#fbbf24' : accent}}>
          {result === null ? '—' : result.toFixed(operation === 'active' ? 0 : decimals)}
        </b>
        <span className="text-slate-300">{operation === 'quality' ? '%' : operation === 'active' ? '/ '+ids.length : unit}</span>
      </div>
      <span className={valid < ids.length ? 'text-amber-300' : 'text-slate-400'}>有效测点 {valid} / {ids.length}{result === null && ' · 暂无完整数据'}</span>
    </div>;
  } else if (node.type === 'status_grid') {
    const states = points.map(p => usable(p) && typeof p.value === 'boolean' ? p.value : null);
    const unknown = states.filter(v => v === null).length;
    note = unknown ? unknown+' 点未知' : states.filter(Boolean).length+' / '+ids.length+' '+String(props.onText ?? '运行');
    const columns = ids.length < 3 ? ids.length : ids.length > 6 ? 3 : 2;
    body = <div className="grid min-h-0 flex-1 gap-[.5em] pt-[.55em]" style={{
      gridTemplateColumns:'repeat('+columns+',minmax(0,1fr))',gridAutoRows:'1fr'}}>
      {ids.map((id,i) => {
        const state = states[i];
        const color = state === null ? '#fbbf24' : state ? String(props.accentColor ?? '#34d399') : '#94a3b8';
        return <div key={id} title={id} className="flex min-h-0 items-center gap-[.5em] rounded-lg border border-slate-700/60 bg-slate-950/35 px-[.75em]">
          <span className="size-[.6em] shrink-0 rounded-full" style={{backgroundColor:color}}/>
          <span className="flex-1 truncate">{label(id)}</span>
          <b className="truncate" style={{color}}>{state === null ? '未知' : state ? String(props.onText ?? '运行') : String(props.offText ?? '停止')}</b>
        </div>;
      })}
    </div>;
  } else {
    const rows = ids.map((id,i) => ({id, value:numericPoint(points[i])})).sort((a,b) => (b.value ?? -Infinity)-(a.value ?? -Infinity));
    const max = Math.max(0,...rows.map(row => Math.abs(row.value ?? 0)));
    note = unit;
    body = <div className="flex min-h-0 flex-1 flex-col justify-evenly">
      {rows.map(({id,value},i) => <div key={id} className="flex min-h-0 items-center gap-[.7em]" title={id}>
        <span className="w-[1.5em] text-slate-500">{value == null ? '—' : String(i+1).padStart(2,'0')}</span>
        <span className="w-[34%] truncate">{label(id)}</span>
        <span className="h-[.52em] flex-1 overflow-hidden rounded-full bg-slate-700/60">
          <span className="block h-full rounded-full" style={{width:(max ? 100*Math.abs(value ?? 0)/max : 0)+'%', backgroundColor:(value ?? 0)<0 ? '#fb7185' : accent}}/>
        </span>
        <b className="min-w-[4em] text-right font-mono">{value?.toFixed(decimals) ?? '未知'}</b>
      </div>)}
    </div>;
  }
  return <section className="board-panel h-full w-full overflow-hidden rounded-xl border text-slate-200" style={{containerType:'size'}}>
    <div className="flex h-full flex-col px-[min(5cqw,12cqh)] py-[min(3cqw,9cqh)]" style={{fontSize:typeSize(node,ids.length)}}>
      <div className="flex items-center gap-[.5em]">
        <Icon className="shrink-0" size="1.05em" color={accent}/>
        <strong className="flex-1 truncate">{title}</strong>
        {note && <span className="truncate text-[.82em] text-slate-400">{note}</span>}
      </div>
      {body}
    </div>
  </section>;
});

function typeSize(node:CanvasNode, count:number) {
  const rows = node.type === 'ranking' ? count : node.type === 'status_grid' ? Math.ceil(count/(count>6?3:2)) : 1;
  return 'clamp(10px,min(4.6cqw,12cqh,' + 66/Math.max(1,rows*1.5) + 'cqh),24px)';
}
