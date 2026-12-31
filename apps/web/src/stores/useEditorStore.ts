import { palette, recolor } from '../components/symbols/boardTheme';
import { machines, machineTypes } from '../components/symbols/machineCatalog';
import { chooseDraft, discardDraft, draftIndex, recoverBackup, storeDraft } from './screenDrafts';
import { applyPatches, detachRemoved, remapAnchors } from '../components/workbench/connections';
import { create } from 'zustand';
import { mapNode } from '../components/devices/templates';
import { connection, scadaApi } from '../transport/api';
import type { CanvasNode, ImageAsset, Screen, SymbolTemplate, SymbolType } from '../types/scada';

const MAX_UNDO = 40;
let copySequence = 0;
function copyWithOffset(source: CanvasNode[], offset: number) {
  const stamp = Date.now().toString(36) + '-' + (++copySequence).toString(36);
  const ids = new Map(source.map((n, i) => [n.id, n.type + '-' + stamp + '-' + i]));
  return cloneNodes(source).map((n) => ({
    ...remapAnchors(n, ids),
    id: ids.get(n.id)!,
    x: n.x + offset,
    y: n.y + offset,
    groupId: n.groupId ? n.groupId + '-' + stamp : undefined,
  }));
}
const TEMPLATE_STORAGE_KEY = 'scada.symbolTemplates.v1';

export type AlignMode =
  | 'left'
  | 'centerH'
  | 'right'
  | 'top'
  | 'centerV'
  | 'bottom'
  | 'distributeH'
  | 'distributeV';

export type PaletteDrawerKind = 'standard' | 'runtime_module' | 'industrial' | 'charts';

export interface SymbolPaletteItem {
  type: SymbolType;
  label: string;
  drawer: PaletteDrawerKind;
  subGroup: string;
  defaultWidth: number;
  defaultHeight: number;
  defaultProps: Record<string, unknown>;
}

