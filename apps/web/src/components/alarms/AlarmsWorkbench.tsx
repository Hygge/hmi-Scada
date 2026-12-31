import { GroupBatch, GroupHold } from './GroupActions';
import { SoundButton, useGroupHolds } from './GroupAlerts';
import { GroupAnalysis } from './GroupAnalysis';
import { GroupEditor } from './GroupEditor';
import { alarmTree } from './groups';
import { dialogs } from '../common/dialogs';
import React, { useMemo, useState } from 'react';
import {
  Bell,
  History,
  Download,
  FolderPlus,
  ListChecks,
  Pencil,
  Plus,
  Radio,
  Save,
  Search,
  Trash2,

} from 'lucide-react';
import { platform } from '../../platform/adapter';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { AlarmRecords, AlarmTrace } from './AlarmRecords';
import { SuppressionDialog } from './SuppressionDialog';
import { restrictedScreens, connection, scadaApi, hasPermission } from '../../transport/api';
import type {
  AlarmCondition,
  AlarmGroupMeta,
  AlarmRule,
  AlarmSeverity,
  Project,
} from '../../types/scada';

const SEVERITY_CN: Record<AlarmSeverity, string> = {
  critical: '一级报警',
  warning: '二级报警',
  info: '三级报警',
};

import { conditionText } from './conditions';
import { RuleEditor, RuleSignals } from './RuleEditor';

const EMPTY_GROUPS: AlarmGroupMeta[] = [];

