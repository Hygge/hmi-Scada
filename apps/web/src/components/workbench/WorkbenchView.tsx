import { SelectionTools, BatchInspector } from './SelectionTools';
import { deviceSubscriptions } from '../devices/templates';
import { DraftPreview } from './DraftPreview';
import { IndustrialTemplateDialog } from './IndustrialTemplateDialog';
import { ThemePicker } from './ThemePicker';
import { switchTheme } from '../symbols/boardTheme';
import { RuntimeLink } from '../runtime/RuntimeLink';
import { dialogs, uniqueName } from '../common/dialogs';
import { ValidationDialog } from '../projects/ProjectTools';
import React, { useEffect, useMemo, useState } from 'react';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUp,
  ArrowUpToLine,
  Bell,
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ClipboardPaste,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FolderOpen,
  FolderPlus,
  Globe,
  Group,
  History,
  Image,
  LineChart,
  Link2,
  Lock,
  Maximize,
  MousePointerClick,
  Package,
  Play,
  PlayCircle,
  Plus,
  Redo2,
  Save,
  Scissors,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  TerminalSquare,
  Trash2,
  Undo2,
  Ungroup,
  Unlock,
  Upload,
  Usb,
  Variable,
  X,
} from 'lucide-react';
import { connection, hasPermission, restrictedScreens, ScreenConflictError } from '../../transport/api';
import { platform } from '../../platform/adapter';
import { useAlarmStore } from '../../stores/useAlarmStore';
import {
  flushDrafts,
  SYMBOL_PALETTE,
  useEditorStore,
  type PaletteDrawerKind,
  type SymbolPaletteItem,
} from '../../stores/useEditorStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import type { CanvasNode, NodeEventAction, WorkbenchModule } from '../../types/scada';
import { AlarmsWorkbench } from '../alarms/AlarmsWorkbench';
import { AutomationWorkbench } from '../automation/AutomationWorkbench';
import { BrandLogo } from '../common/BrandLogo';
import { DataWorkbench } from '../data/DataWorkbench';
import { HistoryWorkbench } from '../history/HistoryWorkbench';
import { PeripheralsWorkbench } from '../peripherals/PeripheralsWorkbench';
import { DeviceDialog, DeviceInspector, DeviceLibrary, type DeviceRequest } from '../devices/DeviceLibrary';
import { EditorCanvas } from './EditorCanvas';
import { VariablesWorkbench } from '../variables/VariablesWorkbench';
import { ImageLibraryDrawer } from './ImageLibraryDrawer';
import { NodeStyleInspector } from './NodeStyleInspector';
import {
  BaseModule,
  ConnectivityModule,
  I18nModule,
} from './WorkbenchModules';



const ACTIVITY_ITEMS: {
  id: WorkbenchModule;
  label: string;
  icon: React.FC<{ className?: string }>;
}[] = [
  { id: 'variables', label: '变量', icon: Variable },
  { id: 'pages', label: '页面', icon: Image },
  { id: 'history', label: '历史库', icon: History },
  { id: 'base', label: '基础', icon: Settings },
  { id: 'data', label: '数据', icon: Database },
  { id: 'alarms', label: '报警', icon: Bell },
  { id: 'i18n', label: '多语言', icon: Globe },
  { id: 'peripherals', label: '外设', icon: Usb },
  { id: 'connectivity', label: '互联', icon: Link2 },
  { id: 'automation', label: '自动化', icon: TerminalSquare },
];

const RibbonBtn: React.FC<{
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  highlight?: boolean;
}> = ({ icon, label, onClick, disabled, active, highlight }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    className={`flex h-11 min-w-[42px] flex-col items-center justify-center gap-0.5 rounded px-1.5 text-[10px] transition select-none ${
      active
        ? 'bg-blue-600/25 text-blue-300'
        : highlight
          ? 'text-amber-400 hover:bg-[#2c2c33]'
          : 'text-zinc-300 hover:bg-[#2c2c33] hover:text-white'
    } disabled:cursor-not-allowed disabled:opacity-30`}
  >
    {icon}
    <span className="leading-none">{label}</span>
  </button>
);

const RibbonDivider: React.FC = () => (
  <div className="mx-1 h-7 w-px shrink-0 bg-[#303037]" />
);