export const SYMBOL_PALETTE: SymbolPaletteItem[] = [
  // 1. 标准控件（对照参考图 4）
  {
    type: 'circle',
    label: '圆形',
    drawer: 'standard',
    subGroup: '基础',
    defaultWidth: 72,
    defaultHeight: 72,
    defaultProps: { fillColor: '#1e293b', strokeColor: '#38bdf8', strokeWidth: 2 },
  },
  {
    type: 'line',
    label: '线条',
    drawer: 'standard',
    subGroup: '基础',
    defaultWidth: 160,
    defaultHeight: 12,
    defaultProps: { strokeColor: '#64748b', strokeWidth: 3 },
  },
  {
    type: 'rect',
    label: '矩形',
    drawer: 'standard',
    subGroup: '基础',
    defaultWidth: 180,
    defaultHeight: 110,
    defaultProps: { fillColor: '#1a1d26', strokeColor: '#334155', strokeWidth: 1, radius: 6 },
  },
  {
    type: 'text',
    label: '静态文本',
    drawer: 'standard',
    subGroup: '基础',
    defaultWidth: 220,
    defaultHeight: 40,
    defaultProps: { text: '工艺标注', fontSize: 18, color: '#e4e4e7', fontWeight: 'bold', align: 'left' },
  },
  {
    type: 'control_button',
    label: '控制按钮',
    drawer: 'standard',
    subGroup: '读写',
    defaultWidth: 170,
    defaultHeight: 62,
    defaultProps: { label: '设备控制', onLabel: '停止', offLabel: '启动', confirm: true },
  },
  {
    type: 'numeric_input',
    label: '数值输入',
    drawer: 'standard',
    subGroup: '读写',
    defaultWidth: 190,
    defaultHeight: 54,
    defaultProps: { label: '频率设定', unit: 'Hz', min: 0, max: 50, step: 0.5 },
  },
  {
    type: 'value_card',
    label: '数值显示',
    drawer: 'standard',
    subGroup: '读写',
    defaultWidth: 160,
    defaultHeight: 74,
    defaultProps: { label: '实时参数', unit: '', decimals: 1, accentColor: '#38bdf8' },
  },
  {
    type: 'indicator',
    label: '状态指示',
    drawer: 'standard',
    subGroup: '读写',
    defaultWidth: 150,
    defaultHeight: 54,
    defaultProps: {
      label: '状态信号',
      onColor: '#ef4444',
      offColor: '#22c55e',
      onText: '告警',
      offText: '正常',
    },
  },
  {
    type: 'nav_button',
    label: '跳转按钮',
    drawer: 'standard',
    subGroup: '导航',
    defaultWidth: 180,
    defaultHeight: 42,
    defaultProps: { label: '切换画面 →', targetScreenId: '', bgColor: '#2563eb' },
  },
  {
    type: 'popup_button',
    label: '弹窗按钮',
    drawer: 'standard',
    subGroup: '导航',
    defaultWidth: 180,
    defaultHeight: 42,
    defaultProps: { label: '弹出子画面', targetScreenId: '', bgColor: '#0f766e' },
  },
  {
    type: 'dropdown',
    label: '下拉菜单',
    drawer: 'standard',
    subGroup: '导航',
    defaultWidth: 180,
    defaultHeight: 42,
    defaultProps: {
      label: '模式选择',
      options: [
        { label: '停止 (0)', value: 0 },
        { label: '运行 (1)', value: 1 },
      ],
    },
  },

  // 2. 运行模块（对照参考图 7 / 9 / 10）
  {
    type: 'log_manager',
    label: '日志管理',
    drawer: 'runtime_module',
    subGroup: '运行模块',
    defaultWidth: 760,
    defaultHeight: 380,
    defaultProps: { label: '日志管理' },
  },
  {
    type: 'permission_manager',
    label: '权限管理',
    drawer: 'runtime_module',
    subGroup: '运行模块',
    defaultWidth: 760,
    defaultHeight: 380,
    defaultProps: { label: '权限管理' },
  },
  {
    type: 'alarm_table',
    label: '实时报警',
    drawer: 'runtime_module',
    subGroup: '运行模块',
    defaultWidth: 620,
    defaultHeight: 300,
    defaultProps: { label: '实时报警模块', maxRows: 8 },
  },

  // 3. 工业图库
  {
    type: 'pump',
    label: '离心水泵',
    drawer: 'industrial',
    subGroup: '流体设备',
    defaultWidth: 88,
    defaultHeight: 88,
    defaultProps: { label: '水泵', clickable: true },
  },
  {
    type: 'valve',
    label: '电动阀门',
    drawer: 'industrial',
    subGroup: '流体设备',
    defaultWidth: 64,
    defaultHeight: 64,
    defaultProps: { label: '电动阀', clickable: true },
  },
  {
    type: 'tank',
    label: '液位储罐',
    drawer: 'industrial',
    subGroup: '流体设备',
    defaultWidth: 160,
    defaultHeight: 240,
    defaultProps: {
      label: '储罐',
      min: 0,
      max: 100,
      unit: '%',
      liquidColor: '#0ea5e9',
      warnHigh: 85,
      warnLow: 20,
    },
  },
  {
    type: 'pipe',
    label: '流体管道',
    drawer: 'industrial',
    subGroup: '流体设备',
    defaultWidth: 180,
    defaultHeight: 20,
    defaultProps: {
      orientation: 'horizontal',
      fluidColor: '#38bdf8',
      pipeColor: '#334155',
      flowDirection: 'forward',
    },
  },

  ...machineTypes.map((type):SymbolPaletteItem=>{
    const {label,group,size}=machines[type];
    return {type,label,drawer:'industrial',subGroup:group,defaultWidth:size[0],defaultHeight:size[1],
      defaultProps:{label,accentColor:'#38bdf8'}};
  }),

  // 4. 图表与仪表
  {
    type: 'gauge',
    label: '弧形仪表',
    drawer: 'charts',
    subGroup: '监测仪表',
    defaultWidth: 190,
    defaultHeight: 145,
    defaultProps: { label: '压力表', unit: 'MPa', min: 0, max: 1.6, warnHigh: 1.1, decimals: 2 },
  },
  {
    type: 'trend',
    label: '实时趋势',
    drawer: 'charts',
    subGroup: '监测仪表',
    defaultWidth: 360,
    defaultHeight: 210,
    defaultProps: { label: '实时曲线', lineColor: '#38bdf8', unit: '', windowSecs: 60 },
  },
  {
    type: 'metric', label: '环形指标', drawer: 'charts', subGroup: '大屏看板',
    defaultWidth: 360, defaultHeight: 144,
    defaultProps: { label: '实时指标', unit: '', min: 0, max: 100, decimals: 1, accentColor: '#38bdf8' },
  },
  {
    type: 'stat_card', label: '多点统计', drawer: 'charts', subGroup: '大屏看板',
    defaultWidth: 360, defaultHeight: 144,
    defaultProps: { label: '实时统计', aggregate: 'sum', tagIds: [], unit: '', decimals: 1, accentColor: '#2dd4bf' },
  },
  {
    type: 'status_grid', label: '设备状态矩阵', drawer: 'charts', subGroup: '大屏看板',
    defaultWidth: 520, defaultHeight: 240,
    defaultProps: { label: '设备状态', tagIds: [], onText: '运行', offText: '停止', accentColor: '#34d399' },
  },
  {
    type: 'ranking', label: '测点排行', drawer: 'charts', subGroup: '大屏看板',
    defaultWidth: 500, defaultHeight: 260,
    defaultProps: { label: '实时排行', tagIds: [], unit: '', decimals: 1, accentColor: '#38bdf8' },
  },
  {
    type: 'alarm_summary', label: '报警统计', drawer: 'charts', subGroup: '大屏看板',
    defaultWidth: 620, defaultHeight: 144, defaultProps: { label: '工程报警' },
  },
  {
    type: 'bar_chart',
    label: '柱状对比图',
    drawer: 'charts',
    subGroup: '监测仪表',
    defaultWidth: 340,
    defaultHeight: 210,
    defaultProps: { label: '多测点实时对比', tagIds: [] },
  },
];

