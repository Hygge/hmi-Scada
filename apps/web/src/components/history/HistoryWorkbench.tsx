import { dialogs, uniqueName } from '../common/dialogs';
import { connection } from '../../transport/api';
import { BackfillDialog } from './BackfillDialog';
import { ArchiveCapacity } from './ArchiveCapacity';
import { HistoryDetails } from './HistoryDetails';
import { HistorySettings, groupPolicy } from './HistorySettings';
import { ArchivePanel } from './ArchivePanel';
import React, { useMemo, useState } from 'react';
import {
  Database,
  FileText,
  LineChart,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import type { HistoryGroup, Project, TagDataType } from '../../types/scada';
import { HistoryModule } from './HistoryModule';

const TYPE_CHIPS: { type: TagDataType; label: string }[] = [
  { type: 'bool', label: '二进制' },
  { type: 'int', label: '整型' },
  { type: 'float', label: '浮点型' },
  { type: 'string', label: '字符串' },
  { type: 'datetime', label: '时间' },
];

const TYPE_LABELS: Record<TagDataType, string> = {
  int16: 'Int16',
  uint16: 'Uint16',
  int32: 'Int32',
  uint32: 'Uint32',
  int64: 'Int64',
  uint64: 'Uint64',
  float32: 'Float32',
  float64: 'Float64',
  bool: '二进制变量',
  int: '整型',
  float: '浮点型',
  string: '字符串',
  datetime: '时间',
  struct: '结构体',
};

/**
 * 「历史库」工程工作台（对照参考图 3）
 * 左侧「历史组」树 + 顶部筛选与「存储设置 / 归档配置 / 移动到 / 批量添加」+ 历史变量表 + 实时切换「趋势曲线」
 */
export const HistoryWorkbench: React.FC<{ project: Project }> = ({ project }) => {
  const tagList = useTagStore((s) => s.definitionList);
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);

  const groups: HistoryGroup[] = useMemo(() => {
    const configured = project.settings.historyGroups;
    if (configured?.length) {
      // Older projects could list one tag in multiple groups. Match backend priority.
      const seen = new Set<string>();
      return configured.map((group) => ({
        ...group,
        tagIds: group.tagIds.filter((id) => {
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        }),
      }));
    }
    return [{
      id: 'hg_default', name: '默认组', folder: '',
      tagIds: tagList.filter((t) => t.archive).map((t) => t.id),
      archiveIntervalMs: 1000, archiveDeadband: 0, triggerMode: 'cov',
      retentionDays: project.settings.retentionDays ?? 0, compressionEnabled: false,
    }];
  }, [project.settings.historyGroups, project.settings.retentionDays, tagList]);

  const [activeGroupId, setActiveGroupId] = useState<string>(groups[0]?.id ?? 'hg_default');
  const [viewMode, setViewMode] = useState<'config' | 'trends'>('config');
  const [groupQuery, setGroupQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<TagDataType | null>(null);
  const [keyword, setKeyword] = useState('');
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [showBatchAdd, setShowBatchAdd] = useState(false);
  const [batchPick, setBatchPick] = useState<Set<string>>(new Set());
  const [modal,setModal] = useState<'batch'|'single'|'capacity'|'details'|'backfill'>();
  const close = () => setModal(undefined);
  const admin = connection.user?.role === 'admin';

  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? groups[0];

  const persistGroups = async (next: HistoryGroup[]) => {
    await updateActiveProject({
      settings: { ...project.settings, historyGroups: next },
    });
  };

  const handleCreateGroup = async () => {
    const name = await dialogs.input('新建历史组', `新建历史组-${Date.now().toString().slice(-4)}`, { validate: uniqueName(groups.map(g => g.name)) });
    if (!name?.trim()) return;
    const created: HistoryGroup = {
      id: `hg_${Date.now().toString(36)}`,
      name: name.trim(),
      folder: '',
      tagIds: [],
      archiveIntervalMs: 1000,
      retentionDays: project.settings.retentionDays ?? 0,
      compressionEnabled: false,
      triggerMode: 'cycle',
    };
    try { await persistGroups([...groups, created]); }
    catch (e) { void dialogs.notice(String(e), '创建历史组失败'); return; }
    setGroupQuery('');
    setCheckedIds(new Set());
    setActiveGroupId(created.id);
  };

  const groupTags = useMemo(() => {
    if (!activeGroup) return [];
    const set = new Set(activeGroup.tagIds);
    const kw = keyword.trim().toLowerCase();
    return tagList.filter((t) => {
      if (!set.has(t.id)) return false;
      if (typeFilter && t.dataType !== typeFilter) return false;
      if (kw && !t.id.toLowerCase().includes(kw) && !t.name.toLowerCase().includes(kw)) {
        return false;
      }
      return true;
    });
  }, [activeGroup, keyword, tagList, typeFilter]);

  const handleRemoveChecked = async () => {
    if (!activeGroup || checkedIds.size === 0) return;
    const next = groups.map((g) =>
      g.id === activeGroup.id
        ? { ...g, tagIds: g.tagIds.filter((id) => !checkedIds.has(id)) }
        : g
    );
    await persistGroups(next);
    setCheckedIds(new Set());
  };

  const handleMoveChecked = async () => {
    if (!activeGroup || checkedIds.size === 0 || groups.length < 2) return;
    const destinations = groups.filter(g => g.id !== activeGroup.id);
    const targetId = await dialogs.input('移动到历史组', destinations[0].id, {
      label: '目标历史组', action: '移动', hint: '将移动 ' + checkedIds.size + ' 个测点。',
      options: destinations.map(g => ({ value: g.id, label: g.name })),
    });
    const target = destinations.find(g => g.id === targetId);
    if (!target) return;
    const moving = Array.from(checkedIds);
    const next = groups.map((g) => {
      if (g.id === activeGroup.id) {
        return { ...g, tagIds: g.tagIds.filter((id) => !checkedIds.has(id)) };
      }
      if (g.id === target.id) {
        return { ...g, tagIds: Array.from(new Set([...g.tagIds, ...moving])) };
      }
      return g;
    });
    await persistGroups(next);
    setCheckedIds(new Set());
  };

  if (viewMode === 'trends') {
    return (
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#2b2b31] bg-[#1e1e23] px-4 py-1.5 text-xs">
          <span className="text-zinc-400">当前视图：历史趋势曲线分析</span>
          <button
            type="button"
            onClick={() => setViewMode('config')}
            className="rounded bg-blue-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-blue-500"
          >
            ← 返回历史组归档配置
          </button>
        </div>
        <ArchivePanel key={project.id} projectId={project.id} />
        <HistoryModule key={project.id} initialIds={checkedIds.size ? [...checkedIds] : groupTags.map((tag) => tag.id)} />
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden bg-[#141417] text-[#e4e4e7]">
      {/* 左侧「历史组」列表 */}
      <aside className="flex w-[224px] shrink-0 flex-col border-r border-[#2a2a30] bg-[#1b1b1f] select-none">
        <div className="flex items-center justify-between bg-[#222227] px-3 py-2 text-xs font-medium text-zinc-200">
          <span className="flex items-center gap-1.5">
            <Database className="h-3.5 w-3.5 text-zinc-400" /> 历史组
          </span>
        </div>
        <div className="flex items-center gap-1 border-b border-[#27272d] px-2 py-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
            <input
              value={groupQuery}
              onChange={(e) => setGroupQuery(e.target.value)}
              placeholder="搜索历史组"
              className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void handleCreateGroup()}
            title="新建历史组"
            className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:text-white"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5 text-xs">
          {groups
            .filter((g) =>
              !groupQuery.trim()
                ? true
                : g.name.toLowerCase().includes(groupQuery.trim().toLowerCase())
            )
            .map((g) => {
              const active = activeGroup?.id === g.id;
              return (
                <div
                  key={g.id}
                  onClick={() => {
                    setActiveGroupId(g.id);
                    setCheckedIds(new Set());
                  }}
                  className={`group flex cursor-pointer items-center justify-between rounded px-2.5 py-1.5 text-[11px] ${
                    active
                      ? 'bg-[#3b2f1e] font-medium text-amber-300'
                      : 'text-zinc-300 hover:bg-[#26262d]'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                    <FileText className="h-3.5 w-3.5 shrink-0 opacity-75" />
                    <span className="truncate">{g.name}</span>
                    {g.enabled === false && <span className="shrink-0 text-amber-400">暂停</span>}
                  </span>
                  <span className="font-mono text-[10px] opacity-60">{g.tagIds.length}</span>
                </div>
              );
            })}
        </div>
      </aside>

      {/* 历史组的状态与变量 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <ArchivePanel key={project.id} projectId={project.id} />
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2b2b31] bg-[#1d1d22] px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">筛选:</span>
            <div className="flex overflow-hidden rounded border border-[#33333b] bg-[#151518]">
              {TYPE_CHIPS.map((c) => {
                const active = typeFilter === c.type;
                return (
                  <button
                    key={c.type}
                    type="button"
                    onClick={() => setTypeFilter(active ? null : c.type)}
                    className={`border-r border-[#2c2c33] px-2.5 py-1 text-[11px] last:border-r-0 ${
                      active
                        ? 'bg-blue-600 text-white'
                        : 'text-zinc-300 hover:bg-[#25252c]'
                    }`}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="请输入变量名关键字"
              className="h-7 w-40 rounded border border-[#33333b] bg-[#151518] px-2 text-[11px] text-zinc-200 placeholder-zinc-500"
            />
            <button
              type="button"
              onClick={() => {
                setTypeFilter(null);
                setKeyword('');
              }}
              className="h-7 rounded bg-blue-600 px-3 text-[11px] font-medium text-white hover:bg-blue-500"
            >
              清除
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setViewMode('trends')}
              className="flex h-7 items-center gap-1 rounded border border-emerald-500/40 bg-emerald-600/20 px-2.5 text-[11px] font-medium text-emerald-300 hover:bg-emerald-600/30"
            >
              <LineChart className="h-3.5 w-3.5" /> 趋势分析
            </button>
            <button onClick={()=>setModal('details')} className="h-7 rounded border border-emerald-500/40 bg-emerald-600/20 px-2.5 text-emerald-300 hover:bg-emerald-600/30">历史明细</button>
            {admin && <button onClick={()=>setModal('backfill')} className="h-7 rounded border border-zinc-700 px-2.5 hover:bg-zinc-700">历史补录</button>}
            <button onClick={()=>setModal('capacity')} className="h-7 rounded border border-zinc-700 px-2.5 hover:bg-zinc-700">容量管理</button>
            {admin && <>
              <button onClick={()=>setModal('single')} className="h-7 rounded bg-blue-600 px-2.5 text-white hover:bg-blue-500">归档配置</button>
              <button onClick={()=>setModal('batch')} className="h-7 rounded bg-blue-600 px-2.5 text-white hover:bg-blue-500">批量配置</button>
            </>}
            <button
              type="button"
              disabled={checkedIds.size === 0}
              onClick={() => void handleMoveChecked()}
              className="h-7 rounded bg-blue-600 px-2.5 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-40"
            >
              移动到
            </button>
            <button
              type="button"
              onClick={() => {
                setBatchPick(new Set(activeGroup?.tagIds ?? []));
                setShowBatchAdd(true);
              }}
              className="h-7 rounded bg-blue-600 px-2.5 text-[11px] font-medium text-white hover:bg-blue-500"
            >
              批量添加
            </button>
            <button
              type="button"
              disabled={checkedIds.size === 0}
              onClick={() => void handleRemoveChecked()}
              title="从历史组移除选中变量"
              className="rounded p-1.5 text-zinc-400 hover:bg-red-950/60 hover:text-red-400 disabled:opacity-35"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="border-b border-[#2b2b31] px-3 py-1.5 text-[11px] text-zinc-400">
          <span className="mr-3 text-blue-300">{activeGroup && groupPolicy(activeGroup)}</span> 未分组变量沿用变化归档（死区 0） · 工程默认保留 {project.settings.retentionDays ? project.settings.retentionDays + ' 天' : '永久'} · 点表开关控制是否归档
        </div>
        {/* 历史变量列表 */}
        <div className="flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 bg-[#232328] text-[11px] font-medium text-zinc-400">
              <tr className="border-b border-[#303038]">
                <th className="w-10 px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={
                      groupTags.length > 0 &&
                      groupTags.every((t) => checkedIds.has(t.id))
                    }
                    onChange={(e) =>
                      setCheckedIds(
                        e.target.checked
                          ? new Set(groupTags.map((t) => t.id))
                          : new Set()
                      )
                    }
                    className="accent-blue-600"
                  />
                </th>
                <th className="w-16 px-3 py-2.5">序号</th>
                <th className="px-3 py-2.5">变量名</th>
                <th className="px-3 py-2.5">变量描述</th>
                <th className="w-40 px-3 py-2.5">数据类型</th>
                <th className="w-36 px-3 py-2.5">归档策略</th>
              </tr>
            </thead>
            <tbody>
              {groupTags.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-16 text-center text-zinc-500">
                    当前历史组暂无归档变量，点击右上角「批量添加」选择需要入库的变量
                  </td>
                </tr>
              ) : (
                groupTags.map((t, idx) => (
                  <tr
                    key={t.id}
                    className="border-b border-[#25252b] hover:bg-[#1e1e24]"
                  >
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={checkedIds.has(t.id)}
                        onChange={(e) => {
                          const next = new Set(checkedIds);
                          if (e.target.checked) next.add(t.id);
                          else next.delete(t.id);
                          setCheckedIds(next);
                        }}
                        className="accent-blue-600"
                      />
                    </td>
                    <td className="px-3 py-2 font-mono text-zinc-500">{idx + 1}</td>
                    <td className="px-3 py-2 font-mono text-zinc-100">{t.id}</td>
                    <td className="px-3 py-2 text-zinc-400">{t.name}</td>
                    <td className="px-3 py-2 text-zinc-300">
                      {TYPE_LABELS[t.dataType] ?? t.dataType}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-zinc-400">
                      {t.archive ? groupPolicy(activeGroup) : '未启用归档'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 弹窗：批量添加变量 */}
      {showBatchAdd && activeGroup ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="flex max-h-[75vh] w-full max-w-lg flex-col rounded-lg border border-[#34343c] bg-[#1e1e23] p-4 text-xs shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2c2c34] pb-2">
              <span className="font-semibold text-zinc-100">
                选择「{activeGroup.name}」的变量
              </span>
              <button type="button" onClick={() => setShowBatchAdd(false)}>
                <X className="h-4 w-4 text-zinc-400" />
              </button>
            </div>
            <p className="pt-2 leading-5 text-zinc-400">选中其他组的变量会将其移入本组。移出后按工程默认策略归档。点表归档开关保持不变。</p>
            <div className="mt-2 flex-1 space-y-1 overflow-y-auto py-1">
              {tagList.map((t) => (
                <label
                  key={t.id}
                  className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-[#27272e]"
                >
                  <span className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={batchPick.has(t.id)}
                      onChange={(e) => {
                        const next = new Set(batchPick);
                        if (e.target.checked) next.add(t.id);
                        else next.delete(t.id);
                        setBatchPick(next);
                      }}
                      className="accent-blue-600"
                    />
                    <span className="font-mono text-zinc-100">{t.id}</span>
                    <span className="text-zinc-400">{t.name}</span>
                  </span>
                  <span className="text-[10px] text-zinc-500">
                    {TYPE_LABELS[t.dataType]}
                  </span>
                </label>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-2 border-t border-[#2c2c34] pt-3">
              <button
                type="button"
                onClick={() => setShowBatchAdd(false)}
                className="rounded border border-[#36363f] px-4 py-1.5 text-zinc-300"
              >
                取消
              </button>
              <button
                type="button"
                onClick={async () => {
                  const next = groups.map((g) =>
                    g.id === activeGroup.id
                      ? { ...g, tagIds: Array.from(batchPick) }
                      : { ...g, tagIds: g.tagIds.filter((id) => !batchPick.has(id)) }
                  );
                  await persistGroups(next);
                  setCheckedIds(new Set());
                  setShowBatchAdd(false);
                }}
                className="rounded bg-blue-600 px-4 py-1.5 font-medium text-white"
              >
                确定 ({batchPick.size})
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {(modal==='batch'||modal==='single') && activeGroup && (
        <HistorySettings group={activeGroup} groups={groups} tags={tagList} batch={modal==='batch'} close={close} save={persistGroups}/>
      )}
      {modal==='capacity' && <ArchiveCapacity project={project} groups={groups} close={close}
        save={async settings=>{await updateActiveProject({settings});}}/>}
      {modal==='details' && <HistoryDetails tags={tagList} initialIds={checkedIds.size?[...checkedIds]:groupTags.map(t=>t.id)} close={close}/>}
      {modal==='backfill' && <BackfillDialog tags={tagList} initialIds={checkedIds.size?[...checkedIds]:groupTags.map(t=>t.id)} close={close}/>}
    </div>
  );
};