export const WorkbenchView: React.FC = () => {
  const projects = useProjectStore((s) => s.projects);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const selectedModule = useProjectStore((s) => s.activeModule);
  const limited = restrictedScreens(activeProjectId);
  const modules = ACTIVITY_ITEMS.filter(({id}) => (!limited && connection.user?.role === 'admin')
    || (!limited && id === 'pages' && hasPermission('screens'))
    || (id === 'alarms' && hasPermission('alarmRules'))
    || (id === 'data' && hasPermission('recipe')));
  const activeModule = modules.find(item => item.id === selectedModule)?.id ?? modules[0]?.id;
  const locale = useProjectStore((s) => s.locale);
  const setActiveModule = useProjectStore((s) => s.setActiveModule);
  const backToHub = useProjectStore((s) => s.backToHub);
  const launchRuntime = useProjectStore((s) => s.launchRuntime);
  const toggleLocale = useProjectStore((s) => s.toggleLocale);

  const screens = useEditorStore((s) => s.screens);
  const openScreenIds = useEditorStore((s) => s.openScreenIds);
  const activeScreen = useEditorStore((s) => s.activeScreen);
  const selectedNodeIds = useEditorStore((s) => s.selectedNodeIds);
  const clipboard = useEditorStore((s) => s.clipboard);
  const zoom = useEditorStore((s) => s.zoom);
  const isometricView = useEditorStore((s) => s.isometricView);
  const dirty = useEditorStore((s) => s.dirty);
  const saving = useEditorStore((s) => s.saving);
  const parked = useEditorStore(s => s.parked);
  const backupError = useEditorStore(s => s.backupError);
  const [preview, setPreview] = useState(false);
  const [industrial, setIndustrial] = useState(false);
  const selectedNodes = useMemo(() => {
    const ids = new Set(selectedNodeIds);
    return activeScreen?.content.nodes.filter(n=>ids.has(n.id)) ?? [];
  },[activeScreen,selectedNodeIds]);
  const canUndo = useEditorStore((s) => s.undoStack.length > 0);
  const canRedo = useEditorStore((s) => s.redoStack.length > 0);
  const templates = useEditorStore((s) => s.templates);

  const openScreen = useEditorStore((s) => s.openScreen);
  const closeScreenTab = useEditorStore((s) => s.closeScreenTab);
  const createScreen = useEditorStore((s) => s.createScreen);
  const deleteScreen = useEditorStore((s) => s.deleteScreen);
  const saveActiveScreen = useEditorStore((s) => s.saveActiveScreen);
  const setZoom = useEditorStore((s) => s.setZoom);
  const toggleIsometric = useEditorStore((s) => s.toggleIsometric);
  const selectNode = useEditorStore((s) => s.selectNode);
  const selectNodes = useEditorStore((s) => s.selectNodes);
  const addNode = useEditorStore((s) => s.addNode);
  const addImageNode = useEditorStore((s) => s.addImageNode);
  const updateNode = useEditorStore((s) => s.updateNode);
  const updateNodesBatch = useEditorStore((s) => s.updateNodesBatch);
  const updateNodeProps = useEditorStore((s) => s.updateNodeProps);
  const updateScreenMeta = useEditorStore((s) => s.updateScreenMeta);
  const deleteSelectedNodes = useEditorStore((s) => s.deleteSelectedNodes);
  const deleteNode = useEditorStore((s) => s.deleteNode);
  const copySelected = useEditorStore((s) => s.copySelected);
  const cutSelected = useEditorStore((s) => s.cutSelected);
  const pasteClipboard = useEditorStore((s) => s.pasteClipboard);
  const reorderSelected = useEditorStore((s) => s.reorderSelected);
  const groupSelected = useEditorStore((s) => s.groupSelected);
  const ungroupSelected = useEditorStore((s) => s.ungroupSelected);
  const alignSelected = useEditorStore((s) => s.alignSelected);
  const matchSizeSelected = useEditorStore((s) => s.matchSizeSelected);
  const toggleLockSelected = useEditorStore((s) => s.toggleLockSelected);
  const toggleHideSelected = useEditorStore((s) => s.toggleHideSelected);
  const saveSelectionAsTemplate = useEditorStore((s) => s.saveSelectionAsTemplate);
  const instantiateTemplate = useEditorStore((s) => s.instantiateTemplate);
  const deleteTemplate = useEditorStore((s) => s.deleteTemplate);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);

  const tagList = useTagStore((s) => s.definitionList);
  const unackedCount = useAlarmStore((s) => s.unackedCount);

  const project = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [activeProjectId, projects]
  );

  const [explorerOpen, setExplorerOpen] = useState(true);
  const [rightDockOpen, setRightDockOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<'style' | 'events'>('style');
  const [activeDrawer, setActiveDrawer] = useState<
    PaletteDrawerKind | 'templates' | null
  >('standard');
  const [deviceRequest, setDeviceRequest] = useState<DeviceRequest | null>(null);
  const [drawerQuery, setDrawerQuery] = useState('');
  const [pageQuery, setPageQuery] = useState('');
  const [objectQuery, setObjectQuery] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  const selectedSet = new Set(selectedNodeIds);
  const singleSelectedNode =
    selectedNodeIds.length === 1
      ? activeScreen?.content.nodes.find((n) => n.id === selectedNodeIds[0]) ?? null
      : null;

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2200);
  };

  const saveCopy = async (id:string, conflict=false) => {
    const editor=useEditorStore.getState();
    const source=editor.activeScreen?.id===id ? editor.activeScreen : editor.parked.get(id)?.activeScreen;
    if(!source || editor.saving) return;
    const names=editor.screens.filter(s=>s.folder===source.folder).map(s=>s.name);
    const validate=uniqueName(names);
    const base=source.name+' 副本';
    let name=base;
    for(let suffix=2;validate(name);suffix++) name=base+' '+suffix;
    const value=await dialogs.input(conflict ? '画面版本冲突 · '+source.name : '另存画面副本',name,{
      label:'新画面名称',action:'另存副本',validate,
      hint:conflict ? '服务器已有新版。另存后原画面载入新版，取消则保留草稿。其余未保存的画面也会保留。' :
        '复制当前画面内容，原画面保留编辑状态。跳转目标和变量绑定保持原值。',
    });
    if(!value?.trim()) return;
    try {
      const copy=await editor.saveCopy(id,value,conflict);
      showToast('已另存「'+copy.name+'」');
    }catch(error) {
      await dialogs.notice(String(error),'另存失败，原画面和草稿仍保留');
    }
  };
  const save = async () => {
    if (saving || !dirty || !activeScreen) return;
    try {
      await saveActiveScreen();
      showToast('已保存「' + activeScreen.name + '」提交时的版本');
    } catch (error) {
      if(error instanceof ScreenConflictError) return saveCopy(error.screenId,true);
      await dialogs.notice(String(error), '保存失败，修改仍保留在草稿中');
    }
  };
  const saveAll = async () => {
    const editor=useEditorStore.getState();
    if (editor.saving) return;
    try {
      await editor.saveAll();
      showToast(editor.hasUnsaved() ? '仍有新增修改待保存' : '所有画面已保存');
    } catch (error) {
      if(error instanceof ScreenConflictError) return saveCopy(error.screenId,true);
      await dialogs.notice('已保存的画面保留，剩余修改仍在草稿中。'+String(error),'保存中断');
    }
  };
  const closeTab = async (id: string) => {
    const s = useEditorStore.getState();
    if (s.savingId === id) return showToast('画面正在保存');
    if ((s.activeScreen?.id === id ? s.dirty : s.parked.get(id)?.dirty) &&
        !await dialogs.decide('关闭后将丢弃此画面的未保存修改和本机草稿。', '关闭画面', '丢弃并关闭', true)) return;
    closeScreenTab(id);
  };
  const leave = async () => {
    const s = useEditorStore.getState();
    if (s.saving) return showToast('请等待保存完成');
    if (s.hasUnsaved()) {
      if (!flushDrafts()) return void dialogs.notice('本机草稿写入失败，请先手动保存各画面。');
      if (!await dialogs.decide('未保存的画面已备份在本机。下次进入组态时可以恢复。','返回工程管理','保留草稿并返回')) return;
    }
    backToHub();
  };

  // 页面目录树分组
  const pageTree = useMemo(() => {
    const q = pageQuery.trim().toLowerCase();
    const map = new Map<string, typeof screens>();
    for (const f of extraFolders) map.set(f, []);
    for (const sc of screens) {
      if (q && !sc.name.toLowerCase().includes(q) && !sc.folder.toLowerCase().includes(q)) {
        continue;
      }
      const folder = sc.folder || '主画面';
      const arr = map.get(folder) ?? [];
      arr.push(sc);
      map.set(folder, arr);
    }
    return Array.from(map.entries());
  }, [extraFolders, pageQuery, screens]);

  // 对象树搜索过滤
  const filteredObjects = useMemo(() => {
    if (!activeScreen) return [];
    const q = objectQuery.trim().toLowerCase();
    const list = [...activeScreen.content.nodes].reverse();
    if (!q) return list;
    return list.filter(
      (n) =>
        n.name.toLowerCase().includes(q) ||
        n.type.toLowerCase().includes(q) ||
        deviceSubscriptions([n],project?.settings.deviceTemplates ?? []).some(id=>id.toLowerCase().includes(q))
    );
  }, [activeScreen, objectQuery, project]);

  // 键盘快捷键
  useEffect(() => {
    if (activeModule !== 'pages' || !activeScreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (e.shiftKey) void saveAll(); else void save();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        selectNodes(activeScreen.content.nodes.filter(n=>!n.hidden).map(n=>n.id));
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        useEditorStore.getState().duplicateSelected();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        if(e.shiftKey) ungroupSelected(); else groupSelected();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        copySelected();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        cutSelected();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        pasteClipboard();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodeIds.length > 0) {
        e.preventDefault();
        deleteSelectedNodes();
      } else if (
        selectedNodeIds.length > 0 &&
        ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)
      ) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
        const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
        const patches: Record<string, Partial<CanvasNode>> = {};
        for (const n of activeScreen.content.nodes) {
          if (selectedSet.has(n.id) && !n.locked) {
            patches[n.id] = { x: Math.max(0, n.x + dx), y: Math.max(0, n.y + dy) };
          }
        }
        updateNodesBatch(patches, true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const [checking, setChecking] = useState(false);

  const handleCreatePage = async (defaultFolder = '主画面') => {
    if (!project) return;
    const name = await dialogs.input('新建页面', '页面 ' + (screens.length + 1), { label: '页面名称', validate: uniqueName(screens.filter(s => s.folder === defaultFolder).map(s => s.name)) });
    if (!name?.trim()) return;
    await createScreen(project.id, name.trim(), defaultFolder).catch(e => dialogs.notice(String(e), '创建页面失败'));
  };

  const handleCreateFolder = async () => {
    const folder = await dialogs.input('新建目录', '工艺子画面', { label: '目录名称', validate: uniqueName([...extraFolders, ...screens.map(s => s.folder)]) });
    if (folder?.trim() && !extraFolders.includes(folder.trim())) {
      setExtraFolders((prev) => [...prev, folder.trim()]);
    }
  };

  if (!project) return null;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#121212] text-[#e4e4e7]">
      {backupError && <div role="alert" className="bg-rose-950 p-1 text-center text-xs text-rose-200">本机草稿备份失败，请手动保存后再离开</div>}
      {preview && activeScreen && <DraftPreview screen={activeScreen} masters={project.settings.deviceTemplates ?? []} close={() => setPreview(false)} />}
      {industrial && <IndustrialTemplateDialog projectId={project.id} close={()=>setIndustrial(false)}/>}
      {deviceRequest && <DeviceDialog request={deviceRequest} project={project} close={() => setDeviceRequest(null)} />}
      {checking && <ValidationDialog project={project} draft={dirty && activeScreen ? activeScreen : undefined}
        close={() => setChecking(false)} />}
      {/* 1. 顶部工程标题栏（对照参考图：左运行按钮、中工程名、右工具图标） */}
      <header className="flex h-9 shrink-0 items-center justify-between border-b border-[#2b2b30] bg-[#1b1b1e] px-2.5 select-none">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={leave}
            title="返回工程管理"
            className="flex h-6 w-6 items-center justify-center rounded hover:brightness-110"
          >
            <BrandLogo size={24} />
          </button>
          <button
            type="button"
            title="进入运行态，具备权限的控制操作会写入真实变量"
            onClick={() => launchRuntime(project.id)}
            className="flex h-6 items-center gap-1 rounded border border-[#3a3a42] bg-[#28282f] px-2.5 text-[11px] font-medium text-zinc-100 hover:bg-blue-600 hover:border-blue-500"
          >
            <Play className="h-3 w-3 fill-current" /> 运行
          </button>
          <RuntimeLink projectId={project.id} screenId={activeScreen?.id} />
          <button
            type="button"
            onClick={leave}
            className="flex h-6 items-center gap-1 rounded px-2 text-[11px] text-zinc-400 hover:bg-[#28282f] hover:text-zinc-200"
          >
            <ArrowLeft className="h-3 w-3" /> 工程管理
          </button>
        </div>

        <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
          <span>{project.name}</span>
          {toast ? (
            <span className="rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-300">
              {toast}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1 text-zinc-400">
          <button
            type="button"
            disabled={limited || connection.user?.role !== 'admin'} onClick={() => setChecking(true)}
            title="工程合法性校验"
            className="rounded p-1.5 hover:bg-[#2a2a31] hover:text-zinc-100"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
          </button>
          {activeModule === 'pages' ? (
            <button
              type="button"
              onClick={() => setRightDockOpen((v) => !v)}
              title="显隐右侧组件与属性面板"
              className={`rounded p-1.5 hover:bg-[#2a2a31] ${
                rightDockOpen ? 'text-blue-400' : 'text-zinc-400'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void platform.toggleFullscreen()}
            title="全屏模式"
            className="rounded p-1.5 hover:bg-[#2a2a31] hover:text-zinc-100"
          >
            <Maximize className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* 2. 主体区域：左侧 8 模块导航条 + 右侧模块工作区 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 极窄垂直模块活动栏（严格对照参考图 8 大模块） */}
        <nav className="flex w-[56px] shrink-0 flex-col items-center gap-1 border-r border-[#2a2a30] bg-[#1b1b1e] py-2 select-none">
          {modules.map((item) => {
            const Icon = item.icon;
            const active = activeModule === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveModule(item.id)}
                className={`relative flex w-12 flex-col items-center justify-center gap-1 rounded py-2 text-[11px] transition ${
                  active
                    ? 'bg-[#2563eb] font-medium text-white shadow'
                    : 'text-zinc-400 hover:bg-[#27272d] hover:text-zinc-100'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span className="leading-none">{item.label}</span>
                {item.id === 'alarms' && unackedCount > 0 ? (
                  <span className="animate-alarm absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-bold text-white">
                    {unackedCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* 右侧主体：页面设计器 OR 其余 7 大工程模块 */}
        {!activeModule ? null : activeModule === 'pages' ? (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {/* 顶部专业组态功能 Ribbon 工具条（严格对照参考图排布） */}
            <div className="flex h-[52px] shrink-0 items-center justify-between overflow-x-auto border-b border-[#2b2b30] bg-[#1f1f24] px-2">
              <div className="flex items-center">
                <RibbonBtn
                  icon={
                    dirty ? (
                      <Save className="h-4 w-4" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                    )
                  }
                  label={saving ? '保存中' : dirty ? '保存' : '已保存'}
                  disabled={!activeScreen || saving || !dirty}
                  highlight={dirty}
                  onClick={() =>
                    void save()
                  }
                />
                <RibbonBtn label="另存副本" icon={<Copy className="h-4 w-4" />} disabled={saving || !activeScreen} onClick={()=>activeScreen && void saveCopy(activeScreen.id)}/>
                <RibbonBtn label="全部保存" icon={<Save className="h-4 w-4" />} disabled={saving || !(dirty || [...parked.values()].some(tab=>tab.dirty))} onClick={saveAll}/>
                <RibbonBtn
                  icon={<Eye className="h-4 w-4" />}
                  label="预览"
                  disabled={!activeScreen}
                  onClick={() => setPreview(true)}
                />
                <RibbonBtn
                  icon={<Undo2 className="h-4 w-4" />}
                  label="撤销"
                  disabled={!canUndo}
                  onClick={undo}
                />
                <RibbonBtn
                  icon={<Redo2 className="h-4 w-4" />}
                  label="恢复"
                  disabled={!canRedo}
                  onClick={redo}
                />
                <RibbonDivider />
                <RibbonBtn
                  icon={<Copy className="h-4 w-4" />}
                  label="复制"
                  disabled={selectedNodeIds.length === 0}
                  onClick={copySelected}
                />
                <RibbonBtn
                  icon={<ClipboardPaste className="h-4 w-4" />}
                  label="粘贴"
                  disabled={!activeScreen || clipboard.length === 0}
                  onClick={pasteClipboard}
                />
                <RibbonBtn
                  icon={<Scissors className="h-4 w-4" />}
                  label="剪切"
                  disabled={selectedNodeIds.length === 0}
                  onClick={cutSelected}
                />
                <RibbonDivider />
                <RibbonBtn
                  icon={<ArrowUp className="h-4 w-4" />}
                  label="上一层"
                  disabled={selectedNodeIds.length === 0}
                  onClick={() => reorderSelected('up')}
                />
                <RibbonBtn
                  icon={<ArrowDown className="h-4 w-4" />}
                  label="下一层"
                  disabled={selectedNodeIds.length === 0}
                  onClick={() => reorderSelected('down')}
                />
                <RibbonBtn
                  icon={<ArrowUpToLine className="h-4 w-4" />}
                  label="置顶"
                  disabled={selectedNodeIds.length === 0}
                  onClick={() => reorderSelected('top')}
                />
                <RibbonBtn
                  icon={<ArrowDownToLine className="h-4 w-4" />}
                  label="置底"
                  disabled={selectedNodeIds.length === 0}
                  onClick={() => reorderSelected('bottom')}
                />
                <RibbonDivider />
                <RibbonBtn
                  icon={<Group className="h-4 w-4" />}
                  label="组合"
                  disabled={selectedNodeIds.length < 2 || selectedNodes.some(n=>n.locked)}
                  onClick={groupSelected}
                />
                <RibbonBtn
                  icon={<Ungroup className="h-4 w-4" />}
                  label="拆分"
                  disabled={selectedNodeIds.length === 0}
                  onClick={ungroupSelected}
                />
                <RibbonDivider />
                <RibbonBtn
                  icon={<AlignStartVertical className="h-4 w-4" />}
                  label="左侧"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => alignSelected('left')}
                />
                <RibbonBtn
                  icon={<AlignCenterVertical className="h-4 w-4" />}
                  label="居中"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => alignSelected('centerH')}
                />
                <RibbonBtn
                  icon={<AlignEndVertical className="h-4 w-4" />}
                  label="右侧"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => alignSelected('right')}
                />
                <RibbonBtn
                  icon={<AlignStartHorizontal className="h-4 w-4" />}
                  label="顶部"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => alignSelected('top')}
                />
                <RibbonBtn
                  icon={<AlignCenterHorizontal className="h-4 w-4" />}
                  label="中部"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => alignSelected('centerV')}
                />
                <RibbonBtn
                  icon={<AlignEndHorizontal className="h-4 w-4" />}
                  label="底部"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => alignSelected('bottom')}
                />
                <RibbonBtn
                  icon={<AlignHorizontalDistributeCenter className="h-4 w-4" />}
                  label="水平"
                  disabled={selectedNodeIds.length < 3}
                  onClick={() => alignSelected('distributeH')}
                />
                <RibbonBtn
                  icon={<AlignVerticalDistributeCenter className="h-4 w-4" />}
                  label="垂直"
                  disabled={selectedNodeIds.length < 3}
                  onClick={() => alignSelected('distributeV')}
                />
                <RibbonDivider />
                <RibbonBtn
                  icon={<span className="font-mono text-xs font-bold">↔</span>}
                  label="等宽"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => matchSizeSelected('width')}
                />
                <RibbonBtn
                  icon={<span className="font-mono text-xs font-bold">↕</span>}
                  label="等高"
                  disabled={selectedNodeIds.length < 2}
                  onClick={() => matchSizeSelected('height')}
                />
                <RibbonDivider />
                <RibbonBtn
                  icon={<Lock className="h-4 w-4" />}
                  label={selectedNodes.find(n=>n.id===selectedNodeIds[0])?.locked ? '解锁' : '锁定'}
                  disabled={selectedNodeIds.length === 0}
                  onClick={toggleLockSelected}
                />
                <RibbonBtn
                  icon={<EyeOff className="h-4 w-4" />}
                  label={selectedNodes.find(n=>n.id===selectedNodeIds[0])?.hidden ? '显示' : '隐藏'}
                  disabled={selectedNodeIds.length === 0}
                  onClick={toggleHideSelected}
                />
                <RibbonBtn
                  icon={<Box className="h-4 w-4 text-amber-400" />}
                  label="斜视图"
                  active={isometricView}
                  disabled={!activeScreen}
                  onClick={toggleIsometric}
                />
              </div>

              <div className="ml-2 flex shrink-0 items-center gap-1">
                <RibbonBtn
                  icon={<Globe className="h-4 w-4" />}
                  label={locale === 'zh-CN' ? '中文' : 'EN'}
                  onClick={toggleLocale}
                />
                <div className="flex flex-col items-center px-1 text-[10px] text-zinc-400">
                  <select
                    value={Math.round(zoom * 100)}
                    onChange={(e) => setZoom(Number(e.target.value) / 100)}
                    className="rounded border border-[#34343c] bg-[#161619] px-1 py-0.5 font-mono text-[11px] text-zinc-200 focus:outline-none"
                  >
                    {[...new Set([10,25,50,75,100,125,150,200,300,400,Math.round(zoom*100)])].sort((a,b)=>a-b).map((v) => (
                      <option key={v} value={v}>
                        {v}%
                      </option>
                    ))}
                  </select>
                  <span className="mt-0.5 leading-none">缩放</span>
                </div>
              </div>
            </div>

            {/* 页面模块三栏主体：左侧「页面/对象」树 + 中间画布 + 右侧「组件库/属性」 */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              {/* 左侧「页面 / 对象」上下双区资源管理器 */}
              {explorerOpen ? (
                <aside className="flex w-[228px] shrink-0 flex-col border-r border-[#2a2a30] bg-[#1c1c20]">
                  {/* 上半区：页面 */}
                  <div className="flex min-h-0 flex-1 flex-col border-b border-[#2c2c33]">
                    <div className="flex items-center justify-between bg-[#232328] px-2.5 py-2 text-xs font-medium text-zinc-200">
                      <span className="flex items-center gap-1.5">
                        <Image className="h-3.5 w-3.5 text-zinc-400" /> 页面
                      </span>
                      <div className="flex items-center gap-1">
                        <button type="button" title="工业组态模板" onClick={()=>setIndustrial(true)}
                          className="rounded border border-sky-700/60 bg-sky-950 px-2 py-1 text-[11px] text-sky-200 hover:bg-sky-900">
                          工业模板
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCreatePage()}
                          title="新建页面"
                          className="rounded p-1 text-zinc-400 hover:bg-[#32323a] hover:text-white"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={handleCreateFolder}
                          title="新建目录"
                          className="rounded p-1 text-zinc-400 hover:bg-[#32323a] hover:text-white"
                        >
                          <FolderPlus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 border-b border-[#27272d] px-2 py-1.5">
                      <div className="relative flex-1">
                        <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                        <input
                          value={pageQuery}
                          onChange={(e) => setPageQuery(e.target.value)}
                          placeholder="搜索页面..."
                          className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={!activeScreen}
                        onClick={() =>
                          activeScreen &&
                          platform.exportJsonFile(
                            `${activeScreen.name}.scada.json`,
                            activeScreen
                          )
                        }
                        title="导出当前页面 JSON"
                        className="rounded p-1 text-zinc-400 hover:bg-[#2d2d34] hover:text-white disabled:opacity-30"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCreatePage()}
                        title="快速导入/新建页面"
                        className="rounded p-1 text-zinc-400 hover:bg-[#2d2d34] hover:text-white"
                      >
                        <Upload className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="flex-1 overflow-y-auto p-1.5 text-xs">
                      {pageTree.length === 0 ? (
                        <div className="py-10 text-center text-[11px] text-zinc-500">
                          暂无数据
                        </div>
                      ) : (
                        pageTree.map(([folder, items]) => {
                          const collapsed = Boolean(collapsedFolders[folder]);
                          return (
                            <div key={folder} className="mb-1">
                              <div
                                onClick={() =>
                                  setCollapsedFolders((prev) => ({
                                    ...prev,
                                    [folder]: !prev[folder],
                                  }))
                                }
                                className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-[#27272e] hover:text-zinc-200"
                              >
                                <span className="flex items-center gap-1">
                                  {collapsed ? (
                                    <ChevronRight className="h-3 w-3" />
                                  ) : (
                                    <ChevronDown className="h-3 w-3" />
                                  )}
                                  <FolderOpen className="h-3 w-3 text-amber-400/80" />
                                  {folder}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleCreatePage(folder);
                                  }}
                                  title={`在「${folder}」中新建页面`}
                                  className="rounded p-0.5 hover:bg-[#35353e] hover:text-white"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                              {!collapsed
                                ? items.map((sc) => {
                                    const active = activeScreen?.id === sc.id;
                                    return (
                                      <div
                                        key={sc.id}
                                        onClick={() => openScreen(sc.id)}
                                        className={`group mt-0.5 flex cursor-pointer items-center justify-between rounded py-1 pr-1.5 pl-6 text-[11px] ${
                                          active
                                            ? 'bg-blue-600/25 text-blue-300'
                                            : 'text-zinc-300 hover:bg-[#27272e]'
                                        }`}
                                      >
                                        <span className="flex min-w-0 items-center gap-1.5 truncate">
                                          <FileCode2 className="h-3 w-3 shrink-0 text-blue-400/80" />
                                          <span className="truncate">{sc.name}</span>
                                        </span>
                                        <button
                                          type="button"
                                          onClick={async (e) => {
                                            e.stopPropagation();
                                            if (await dialogs.remove(`删除页面「${sc.name}」？`)) {
                                              await deleteScreen(sc.id).catch(err => dialogs.notice(String(err), '删除页面失败'));
                                            }
                                          }}
                                          className="hidden rounded p-0.5 text-zinc-500 group-hover:block hover:text-red-400"
                                        >
                                          <Trash2 className="h-3 w-3" />
                                        </button>
                                      </div>
                                    );
                                  })
                                : null}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* 下半区：对象（当前打开页面的图元树） */}
                  <div className="flex h-[42%] shrink-0 flex-col">
                    <div className="flex items-center justify-between bg-[#232328] px-2.5 py-2 text-xs font-medium text-zinc-200">
                      <span>对象 {activeScreen ? `(${activeScreen.content.nodes.length})` : ''}</span>
                    </div>
                    <div className="border-b border-[#27272d] px-2 py-1.5">
                      <input
                        value={objectQuery}
                        onChange={(e) => setObjectQuery(e.target.value)}
                        placeholder="按名称、类型、绑定变量查找"
                        className="h-6 w-full rounded border border-[#323239] bg-[#141417] px-2 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                      />
                    </div>
                    <div className="flex-1 overflow-y-auto p-1.5 text-[11px]">
                      {filteredObjects.length === 0 ? (
                        <div className="py-10 text-center text-zinc-500">暂无数据</div>
                      ) : (
                        (() => {
                          const renderedGroupIds = new Set<string>();
                          const renderRow = (n: CanvasNode, indented = false) => {
                            const active = selectedSet.has(n.id);
                            return (
                              <div
                                key={n.id}
                                draggable={!n.locked}
                                onDragStart={e=>e.dataTransfer.setData('application/scada-layer',n.id)}
                                onDragOver={e=>e.preventDefault()}
                                onDrop={e=>{e.preventDefault();useEditorStore.getState().moveLayer(e.dataTransfer.getData('application/scada-layer'),n.id);}}
                                onClick={(e) => {
                                  selectNode(n.id, e.shiftKey);
                                  setInspectorTab('style');
                                }}
                                className={`flex cursor-pointer items-center justify-between rounded py-1 pr-2 ${
                                  indented ? 'pl-5' : 'pl-2'
                                } ${
                                  active
                                    ? 'bg-blue-600/25 text-blue-300'
                                    : 'text-zinc-300 hover:bg-[#27272e]'
                                }`}
                              >
                                <span
                                  className={`truncate ${
                                    n.hidden ? 'line-through opacity-45' : ''
                                  }`}
                                >
                                  {n.name}
                                </span>
                                <div
                                  className="flex items-center gap-0.5"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateNode(n.id, { locked: !n.locked }, true)
                                    }
                                    className={`p-0.5 ${
                                      n.locked
                                        ? 'text-amber-400'
                                        : 'text-zinc-500 hover:text-zinc-200'
                                    }`}
                                  >
                                    {n.locked ? (
                                      <Lock className="h-3 w-3" />
                                    ) : (
                                      <Unlock className="h-3 w-3" />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateNode(n.id, { hidden: !n.hidden }, true)
                                    }
                                    className="p-0.5 text-zinc-500 hover:text-zinc-200"
                                  >
                                    {n.hidden ? (
                                      <EyeOff className="h-3 w-3" />
                                    ) : (
                                      <Eye className="h-3 w-3" />
                                    )}
                                  </button>
                                </div>
                              </div>
                            );
                          };

                          return filteredObjects.map((n) => {
                            if (!n.groupId) return renderRow(n, false);
                            if (renderedGroupIds.has(n.groupId)) return null;
                            renderedGroupIds.add(n.groupId);
                            const members = filteredObjects.filter(
                              (item) => item.groupId === n.groupId
                            );
                            const gid = n.groupId;
                            const isCollapsed = Boolean(collapsedGroups[gid]);
                            const groupSelected = members.every((m) =>
                              selectedSet.has(m.id)
                            );
                            return (
                              <div key={gid} className="mb-0.5">
                                <div
                                  onClick={() => {
                                    selectNodes(members.map((m) => m.id));
                                    setInspectorTab('style');
                                  }}
                                  className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1 ${
                                    groupSelected
                                      ? 'bg-blue-600/25 text-blue-300'
                                      : 'text-zinc-400 hover:bg-[#27272e] hover:text-zinc-200'
                                  }`}
                                >
                                  <span className="flex items-center gap-1 truncate">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setCollapsedGroups((p) => ({
                                          ...p,
                                          [gid]: !isCollapsed,
                                        }));
                                      }}
                                      className="p-0.5 text-zinc-500 hover:text-white"
                                    >
                                      {isCollapsed ? (
                                        <ChevronRight className="h-3 w-3" />
                                      ) : (
                                        <ChevronDown className="h-3 w-3" />
                                      )}
                                    </button>
                                    <Group className="h-3 w-3 text-amber-400" />
                                    <span className="truncate">
                                      组合 ({members.length})
                                    </span>
                                  </span>
                                </div>
                                {!isCollapsed
                                  ? members.map((m) => renderRow(m, true))
                                  : null}
                              </div>
                            );
                          });
                        })()
                      )}
                    </div>

                    {/* 底部折叠栏按钮 « */}
                    <div className="flex h-7 items-center justify-end border-t border-[#2a2a30] px-1.5">
                      <button
                        type="button"
                        onClick={() => setExplorerOpen(false)}
                        title="折叠资源管理器"
                        className="rounded p-1 text-zinc-500 hover:bg-[#2c2c34] hover:text-zinc-200"
                      >
                        <ChevronsLeft className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </aside>
              ) : (
                <div className="flex w-7 shrink-0 flex-col items-center justify-end border-r border-[#2a2a30] bg-[#1c1c20] pb-1.5">
                  <button
                    type="button"
                    onClick={() => setExplorerOpen(true)}
                    title="展开资源管理器"
                    className="rounded p-1 text-zinc-500 hover:bg-[#2c2c34] hover:text-zinc-200"
                  >
                    <ChevronsRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* 中间主画布区 */}
              <div className="flex min-w-0 flex-1 flex-col bg-[#121212]">
                {/* 打开页面多标签栏 */}
                {openScreenIds.length > 0 ? (
                  <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-[#27272d] bg-[#1a1a1e] px-1.5">
                    {openScreenIds.map((id) => {
                      const sc = screens.find((s) => s.id === id);
                      if (!sc) return null;
                      const isCur = activeScreen?.id === id;
                      return (
                        <div
                          key={id}
                          onClick={() => openScreen(id)}
                          className={`flex h-6 cursor-pointer items-center gap-2 rounded-t px-2.5 text-[11px] ${
                            isCur
                              ? 'border-t-2 border-blue-500 bg-[#121212] text-zinc-100'
                              : 'bg-[#222227] text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          <span className="truncate">{(isCur ? activeScreen : parked.get(id)?.activeScreen)?.name ?? sc.name}</span>
                          {(isCur ? dirty : parked.get(id)?.dirty) ? (
                            <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                          ) : null}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void closeTab(id);
                            }}
                            className="rounded p-0.5 text-zinc-500 hover:bg-[#2f2f37] hover:text-white"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {/* 画布内容或「单击页面打开」空态提示（严格对照参考图！） */}
                {!activeScreen ? (
                  <div className="flex flex-1 items-center justify-center bg-[#121212]">
                    <div className="flex items-center gap-2.5 rounded border border-[#2a2a30] bg-[#1e1e22] px-6 py-3.5 text-xs text-zinc-300 shadow-lg">
                      <MousePointerClick className="h-4 w-4 text-orange-400" />
                      <span>在页面功能区单击一个页面打开它</span>
                    </div>
                  </div>
                ) : (
                  <EditorCanvas key={activeScreen.id} screen={activeScreen} project={project} device={setDeviceRequest}
                    inspect={()=>{setInspectorTab('style');setRightDockOpen(true);}}/>
                )}
              </div>

              {/* 右侧：5 图标控件抽屉栏 + 可折叠「样式 | 事件」属性检视器（对照参考图 4/9/10） */}
              {activeScreen ? (
                <div className="relative flex shrink-0">
                  {/* 悬浮控件抽屉面板（标准控件 / 运行模块 / 图库素材 / 图表仪表 / 复合模板） */}
                  {activeDrawer === 'industrial' ? (
                    <ImageLibraryDrawer
                      project={project}
                      onClose={() => setActiveDrawer(null)}
                      onInsertSymbol={(item) => {
                        if (!activeScreen) return;
                        const {width,height,content}=activeScreen;
                        const w=item.defaultWidth, h=item.defaultHeight;
                        const occupied=content.nodes.filter(n=>!n.hidden && n.type!=='rect');
                        for(let y=30;y+h<=height;y+=30) {
                          for(let x=30;x+w<=width;x+=30) {
                            if(!occupied.some(n=>x+w+8>n.x && n.x+n.width+8>x && y+h+8>n.y && n.y+n.height+8>y)) {
                              addNode(item,x,y);
                              return;
                            }
                          }
                        }
                        addNode(item,80,80);
                      }}
                      onInsertImage={(asset) => addImageNode(asset, 80, 80)}
                    />
                  ) : activeDrawer ? (
                    <div className="flex w-[240px] flex-col border-l border-[#2a2a30] bg-[#1b1b20] shadow-2xl">
                      <div className="flex items-center justify-between border-b border-[#2c2c34] bg-[#222228] px-3 py-2 text-xs font-medium text-zinc-200">
                        <span>
                          {activeDrawer === 'standard'
                            ? '标准控件'
                            : activeDrawer === 'runtime_module'
                              ? '运行模块'
                              : activeDrawer === 'charts'
                                ? '图表仪表'
                                : '设备模板与复合图元'}
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveDrawer(null)}
                          className="rounded p-0.5 text-zinc-400 hover:bg-[#32323c] hover:text-white"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="border-b border-[#27272e] p-2">
                        <div className="relative">
                          <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                          <input
                            value={drawerQuery}
                            onChange={(e) => setDrawerQuery(e.target.value)}
                            placeholder={activeDrawer === 'templates' ? '搜索模板...' : '搜索控件...'}
                            className="h-6 w-full rounded border border-[#32323b] bg-[#141418] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                          />
                        </div>
                      </div>

                      <div className="flex-1 space-y-3 overflow-y-auto p-2.5 text-xs">
                        {activeDrawer === 'templates' ? (
                          <div>
                            <DeviceLibrary project={project} query={drawerQuery} open={setDeviceRequest}
                              selection={selectedNodes} />
                            <div className="mb-2 flex items-center justify-between text-[11px] text-blue-400">
                              <span>本地副本 ({templates.length})</span>
                              {selectedNodeIds.length > 0 && !activeScreen.content.nodes.some(n => selectedSet.has(n.id) && n.type === 'component') ? (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const name = await dialogs.input('新建本地模板', '标准泵组', { validate: uniqueName(templates.map(t => t.name)) });
                                    if (name?.trim()) saveSelectionAsTemplate(name.trim());
                                  }}
                                  className="rounded bg-blue-600/30 px-2 py-0.5 text-[10px] text-blue-200"
                                >
                                  + 存所选
                                </button>
                              ) : null}
                            </div>
                            {templates.length === 0 ? (
                              <div className="rounded border border-dashed border-[#32323c] p-3 text-[11px] text-zinc-500">
                                框选画布多个图元后点击「+ 存所选」，即可存为可参数化替换变量前缀的复合设备模板。
                              </div>
                            ) : (
                              templates.filter(t => t.name.toLowerCase().includes(drawerQuery.toLowerCase())).map((tpl) => (
                                <div
                                  key={tpl.id}
                                  className="mb-1.5 flex items-center justify-between rounded border border-[#2f2f38] bg-[#151519] px-2.5 py-2 text-[11px]"
                                >
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const values = await dialogs.form('插入本地模板', [
                                        { key: 'from', label: '原测点前缀', initial: 'PUMP01.', optional: true, hint: '留空保留原有绑定。' },
                                        { key: 'to', label: '新测点前缀', initial: 'PUMP02.', optional: true,
                                          validate: (v, data) => data.from && !v ? '请填写新测点前缀' : undefined },
                                      ], '插入', tpl.name);
                                      if (values) instantiateTemplate(tpl.id, values.from, values.to);
                                    }}
                                    className="truncate text-zinc-200 hover:text-blue-400"
                                  >
                                    {tpl.name} ({tpl.nodes.length})
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => deleteTemplate(tpl.id)}
                                    className="text-zinc-500 hover:text-red-400"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              ))
                            )}
                          </div>
                        ) : (
                          (() => {
                            const q = drawerQuery.trim().toLowerCase();
                            const list = SYMBOL_PALETTE.filter(
                              (i) =>
                                i.drawer === activeDrawer &&
                                (!q ||
                                  i.label.toLowerCase().includes(q) ||
                                  i.type.toLowerCase().includes(q))
                            );
                            const grouped = new Map<string, SymbolPaletteItem[]>();
                            for (const item of list) {
                              const arr = grouped.get(item.subGroup) ?? [];
                              arr.push(item);
                              grouped.set(item.subGroup, arr);
                            }
                            return Array.from(grouped.entries()).map(([sub, items]) => (
                              <div key={sub}>
                                <div className="mb-1.5 text-[11px] text-zinc-500">{sub}</div>
                                <div className="grid grid-cols-2 gap-1.5">
                                  {items.map((item) => (
                                    <div
                                      key={item.type}
                                      draggable
                                      onDragStart={(e) =>
                                        e.dataTransfer.setData(
                                          'application/scada-symbol',
                                          item.type
                                        )
                                      }
                                      onDoubleClick={() => addNode(item, 80, 80)}
                                      className="cursor-grab rounded border border-[#2f2f37] bg-[#151519] px-2 py-2.5 text-center text-[11px] text-zinc-200 hover:border-blue-500/70 hover:bg-[#23232c] active:cursor-grabbing"
                                    >
                                      {item.label}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ));
                          })()
                        )}
                      </div>
                    </div>
                  ) : null}

                  {/* 5 图标垂直控件分类条（标准控件 / 运行模块 / 工业图库 / 图表仪表 / 复合模板） */}
                  <div className="flex w-9 shrink-0 flex-col items-center gap-1.5 border-l border-[#2a2a30] bg-[#1a1a1f] py-2 select-none">
                    {(
                      [
                        ['standard', '标准控件', Box],
                        ['runtime_module', '运行模块（日志/权限/报警）', PlayCircle],
                        ['industrial', '图库素材（图片/工业素材）', Image],
                        ['charts', '图表与仪表', LineChart],
                        ['templates', '设备模板与复合图元', Package],
                      ] as const
                    ).map(([id, title, Icon]) => {
                      const active = activeDrawer === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          title={title}
                          onClick={() => { setDrawerQuery(''); setActiveDrawer(active ? null : id); }}
                          className={`flex h-7 w-7 items-center justify-center rounded transition ${
                            active
                              ? 'bg-blue-600 text-white shadow'
                              : 'text-zinc-400 hover:bg-[#2a2a32] hover:text-zinc-100'
                          }`}
                        >
                          <Icon className="h-4 w-4" />
                        </button>
                      );
                    })}
                  </div>

                  {/* 最右侧「样式 | 事件」双页属性面板 */}
                  {rightDockOpen ? (
                    <aside className="flex w-[248px] shrink-0 flex-col border-l border-[#2a2a30] bg-[#1c1c20]">
                      <div className="grid grid-cols-2 border-b border-[#2c2c33] text-xs font-medium">
                        <button
                          type="button"
                          onClick={() => setInspectorTab('style')}
                          className={`py-2 ${
                            inspectorTab === 'style'
                              ? 'border-b-2 border-blue-500 text-zinc-100'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          样式
                        </button>
                        <button
                          type="button"
                          onClick={() => setInspectorTab('events')}
                          className={`py-2 ${
                            inspectorTab === 'events'
                              ? 'border-b-2 border-blue-500 text-zinc-100'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          事件
                        </button>
                      </div>

                      <SelectionTools selection={selectedNodes}
                        masters={project.settings.deviceTemplates ?? []} inspect={()=>setInspectorTab('style')}/>
                      {!singleSelectedNode?.locked && singleSelectedNode?.type === 'component' && <DeviceInspector instance={singleSelectedNode}
                        master={project.settings.deviceTemplates?.find(t => t.id === singleSelectedNode.props.templateId)} open={setDeviceRequest} />}
                      {singleSelectedNode?.locked ? (
                        <button className="p-4 text-xs text-amber-300" onClick={toggleLockSelected}>图元已锁定 · 点击解锁后编辑</button>
                      ) : inspectorTab === 'events' ? (
                        singleSelectedNode ? (
                          <div className="flex-1 space-y-3 overflow-y-auto p-3 text-xs">
                            <div className="font-medium text-zinc-300">
                              交互事件配置 · {singleSelectedNode.name}
                            </div>
                            {(() => {
                              const ev: NodeEventAction = singleSelectedNode.events?.[0] ?? {
                                trigger: 'click',
                                action: 'none',
                                confirm: true,
                              };
                              const saveEvent = (next: NodeEventAction) =>
                                updateNode(
                                  singleSelectedNode.id,
                                  { events: next.action === 'none' ? [] : [next] },
                                  true
                                );
                              return (
                                <div className="space-y-2.5 rounded border border-[#2f2f38] bg-[#151519] p-2.5">
                                  <div className="text-[11px] font-medium text-blue-400">
                                    单击事件 (onClick)
                                  </div>
                                  <label className="block">
                                    <span className="text-zinc-400">执行动作</span>
                                    <select
                                      value={ev.action}
                                      onChange={(e) =>
                                        saveEvent({
                                          ...ev,
                                          action: e.target.value as NodeEventAction['action'],
                                        })
                                      }
                                      className="mt-1 w-full rounded border border-[#32323a] bg-[#1b1b20] px-2 py-1 text-zinc-100"
                                    >
                                      <option value="none">无动作</option>
                                      <option value="write_tag">写入变量值</option>
                                      <option value="navigate_screen">跳转到页面</option>
                                      <option value="open_popup">打开子画面弹窗</option>
                                    </select>
                                  </label>
                                  {ev.action === 'write_tag' ? (
                                    <>
                                      <label className="block">
                                        <span className="text-zinc-400">目标变量</span>
                                        <select
                                          value={ev.tagId ?? ''}
                                          onChange={(e) =>
                                            saveEvent({ ...ev, tagId: e.target.value })
                                          }
                                          className="mt-1 w-full rounded border border-[#32323a] bg-[#1b1b20] px-2 py-1 font-mono text-blue-300"
                                        >
                                          <option value="">-- 选择变量 --</option>
                                          {tagList.filter(t=>t.writable).map((t) => (
                                            <option key={t.id} value={t.id}>
                                              {t.id}
                                            </option>
                                          ))}
                                        </select>
                                      </label>
                                      <label className="block">
                                        <span className="text-zinc-400">写入值</span>
                                        <input
                                          value={ev.value ?? ''}
                                          onChange={(e) =>
                                            saveEvent({ ...ev, value: e.target.value })
                                          }
                                          placeholder="如 true / false / 45.0"
                                          className="mt-1 w-full rounded border border-[#32323a] bg-[#1b1b20] px-2 py-1 font-mono text-zinc-100"
                                        />
                                      </label>
                                    </>
                                  ) : null}
                                  {ev.action === 'navigate_screen' || ev.action === 'open_popup' ? (
                                    <label className="block">
                                      <span className="text-zinc-400">
                                        {ev.action === 'open_popup' ? '弹窗目标页面' : '目标页面'}
                                      </span>
                                      <select
                                        value={ev.targetScreenId ?? ''}
                                        onChange={(e) =>
                                          saveEvent({ ...ev, targetScreenId: e.target.value })
                                        }
                                        className="mt-1 w-full rounded border border-[#32323a] bg-[#1b1b20] px-2 py-1 text-blue-300"
                                      >
                                        <option value="">-- 选择页面 --</option>
                                        {screens.map((sc) => (
                                          <option key={sc.id} value={sc.id}>
                                            {sc.name}
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                  ) : null}
                                </div>
                              );
                            })()}
                          </div>
                        ) : (
                          <div className="p-4 text-xs text-zinc-500">
                            选中画布上的控件后，可在此配置单击写入变量或画面跳转事件。
                          </div>
                        )
                      ) : selectedNodeIds.length>1 ? (
                        <BatchInspector key={activeScreen.id+JSON.stringify(selectedNodeIds)} selection={selectedNodes}/>
                      ) : singleSelectedNode ? (
                        <NodeStyleInspector
                          node={singleSelectedNode}
                          screens={screens}
                          tagList={tagList}
                          onUpdateNode={(patch) =>
                            updateNode(singleSelectedNode.id, patch, true)
                          }
                          onUpdateProps={(propsPatch) =>
                            updateNodeProps(singleSelectedNode.id, propsPatch)
                          }
                          onDelete={() => deleteNode(singleSelectedNode.id)}
                        />
                      ) : (
                    <div className="space-y-3 p-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-zinc-300">画布</span>
                        <select
                          value={`${activeScreen.width}x${activeScreen.height}`}
                          onChange={(e) => {
                            const [w, h] = e.target.value.split('x').map(Number);
                            if (w && h) updateScreenMeta({ width: w, height: h });
                          }}
                          className="rounded border border-[#34343c] bg-[#25252c] px-1.5 py-0.5 text-[11px] text-zinc-200"
                        >
                          <option value="1920x1080">预设 1920×1080</option>
                          <option value="1440x900">预设 1440×900</option>
                          <option value="1280x760">预设 1280×760</option>
                        </select>
                      </div>
                      <label className="block">
                        <span className="text-zinc-400">页面名称</span>
                        <input
                          value={activeScreen.name}
                          onChange={(e) => updateScreenMeta({ name: e.target.value })}
                          className="mt-1 w-full rounded border border-[#32323a] bg-[#141417] px-2 py-1 text-zinc-100"
                        />
                      </label>
                      <label className="block">
                        <span className="text-zinc-400">所属目录</span>
                        <input
                          value={activeScreen.folder}
                          onChange={(e) => updateScreenMeta({ folder: e.target.value })}
                          className="mt-1 w-full rounded border border-[#32323a] bg-[#141417] px-2 py-1 text-zinc-100"
                        />
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="block">
                          <span className="text-zinc-400">宽度</span>
                          <input
                            type="number"
                            value={activeScreen.width}
                            onChange={(e) =>
                              updateScreenMeta({
                                width: Math.max(400, Number(e.target.value) || 1280),
                              })
                            }
                            className="mt-1 w-full rounded border border-[#32323a] bg-[#141417] px-2 py-1 font-mono text-zinc-100"
                          />
                        </label>
                        <label className="block">
                          <span className="text-zinc-400">高度</span>
                          <input
                            type="number"
                            value={activeScreen.height}
                            onChange={(e) =>
                              updateScreenMeta({
                                height: Math.max(300, Number(e.target.value) || 760),
                              })
                            }
                            className="mt-1 w-full rounded border border-[#32323a] bg-[#141417] px-2 py-1 font-mono text-zinc-100"
                          />
                        </label>
                      </div>
                      <ThemePicker value={activeScreen.content.theme} onChange={id=>updateScreenMeta(switchTheme(activeScreen,id))}/>
                      <label className="block">
                        <span className="text-zinc-400">背景色</span>
                        <div className="mt-1 flex items-center gap-2">
                          <input
                            type="color"
                            value={activeScreen.background}
                            onChange={(e) =>
                              updateScreenMeta({ background: e.target.value })
                            }
                            className="h-7 w-9 rounded border border-[#32323a] bg-transparent"
                          />
                          <input
                            value={activeScreen.background}
                            onChange={(e) =>
                              updateScreenMeta({ background: e.target.value })
                            }
                            className="flex-1 rounded border border-[#32323a] bg-[#141417] px-2 py-1 font-mono text-zinc-100"
                          />
                        </div>
                      </label>
                    </div>
                  )}
                    </aside>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : activeModule === 'variables' ? (
          <VariablesWorkbench project={project} />
        ) : activeModule === 'history' ? (
          <HistoryWorkbench project={project} />
        ) : activeModule === 'base' ? (
          <BaseModule project={project} />
        ) : activeModule === 'data' ? (
          <DataWorkbench project={project} />
        ) : activeModule === 'alarms' ? (
          <AlarmsWorkbench project={project} />
        ) : activeModule === 'i18n' ? (
          <I18nModule project={project} />
        ) : activeModule === 'peripherals' ? (
          <PeripheralsWorkbench project={project} />
        ) : activeModule === 'automation' ? (
          <AutomationWorkbench project={project} />
        ) : (
          <ConnectivityModule project={project} />
        )}
      </div>
    </div>
  );
};