function loadSavedTemplates(): SymbolTemplate[] {
  try {
    const raw = window.localStorage.getItem(TEMPLATE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SymbolTemplate[]) : [];
  } catch {
    return [];
  }
}

function persistTemplates(templates: SymbolTemplate[]) {
  try {
    window.localStorage.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(templates));
  } catch {
    // ignore storage errors
  }
}

const cloneNodes = (nodes: CanvasNode[]): CanvasNode[] => JSON.parse(JSON.stringify(nodes)) as CanvasNode[];

type Tab = Pick<EditorState, 'activeScreen' | 'dirty' | 'undoStack' | 'redoStack' | 'selectedNodeIds'>;
const fresh = (activeScreen: Screen | null): Tab => ({
  activeScreen,
  dirty: false,
  undoStack: [],
  redoStack: [],
  selectedNodeIds: [],
});
const capture = ({ activeScreen, dirty, undoStack, redoStack, selectedNodeIds }: EditorState): Tab => ({
  activeScreen,
  dirty,
  undoStack,
  redoStack,
  selectedNodeIds,
});
const push = (stack: Screen[], screen: Screen) => [...stack.slice(1 - MAX_UNDO), screen];
let loadId = 0;
function removeDraft(scope: string, id: string) {
  try {
    discardDraft(scope, id);
  } catch {
    useEditorStore.setState({ backupError: true });
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
export function flushDrafts() {
  clearTimeout(timer);
  const s = useEditorStore.getState();
  let failed = false;
  for (const { dirty, activeScreen } of [s, ...s.parked.values()]) {
    if (!dirty || !activeScreen) continue;
    try {
      storeDraft(s.draftScope, activeScreen);
    } catch {
      failed = true;
    }
  }
  if (failed !== s.backupError) useEditorStore.setState({ backupError: failed });
  return !failed;
}

interface EditorState {
  parked: Map<string, Tab>;
  savingId: string | null;
  draftScope: string;
  backupError: boolean;
  hasUnsaved: () => boolean;
  saveAll: () => Promise<void>;
  saveCopy: (id: string, name: string, refresh?: boolean) => Promise<Screen>;
  moveLayer: (id: string, target: string) => void;
  screens: Screen[];
  openScreenIds: string[];
  activeScreen: Screen | null;
  selectedNodeIds: string[];
  clipboard: CanvasNode[];
  zoom: number;
  showGrid: boolean;
  snapToGrid: boolean;
  isometricView: boolean;
  dirty: boolean;
  saving: boolean;
  undoStack: Screen[];
  redoStack: Screen[];
  templates: SymbolTemplate[];

  setZoom: (zoom: number) => void;
  toggleGrid: () => void;
  toggleSnap: () => void;
  toggleIsometric: () => void;
  selectNode: (id: string | null, additive?: boolean) => void;
  selectNodes: (ids: string[]) => void;

  loadProjectScreens: (projectId: string, autoOpenFirst?: boolean) => Promise<void>;
  openScreen: (screenId: string) => void;
  closeScreenTab: (screenId: string) => void;
  createScreen: (projectId: string, name: string, folder?: string, layout?: Pick<Screen, 'width' | 'height' | 'background' | 'content'>) => Promise<Screen>;
  deleteScreen: (screenId: string) => Promise<void>;
  updateScreenMeta: (
    patch: Partial<Pick<Screen, 'name' | 'folder' | 'width' | 'height' | 'background' | 'content'>>
  ) => void;
  saveActiveScreen: () => Promise<void>;

  replaceNodes: (ids: string[], nodes: CanvasNode[]) => void;
  addNode: (item: SymbolPaletteItem, x: number, y: number) => void;
  addImageNode: (asset: ImageAsset, x?: number, y?: number) => void;
  updateNode: (id: string, patch: Partial<CanvasNode>, pushHistory?: boolean) => void;
  updateNodesBatch: (patches: Record<string, Partial<CanvasNode>>, pushHistory?: boolean) => void;
  updateNodeProps: (id: string, propsPatch: Record<string, unknown>) => void;
  deleteSelectedNodes: () => void;
  deleteNode: (id: string) => void;
  copySelected: () => void;
  cutSelected: () => void;
  pasteClipboard: () => void;
  duplicateSelected: () => void;
  duplicateNode: (id: string) => void;
  reorderLayer: (id: string, dir: 'up' | 'down' | 'top' | 'bottom') => void;
  reorderSelected: (dir: 'up' | 'down' | 'top' | 'bottom') => void;
  groupSelected: () => void;
  ungroupSelected: () => void;
  alignSelected: (mode: AlignMode) => void;
  matchSizeSelected: (dim: 'width' | 'height') => void;
  toggleLockSelected: () => void;
  toggleHideSelected: () => void;
  saveSelectionAsTemplate: (name: string) => void;
  instantiateTemplate: (templateId: string, oldPrefix: string, newPrefix: string) => void;
  deleteTemplate: (templateId: string) => void;
  commitHistorySnapshot: (beforeNodes: CanvasNode[]) => void;
  undo: () => void;
  redo: () => void;
}

export const useEditorStore = create<EditorState>((set, get) => ({
  screens: [],
  openScreenIds: [],
  activeScreen: null,
  selectedNodeIds: [],
  clipboard: [],
  zoom: 1,
  showGrid: true,
  snapToGrid: true,
  isometricView: false,
  dirty: false,
  saving: false,
  undoStack: [],
  redoStack: [],
  templates: loadSavedTemplates(),

  setZoom: (zoom) => set({ zoom: Math.min(4, Math.max(0.05, Number(zoom.toFixed(2)))) }),
  toggleGrid: () => set((s) => ({ showGrid: !s.showGrid })),
  toggleSnap: () => set((s) => ({ snapToGrid: !s.snapToGrid })),
  toggleIsometric: () => set((s) => ({ isometricView: !s.isometricView })),

  selectNode: (id, additive = false) =>
    set((s) => {
      if (id === null) return { selectedNodeIds: [] };
      const screen = s.activeScreen;
      const clicked = screen?.content.nodes.find((n) => n.id === id);
      const groupMembers =
        clicked?.groupId && screen
          ? screen.content.nodes.filter((n) => n.groupId === clicked.groupId).map((n) => n.id)
          : [id];

      if (!additive) return { selectedNodeIds: groupMembers };
      const exists = s.selectedNodeIds.includes(id);
      if (exists) {
        const removeSet = new Set(groupMembers);
        return {
          selectedNodeIds: s.selectedNodeIds.filter((item) => !removeSet.has(item)),
        };
      }
      return {
        selectedNodeIds: Array.from(new Set([...s.selectedNodeIds, ...groupMembers])),
      };
    }),

  selectNodes: (ids) => set({ selectedNodeIds: ids }),

  parked: new Map(),
  draftScope: '',
  backupError: false,
  savingId: null,
  hasUnsaved: () => get().dirty || [...get().parked.values()].some((tab) => tab.dirty),

  loadProjectScreens: async (projectId, autoOpenFirst = false) => {
    const request = ++loadId;
    const scope = JSON.stringify([connection.server, connection.user?.name, projectId]);
    const screens = await scadaApi.listScreens(projectId);
    if (request !== loadId) return;
    if (get().saving) throw new Error('画面正在保存，请稍后再试');
    if (!flushDrafts()) throw new Error('本机草稿写入失败，请先保存画面');
    const first = autoOpenFirst ? screens[0] : undefined;
    set({
      screens,
      clipboard: [],
      parked: new Map(),
      draftScope: scope,
      backupError: false,
      openScreenIds: first ? [first.id] : [],
      ...fresh(first ?? null),
    });
    // Standalone monitoring and direct runtime launches never restore local edits.
    if (!autoOpenFirst && !connection.user?.restrictedProjects?.includes(projectId)) {
      const index = draftIndex(scope);
      for (const screen of screens) {
        const keys = index.get(screen.id);
        if (!keys?.length) continue;
        const backup = await chooseDraft(screen, keys);
        if (request !== loadId) return;
        if (backup) {
          recoverBackup(scope, backup);
          const draft = backup.screen;
          get().openScreen(screen.id);
          set({
            activeScreen: draft,
            dirty: true,
            undoStack: [screen],
          });
        }
      }
    }
  },

  openScreen: (id) => {
    const s = get();
    const screen = s.screens.find((sc) => sc.id === id);
    if (!screen || id === s.activeScreen?.id) return;
    const parked = new Map(s.parked);
    if (s.activeScreen) parked.set(s.activeScreen.id, capture(s));
    const tab = parked.get(id) ?? fresh(screen);
    parked.delete(id);
    set({
      parked,
      ...tab,
      openScreenIds: s.openScreenIds.includes(id) ? s.openScreenIds : [...s.openScreenIds, id],
    });
  },

  closeScreenTab: (id) => {
    const s = get();
    if (s.savingId === id) return;
    const openScreenIds = s.openScreenIds.filter((key) => key !== id);
    const parked = new Map(s.parked);
    const current = s.activeScreen?.id === id;
    if (current ? s.dirty : parked.get(id)?.dirty) removeDraft(s.draftScope, id);
    parked.delete(id);
    const last = openScreenIds.at(-1);
    const next = current ? (last && parked.get(last)) || fresh(null) : {};
    if (current && last) parked.delete(last);
    set({ openScreenIds, parked, ...next });
  },

  createScreen: async (projectId, name, folder = '主画面', layout) => {
    const request = loadId;
    const created = await scadaApi.createScreen({ ...layout, projectId, name, folder });
    if (request === loadId) {
      set((s) => ({ screens: [...s.screens, created] }));
      get().openScreen(created.id);
    }
    return created;
  },

  deleteScreen: async (id) => {
    if (get().savingId === id) throw new Error('画面正在保存');
    const request = loadId;
    await scadaApi.deleteScreen(id);
    if (request !== loadId) return;
    get().closeScreenTab(id);
    removeDraft(get().draftScope, id);
    set((s) => ({ screens: s.screens.filter((sc) => sc.id !== id) }));
  },

  updateScreenMeta: (patch) => {
    const { activeScreen, undoStack } = get();
    if (!activeScreen) return;
    set({
      activeScreen: { ...activeScreen, ...patch },
      dirty: true,
      undoStack: push(undoStack, activeScreen),
      redoStack: [],
    });
  },

  saveCopy: async (id, name, refresh = false) => {
    const state = get();
    const source = state.activeScreen?.id === id ? state.activeScreen : state.parked.get(id)?.activeScreen;
    if (!source || state.saving) throw new Error('画面已关闭或正在保存');
    const trimmed = name.trim();
    if (!trimmed || state.screens.some((s) => s.name.trim() === trimmed && s.folder === source.folder))
      throw new Error('同目录下的画面名称不能为空或重复');
    set({ saving: true, savingId: id });
    try {
      const latest = refresh ? await scadaApi.getScreen(id) : undefined;
      const { projectId, folder, width, height, background, content } = source;
      const copy = await scadaApi.createScreen({
        projectId,
        folder,
        width,
        height,
        background,
        content,
        name: trimmed,
      });
      const s = get();
      const active = s.activeScreen?.id === id;
      const current = active ? s.activeScreen : s.parked.get(id)?.activeScreen;
      const screens = s.screens.map((sc) => (sc.id === id && latest ? latest : sc));
      const parked = new Map(s.parked);
      let refreshed: Partial<Tab> = {};
      // Do not discard edits made while the copy was being written.
      if (latest && current === source) {
        removeDraft(s.draftScope, id);
        if (active) refreshed = fresh(latest);
        else parked.set(id, fresh(latest));
      }
      set({ screens: [...screens, copy], parked, ...refreshed });
      if (active && current === source) get().openScreen(copy.id);
      flushDrafts();
      return copy;
    } finally {
      set({ saving: false, savingId: null });
    }
  },

  saveAll: async () => {
    const initial = get();
    if (initial.saving) return;
    for (const id of initial.openScreenIds) {
      if (get().draftScope !== initial.draftScope) return;
      await saveTab(id);
    }
  },
  saveActiveScreen: async () => {
    const screen = get().activeScreen;
    if (screen) await saveTab(screen.id);
  },

  replaceNodes: (ids, nodes) => {
    const screen = get().activeScreen;
    if (!screen) return;
    const before = screen.content.nodes;
    const removed = new Set(ids);
    if (before.some((n) => n.locked && removed.has(n.id))) return;
    const index = before.findIndex((n) => removed.has(n.id));
    const gone = new Set([...removed].filter((id) => !nodes.some((n) => n.id === id)));
    const next = detachRemoved(
      before.filter((n) => !removed.has(n.id)),
      gone
    );
    next.splice(index < 0 ? next.length : index, 0, ...nodes);
    set((s) => ({
      activeScreen: { ...screen, content: { ...screen.content, nodes: next } },
      dirty: true,
      selectedNodeIds: nodes.map((n) => n.id),
      undoStack: push(s.undoStack, screen),
      redoStack: [],
    }));
  },

  addNode: (item, x, y) => {
    const screen = get().activeScreen;
    if (!screen) return;
    const prevNodes = screen;
    const id = `${item.type}-${Date.now().toString(36)}`;
    const snappedX = get().snapToGrid ? Math.round(x / 10) * 10 : Math.round(x);
    const snappedY = get().snapToGrid ? Math.round(y / 10) * 10 : Math.round(y);
    const node: CanvasNode = {
      id,
      type: item.type,
      name: item.label,
      x: Math.max(0, snappedX),
      y: Math.max(0, snappedY),
      width: item.defaultWidth,
      height: item.defaultHeight,
      rotation: 0,
      props: { ...item.defaultProps },
    };
    set((s) => ({
      activeScreen: s.activeScreen
        ? {
            ...s.activeScreen,
            content: { ...s.activeScreen.content, nodes: [...s.activeScreen.content.nodes, recolor(node, palette(), palette(screen.content.theme))] },
          }
        : null,
      selectedNodeIds: [id],
      dirty: true,
      undoStack: [...s.undoStack.slice(-(MAX_UNDO - 1)), prevNodes],
      redoStack: [],
    }));
  },

  addImageNode: (asset, x = 80, y = 80) => {
    const screen = get().activeScreen;
    if (!screen) return;
    const prevNodes = screen;
    const id = `image-${Date.now().toString(36)}`;
    const isHeader = asset.id === 'builtin_header_bar';
    const node: CanvasNode = {
      id,
      type: 'image',
      name: asset.name.replace(/\.[^.]+$/, '') || '图片',
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
      width: isHeader ? 680 : 240,
      height: isHeader ? 56 : 160,
      rotation: 0,
      props: {
        src: asset.dataUrl,
        fit: 'contain',
      },
    };
    set((s) => ({
      activeScreen: s.activeScreen
        ? {
            ...s.activeScreen,
            content: { ...s.activeScreen.content, nodes: [...s.activeScreen.content.nodes, node] },
          }
        : null,
      selectedNodeIds: [id],
      dirty: true,
      undoStack: [...s.undoStack.slice(-(MAX_UNDO - 1)), prevNodes],
      redoStack: [],
    }));
  },

  updateNode: (id, patch, history = false) => get().updateNodesBatch({ [id]: patch }, history),

  updateNodesBatch: (patches, history = false) => {
    const { activeScreen, undoStack, redoStack } = get();
    if (!activeScreen) return;
    const nodes = applyPatches(activeScreen.content.nodes, patches);
    if (nodes !== activeScreen.content.nodes)
      set({
        activeScreen: { ...activeScreen, content: { ...activeScreen.content, nodes } },
        dirty: true,
        undoStack: history ? push(undoStack, activeScreen) : undoStack,
        redoStack: history ? [] : redoStack,
      });
  },

  updateNodeProps: (id, patch) => {
    const node = get().activeScreen?.content.nodes.find((n) => n.id === id);
    if (node) get().updateNode(id, { props: { ...node.props, ...patch } }, true);
  },

  deleteSelectedNodes: () => {
    const s = get();
    const selected = new Set(s.selectedNodeIds);
    const removable = s.activeScreen?.content.nodes.filter((n) => selected.has(n.id) && !n.locked);
    if (removable?.length)
      s.replaceNodes(
        removable.map((n) => n.id),
        []
      );
  },

  deleteNode: (id) => {
    if (get().activeScreen?.content.nodes.some((n) => n.id === id)) get().replaceNodes([id], []);
  },

  copySelected: () => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length === 0) return;
    const sel = new Set(selectedNodeIds);
    const chosen = cloneNodes(activeScreen.content.nodes.filter((n) => sel.has(n.id)));
    set({ clipboard: chosen });
  },

  cutSelected: () => {
    const s = get();
    const nodes = s.activeScreen?.content.nodes.filter(
      (n) => !n.locked && s.selectedNodeIds.includes(n.id)
    );
    if (!nodes?.length) return;
    set({ clipboard: cloneNodes(nodes) });
    s.deleteSelectedNodes();
  },

  pasteClipboard: () => {
    const { activeScreen, clipboard } = get();
    if (!activeScreen || clipboard.length === 0) return;
    const pasted = copyWithOffset(clipboard, 20);
    get().replaceNodes([], pasted);
    set({ clipboard: pasted });
  },

  duplicateSelected: () => {
    const { activeScreen, selectedNodeIds } = get();
    const selected = new Set(selectedNodeIds);
    const source = activeScreen?.content.nodes.filter((n) => selected.has(n.id));
    if (!source?.length) return;
    get().replaceNodes([], copyWithOffset(source, 20));
  },

  duplicateNode: (id) => {
    const target = get().activeScreen?.content.nodes.find((n) => n.id === id);
    if (!target) return;
    const [copy] = copyWithOffset([target], 20);
    get().replaceNodes([], [{ ...copy, name: target.name + ' 副本', groupId: undefined }]);
  },

  moveLayer: (id, target) => {
    const { activeScreen, undoStack } = get();
    if (!activeScreen || id === target) return;
    const nodes = [...activeScreen.content.nodes];
    const from = nodes.findIndex((n) => n.id === id && !n.locked);
    const to = nodes.findIndex((n) => n.id === target);
    if (from < 0 || to < 0) return;
    nodes.splice(to, 0, ...nodes.splice(from, 1));
    set({
      activeScreen: { ...activeScreen, content: { ...activeScreen.content, nodes } },
      dirty: true,
      undoStack: push(undoStack, activeScreen),
      redoStack: [],
    });
  },

  reorderLayer: (id, dir) => {
    const nodes = get().activeScreen?.content.nodes;
    if (!nodes) return;
    const index = nodes.findIndex((n) => n.id === id);
    const target =
      nodes[dir === 'top' ? nodes.length - 1 : dir === 'bottom' ? 0 : index + (dir === 'up' ? 1 : -1)];
    if (target) get().moveLayer(id, target.id);
  },

  reorderSelected: (dir) => {
    const { activeScreen, selectedNodeIds, undoStack } = get();
    if (!activeScreen) return;
    const ids = new Set(selectedNodeIds);
    const selected = (n: CanvasNode) => ids.has(n.id) && !n.locked;
    const source = activeScreen.content.nodes;
    const nodes = [...source];
    if (dir === 'top' || dir === 'bottom') {
      nodes.sort((a, b) => (Number(selected(a)) - Number(selected(b))) * (dir === 'top' ? 1 : -1));
    } else {
      const step = dir === 'up' ? 1 : -1;
      for (let i = step === 1 ? nodes.length - 2 : 1; i >= 0 && i < nodes.length; i -= step) {
        if (selected(nodes[i]) && !selected(nodes[i + step]))
          [nodes[i], nodes[i + step]] = [nodes[i + step], nodes[i]];
      }
    }
    if (nodes.some((n, i) => n !== source[i]))
      set({
        activeScreen: { ...activeScreen, content: { ...activeScreen.content, nodes } },
        dirty: true,
        undoStack: push(undoStack, activeScreen),
        redoStack: [],
      });
  },

  groupSelected: () => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length < 2) return;
    if (activeScreen.content.nodes.some((n) => n.locked && selectedNodeIds.includes(n.id))) return;
    const gid = `grp-${Date.now().toString(36)}`;
    const patches: Record<string, Partial<CanvasNode>> = {};
    for (const id of selectedNodeIds) patches[id] = { groupId: gid };
    get().updateNodesBatch(patches, true);
  },

  ungroupSelected: () => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length === 0) return;
    const patches: Record<string, Partial<CanvasNode>> = {};
    for (const id of selectedNodeIds) patches[id] = { groupId: undefined };
    get().updateNodesBatch(patches, true);
  },

  alignSelected: (mode) => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length < 2) return;
    const selSet = new Set(selectedNodeIds);
    const targets = activeScreen.content.nodes.filter((n) => selSet.has(n.id) && !n.locked);
    if (targets.length < 2) return;

    const patches: Record<string, Partial<CanvasNode>> = {};

    const minX = Math.min(...targets.map((n) => n.x));
    const maxR = Math.max(...targets.map((n) => n.x + n.width));
    const midX = (minX + maxR) / 2;
    const minY = Math.min(...targets.map((n) => n.y));
    const maxB = Math.max(...targets.map((n) => n.y + n.height));
    const midY = (minY + maxB) / 2;

    if (mode === 'left') {
      for (const n of targets) patches[n.id] = { x: Math.round(minX) };
    } else if (mode === 'right') {
      for (const n of targets) patches[n.id] = { x: Math.round(maxR - n.width) };
    } else if (mode === 'centerH') {
      for (const n of targets) patches[n.id] = { x: Math.round(midX - n.width / 2) };
    } else if (mode === 'top') {
      for (const n of targets) patches[n.id] = { y: Math.round(minY) };
    } else if (mode === 'bottom') {
      for (const n of targets) patches[n.id] = { y: Math.round(maxB - n.height) };
    } else if (mode === 'centerV') {
      for (const n of targets) patches[n.id] = { y: Math.round(midY - n.height / 2) };
    } else if (mode === 'distributeH' && targets.length >= 3) {
      const sorted = [...targets].sort((a, b) => a.x - b.x);
      const totalW = sorted.reduce((acc, n) => acc + n.width, 0);
      const gap = (maxR - minX - totalW) / (sorted.length - 1);
      let cursor = minX;
      for (const n of sorted) {
        patches[n.id] = { x: Math.round(cursor) };
        cursor += n.width + gap;
      }
    } else if (mode === 'distributeV' && targets.length >= 3) {
      const sorted = [...targets].sort((a, b) => a.y - b.y);
      const totalH = sorted.reduce((acc, n) => acc + n.height, 0);
      const gap = (maxB - minY - totalH) / (sorted.length - 1);
      let cursor = minY;
      for (const n of sorted) {
        patches[n.id] = { y: Math.round(cursor) };
        cursor += n.height + gap;
      }
    }

    get().updateNodesBatch(patches, true);
  },

  matchSizeSelected: (dim) => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length < 2) return;
    const primary = activeScreen.content.nodes.find((n) => n.id === selectedNodeIds[0]);
    if (!primary) return;
    const patches: Record<string, Partial<CanvasNode>> = {};
    for (const id of selectedNodeIds) {
      patches[id] = dim === 'width' ? { width: primary.width } : { height: primary.height };
    }
    get().updateNodesBatch(patches, true);
  },

  toggleLockSelected: () => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length === 0) return;
    const first = activeScreen.content.nodes.find((n) => n.id === selectedNodeIds[0]);
    const nextLocked = !first?.locked;
    const patches: Record<string, Partial<CanvasNode>> = {};
    for (const id of selectedNodeIds) patches[id] = { locked: nextLocked };
    get().updateNodesBatch(patches, true);
  },

  toggleHideSelected: () => {
    const { activeScreen, selectedNodeIds } = get();
    if (!activeScreen || selectedNodeIds.length === 0) return;
    const first = activeScreen.content.nodes.find((n) => n.id === selectedNodeIds[0]);
    const nextHidden = !first?.hidden;
    const patches: Record<string, Partial<CanvasNode>> = {};
    for (const id of selectedNodeIds) patches[id] = { hidden: nextHidden };
    get().updateNodesBatch(patches, true);
  },

  commitHistorySnapshot: (beforeNodes) => {
    const { activeScreen, undoStack } = get();
    if (activeScreen && activeScreen.content.nodes !== beforeNodes)
      set({
        undoStack: push(undoStack, { ...activeScreen, content: { ...activeScreen.content, nodes: beforeNodes } }),
        redoStack: [],
      });
  },

  saveSelectionAsTemplate: (name) => {
    const { activeScreen, selectedNodeIds, templates } = get();
    if (!activeScreen || selectedNodeIds.length === 0) return;
    const sel = new Set(selectedNodeIds);
    const chosen = cloneNodes(activeScreen.content.nodes.filter((n) => sel.has(n.id)));
    if (chosen.length === 0) return;
    const minX = Math.min(...chosen.map((n) => n.x));
    const minY = Math.min(...chosen.map((n) => n.y));
    const normalized = chosen.map((n) => ({
      ...n,
      x: n.x - minX,
      y: n.y - minY,
    }));
    const tpl: SymbolTemplate = {
      id: `tpl-${Date.now().toString(36)}`,
      name,
      nodes: normalized,
    };
    const next = [...templates, tpl];
    persistTemplates(next);
    set({ templates: next });
  },

  instantiateTemplate: (templateId, oldPrefix, newPrefix) => {
    const { activeScreen, templates } = get();
    const tpl = templates.find((t) => t.id === templateId);
    if (!activeScreen || !tpl) return;
    const created = copyWithOffset(tpl.nodes, 60).map((n) =>
      mapNode(
        n,
        (id) =>
          oldPrefix && newPrefix && id.startsWith(oldPrefix) ? newPrefix + id.slice(oldPrefix.length) : id,
        (value) => value
      )
    );
    get().replaceNodes([], created);
  },

  deleteTemplate: (templateId) => {
    const next = get().templates.filter((t) => t.id !== templateId);
    persistTemplates(next);
    set({ templates: next });
  },

  undo: () => travel('undoStack', 'redoStack'),
  redo: () => travel('redoStack', 'undoStack'),
}));

