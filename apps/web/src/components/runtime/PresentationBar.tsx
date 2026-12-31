import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, LogOut, Maximize, Pause, Play, Radio, Settings2, Siren } from 'lucide-react';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { useTagStore } from '../../stores/useTagStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { deviceSubscriptions } from '../devices/templates';
import type { Screen } from '../../types/scada';
import { intervals, rotationPause, usable } from './display';
import { subscribeDisplayTick } from './displayClock';
import { palette } from '../symbols/boardTheme';

interface Props {
  screens: Screen[];
  screen: Screen | null;
  openScreen: (id: string) => void;
  online: boolean;
  status: string;
  seconds: number;
  setSeconds: (seconds: number) => void;
  fullscreen: () => void;
  leave: () => void;
  suppressed: number;
}

function Clock({screen, online}: Pick<Props, 'screen' | 'online'>) {
  const masters = useProjectStore(s => s.projects.find(p => p.id === s.activeProjectId)?.settings.deviceTemplates);
  const ids = useMemo(() => deviceSubscriptions(screen?.content.nodes.filter(n => !n.hidden) ?? [], masters ?? []), [screen, masters]);
  const [, setNow] = useState(Date.now);
  useEffect(() => subscribeDisplayTick(setNow), []);
  // Sample this summary once per second, independent of the telemetry rate.
  const {points} = useTagStore.getState();
  let invalid = 0;
  let latest = 0;
  for (const id of ids) {
    const point = points[id];
    if (!usable(point)) invalid++;
    const ts = usable(point) ? point.details?.receivedAt ?? point.ts : point?.details?.lastGoodAt;
    if (ts) latest = Math.max(latest, Date.parse(ts) || 0);
  }
  return <>
    {online && invalid > 0 && <span className="text-amber-300">{invalid} 点异常</span>}
    {latest > 0 && <span className="text-[.85em] text-slate-400 tabular-nums max-lg:hidden" title={new Date(latest).toLocaleString()}>
      最近有效采样 {new Date(latest).toLocaleTimeString('zh-CN', {hour12: false})}
    </span>}
    <time className="font-mono tabular-nums max-sm:hidden">{new Date().toLocaleTimeString('zh-CN', {hour12: false})}</time>
  </>;
}