export const AlarmsWorkbench: React.FC<{ project: Project }> = ({ project }) => {
  const rules = useAlarmStore((s) => s.rules);
  const activeAlarms = useAlarmStore((s) => s.activeAlarms);
  const loadAlarms = useAlarmStore((s) => s.loadAlarms);
  const admin = connection.user?.role === 'admin' && !restrictedScreens();
  const rulesAllowed = hasPermission('alarmRules');
  const [refresh, setRefresh] = useState(0);
  const [trace, setTrace] = useState('');
  const [dialog, setDialog] = useState<AlarmRule | null>(null);
  const [saveError, setSaveError] = useState('');
  const [now, setNow] = useState(Date.now);
  React.useEffect(() => {
    let next = Infinity;
    for (const rule of rules) {
      if (!rule.suppression) continue;
      const until = Date.parse(rule.suppression.until);
      if (until > now) next = Math.min(next, until);
    }
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(1, next - Date.now()));
    return () => clearTimeout(timer);
  }, [rules, now]);
  const suppressed = (rule: AlarmRule) => rule.suppression && Date.parse(rule.suppression.until) > now ? rule.suppression : null;
  const tagList = useTagStore((s) => s.definitionList);
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);

  const alarmGroups = project.settings.alarmGroups ?? EMPTY_GROUPS;
  const tree = useMemo(() => alarmTree(alarmGroups), [alarmGroups]);
  const [groupDraft, setGroupDraft] = useState<AlarmGroupMeta | null>(null);

  const [view, setView] = useState<'config' | 'live' | 'history'>('config');
  const [activeGroupId, setActiveGroupId] = useState<string>('all');
  const [groupQuery, setGroupQuery] = useState('');
  const [keyword, setKeyword] = useState('');
  const [severityFilter, setSeverityFilter] = useState<'all' | AlarmSeverity>('all');
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [editingRule, setEditingRule] = useState<AlarmRule | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const currentGroup = alarmGroups.find(g => g.id === activeGroupId);
  const members = tree.members.get(activeGroupId);
  const groupRules = useMemo(() => members ? rules.filter(r => members.has(r.tagId)) : rules, [members, rules]);
  const held = groupRules.filter(suppressed);
  const groupHolds=useGroupHolds(project.settings);
  const [groupAction,setGroupAction]=useState<'batch'|'report'|AlarmGroupMeta>();
  const groupReasons=new Map<string,string[]>();
  for(const [id] of groupHolds){
    for(const tag of tree.members.get(id)??[]){
      const names=groupReasons.get(tag)??[];
      names.push(alarmGroups.find(g=>g.id===id)?.name??id);
      groupReasons.set(tag,names);
    }
  }
  const availableTags = members ? tagList.filter(t => members.has(t.id)) : tagList;
  const activeCount = members ? activeAlarms.filter(e => members.has(e.tagId)).length : activeAlarms.length;
  const selectGroup = (id: string) => {
    setActiveGroupId(id);
    setCheckedIds(new Set());
  };
  const notify = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2200);
  };

  const filteredRules = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return groupRules.filter((r) => {
      if (severityFilter !== 'all' && r.severity !== severityFilter) return false;
      if (kw) {
        const hit =
          r.name.toLowerCase().includes(kw) ||
          r.tagId.toLowerCase().includes(kw) ||
          conditionText(r).toLowerCase().includes(kw) ||
          r.inhibitTagId?.toLowerCase().includes(kw) ||
          r.message.toLowerCase().includes(kw);
        if (!hit) return false;
      }
      return true;
    });
  }, [keyword, groupRules, severityFilter]);

  const handleCreateGroup = (child = false) => {
    setGroupDraft({ id: 'ag_' + crypto.randomUUID(), name: '', folder: '', parentId: child ? currentGroup?.id : null });
  };
  const saveGroup = async (group: AlarmGroupMeta) => {
    const next = alarmGroups.some(g => g.id === group.id)
      ? alarmGroups.map(g => g.id === group.id ? group : g) : [...alarmGroups, group];
    await updateActiveProject({ settings: { ...project.settings, alarmGroups: next } });
    selectGroup(group.id);
    notify('已保存报警组「' + group.name + '」');
  };
  const removeGroup = async (group: AlarmGroupMeta) => {
    if (alarmGroups.some(g => g.parentId === group.id)) {
      await dialogs.notice('请先移走或删除子组。'); return;
    }
    if (!await dialogs.remove('删除报警组「' + group.name + '」？已有规则、变量和事件将保留。')) return;
    try {
      await updateActiveProject({ settings: { ...project.settings, alarmGroups: alarmGroups.filter(g => g.id !== group.id) } });
      selectGroup(group.parentId ?? 'all');
    } catch (e) { await dialogs.notice(String(e), '删除失败'); }
  };

  const preset = (tagId: string) => {
    const kind = tagList.find(t => t.id === tagId)?.dataType;
    const condition: AlarmCondition = kind === 'bool' ? 'eq_bool' : ['datetime', 'string', 'struct'].includes(kind ?? '') ? 'comm_bad' : 'gt';
    return { tagId, condition, threshold: condition === 'comm_bad' ? null : 1, deadband: condition === 'gt' ? 0.05 : 0 };
  };
  const handleOpenNewRule = () => {
    setSaveError('');
    if (!availableTags.length) { void dialogs.notice(members ? '请先编辑报警组，选择关联变量。' : '请先添加变量。'); return; }
    const first = availableTags[0];
    setEditingRule({
      id: `alm_${Date.now().toString(36)}`,
      projectId: project.id,
      name: `报警点${rules.length + 1}`,
      ...preset(first.id),
      severity: 'critical',
      delaySecs: 0,
      message: '工艺参数越限告警',
      enabled: true,
    });
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRule) return;
    try {
      await scadaApi.saveAlarmRule(editingRule);
    } catch (e) { setSaveError(String(e)); return; }
    setEditingRule(null);
    await loadAlarms();
    notify('报警规则已保存并实时热生效');
  };

  const handleDeleteChecked = async () => {
    const selected = filteredRules.filter(r => checkedIds.has(r.id)).map(r => r.id);
    if (!selected.length) return;
    if (!await dialogs.remove(`确认删除选中的 ${selected.length} 条报警规则？`)) return;
    try {
      for (const id of selected) await scadaApi.deleteAlarmRule(id);
      notify('已删除所选报警规则');
    } catch (e) { await dialogs.notice(String(e), '部分规则未删除'); }
    finally { setCheckedIds(new Set()); await loadAlarms(); }
  };

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden bg-[#141417] text-[#e4e4e7]">
      {groupAction==='batch' && alarmGroups.length>0 && <GroupBatch groups={alarmGroups} tags={tagList} selected={currentGroup}
        close={()=>setGroupAction(undefined)} save={async next=>{
          await updateActiveProject({settings:{...project.settings,alarmGroups:next}});
          notify('报警组配置已保存');
        }}/>}
      {groupAction==='report' && <GroupAnalysis groups={alarmGroups} selected={activeGroupId} close={()=>setGroupAction(undefined)}/>}
      {typeof groupAction==='object' && <GroupHold group={groupAction}
        count={rules.filter(r=>r.enabled && tree.members.get(groupAction.id)?.has(r.tagId)).length}
        hold={groupHolds.find(([id])=>id===groupAction.id)?.[1]} close={()=>setGroupAction(undefined)}/>}
      {groupDraft && <GroupEditor initial={groupDraft} groups={alarmGroups} tags={tagList}
        close={() => setGroupDraft(null)} save={saveGroup} />}
      {/* 左侧「报警组」 */}
      <aside className="flex w-[224px] shrink-0 flex-col border-r border-[#2a2a30] bg-[#1b1b1f] select-none">
        <div className="flex items-center justify-between bg-[#222227] px-3 py-2 text-xs font-medium text-zinc-200">
          <span className="flex items-center gap-1.5">
            <Radio className="h-3.5 w-3.5 text-zinc-400" /> 报警组
          </span>
        </div>
        <div className="flex items-center gap-1 border-b border-[#27272d] px-2 py-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
            <input
              value={groupQuery}
              onChange={(e) => setGroupQuery(e.target.value)}
              placeholder="搜索报警组"
              className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void handleCreateGroup()}
            disabled={!admin} title="新建报警组"
            className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:text-white"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => handleCreateGroup(true)}
            disabled={!admin || !currentGroup} title="新建子组"
            className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:text-white"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5 text-xs">
          <div
            onClick={() => selectGroup('all')}
            className={`flex cursor-pointer items-center justify-between rounded px-2.5 py-1.5 text-[11px] ${
              activeGroupId === 'all'
                ? 'bg-[#3b2f1e] font-medium text-amber-300'
                : 'text-zinc-300 hover:bg-[#26262d]'
            }`}
          >
            <span className="flex items-center gap-1.5">
              <Radio className="h-3.5 w-3.5" /> 全部报警组
            </span>
            <span className="font-mono text-[10px] opacity-60">{rules.length}</span>
          </div>
          {tree.rows.filter(row => row.path.toLowerCase().includes(groupQuery.trim().toLowerCase()))
            .map(({ group: g, level, path }) => {
              const tags = tree.members.get(g.id)!;
              return <div key={g.id} className={'group flex items-center gap-1 rounded px-2 py-1.5 text-[11px] ' +
                (activeGroupId === g.id ? 'bg-[#3b2f1e] text-amber-300' : 'text-zinc-300 hover:bg-zinc-800')}>
                <button className="flex min-w-0 flex-1 items-center gap-1.5" style={{ paddingLeft: Math.min(level, 6) * 10 }}
                  type="button" onClick={() => selectGroup(g.id)} title={path + ' · ' + tags.size + ' 个变量 ' + (g.description ?? '')}>
                  <Radio size={12} className="shrink-0 opacity-70" /><span className="truncate">{g.name}</span>
                  <span className="ml-auto text-zinc-400">{rules.filter(r => tags.has(r.tagId)).length}</span>
                </button>
                {admin && <>
                  <button title="编辑报警组" className="p-1 text-zinc-400 hover:text-blue-300" onClick={() => setGroupDraft(g)}><Pencil size={12} /></button>
                  <button title="删除报警组" className="p-1 text-zinc-400 hover:text-red-400" onClick={() => void removeGroup(g)}><Trash2 size={12} /></button>
                </>}
              </div>;
            })}
          {!alarmGroups.length && <p className="p-3 leading-5 text-zinc-500">新建报警组，按设备或变量组织规则与事件。</p>}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2 text-xs">
          <strong className="mr-auto max-w-64 truncate">{currentGroup?.name??'全部报警组'} · {groupRules.length} 条规则</strong>
          <SoundButton/>
          <button type="button" className="rounded border border-sky-800 bg-sky-950 px-3 py-1.5 text-sky-200" onClick={()=>setGroupAction('report')}>组统计与频次</button>
          {admin && <button type="button" disabled={!alarmGroups.length} title="选择报警组，批量调整关联变量、风暴检测与通知策略"
            className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 disabled:opacity-50" onClick={()=>setGroupAction('batch')}>批量配置</button>}
          {rulesAllowed && <button type="button" disabled={!currentGroup} title={currentGroup?'含所有子组':'请先在左侧选择报警组'}
            className="rounded border border-amber-800 bg-amber-950/40 px-3 py-1.5 text-amber-300 disabled:opacity-40"
            onClick={()=>setGroupAction(currentGroup)}>{groupHolds.some(([id])=>id===activeGroupId)?'解除整组抑制':'整组抑制'}</button>}
        </div>
        {groupHolds.length>0 && <div className="max-h-24 overflow-auto bg-amber-950/40 px-3 py-2 text-xs leading-6 text-amber-300">
          {groupHolds.map(([id,h])=>{
            const g=alarmGroups.find(g=>g.id===id);
            return g && <div key={id}>整组抑制中 · {g.name} · {h.operator} · 至 {new Date(h.until).toLocaleString()} · {h.reason}
              {rulesAllowed && <button className="ml-2 underline" onClick={()=>setGroupAction(g)}>解除本组</button>}</div>;
          })}
        </div>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2b2b31] bg-[#1d1d22] px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex overflow-hidden rounded border border-[#33333b] bg-[#151518]">
              <button
                type="button"
                onClick={() => setView('config')}
                className={`flex items-center gap-1 px-2.5 py-1 text-[11px] ${
                  view === 'config'
                    ? 'bg-blue-600 text-white'
                    : 'text-zinc-300 hover:bg-[#26262e]'
                }`}
              >
                <ListChecks className="h-3.5 w-3.5" /> 报警配置 ({groupRules.length})
              </button>
              <button
                type="button"
                onClick={() => setView('live')}
                className={`flex items-center gap-1 px-2.5 py-1 text-[11px] ${
                  view === 'live'
                    ? 'bg-blue-600 text-white'
                    : 'text-zinc-300 hover:bg-[#26262e]'
                }`}
              >
                <Bell className="h-3.5 w-3.5" /> 实时报警 ({activeCount})
              </button>
              <button type="button" onClick={() => setView('history')}
                className={'flex items-center gap-1 px-2.5 py-1 text-[11px] ' + (view === 'history' ? 'bg-blue-600 text-white' : 'text-zinc-300 hover:bg-zinc-800')}>
                <History size={14} /> 历史与统计
              </button>
            </div>

            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="请输入关键字"
              className="h-7 w-40 rounded border border-[#33333b] bg-[#151518] px-2 text-[11px] text-zinc-200 placeholder-zinc-500"
            />
            <div className="flex items-center gap-1 text-[11px] text-zinc-400">
              <span>报警级别</span>
              <select
                value={severityFilter}
                onChange={(e) =>
                  setSeverityFilter(e.target.value as 'all' | AlarmSeverity)
                }
                className="h-7 rounded border border-[#33333b] bg-[#151518] px-2 text-zinc-200"
              >
                <option value="all">全部</option>
                <option value="critical">一级报警</option>
                <option value="warning">二级报警</option>
                <option value="info">三级报警</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => { setRefresh((v) => v + 1); void loadAlarms().catch((e) => notify(String(e))); }}
              className="h-7 rounded bg-blue-600 px-3 text-[11px] font-medium text-white hover:bg-blue-500"
            >
              查询
            </button>
            {toast ? <span className="text-[11px] text-emerald-400">{toast}</span> : null}
          </div>

          {view === 'config' && rulesAllowed && <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleOpenNewRule}
              title="新建报警点"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <Plus className="inline h-4 w-4" /> 新建报警点
            </button>
            <button
              type="button"
              disabled={!filteredRules.some(r => checkedIds.has(r.id))}
              onClick={() => void handleDeleteChecked()}
              title="删除勾选报警点"
              className="rounded p-1.5 text-zinc-300 hover:bg-red-950/60 hover:text-red-400 disabled:opacity-35"
            >
              <Trash2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() =>
                platform.exportJsonFile(`${project.name}-alarm-rules.json`, filteredRules)
              }
              title="导出当前筛选的报警规则"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <Download className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void loadAlarms().then(() => notify('规则已同步至报警引擎'))}
              className="ml-1 flex h-7 items-center gap-1 rounded bg-blue-600 px-3 text-[11px] font-medium text-white hover:bg-blue-500"
            >
              <Save className="h-3.5 w-3.5" /> 保存
            </button>
          </div>}
        </div>
        {held.length > 0 && (
          <div className="max-h-24 overflow-auto border-b border-amber-900/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
            {held.map((r) => {
              const item = suppressed(r)!;
              return <div key={r.id} className="break-words">抑制中 · {r.name} · {item.operator} · 至 {new Date(item.until).toLocaleString()} · {item.reason}
                {rulesAllowed && <button className="ml-2 underline" onClick={() => setDialog(r)}>解除抑制</button>}
              </div>;
            })}
          </div>
        )}

        {/* 主表格 */}
        <div className="flex-1 overflow-auto">
          {view === 'config' ? (
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 bg-[#232328] text-[11px] font-medium text-zinc-400">
                <tr className="border-b border-[#303038]">
                  <th className="w-10 px-3 py-2.5">
                    <input
                      type="checkbox"
                      checked={
                        filteredRules.length > 0 &&
                        filteredRules.every((r) => checkedIds.has(r.id))
                      }
                      onChange={(e) =>
                        setCheckedIds(
                          e.target.checked
                            ? new Set(filteredRules.map((r) => r.id))
                            : new Set()
                        )
                      }
                      className="accent-blue-600"
                    />
                  </th>
                  <th className="w-14 px-3 py-2.5">序号</th>
                  <th className="px-3 py-2.5">报警名称</th>
                  <th className="px-3 py-2.5">报警信息</th>
                  <th className="px-3 py-2.5">报警配置</th>
                  <th className="w-28 px-3 py-2.5">报警级别</th>
                  <th className="w-28 px-3 py-2.5">状态</th>
                  <th className="w-36 px-3 py-2.5">抑制 / 追溯</th>
                </tr>
              </thead>
              <tbody>
                {filteredRules.map((r, idx) => (
                  <tr
                    key={r.id}
                    className="border-b border-[#25252b] hover:bg-[#1e1e24]"
                  >
                    <td className="px-3 py-2">
                      <input
                        type="checkbox"
                        checked={checkedIds.has(r.id)}
                        onChange={(e) => {
                          const next = new Set(checkedIds);
                          if (e.target.checked) next.add(r.id);
                          else next.delete(r.id);
                          setCheckedIds(next);
                        }}
                        className="accent-blue-600"
                      />
                    </td>
                    <td className="px-3 py-2 font-mono text-zinc-500">{idx + 1}</td>
                    <td className="px-3 py-2 text-zinc-100">{r.name}</td>
                    <td className="px-3 py-2 text-zinc-300">{r.message}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-blue-300">
                        <span>
                          {r.tagId} · {conditionText(r)}
                          <RuleSignals rule={r} />
                          {r.enabled && groupReasons.has(r.tagId) && <span className="block text-amber-300">整组抑制 · {groupReasons.get(r.tagId)?.join('、')}</span>}
                          <span className="mt-1 block text-zinc-400">延时 {r.delaySecs} 秒 · 恢复死区 {r.deadband}</span>
                        </span>
                        <button
                          type="button"
                          disabled={!rulesAllowed} onClick={() => { setSaveError(''); setEditingRule({ ...r }); }}
                          title="编辑报警配置"
                          className="rounded p-1 text-zinc-400 hover:bg-[#31313a] hover:text-white"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-medium ${
                          r.severity === 'critical'
                            ? 'bg-red-500/20 text-red-400'
                            : r.severity === 'warning'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-blue-500/20 text-blue-300'
                        }`}
                      >
                        {SEVERITY_CN[r.severity]}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        disabled={!rulesAllowed} onClick={async () => {
                          try { await scadaApi.saveAlarmRule({ ...r, enabled: !r.enabled }); } catch (e) { notify(String(e)); return; }
                          await loadAlarms();
                        }}
                        className={`rounded px-2 py-0.5 text-[10px] ${
                          r.enabled
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-zinc-800 text-zinc-500'
                        }`}
                      >
                        {r.enabled ? '已启用' : '已禁用'}
                      </button>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      {rulesAllowed && r.enabled && <button onClick={() => setDialog(r)} className="mr-3 text-amber-300 hover:underline">
                        {suppressed(r) ? '解除抑制' : '限时抑制'}
                      </button>}
                      <button className="text-blue-300 hover:underline" onClick={() => setTrace(r.id)}>审计</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <AlarmRecords groupId={currentGroup?.id} members={members} key={view} history={view === 'history'} keyword={keyword} severity={severityFilter} refresh={refresh} />
          )}
        </div>
      </div>

      {dialog && <SuppressionDialog rule={dialog} saved={loadAlarms} close={() => setDialog(null)} />}
      {trace && <AlarmTrace ruleId={trace} close={() => setTrace('')} />}
      {editingRule && <RuleEditor rule={editingRule} tags={tagList} available={availableTags} rules={rules}
        error={saveError} change={next=>{setSaveError('');setEditingRule(next);}} cancel={()=>setEditingRule(null)} save={handleSaveRule} />}
    </div>
  );
};