function travel(from: 'undoStack' | 'redoStack', to: 'undoStack' | 'redoStack') {
  const s = useEditorStore.getState();
  const screen = s[from].at(-1);
  if (!s.activeScreen || screen?.id !== s.activeScreen.id) return;
  const ids = new Set(screen.content.nodes.map((n) => n.id));
  const saved = s.screens.find((sc) => sc.id === screen.id);
  const clean =
    saved &&
    saved.content.theme === screen.content.theme &&
    saved.content.nodes === screen.content.nodes &&
    saved.width === screen.width &&
    saved.height === screen.height &&
    saved.name === screen.name &&
    saved.folder === screen.folder &&
    saved.background === screen.background;
  if (clean) removeDraft(s.draftScope, screen.id);
  useEditorStore.setState({
    activeScreen: screen,
    selectedNodeIds: s.selectedNodeIds.filter((id) => ids.has(id)),
    [from]: s[from].slice(0, -1),
    [to]: push(s[to], s.activeScreen),
    dirty: !clean,
  });
}

useEditorStore.subscribe((s, prev) => {
  if (s.activeScreen === prev.activeScreen && s.parked === prev.parked) return;
  clearTimeout(timer);
  if (s.hasUnsaved()) timer = setTimeout(flushDrafts, 700);
});

