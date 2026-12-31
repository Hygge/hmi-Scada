import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { dialogs, uniqueName } from '../common/dialogs';
import React, { useMemo, useState } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Clock,
  FlaskConical,
  Folder,
  FolderPlus,
  Hash,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  Database,
} from 'lucide-react';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { AuditLog } from '../security/AuditLog';
import { restrictedScreens, connection } from '../../transport/api';
import { RecipePanel } from './RecipePanel';
import type {
  DataTableColumn,
  DataTableConfig,
  Project,
  RecipeConfig,
} from '../../types/scada';

const DEFAULT_RECIPES: RecipeConfig[] = [
  {
    id: 'rcp_peak',
    name: '高峰增压供水配方',
    description: '白天用水高峰双泵并联增压运行参数组',
    params: [
      { id: 'rp1', group: '泵组', label: '1#泵启停指令', tagId: 'PUMP01.RUN', value: 'true', unit: '' },
      { id: 'rp2', group: '泵组', label: '2#泵启停指令', tagId: 'PUMP02.RUN', value: 'true', unit: '' },
      { id: 'rp3', group: '阀门', label: '进水电动阀', tagId: 'VALVE01.OPEN', value: 'true', unit: '' },
      { id: 'rp4', group: '压力', label: '全厂压力设定', tagId: 'SHARED.PLANT_SETPOINT', value: '0.85', unit: 'MPa' },
    ],
  },
  {
    id: 'rcp_eco',
    name: '夜间节能运行配方',
    description: '夜间低负荷单泵变频保压参数组',
    params: [
      { id: 'rp5', group: '泵组', label: '1#泵启停指令', tagId: 'PUMP01.RUN', value: 'true', unit: '' },
      { id: 'rp6', group: '泵组', label: '2#泵启停指令', tagId: 'PUMP02.RUN', value: 'false', unit: '' },
      { id: 'rp7', group: '压力', label: '全厂压力设定', tagId: 'SHARED.PLANT_SETPOINT', value: '0.52', unit: 'MPa' },
    ],
  },
];

const DEFAULT_DATA_TABLES: DataTableConfig[] = [
  {
    id: 'dt_production',
    name: '泵站供水统计表',
    folder: '业务归档表',
    kind: 'custom',
    triggerMode: 'cycle',
    intervalSecs: 60,
    retentionCount: 500,
    columns: [
      { key: 'pressure', label: '母管压力', tagId: 'PIPE.PRESSURE', unit: 'MPa' },
      { key: 'flow', label: '瞬时流量', tagId: 'PIPE.FLOW', unit: 'm³/h' },
      { key: 'level', label: '清水池液位', tagId: 'TANK01.LEVEL', unit: '%' },
      { key: 'current', label: '1#泵电流', tagId: 'PUMP01.CURRENT', unit: 'A' },
    ],
    records: [
      {
        _ts: '2026-12-13 12:00:00',
        pressure: 0.68,
        flow: 121.4,
        level: 63.2,
        current: 35.6,
      },
      {
        _ts: '2026-12-13 11:55:00',
        pressure: 0.66,
        flow: 118.9,
        level: 62.8,
        current: 34.9,
      },
    ],
  },
  {
    id: 'dt_alarm_rt',
    name: '报警管理-实时表',
    folder: '报警管理',
    kind: 'alarm_realtime',
    triggerMode: 'change',
    intervalSecs: 0,
    retentionCount: 500,
    columns: [],
    records: [],
  },
  {
    id: 'dt_alarm_hist',
    name: '报警管理-历史表',
    folder: '报警管理',
    kind: 'alarm_history',
    triggerMode: 'change',
    intervalSecs: 0,
    retentionCount: 500,
    columns: [],
    records: [],
  },
  {
    id: 'dt_audit',
    name: '操作审计日志表',
    folder: '系统记录',
    kind: 'audit',
    triggerMode: 'change',
    intervalSecs: 0,
    retentionCount: 500,
    columns: [],
    records: [],
  },
];

/**
 * 「数据」工程工作台（对照参考图 5）
 * 左侧「数据表」目录树 + 顶部「显示最新数据 500 条」与「实时缓存 / 储存设置 / 触发配置 / 字段设置」+ 已归档记录预览表
 */