export function PresentationBar({ screens, screen, openScreen, online, status, seconds, setSeconds,
  fullscreen, leave, suppressed }: Props) {
  const alarms = useAlarmStore(s => s.activeAlarms);
  const unacked = useAlarmStore(s => s.unackedCount);
  const pause = rotationPause(online, screens.length, alarms);
  const alarm = alarms.find(a => a.severity === 'critical' && a.state === 'active_unacked') ?? alarms[0];
  const index = screens.findIndex(s => s.id === screen?.id);
  const [duration, setDuration] = useState(seconds || 15);
  const [visible, setVisible] = useState(true);
  const controls = useRef<HTMLElement>(null);
  const next = screens[(index + 1) % screens.length]?.id;
  const previous = screens[(index + screens.length - 1) % screens.length]?.id;

  // Restart the entire dwell period after a manual change, recovery or an alarm.
  const navigate = useRef(openScreen);
  useEffect(() => { navigate.current = openScreen; }, [openScreen]);
  useEffect(() => {
    if (!seconds || pause || !next) return;
    let timer:number;
    const restart=()=>{
      window.clearTimeout(timer);
      if (!document.hidden) timer=window.setTimeout(() => navigate.current(next), seconds * 1000);
    };
    restart();
    document.addEventListener('visibilitychange',restart);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange',restart);
    };
  }, [screen?.id, next, seconds, pause]);

  useEffect(() => {
    let timer: number;
    const reveal = () => {
      window.clearTimeout(timer);
      setVisible(true);
      timer = window.setTimeout(() => setVisible(false), 3500);
    };
    reveal();
    window.addEventListener('pointermove', reveal);
    window.addEventListener('pointerdown', reveal);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointermove', reveal);
      window.removeEventListener('pointerdown', reveal);
    };
  }, []);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]')) return;
      if (e.target instanceof HTMLSelectElement) return;
      if (e.key === 'Escape') leave();
      else if (e.key === 'ArrowRight' && next) openScreen(next);
      else if (e.key === 'ArrowLeft' && previous) openScreen(previous);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [leave, openScreen, next, previous]);

  return <>
    <header style={{background:palette(screen?.content.theme).panel}} className="flex shrink-0 items-center gap-[1em] border-b border-white/10 px-[1em] py-[.55em] text-[clamp(13px,1vw,32px)] whitespace-nowrap">
      <span className={'flex items-center gap-1.5 font-medium ' + (online ? 'text-emerald-300' : 'text-amber-300')}>
        <Radio size="1.1em"/>{status}
      </span>
      <span className="max-w-[32vw] truncate font-semibold max-sm:hidden">{screen?.name ?? '纯展示'}</span>
      <span className="tabular-nums text-slate-400">{index + 1} / {screens.length}</span>
      <div className="min-w-0 flex-1 truncate" aria-live="polite">
        {alarm && <span className="inline-flex max-w-full items-center gap-2 text-rose-300">
          <Siren className="shrink-0" size="1.1em"/>
          <b className="truncate">{!online && '上次记录 · '}{unacked ? unacked + ' 条未确认' : '已确认'}
            {' · '}{alarm.clearedAt ? '已恢复' : alarm.severity === 'critical' ? '严重' : alarm.severity === 'warning' ? '警告' : '提示'}
            {' · '}{alarm.tagId} · {alarm.message || alarm.ruleName}</b>
        </span>}
      </div>
      {!!suppressed && <span className="text-amber-300">{suppressed} 条抑制</span>}
      {!!seconds && <span className={pause ? 'text-amber-300' : 'text-sky-300'}>{pause ? '轮播暂停 · ' + pause : seconds + ' 秒轮播'}</span>}
      <Clock screen={screen} online={online}/>
      <button type="button" className="text-slate-300 hover:text-white" title="展示设置" aria-label="展示设置"
        aria-expanded={visible} onClick={() => controls.current?.querySelector('button')?.focus()}><Settings2 size="1.2em"/></button>
    </header>
    <nav ref={controls} tabIndex={-1} aria-label="展示控制"
      className={'absolute bottom-[5%] left-1/2 z-30 flex w-max max-w-[96vw] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-xl border border-slate-600 bg-[#162131]/95 p-2 text-[clamp(14px,1vw,26px)] shadow-2xl outline-none transition-opacity [&_button]:flex [&_button]:items-center [&_button]:gap-1 [&_button]:rounded-lg [&_button]:px-3 [&_button]:py-2 [&_button:hover]:bg-slate-700 ' +
        (visible ? 'opacity-100' : 'pointer-events-none opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100')}>
      {screens.length > 1 && <>
        <button title="上一画面（←）" aria-label="上一画面" onClick={() => previous && openScreen(previous)}><ChevronLeft/></button>
        <select aria-label="展示画面" className="max-w-[24vw] truncate rounded bg-slate-800 p-2" value={screen?.id}
          onChange={e => { openScreen(e.target.value); e.target.blur(); }}>
          {screens.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <button title="下一画面（→）" aria-label="下一画面" onClick={() => next && openScreen(next)}><ChevronRight/></button>
        <select aria-label="轮播间隔" className="rounded bg-slate-800 p-2" value={duration} onChange={e => {
          const value = Number(e.target.value);
          setDuration(value);
          if (seconds) setSeconds(value);
          e.target.blur();
        }}>
          {intervals.map(n => <option key={n} value={n}>{n} 秒</option>)}
        </select>
        <button className="bg-sky-700 text-white" onClick={() => setSeconds(seconds ? 0 : duration)}>
          {seconds ? <Pause size="1em"/> : <Play size="1em"/>}{seconds ? '停止轮播' : '开始轮播'}
        </button>
      </>}
      <button onClick={fullscreen}><Maximize size="1em"/>全屏</button>
      <button title="退出展示（Esc）" onClick={leave}><LogOut size="1em"/>退出展示</button>
    </nav>
  </>;
}
