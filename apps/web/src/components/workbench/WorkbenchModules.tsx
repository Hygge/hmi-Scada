import { ChannelConfigModal } from '../variables/ChannelConfigModal';
import { DeviceDiagnostics } from '../variables/DeviceDiagnostics';
import { dialogs } from '../common/dialogs';
import React, { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  ClipboardList,
  Cpu,
  Globe,
  Plus,
  RefreshCw,
  Save,
  Settings,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { scadaApi } from '../../transport/api';
import type {
  AlarmCondition,
  AlarmSeverity,
  AuditLogRecord,
  Project,
  ProjectI18nEntry,
} from '../../types/scada';

const STATE_LABELS: Record<string, string> = {
  active_unacked: '活动中 · 未确认',
  active_acked: '活动中 · 已确认',
  cleared_unacked: '已恢复 · 未确认',
  cleared_acked: '已恢复 · 已确认',
};

/** 3. 基础模块（工程属性、默认分辨率、归档策略） */
export const BaseModule: React.FC<{ project: Project }> = ({ project }) => {
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);
  const [name, setName] = useState(project.name);
  const [groupName, setGroupName] = useState(project.groupName);
  const [description, setDescription] = useState(project.description);
  const [defaultWidth, setDefaultWidth] = useState(
    Number(project.settings.defaultWidth ?? 1280)
  );
  const [defaultHeight, setDefaultHeight] = useState(
    Number(project.settings.defaultHeight ?? 760)
  );
  const [retentionDays, setRetentionDays] = useState(
    Number(project.settings.retentionDays ?? 0)
  );
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await updateActiveProject({
      name,
      groupName,
      description,
      settings: {
        ...project.settings,
        defaultWidth,
        defaultHeight,
        retentionDays,
      },
    });
    setSavedMsg('工程基础配置已保存');
    window.setTimeout(() => setSavedMsg(null), 2000);
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[#141417]">
      <div className="flex items-center justify-between border-b border-[#2a2a30] bg-[#1c1c20] px-4 py-2.5 text-xs">
        <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
          <Settings className="h-3.5 w-3.5 text-blue-400" /> 工程基础配置
        </span>
        {savedMsg ? <span className="text-emerald-400">{savedMsg}</span> : null}
      </div>
      <form onSubmit={handleSave} className="max-w-2xl space-y-4 p-6 text-xs">
        <div className="grid grid-cols-2 gap-4">
          <label className="block">
            <span className="text-zinc-400">工程名称</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full rounded border border-[#323238] bg-[#1d1d22] px-2.5 py-2 text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="text-zinc-400">工程分组</span>
            <input
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              className="mt-1 w-full rounded border border-[#323238] bg-[#1d1d22] px-2.5 py-2 text-zinc-100"
            />
          </label>
        </div>
        <label className="block">
          <span className="text-zinc-400">工程描述</span>
          <textarea
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="mt-1 w-full rounded border border-[#323238] bg-[#1d1d22] px-2.5 py-2 text-zinc-100"
          />
        </label>
        <div className="grid grid-cols-3 gap-4 border-t border-[#2a2a30] pt-4">
          <label className="block">
            <span className="text-zinc-400">默认画面宽 (px)</span>
            <input
              type="number"
              value={defaultWidth}
              onChange={(e) => setDefaultWidth(Number(e.target.value))}
              className="mt-1 w-full rounded border border-[#323238] bg-[#1d1d22] px-2.5 py-2 font-mono text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="text-zinc-400">默认画面高 (px)</span>
            <input
              type="number"
              value={defaultHeight}
              onChange={(e) => setDefaultHeight(Number(e.target.value))}
              className="mt-1 w-full rounded border border-[#323238] bg-[#1d1d22] px-2.5 py-2 font-mono text-zinc-100"
            />
          </label>
          <label className="block">
            <span className="text-zinc-400">未分组历史保留天数（0 永久）</span>
            <input
              type="number"
              required min={0} max={36500}
              value={retentionDays}
              onChange={(e) => setRetentionDays(Number(e.target.value))}
              className="mt-1 w-full rounded border border-[#323238] bg-[#1d1d22] px-2.5 py-2 font-mono text-zinc-100"
            />
          </label>
        </div>
        <button
          type="submit"
          className="flex items-center gap-1.5 rounded bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-500"
        >
          <Save className="h-3.5 w-3.5" /> 保存基础设置
        </button>
      </form>
    </div>
  );
};

/** 4. 数据模块（操作审计与事件流水） */
export const DataModule: React.FC = () => {
  const [audits, setAudits] = useState<AuditLogRecord[]>([]);
  const load = useCallback(async () => {
    setAudits(await scadaApi.listAudits(100));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[#141417]">
      <div className="flex items-center justify-between border-b border-[#2a2a30] bg-[#1c1c20] px-4 py-2.5 text-xs">
        <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
          <ClipboardList className="h-3.5 w-3.5 text-blue-400" /> 数据与反控审计记录 ({audits.length})
        </span>
        <button
          type="button"
          onClick={() => void load()}
          className="flex items-center gap-1 rounded border border-[#34343c] bg-[#24242a] px-2.5 py-1 text-zinc-200"
        >
          <RefreshCw className="h-3 w-3" /> 刷新
        </button>
      </div>
      <div className="flex-1 overflow-auto p-4">
        <div className="overflow-hidden rounded border border-[#2c2c32] bg-[#1b1b1f]">
          {audits.length === 0 ? (
            <div className="py-16 text-center text-xs text-zinc-500">
              暂无数据审计记录（在运行态执行反控操作或确认报警后将自动落盘记录）
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[#2d2d34] bg-[#242429] text-[11px] text-zinc-400">
                  <th className="px-3 py-2">时间</th>
                  <th className="px-3 py-2">操作人</th>
                  <th className="px-3 py-2">动作</th>
                  <th className="px-3 py-2">目标</th>
                  <th className="px-3 py-2">载荷</th>
                  <th className="px-3 py-2">状态</th>
                </tr>
              </thead>
              <tbody>
                {audits.map((r) => (
                  <tr key={r.id} className="border-b border-[#27272c]">
                    <td className="px-3 py-2 font-mono text-zinc-400">
                      {new Date(r.ts).toLocaleString()}
                    </td>
                    <td className="px-3 py-2 text-zinc-200">{r.operator}</td>
                    <td className="px-3 py-2 font-mono text-blue-400">{r.action}</td>
                    <td className="px-3 py-2 font-mono text-zinc-200">{r.target}</td>
                    <td className="px-3 py-2 font-mono text-[11px] text-zinc-400">
                      {JSON.stringify(r.payload)}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          r.success
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-red-500/15 text-red-400'
                        }`}
                      >
                        {r.success ? '成功' : r.message}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};

/** 5. 报警模块（活动报警确认 + 报警规则在线增删改） */
export const AlarmsModule: React.FC<{ project: Project }> = ({ project }) => {
  const activeAlarms = useAlarmStore((s) => s.activeAlarms);
  const rules = useAlarmStore((s) => s.rules);
  const acknowledge = useAlarmStore((s) => s.acknowledge);
  const loadAlarms = useAlarmStore((s) => s.loadAlarms);
  const tagList = useTagStore((s) => s.definitionList);

  const [showAddRule, setShowAddRule] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [tagId, setTagId] = useState(tagList[0]?.id ?? 'PIPE.PRESSURE');
  const [condition, setCondition] = useState<AlarmCondition>('gt');
  const [threshold, setThreshold] = useState('1.0');
  const [severity, setSeverity] = useState<AlarmSeverity>('warning');
  const [deadband, setDeadband] = useState('0.05');
  const [message, setMessage] = useState('');

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleName.trim() || !tagId) return;
    await scadaApi.saveAlarmRule({
      id: `alm_${Date.now().toString(36)}`,
      projectId: project.id,
      name: ruleName.trim(),
      tagId,
      condition,
      threshold: condition === 'comm_bad' ? null : Number(threshold),
      severity,
      deadband: Number(deadband) || 0,
      delaySecs: 0,
      message: message.trim() || `${ruleName.trim()} 触发报警`,
      enabled: true,
    });
    setRuleName('');
    setMessage('');
    setShowAddRule(false);
    await loadAlarms();
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[#141417]">
      <div className="flex items-center justify-between border-b border-[#2a2a30] bg-[#1c1c20] px-4 py-2.5 text-xs">
        <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
          <Bell className="h-3.5 w-3.5 text-amber-400" /> 报警管理 · 活动报警 ({activeAlarms.length}) / 规则 ({rules.length})
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowAddRule((v) => !v)}
            className="flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 font-medium text-white hover:bg-blue-500"
          >
            <Plus className="h-3.5 w-3.5" /> 新建报警规则
          </button>
          <button
            type="button"
            onClick={() => void loadAlarms()}
            className="flex items-center gap-1 rounded border border-[#34343c] bg-[#24242a] px-2.5 py-1 text-zinc-200"
          >
            <RefreshCw className="h-3 w-3" /> 刷新
          </button>
        </div>
      </div>
      <div className="flex-1 space-y-5 overflow-auto p-4 text-xs">
        {showAddRule ? (
          <form
            onSubmit={handleCreateRule}
            className="grid grid-cols-2 gap-2.5 rounded border border-[#32323a] bg-[#1e1e23] p-4 md:grid-cols-4"
          >
            <input
              required
              placeholder="规则名称 (如 水温高限)"
              value={ruleName}
              onChange={(e) => setRuleName(e.target.value)}
              className="rounded border border-[#34343c] bg-[#141417] px-2.5 py-1.5 text-zinc-100"
            />
            <select
              value={tagId}
              onChange={(e) => setTagId(e.target.value)}
              className="rounded border border-[#34343c] bg-[#141417] px-2 py-1.5 font-mono text-blue-300"
            >
              {tagList.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} ({t.name})
                </option>
              ))}
            </select>
            <select
              value={condition}
              onChange={(e) => setCondition(e.target.value as AlarmCondition)}
              className="rounded border border-[#34343c] bg-[#141417] px-2 py-1.5 text-zinc-200"
            >
              <option value="gt">大于 (&gt;)</option>
              <option value="gte">大于等于 (&gt;=)</option>
              <option value="lt">小于 (&lt;)</option>
              <option value="lte">小于等于 (&lt;=)</option>
              <option value="eq_bool">开关量等于 (1/0)</option>
              <option value="comm_bad">通信中断 (Bad)</option>
            </select>
            <input
              type="number"
              step="0.01"
              disabled={condition === 'comm_bad'}
              placeholder="触发阈值"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              className="rounded border border-[#34343c] bg-[#141417] px-2.5 py-1.5 font-mono text-zinc-100 disabled:opacity-40"
            />
            <select
              value={severity}
              onChange={(e) => setSeverity(e.target.value as AlarmSeverity)}
              className="rounded border border-[#34343c] bg-[#141417] px-2 py-1.5 text-zinc-200"
            >
              <option value="critical">严重 (Critical)</option>
              <option value="warning">预警 (Warning)</option>
              <option value="info">提示 (Info)</option>
            </select>
            <input
              type="number"
              step="0.01"
              placeholder="恢复死区"
              value={deadband}
              onChange={(e) => setDeadband(e.target.value)}
              className="rounded border border-[#34343c] bg-[#141417] px-2.5 py-1.5 font-mono text-zinc-100"
            />
            <input
              placeholder="报警文案描述"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              className="rounded border border-[#34343c] bg-[#141417] px-2.5 py-1.5 text-zinc-100"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAddRule(false)}
                className="rounded border border-[#36363e] px-3 py-1.5 text-zinc-400"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded bg-blue-600 px-3 py-1.5 font-medium text-white hover:bg-blue-500"
              >
                保存生效
              </button>
            </div>
          </form>
        ) : null}

        <div className="overflow-hidden rounded border border-[#2c2c32] bg-[#1b1b1f]">
          {activeAlarms.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 py-10 text-emerald-400">
              <CheckCircle2 className="h-4 w-4" /> 当前无活动报警
            </div>
          ) : (
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#2d2d34] bg-[#242429] text-[11px] text-zinc-400">
                  <th className="px-3 py-2">级别</th>
                  <th className="px-3 py-2">规则 / 测点</th>
                  <th className="px-3 py-2">描述</th>
                  <th className="px-3 py-2">状态</th>
                  <th className="px-3 py-2 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {activeAlarms.map((a) => {
                  const unacked =
                    a.state === 'active_unacked' || a.state === 'cleared_unacked';
                  return (
                    <tr key={a.id} className="border-b border-[#27272c]">
                      <td className="px-3 py-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                            a.severity === 'critical'
                              ? 'bg-red-500/20 text-red-400'
                              : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          {a.severity}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <div className="text-zinc-200">{a.ruleName}</div>
                        <div className="font-mono text-[10px] text-blue-400">{a.tagId}</div>
                      </td>
                      <td className="px-3 py-2 text-zinc-300">{a.message}</td>
                      <td className="px-3 py-2 text-zinc-400">
                        {STATE_LABELS[a.state] ?? a.state}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {unacked ? (
                          <button
                            type="button"
                            onClick={() => void acknowledge(a.id)}
                            className="rounded bg-amber-600 px-2.5 py-1 font-medium text-white hover:bg-amber-500"
                          >
                            确认
                          </button>
                        ) : (
                          <span className="text-zinc-500">已确认</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div>
          <div className="mb-2 flex items-center gap-1.5 font-semibold text-zinc-400">
            <ShieldAlert className="h-3.5 w-3.5" /> 报警触发规则（实时热生效）
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {rules.map((r) => (
              <div
                key={r.id}
                className="flex items-center justify-between rounded border border-[#2c2c32] bg-[#1b1b1f] px-3 py-2.5"
              >
                <div className={r.enabled ? '' : 'opacity-45'}>
                  <div className="font-medium text-zinc-200">{r.name}</div>
                  <div className="font-mono text-[11px] text-zinc-500">
                    {r.tagId} · {r.condition} {r.threshold ?? ''} (死区 {r.deadband})
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded bg-[#282830] px-2 py-0.5 font-mono text-[10px] uppercase text-amber-300">
                    {r.severity}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await scadaApi.saveAlarmRule({ ...r, enabled: !r.enabled });
                      await loadAlarms();
                    }}
                    className={`rounded px-2 py-0.5 text-[10px] ${
                      r.enabled
                        ? 'bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25'
                        : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700'
                    }`}
                  >
                    {r.enabled ? '已启用' : '已停用'}
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (await dialogs.remove(`删除报警规则「${r.name}」？`)) {
                        await scadaApi.deleteAlarmRule(r.id);
                        await loadAlarms();
                      }
                    }}
                    className="rounded p-1 text-zinc-500 hover:bg-red-950/60 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

/** 6. 多语言模块（工程词条字典维护） */
export const I18nModule: React.FC<{ project: Project }> = ({ project }) => {
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);
  const [entries, setEntries] = useState<ProjectI18nEntry[]>(
    project.i18n.entries ?? []
  );
  const [newKey, setNewKey] = useState('');
  const [newZh, setNewZh] = useState('');
  const [newEn, setNewEn] = useState('');

  const saveEntries = async (next: ProjectI18nEntry[]) => {
    setEntries(next);
    await updateActiveProject({
      i18n: { languages: ['zh-CN', 'en-US'], entries: next },
    });
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKey.trim()) return;
    await saveEntries([
      ...entries,
      { key: newKey.trim(), 'zh-CN': newZh.trim(), 'en-US': newEn.trim() },
    ]);
    setNewKey('');
    setNewZh('');
    setNewEn('');
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[#141417]">
      <div className="flex items-center justify-between border-b border-[#2a2a30] bg-[#1c1c20] px-4 py-2.5 text-xs">
        <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
          <Globe className="h-3.5 w-3.5 text-blue-400" /> 多语言词典 ({entries.length})
        </span>
      </div>
      <div className="flex-1 space-y-4 overflow-auto p-4 text-xs">
        <form onSubmit={handleAdd} className="flex flex-wrap gap-2">
          <input
            required
            placeholder="词条 Key (如 pump.run)"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            className="w-48 rounded border border-[#34343c] bg-[#1c1c20] px-2.5 py-1.5 font-mono text-zinc-100"
          />
          <input
            placeholder="简体中文 (zh-CN)"
            value={newZh}
            onChange={(e) => setNewZh(e.target.value)}
            className="flex-1 rounded border border-[#34343c] bg-[#1c1c20] px-2.5 py-1.5 text-zinc-100"
          />
          <input
            placeholder="English (en-US)"
            value={newEn}
            onChange={(e) => setNewEn(e.target.value)}
            className="flex-1 rounded border border-[#34343c] bg-[#1c1c20] px-2.5 py-1.5 text-zinc-100"
          />
          <button
            type="submit"
            className="flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 font-medium text-white hover:bg-blue-500"
          >
            <Plus className="h-3.5 w-3.5" /> 添加词条
          </button>
        </form>

        <div className="overflow-hidden rounded border border-[#2c2c32] bg-[#1b1b1f]">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-[#2d2d34] bg-[#242429] text-[11px] text-zinc-400">
                <th className="px-3 py-2">词条 Key</th>
                <th className="px-3 py-2">简体中文 (zh-CN)</th>
                <th className="px-3 py-2">English (en-US)</th>
                <th className="w-16 px-3 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-10 text-center text-zinc-500">
                    暂无多语言词条
                  </td>
                </tr>
              ) : (
                entries.map((entry, idx) => (
                  <tr key={`${entry.key}-${idx}`} className="border-b border-[#27272c]">
                    <td className="px-3 py-2 font-mono text-blue-400">{entry.key}</td>
                    <td className="px-3 py-2 text-zinc-200">{entry['zh-CN']}</td>
                    <td className="px-3 py-2 text-zinc-300">{entry['en-US']}</td>
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          void saveEntries(entries.filter((_, i) => i !== idx))
                        }
                        className="rounded p-1 text-zinc-500 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

/** 7. 互联模块（协议通道与 PLC/MQTT 设备管理） */
export const ConnectivityModule: React.FC<{ project: Project }> = ({ project }) => {
  const devices = useTagStore((s) => s.devices);
  const loadMetadata = useTagStore((s) => s.loadMetadata);

  const [showAdd, setShowAdd] = useState(false);
  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[#141417]">
      <div className="flex items-center justify-between border-b border-[#2a2a30] bg-[#1c1c20] px-4 py-2.5 text-xs">
        <span className="flex items-center gap-1.5 font-semibold text-zinc-200">
          <Cpu className="h-3.5 w-3.5 text-blue-400" /> 设备互联通道 ({devices.length})
        </span>
        <button
          type="button"
          onClick={() => setShowAdd((v) => !v)}
          className="flex items-center gap-1 rounded bg-blue-600 px-3 py-1 font-medium text-white hover:bg-blue-500"
        >
          <Plus className="h-3.5 w-3.5" /> 新增互联设备
        </button>
      </div>
      <div className="flex-1 space-y-4 overflow-auto p-4 text-xs">
        {showAdd && <ChannelConfigModal projectId={project.id} onClose={()=>setShowAdd(false)} onSubmit={async device=>{
          await scadaApi.saveDevice(device);
          setShowAdd(false);
          await loadMetadata();
        }}/>}
        <DeviceDiagnostics key={project.id} projectId={project.id} editable />
      </div>
    </div>
  );
};