export const DataWorkbench: React.FC<{ project: Project }> = ({ project }) => {
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);
  const tagList = useTagStore((s) => s.definitionList);
  const points = useTagStore((s) => s.points);
  const activeAlarms = useAlarmStore((s) => s.activeAlarms);
  const recentAlarms = useAlarmStore((s) => s.recentAlarms);

  const tables: DataTableConfig[] = useMemo(() => {
    if (Array.isArray(project.settings.dataTables) && project.settings.dataTables.length > 0) {
      return project.settings.dataTables;
    }
    const ids = new Set(tagList.map(t => t.id));
    return DEFAULT_DATA_TABLES.filter(t => t.kind !== 'custom' || t.columns.every(c => c.tagId && ids.has(c.tagId)));
  }, [project.settings.dataTables, tagList]);

  const recipes: RecipeConfig[] = useMemo(() => {
    if (Array.isArray(project.settings.recipes)) {
      return project.settings.recipes;
    }
    const writable = new Set(tagList.filter(t => t.writable).map(t => t.id));
    return DEFAULT_RECIPES.filter(r => r.params.every(p => writable.has(p.tagId)));
  }, [project.settings.recipes, tagList]);

  const admin = connection.user?.role === 'admin' && !restrictedScreens();
  const [section, setSection] = useState<'tables' | 'recipes'>(admin ? 'tables' : 'recipes');
  const [activeTableId, setActiveTableId] = useState(tables[0]?.id ?? 'dt_production');
  const [activeRecipeId, setActiveRecipeId] = useState(recipes[0]?.id ?? 'rcp_peak');
  const [tableQuery, setTableQuery] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [rowLimit, setRowLimit] = useState(500);
  const [refresh, setRefresh] = useState(0);
  const [showFieldsModal, setShowFieldsModal] = useState(false);
  const [draftColumns, setDraftColumns] = useState<DataTableColumn[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  const activeTable = tables.find((t) => t.id === activeTableId) ?? tables[0];
  const activeRecipe = recipes.find((r) => r.id === activeRecipeId) ?? recipes[0];



  const persistTables = async (next: DataTableConfig[]) => {
    await updateActiveProject({
      settings: { ...project.settings, dataTables: next },
    });
  };

  const persistRecipes = async (next: RecipeConfig[]) => {
    await updateActiveProject({
      settings: { ...project.settings, recipes: next },
    });
  };

  const handleCreateRecipe = async () => {
    const name = await dialogs.input('新建配方', `工艺配方-${recipes.length + 1}`, { validate: uniqueName(recipes.map(g => g.name)) });
    if (!name?.trim()) return;
    const created: RecipeConfig = {
      id: `rcp_${Date.now().toString(36)}`,
      name: name.trim(),
      description: '自定义工艺参数配方',
      params: [],
    };
    try { await persistRecipes([...recipes, created]); }
    catch (e) { void dialogs.notice(String(e), '创建配方失败'); return; }
    setActiveRecipeId(created.id);
    setSection('recipes');
    notify(`已新建配方「${created.name}」`);
  };

  const notify = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2200);
  };

  const savedFolders = useMemo(() => Array.isArray(project.settings.dataTableFolders)
    ? project.settings.dataTableFolders.filter(f => typeof f === 'string' && f.trim()) : [], [project.settings.dataTableFolders]);
  const folders = useMemo(() => [...new Set([
    ...savedFolders, '业务归档表',
    ...tables.map(t => t.folder || '默认数据表'),
  ])], [tables, savedFolders]);

  const handleCreateFolder = async () => {
    const name = await dialogs.input('新建数据表目录', '', {
      label: '目录名称', placeholder: '例如 生产一线', validate: uniqueName(folders),
    });
    if (!name) return;
    try {
      await updateActiveProject({ settings: { ...project.settings, dataTableFolders: [name, ...savedFolders] } });
      setTableQuery('');
      notify('已创建目录「' + name + '」');
    } catch (e) { void dialogs.notice(String(e), '创建目录失败'); }
  };

  const folderTree = useMemo(() => {
    const q = tableQuery.trim().toLowerCase();
    const map = new Map<string, DataTableConfig[]>();
    for (const folder of folders) {
      if (!q || folder.toLowerCase().includes(q)) map.set(folder, []);
    }
    for (const t of tables) {
      if (q && !t.name.toLowerCase().includes(q) && !t.folder.toLowerCase().includes(q)) {
        continue;
      }
      const f = t.folder || '默认数据表';
      const arr = map.get(f) ?? [];
      arr.push(t);
      map.set(f, arr);
    }
    return Array.from(map.entries());
  }, [tableQuery, tables, folders]);

  const handleCreateTable = async (folder?: string) => {
    const form = await dialogs.form('新建变量归档表', [
      { key: 'name', label: '归档表名称', initial: '归档表-' + (tables.length + 1),
        validate: (v, values) => uniqueName(tables.filter(t => t.folder === values.folder).map(t => t.name))(v) },
      { key: 'folder', label: '所属目录', initial: folder ?? folders[0],
        options: folders.map(value => ({ value, label: value })) },
      { key: 'tag', label: '首个采集变量', optional: true, initial: '',
        options: [{ value: '', label: '稍后在字段设置中添加' }, ...tagList.map(t => ({ value: t.id, label: t.name + ' · ' + t.id }))] },
      { key: 'count', label: '保留记录数', initial: '500', integer: { min: 1 },
        hint: '达到上限后，再次采存会移除最早的记录。' },
    ], '创建归档表');
    if (!form) return;
    const tag = tagList.find(t => t.id === form.tag);
    const created: DataTableConfig = {
      id: 'dt_' + Date.now().toString(36), name: form.name, folder: form.folder, kind: 'custom',
      triggerMode: 'manual', intervalSecs: 60, retentionCount: Number(form.count),
      columns: tag ? [{ key: 'val1', label: tag.name, tagId: tag.id, unit: tag.unit }] : [], records: [],
    };
    try {
      await persistTables([...tables, created]);
      setActiveTableId(created.id);
      setTableQuery('');
      setCollapsedFolders(prev => ({ ...prev, [form.folder]: false }));
      notify('已创建「' + created.name + '」');
    } catch (e) { void dialogs.notice(String(e), '创建归档表失败'); }
  };

  const editStorage = async () => {
    if (!activeTable) return;
    const form = await dialogs.form('存储设置', [
      { key: 'interval', label: '归档周期（秒）', initial: String(activeTable.intervalSecs || 60), integer: { min: 1 },
        hint: '此处仅保存周期参数，当前数据表由「立即采存」写入。' },
      { key: 'count', label: '保留记录数', initial: String(activeTable.retentionCount || 500), integer: { min: 1 },
        hint: '下次采存时按该上限保留最新记录。' },
    ], '保存设置', activeTable.name);
    if (!form) return;
    try {
      await persistTables(tables.map(t => t.id === activeTable.id
        ? { ...t, intervalSecs: Number(form.interval), retentionCount: Number(form.count) } : t));
      notify('已更新存储设置');
    } catch (e) { void dialogs.notice(String(e), '存储设置保存失败'); }
  };

  // 手动采集一条当前实时变量快照归档到该数据表
  const handleSnapshotNow = async () => {
    if (!activeTable || activeTable.kind !== 'custom') return;
    const row: Record<string, unknown> = {
      _ts: new Date().toLocaleString(),
    };
    for (const col of activeTable.columns) {
      const pt = col.tagId ? points[col.tagId] : undefined;
      row[col.key] = pt?.value ?? '--';
    }
    const next = tables.map((t) =>
      t.id === activeTable.id
        ? { ...t, records: [row, ...t.records].slice(0, t.retentionCount || 500) }
        : t
    );
    await persistTables(next);
    notify('已触发采集 1 条最新归档记录');
  };

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden bg-[#141417] text-[#e4e4e7]">
      {/* 左侧「数据表 | 配方管理」双功能目录树 */}
      <aside className="flex w-[236px] shrink-0 flex-col border-r border-[#2a2a30] bg-[#1b1b1f] select-none">
        <div className="grid grid-cols-2 border-b border-[#2c2c34] bg-[#222227] text-xs font-medium">
          <button
            type="button"
            disabled={!admin} onClick={() => setSection('tables')}
            className={`flex items-center justify-center gap-1.5 py-2 ${
              section === 'tables'
                ? 'border-b-2 border-blue-500 text-zinc-100'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Table2 className="h-3.5 w-3.5" /> 数据表
          </button>
          <button
            type="button"
            onClick={() => setSection('recipes')}
            className={`flex items-center justify-center gap-1.5 py-2 ${
              section === 'recipes'
                ? 'border-b-2 border-blue-500 text-zinc-100'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <FlaskConical className="h-3.5 w-3.5" /> 配方管理
          </button>
        </div>

        {section === 'recipes' ? (
          <>
            <div className="flex items-center justify-between border-b border-[#27272d] px-2.5 py-1.5 text-[11px] text-zinc-400">
              <span>工艺配方 ({recipes.length})</span>
              <button
                type="button"
                disabled={!admin} onClick={() => void handleCreateRecipe()}
                className="flex items-center gap-1 rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white hover:bg-blue-500"
              >
                <Plus className="h-3 w-3" /> 新建配方
              </button>
            </div>
            <div className="flex-1 space-y-1 overflow-y-auto p-1.5 text-xs">
              {recipes.map((r) => {
                const active = activeRecipe?.id === r.id;
                return (
                  <div
                    key={r.id}
                    onClick={() => setActiveRecipeId(r.id)}
                    className={`group flex cursor-pointer items-center justify-between rounded px-2.5 py-2 text-[11px] ${
                      active
                        ? 'bg-[#3b2f1e] font-medium text-amber-300'
                        : 'text-zinc-300 hover:bg-[#26262d]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate">{r.name}</div>
                      <div className="text-[10px] text-zinc-500">
                        {r.template ? '模板 · ' : ''}{r.params.length} 项参数
                      </div>
                    </div>
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (admin && await dialogs.remove(`删除配方「${r.name}」？`)) {
                            const next = recipes.filter((item) => item.id !== r.id);
                            try { await persistRecipes(next); }
                            catch (err) { void dialogs.notice(String(err), '删除配方失败'); return; }
                            if (activeRecipeId === r.id) setActiveRecipeId(next[0]?.id ?? '');
                          }
                        }}
                        disabled={!admin} className="hidden text-zinc-500 group-hover:block hover:text-red-400 disabled:opacity-30"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-1 border-b border-[#27272d] px-2 py-1.5">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                <input
                  value={tableQuery}
                  onChange={(e) => setTableQuery(e.target.value)}
                  placeholder="搜索数据表"
                  className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleCreateTable()}
                title="新建变量归档表"
                className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleCreateFolder()}
                title="新建目录"
                className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:text-white"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-1.5 text-xs">
              {folderTree.map(([folder, items]) => {
                const collapsed = Boolean(collapsedFolders[folder]);
                return (
                  <div key={folder} className="mb-1">
                    <div
                      onClick={() =>
                        setCollapsedFolders((p) => ({ ...p, [folder]: !collapsed }))
                      }
                      className="flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-[#26262d]"
                    >
                      {collapsed ? (
                        <ChevronRight className="h-3 w-3" />
                      ) : (
                        <ChevronDown className="h-3 w-3" />
                      )}
                      <Folder className="h-3 w-3 text-zinc-500" />
                      <span className="min-w-0 flex-1 truncate">{folder}</span>
                      <span className="text-zinc-500">{items.length}</span>
                      <button type="button" title={'在「' + folder + '」新建归档表'} className="rounded p-1 hover:bg-blue-500/20 hover:text-blue-300"
                        onClick={e => { e.stopPropagation(); void handleCreateTable(folder); }}>
                        <Plus size={13} />
                      </button>
                    </div>
                    {!collapsed
                      ? items.map((t) => {
                          const active = activeTable?.id === t.id;
                          return (
                            <div
                              key={t.id}
                              onClick={() => setActiveTableId(t.id)}
                              className={`mt-0.5 flex cursor-pointer items-center justify-between rounded py-1.5 pr-2 pl-6 text-[11px] ${
                                active
                                  ? 'bg-[#3b2f1e] font-medium text-amber-300'
                                  : 'text-zinc-300 hover:bg-[#26262d]'
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate">
                                <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                                <span className="truncate">{t.name}</span>
                              </span>
                            </div>
                          );
                        })
                      : null}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </aside>

      {/* 右侧主区：配方管理工作区 OR 数据表工作区 */}
      {section === 'recipes' && !activeRecipe ? (
        <div className="grid flex-1 place-items-center text-sm text-zinc-400">
          <div className="space-y-3 text-center">
            <p>暂无配方，请先新建配方再添加可写变量。</p>
            <button className={dialogPrimary} disabled={!admin} onClick={() => void handleCreateRecipe()}>新建配方</button>
          </div>
        </div>
      ) : section === 'recipes' && activeRecipe ? (
        <RecipePanel key={project.id + activeRecipe.id + (project.settings.recipeVersions?.filter(v => v.recipe.id === activeRecipe.id).slice(-1)[0]?.id ?? '')} recipe={activeRecipe} recipes={recipes}
          versions={project.settings.recipeVersions ?? []} tags={tagList}
          persist={persistRecipes} select={setActiveRecipeId} />
      ) : (
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2b2b31] bg-[#1d1d22] px-3 py-2 text-xs">
          <div className="flex items-center gap-2.5 text-[11px]">
            <Database size={15} className="text-blue-400" />
            <span className="max-w-64 truncate text-sm font-medium text-zinc-100" title={activeTable?.name}>{activeTable?.name}</span>
            <span className="h-3.5 w-px bg-[#32323a]" />
            {activeTable?.kind === 'audit'
              ? <button type="button" onClick={() => setRefresh(v => v+1)} className="flex items-center gap-1 text-blue-400 hover:text-blue-300">
                  <RefreshCw className="h-3 w-3" /> 刷新记录
                </button>
              : <span className="text-zinc-400">显示最新</span>}
            {activeTable?.kind !== 'audit' && <><input
              type="number"
              aria-label="显示最新记录数" min={1} value={rowLimit}
              onChange={(e) => setRowLimit(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
              className="h-6 w-16 rounded border border-[#34343c] bg-[#141417] px-1.5 font-mono text-zinc-200"
            />
            <span className="text-zinc-400">条</span></>}
            {toast ? <span className="text-emerald-400">{toast}</span> : null}
          </div>

          <div className="flex items-center gap-1.5">
            {activeTable?.kind === 'custom' ? (
              <>
                <button
                  type="button"
                  disabled={!activeTable.columns.some(c => c.tagId)} onClick={() => void handleSnapshotNow().catch(e => dialogs.notice(String(e), '采存失败'))}
                  className="flex h-7 items-center gap-1 rounded bg-blue-600 px-2.5 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-40"
                >
                  <Camera className="h-3.5 w-3.5" /> 立即采存
                </button>
                <button
                  type="button"
                  onClick={() => void editStorage()}
                  className="h-7 rounded border border-zinc-700 bg-zinc-800 px-2.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700"
                >
                  存储设置
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDraftColumns([...activeTable.columns]);
                    setShowFieldsModal(true);
                  }}
                  className="h-7 rounded border border-zinc-700 bg-zinc-800 px-2.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700"
                >
                  字段设置
                </button>
              </>
            ) : null}
          </div>
        </div>

        {/* 数据表记录预览表格 */}
        <div className="flex-1 overflow-auto">
          {activeTable?.kind === 'custom' ? (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 bg-[#232328] text-[11px] font-medium text-zinc-300">
                <tr className="border-b border-[#303038]">
                  <th className="w-48 px-3 py-2.5">
                    <span className="inline-flex items-center gap-1.5">
                      <Clock className="h-3.5 w-3.5 text-amber-400" /> 记录时间
                    </span>
                  </th>
                  {activeTable.columns.map((c) => (
                    <th key={c.key} className="px-3 py-2.5">
                      <span className="inline-flex items-center gap-1.5">
                        <Hash className="h-3.5 w-3.5 text-blue-400" /> {c.label}
                        {c.unit ? (
                          <span className="text-[10px] text-zinc-500">({c.unit})</span>
                        ) : null}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {!activeTable.records.length && <tr><td colSpan={activeTable.columns.length + 1} className="py-20 text-center text-sm text-zinc-400">
                  <Database className="mx-auto mb-3 text-zinc-500" />
                  {activeTable.columns.some(c => c.tagId) ? '暂无记录，点击「立即采存」保存当前变量值。' : '先在「字段设置」中绑定采集变量。'}
                </td></tr>}
                {activeTable.records.slice(0, rowLimit).map((rec, i) => (
                  <tr
                    key={i}
                    className="border-b border-[#25252b] font-mono text-xs hover:bg-[#1e1e24]"
                  >
                    <td className="px-3 py-2 text-zinc-400">{String(rec._ts ?? '')}</td>
                    {activeTable.columns.map((c) => (
                      <td key={c.key} className="px-3 py-2 text-zinc-200">
                        {String(rec[c.key] ?? '--')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : activeTable?.kind === 'audit' ? (
            <AuditLog projects={[project]} fixed refresh={refresh} />
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 bg-[#232328] text-[11px] text-zinc-400">
                <tr className="border-b border-[#303038]">
                  <th className="px-3 py-2.5">报警时间</th>
                  <th className="px-3 py-2.5">测点</th>
                  <th className="px-3 py-2.5">规则名称</th>
                  <th className="px-3 py-2.5">报警信息</th>
                  <th className="px-3 py-2.5">触发值</th>
                  <th className="px-3 py-2.5">状态</th>
                </tr>
              </thead>
              <tbody>
                {(activeTable?.kind === 'alarm_realtime'
                  ? activeAlarms
                  : recentAlarms
                ).slice(0, rowLimit).map((a) => (
                  <tr key={a.id} className="border-b border-[#25252b] hover:bg-[#1e1e24]">
                    <td className="px-3 py-2 font-mono text-zinc-400">
                      {new Date(a.triggeredAt).toLocaleString()}
                    </td>
                    <td className="px-3 py-2 font-mono text-blue-400">{a.tagId}</td>
                    <td className="px-3 py-2 text-zinc-200">{a.ruleName}</td>
                    <td className="px-3 py-2 text-zinc-300">{a.message}</td>
                    <td className="px-3 py-2 font-mono text-amber-300">
                      {a.triggerValue}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-zinc-400">
                      {a.state}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      )}

      {/* 字段设置弹窗 */}
      {showFieldsModal && activeTable ? (
        <DialogSurface wide title={'字段设置 · ' + activeTable.name} cancel={() => setShowFieldsModal(false)}>
            <div className="mt-4 space-y-2 px-5 text-xs">
              <div className="grid grid-cols-12 gap-1.5 text-zinc-400">
                <span className="col-span-4">字段标题</span><span className="col-span-5">采集变量</span><span className="col-span-2">单位</span>
              </div>
              {draftColumns.map((col, idx) => (
                <div key={idx} className="grid grid-cols-12 items-center gap-1.5">
                  <input
                    value={col.label}
                    onChange={(e) => {
                      const next = [...draftColumns];
                      next[idx] = { ...col, label: e.target.value };
                      setDraftColumns(next);
                    }}
                    placeholder="字段标题"
                    className="col-span-4 rounded border border-[#34343c] bg-[#141417] px-2 py-1 text-zinc-100"
                  />
                  <select
                    value={col.tagId ?? ''}
                    onChange={(e) => {
                      const next = [...draftColumns];
                      next[idx] = { ...col, tagId: e.target.value };
                      setDraftColumns(next);
                    }}
                    className="col-span-5 rounded border border-[#34343c] bg-[#141417] px-2 py-1 font-mono text-blue-300"
                  >
                    <option value="">-- 绑定变量 --</option>
                    {tagList.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id} ({t.name})
                      </option>
                    ))}
                  </select>
                  <input
                    value={col.unit ?? ''}
                    onChange={(e) => {
                      const next = [...draftColumns];
                      next[idx] = { ...col, unit: e.target.value };
                      setDraftColumns(next);
                    }}
                    placeholder="单位"
                    className="col-span-2 rounded border border-[#34343c] bg-[#141417] px-2 py-1 text-zinc-300"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setDraftColumns(draftColumns.filter((_, i) => i !== idx))
                    }
                    className="col-span-1 flex justify-center text-zinc-500 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() =>
                  setDraftColumns([
                    ...draftColumns,
                    {
                      key: `col_${Date.now().toString(36)}`,
                      label: `字段${draftColumns.length + 1}`,
                      tagId: tagList[0]?.id,
                    },
                  ])
                }
                className="flex items-center gap-1 rounded bg-[#2a2a32] px-2.5 py-1 text-blue-300 hover:bg-[#34343f]"
              >
                <Plus className="h-3 w-3" /> 添加归档字段
              </button>
            </div>
            <div className="mt-5 flex justify-end gap-2 border-t border-zinc-700/70 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setShowFieldsModal(false)}
                className={dialogCancel}
              >
                取消
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (draftColumns.some(col => !col.label.trim() || !col.tagId)) {
                    void dialogs.notice('请补全每行的字段标题和采集变量。', '字段设置');
                    return;
                  }
                  try {
                    await persistTables(tables.map(t => t.id === activeTable.id ? { ...t, columns: draftColumns } : t));
                  } catch (e) { void dialogs.notice(String(e), '字段保存失败'); return; }
                  setShowFieldsModal(false);
                  notify('数据表字段配置已保存');
                }}
                className={dialogPrimary}
              >
                保存字段
              </button>
            </div>
        </DialogSurface>
      ) : null}
    </div>
  );
};