async function saveTab(id: string) {
  const { getState: get, setState: set } = useEditorStore;
  const state = get();
  const tab = state.activeScreen?.id === id ? state : state.parked.get(id);
  const screen = tab?.activeScreen;
  if (!screen || state.saving || !tab.dirty) return;
  set({ saving: true, savingId: screen.id });
  try {
    const response = await scadaApi.updateScreen(screen);
    // The server stores screen content unchanged. Retain its identity across an in-flight drag.
    const saved = { ...response, content: screen.content };
    const s = get();
    const active = s.activeScreen?.id === screen.id;
    const tab = active ? capture(s) : s.parked.get(screen.id);
    if (!tab?.activeScreen) return;
    const modified = tab.activeScreen !== screen;
    const next = {
      ...tab,
      dirty: modified,
      // Only a successful write advances the base version of the undo and redo history.
      undoStack: tab.undoStack.map((item) => ({ ...item, updatedAt: saved.updatedAt })),
      redoStack: tab.redoStack.map((item) => ({ ...item, updatedAt: saved.updatedAt })),
      activeScreen: modified ? { ...tab.activeScreen, updatedAt: saved.updatedAt } : saved,
    };
    const parked = new Map(s.parked);
    if (!active) parked.set(screen.id, next);
    set({
      screens: s.screens.map((sc) => (sc.id === saved.id ? saved : sc)),
      parked,
      ...(active ? next : {}),
    });
    if (!modified) removeDraft(s.draftScope, screen.id);
    flushDrafts();
  } finally {
    set({ saving: false, savingId: null });
  }
}
