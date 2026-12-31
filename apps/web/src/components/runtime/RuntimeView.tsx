import { SoundButton, useGroupHolds } from '../alarms/GroupAlerts';
import { GroupAnalysis } from '../alarms/GroupAnalysis';
import { DeviceDiagnostics } from '../variables/DeviceDiagnostics';
import { dialogs } from '../common/dialogs';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  FolderKanban,
  Maximize,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Radio,
  X,
} from 'lucide-react';
import { canWrite, connection, hasPermission, restrictedScreens, type WidgetSource } from '../../transport/api';
import { platform } from '../../platform/adapter';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { alarmTree } from '../alarms/groups';
import { AlarmRecords } from '../alarms/AlarmRecords';
import { DialogSurface } from '../common/DialogHost';
import { useProjectStore } from '../../stores/useProjectStore';
import { useShallow } from 'zustand/react/shallow';
import { useTagStore } from '../../stores/useTagStore';
import {
  NodeRuntimeAnimatedBox,
  SymbolRenderer,
  type SymbolActionRequest,
} from '../symbols/SymbolRenderer';
import type { CanvasNode, Screen } from '../../types/scada';
import { DeviceGraphic } from '../devices/DeviceGraphic';
import { Faceplate, panelsFor } from '../devices/DevicePanel';
import {controlEcho} from '../devices/panels';
import { hasPanel, panelWriteIssue } from '../devices/panels';
import { deviceSubscriptions } from '../devices/templates';
import { ControlConfirmModal } from './ControlConfirmModal';
import { displaySettings, fitCanvas, usable } from './display';
import { PopupCanvas, RuntimeCanvas, RuntimeMode } from './RuntimeCanvas';
import { PresentationBar } from './PresentationBar';

export interface RuntimeScreens {
  screens: Screen[];
  activeScreen: Screen | null;
  openScreen: (id: string) => void;
  standalone: boolean;
  exit: () => void;
}

export const RuntimeView: React.FC<RuntimeScreens> = ({ screens, activeScreen, openScreen, standalone, exit }) => {
  const projects = useProjectStore((s) => s.projects);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const openWorkbench = useProjectStore((s) => s.openWorkbench);
  const [diagnostics, setDiagnostics] = useState(false);
  const [alarmGroup, setAlarmGroup] = useState('');
  const settings=projects.find(p=>p.id===activeProjectId)?.settings;
  const groups=settings?.alarmGroups;
  const holds=useGroupHolds(settings);
  const [analysis,setAnalysis]=useState(false);
  const tree = React.useMemo(() => alarmTree(groups ?? []), [groups]);
  const members = tree.members.get(alarmGroup);
  const [alarmTab, setAlarmTab] = useState<'live' | 'history' | 'suppressed' | null>(null);

  const writeTag = useTagStore((s) => s.writeTag);
  const wsStatus = useTagStore((s) => s.wsStatus);
  const unackedCount = useAlarmStore((s) => s.unackedCount);
  const rules = useAlarmStore((s) => s.rules);
  const [clock, setClock] = useState(Date.now);
  const gates = useMemo(()=>Array.from(new Set(rules.flatMap(r=>r.enabled && r.inhibitTagId ? [r.inhibitTagId] : []))),[rules]);
  const asserted = useTagStore(useShallow(s=>gates.filter(id=>s.points[id]?.quality==='good' && s.points[id]?.value===true)));
  const suppressed = useMemo(()=>{
    const active = new Set(asserted);
    return rules.flatMap(rule=>{
      const timed = rule.suppression && Date.parse(rule.suppression.until)>clock ? rule.suppression : null;
      const gated = rule.enabled && rule.inhibitTagId && active.has(rule.inhibitTagId);
      const heldBy=holds.filter(([id])=>rule.enabled && tree.members.get(id)?.has(rule.tagId));
      if (!timed && !gated && !heldBy.length) return [];
      const reason = [
        ...heldBy.map(([id,s])=>'整组抑制 · '+(groups?.find(g=>g.id===id)?.name??id)+' · '+s.reason+' · 至 '+new Date(s.until).toLocaleString()),
        gated && '条件抑制 · '+rule.inhibitTagId,
        timed && timed.reason+' · 至 '+new Date(timed.until).toLocaleString(),
      ].filter(Boolean).join(' / ');
      return [{...rule,reason}];
    });
  },[asserted,rules,clock,holds,tree,groups]);
  useEffect(() => {
    if (!rules.some((rule) => rule.suppression)) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [rules]);

  const project = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [activeProjectId, projects]
  );

  const [initial] = useState(() => displaySettings(standalone ? location.search : ''));
  const [display, setDisplay] = useState(initial.display);
  const [seconds, setSeconds] = useState(initial.seconds);
  const online = project?.status === 'running' && wsStatus === 'connected';
  const mode = useMemo(() => ({display, online}), [display, online]);
  const status = project?.status !== 'running' ? '工程已停止' : online ? '实时在线'
    : wsStatus === 'timeout' ? '通信超时' : wsStatus === 'syncing' ? '同步中' : '重连中';
  const limited = restrictedScreens(activeProjectId);
  const monitorAlarms = standalone || limited || connection.user?.role !== 'admin';
  const canControl = !display && online && hasPermission('write');
  const fullscreen = () => {
    void platform.toggleFullscreen().catch(() => dialogs.notice('当前环境无法切换全屏，请检查窗口权限。'));
  };

  useEffect(() => {
    if (!standalone) return;
    const url = new URL(location.href);
    if (display) url.searchParams.set('display', '1');
    else url.searchParams.delete('display');
    if (display && seconds) url.searchParams.set('interval', String(seconds));
    else url.searchParams.delete('interval');
    window.history.replaceState(null, '', url);
  }, [standalone, display, seconds]);

  // 如果进入运行态时尚未打开具体页面，自动选中该工程第一个页面
  const accessibleScreens = useMemo(()=>new Set(screens.map(s=>s.id)),[screens]);
  const screen = (limited ? screens.find(s=>s.id===activeScreen?.id) : activeScreen) ?? screens[0] ?? null;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [autoFit, setAutoFit] = useState(true);
  const [pendingAction, setPendingAction] = useState<(SymbolActionRequest & {source:WidgetSource; panelKey?:string}) | null>(null);
  const [receipt,setReceipt]=useState('');
  const [popupScreenId, setPopupScreenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const popupScreen = useMemo(
    () => (popupScreenId ? screens.find((s) => s.id === popupScreenId) ?? null : null),
    [popupScreenId, screens]
  );

  const [panelKey, setPanelKey] = useState<string | null>(null);
  const tags = useTagStore(s => s.definitionList);
  const masters = project?.settings.deviceTemplates;
  const panels = useMemo(() => {
    const lists = popupScreen && popupScreen.id !== screen?.id ? [popupScreen, screen] : [screen];
    return lists.flatMap(s => s ? panelsFor(s.content.nodes, masters ?? [], tags)
      .map(p => ({ ...p, source:{screenId:s.id,nodeId:p.key}, key: s.id + '/' + p.key })) : []);
  }, [screen, popupScreen, masters, tags]);
  const panel = display ? undefined : panels.find(p => p.key === panelKey);
  useEffect(()=>{
    setReceipt('');
    if(!panel) setPanelKey(null);
  },[panel?.key]);
  useEffect(() => {
    const ids = deviceSubscriptions(popupScreen?.content.nodes ?? [], masters ?? []);
    useTagStore.setState({ extraSubscriptions: [...gates,...ids, ...(panel?.fields.map(f => f.tagId) ?? [])] });
    return () => useTagStore.setState({ extraSubscriptions: [] });
  }, [panel, popupScreen, masters,gates]);

  React.useLayoutEffect(() => {
    if (!screen || (!display && !autoFit)) {
      setScale(1);
      return;
    }
    const updateScale = () => {
      const el = containerRef.current;
      if (!el) return;
      setScale(fitCanvas(screen, el.clientWidth, el.clientHeight));
    };
    updateScale();
    const ro = new ResizeObserver(updateScale);
    if (containerRef.current) ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, [screen, autoFit, display]);

  useEffect(() => {
    if (!online && !busy) setPendingAction(null);
  }, [online, busy]);

  const handleAction = useCallback(
    async (req: SymbolActionRequest, source: WidgetSource, panelKey?:string) => {
      if (!canControl) {
        void dialogs.notice(online ? '当前账号仅有查看权限' : '工程已停止或实时连接不可用');
        return;
      }
      if (!usable(useTagStore.getState().points[req.tagId])) {
        void dialogs.notice('未收到有效数据，无法操作 ' + req.tagId);
        return;
      }
      if (!canWrite(req.tagId)) {
        void dialogs.notice('无权写入变量 ' + req.tagId);
        return;
      }
      setActionError(null);
      setReceipt('');
      setPendingAction({...req,source,panelKey});
    },
    [canControl, online]
  );

  const handleConfirm = async () => {
    if (!pendingAction || busy) return;
    const { definitions, points, wsStatus: currentStatus } = useTagStore.getState();
    const id = pendingAction.tagId;
    if (!canControl || currentStatus !== 'connected' || !canWrite(id) || !definitions[id]?.writable || !usable(points[id])) {
      setActionError('设备离线、数据质量异常或当前账号无写入权限');
      return;
    }
    if (pendingAction.panelKey) {
      const issue=panel && panel.key===pendingAction.panelKey && pendingAction.panelEcho===controlEcho(panel,id)
        ? panelWriteIssue(panel,id,pendingAction.nextValue,points,definitions)
        : '设备面板已切换，请重新操作';
      if(issue) { setActionError(issue); return; }
    }
    setBusy(true);
    setActionError(null);
    try {
      await writeTag(pendingAction.tagId, pendingAction.nextValue, true, {...pendingAction.source,panel:pendingAction.panelEcho});
      if (pendingAction.panelKey) setReceipt(pendingAction.label+' · 指令已下发，请核对实时反馈');
      setPendingAction(null);
    } catch (err) {
      const message=err instanceof Error ? err.message : String(err);
      if(pendingAction.panelKey) {
        setReceipt(pendingAction.label+' · 操作异常 · '+message);
        setPendingAction(null);
      } else setActionError(message);
    } finally {
      setBusy(false);
    }
  };

  function renderNode(node: CanvasNode, screenId: string) {
    const source = {screenId, nodeId:node.id};
    const interactive = !display && !node.runtimeReadOnly;
    const navigate = (id: string) => {
      if (!interactive || !accessibleScreens.has(id)) return;
      setPopupScreenId(null);
      openScreen(id);
    };
    const popup = (id:string) => { if (interactive && accessibleScreens.has(id)) setPopupScreenId(id); };
    const actions = {
      source, accessibleScreens,
      onAction: (request:SymbolActionRequest) => { if(interactive) void handleAction(request,source); },
      onNavigate: navigate, onOpenPopup: popup,
    };
    const handleEvent = (node: CanvasNode) => {
      if (!interactive) return;
      const clickEv = node.events?.find((e) => e.trigger === 'click');
      if (!clickEv || clickEv.action === 'none') return;
      if (clickEv.action === 'navigate_screen' && clickEv.targetScreenId) {
        navigate(clickEv.targetScreenId);
      } else if (clickEv.action === 'open_popup' && clickEv.targetScreenId) {
        popup(clickEv.targetScreenId);
      } else if (clickEv.action === 'write_tag' && clickEv.tagId) {
        const raw = (clickEv.value ?? '').trim();
        const parsed =
          raw === 'true'
            ? true
            : raw === 'false'
              ? false
              : Number.isFinite(Number(raw)) && raw !== ''
                ? Number(raw)
                : raw;
        void handleAction({
          tagId: clickEv.tagId,
          label: node.name,
          nextValue: parsed,
          confirm: clickEv.confirm !== false,
        },source);
      }
    };
    const openPanel=()=>setPanelKey(screenId+'/'+node.id);
    const customClick=interactive && node.events?.some(e=>e.trigger==='click' && e.action!=='none');
    const equipment=hasPanel(node);
    const inspect=interactive && equipment && !customClick && node.type!=='component';
    if(inspect) return <NodeRuntimeAnimatedBox key={node.id} node={node}>
      <button type="button" className="block h-full w-full cursor-pointer rounded-lg text-left hover:ring-2 hover:ring-sky-400/60 focus-visible:ring-2 focus-visible:ring-sky-300"
        aria-label={'打开设备面板 · '+(node.props.label||node.name)} onClick={openPanel}>
        <SymbolRenderer node={node} interactive={false}/>
      </button>
    </NodeRuntimeAnimatedBox>;
    return <NodeRuntimeAnimatedBox key={node.id} node={node} onClick={interactive ? () => handleEvent(node) : undefined}>
      {node.type === 'component'
        ? <DeviceGraphic node={node} master={masters?.find(m => m.id === node.props.templateId)}
            onOpen={interactive ? () => setPanelKey(screenId + '/' + node.id) : undefined} onEvent={interactive ? handleEvent : undefined} {...actions} />
        : <SymbolRenderer node={node} interactive={interactive && !equipment} {...actions} />}
    </NodeRuntimeAnimatedBox>;
  }

  return (
    <RuntimeMode.Provider value={mode}>
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-[#10151d] text-[#e4e4e7]">
      {/* 运行态顶部极简监控条 */}
      {display ? <PresentationBar screens={screens} screen={screen} openScreen={openScreen}
        online={online} status={status} seconds={seconds} setSeconds={setSeconds}
        fullscreen={fullscreen} leave={() => { setSeconds(0); setDisplay(false); }} suppressed={suppressed.length} /> :
      <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-[#141b26] px-3 py-2 text-xs select-none">
        <div className="flex min-w-0 flex-1 items-center gap-2 max-md:basis-full">
          {!standalone && !limited && hasPermission('screens') && <button
            type="button"
            onClick={() => project && openWorkbench(project.id, 'pages')}
            className="flex items-center gap-1 rounded border border-[#35353d] bg-[#25252c] px-2.5 py-1 text-zinc-200 hover:bg-[#303039]"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> 返回组态
          </button>}
          <button
            type="button"
            onClick={exit}
            className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-zinc-400 hover:bg-[#27272e] hover:text-zinc-100"
          >
            <FolderKanban className="h-3.5 w-3.5" /> {standalone ? '切换工程' : '工程管理'}
          </button>
          <span className="mx-1 h-4 w-px bg-[#2f2f36]" />
          <span className="max-w-52 shrink-0 truncate font-semibold text-zinc-100 max-lg:hidden">
            {project?.name ?? '运行监控'}
          </span>

          {/* 运行态页面快捷切换 */}
          <div className="ml-2 flex min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap">
            {screens.map((sc) => (
              <button
                key={sc.id}
                type="button"
                onClick={() => openScreen(sc.id)}
                className={`rounded px-2.5 py-1 text-[11px] transition ${
                  screen?.id === sc.id
                    ? 'bg-blue-600 font-medium text-white'
                    : 'bg-[#25252b] text-zinc-400 hover:text-zinc-100'
                }`}
              >
                {sc.name}
              </button>
            ))}
          </div>
        </div>

        <div className="flex max-w-full flex-wrap items-center gap-2">
          <SoundButton/>
          {project && <button className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700" onClick={() => setDiagnostics(true)}>通信诊断</button>}
          {panels.length > 0 && <button className="shrink-0 rounded border border-sky-800 bg-sky-950 px-2.5 py-1 text-sky-300 hover:bg-sky-900"
            onClick={() => setPanelKey(panels[0].key)}>设备面板</button>}
          {suppressed.length > 0 && (
            <button type="button" title={suppressed.map((r) => r.name + ' · ' + r.reason).join('\n')}
              onClick={() => monitorAlarms ? setAlarmTab('suppressed') : project && openWorkbench(project.id, 'alarms')}
              className="rounded border border-amber-500/50 bg-amber-950 px-2 py-0.5 text-[11px] text-amber-300">
              {suppressed.length} 条规则抑制中
            </button>
          )}
          {monitorAlarms && unackedCount === 0 && <button onClick={() => setAlarmTab('live')} className="flex items-center gap-1 rounded px-2 py-1 text-zinc-300 hover:bg-slate-700">
            <Bell size={14} /> 报警
          </button>}
          {unackedCount > 0 ? (
            <button
              type="button"
              onClick={() => monitorAlarms ? setAlarmTab('live') : project && openWorkbench(project.id, 'alarms')}
              className="animate-alarm flex items-center gap-1 rounded bg-red-600/90 px-2 py-0.5 text-[11px] font-semibold text-white"
            >
              <Bell className="h-3 w-3" /> {unackedCount} 条未确认报警
            </button>
          ) : null}
          <span
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] ${
              online
                ? 'bg-emerald-500/15 text-emerald-400'
                : 'bg-amber-500/15 text-amber-400'
            }`}
          >
            <Radio className="h-3 w-3" />
            {status}
          </span>
          <button type="button" disabled={!screen || busy || !!pendingAction}
            onClick={() => setDisplay(true)} title="只读展示与自动轮播"
            className="flex items-center gap-1 rounded border border-sky-700 bg-sky-950 px-2.5 py-1 text-sky-200 hover:bg-sky-900 disabled:opacity-50">
            <MonitorPlay size={15}/>纯展示
          </button>
          <button
            type="button"
            onClick={() => setAutoFit((v) => !v)}
            className="flex items-center gap-1 rounded border border-[#34343c] bg-[#24242a] px-2 py-1 text-[11px] text-zinc-300 hover:bg-[#2e2e36]"
          >
            {autoFit ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
            {autoFit ? `${Math.round(scale * 100)}%` : '1:1'}
          </button>
          <button
            type="button"
            onClick={fullscreen}
            title="全屏 Kiosk"
            className="rounded p-1.5 text-zinc-400 hover:bg-[#2a2a31] hover:text-white"
          >
            <Maximize className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>}
      {!online && <div role="alert" className="z-[45] shrink-0 bg-amber-300 px-3 py-1 text-center text-[clamp(14px,1.1vw,32px)] font-semibold text-amber-950">
        {status} · 实时数据不可用，设备操作已暂停
      </div>}

      <div
        ref={containerRef}
        className={'relative flex min-h-0 flex-1 [&>*]:m-auto ' + (display ? 'overflow-hidden' : autoFit ? 'm-2 overflow-hidden' : 'm-2 overflow-auto')}
      >
        {!screen ? (
          <div className="rounded border border-[#2c2c33] bg-[#1d1d21] px-6 py-4 text-xs text-zinc-400">
            {limited ? '当前角色没有可访问的画面，请切换工程或联系管理员。' : standalone ? '该工程尚未配置画面，可切换其他工程。' : '该工程暂无页面，请在组态开发中新建页面。'}
          </div>
        ) : (
          <RuntimeCanvas key={screen.id} screen={screen} scale={scale} display={display}>
              {screen.content.nodes
                .filter((node) => !node.hidden)
                .map(node => renderNode(node, screen.id))}
          </RuntimeCanvas>
        )}
      </div>

      {/* 运行态浮动子画面弹窗（由弹窗按钮或 open_popup 事件触发） */}
      {popupScreen ? (
        <div
          onClick={() => setPopupScreenId(null)}
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[88vh] max-w-[90vw] flex-col overflow-hidden rounded-xl border border-[#383b4a] bg-[#1a1c23] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[#2c2f3b] bg-[#222530] px-4 py-2 text-xs font-medium text-zinc-100">
              <span>子画面弹窗 · {popupScreen.name}</span>
              <button
                type="button"
                onClick={() => setPopupScreenId(null)}
                className="rounded p-1 text-zinc-400 hover:bg-[#323645] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="overflow-auto p-3">
              <PopupCanvas screen={popupScreen}>
                {popupScreen.content.nodes
                  .filter((n) => !n.hidden)
                  .map(n => renderNode(n, popupScreen.id))}
              </PopupCanvas>
            </div>
          </div>
        </div>
      ) : null}

      {panel && <Faceplate key={panel.key} panels={panels} panel={panel} online={online} receipt={receipt} act={request=>void handleAction(request,panel.source,panel.key)}
        select={setPanelKey} close={() => setPanelKey(null)} />}
      {diagnostics && project && <DialogSurface title="设备通信诊断" wide="full" cancel={() => setDiagnostics(false)}>
        <div className="p-5"><DeviceDiagnostics key={project.id} projectId={project.id}/></div>
      </DialogSurface>}
      {analysis && <GroupAnalysis groups={groups??[]} selected={alarmGroup||'all'} close={()=>setAnalysis(false)}/>}
      {alarmTab && <DialogSurface title="报警中心" wide="full" cancel={() => setAlarmTab(null)}>
        <nav className="mx-4 mt-4 flex gap-2 border-b border-zinc-700 text-sm">
          {([['live', '当前报警'], ['history', '历史报警'], ['suppressed', '抑制中']] as const).map(([tab, title]) =>
            <button key={tab} className={'border-b-2 px-3 py-2 ' + (alarmTab === tab ? 'border-blue-400 text-blue-300' : 'border-transparent text-zinc-400')}
              onClick={() => setAlarmTab(tab)}>{title}</button>)}
          <button onClick={()=>setAnalysis(true)} className="px-2 text-sky-300">组统计与频次</button>
          {tree.rows.length > 0 && <select aria-label="报警组" className="ml-auto mb-1 max-w-64 rounded bg-zinc-800 px-2 text-xs" value={alarmGroup}
            onChange={e => setAlarmGroup(e.target.value)}>
            <option value="">全部报警组</option>
            {tree.rows.map(({group, path}) => <option value={group.id} key={group.id}>{path}</option>)}
          </select>}
        </nav>
        {alarmTab === 'suppressed' ? <div className="space-y-3 p-5 text-sm">
          {!suppressed.some(r => !members || members.has(r.tagId)) && '暂无抑制中的规则'}
          {suppressed.filter(r => !members || members.has(r.tagId)).map(rule => <p key={rule.id}>{rule.name} · {rule.reason}</p>)}
        </div> : <AlarmRecords members={members} groupId={members ? alarmGroup : undefined} key={alarmTab} history={alarmTab === 'history'} keyword="" severity="all" refresh={0} />}
      </DialogSurface>}
      <ControlConfirmModal
        request={pendingAction}
        busy={busy}
        error={actionError}
        onCancel={() => setPendingAction(null)}
        onConfirm={handleConfirm}
      />
    </div>
    </RuntimeMode.Provider>
  );
};
