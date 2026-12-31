import { RuntimeLink } from '../runtime/RuntimeLink';
import { dialogs } from '../common/dialogs';
import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  FolderOpen,
  Maximize,
  PencilRuler,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { platform } from '../../platform/adapter';
import { useEditorStore } from '../../stores/useEditorStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { SecurityCenter } from '../security/SecurityCenter';
import { canManageUsers, restrictedScreens, hasPermission, signOut, forgetSession, connection, scadaApi } from '../../transport/api';
import type { Project } from '../../types/scada';
import { ImportDialog, VersionsDialog, downloadPackage } from './ProjectTools';
import { BrandLogo } from '../common/BrandLogo';

export const ProjectHubView: React.FC = () => {
  const projects = useProjectStore((s) => s.projects);
  const loading = useProjectStore((s) => s.loading);
  const loadProjects = useProjectStore((s) => s.loadProjects);
  const createProject = useProjectStore((s) => s.createProject);
  const deleteProject = useProjectStore((s) => s.deleteProject);
  const openWorkbench = useProjectStore((s) => s.openWorkbench);
  const launchRuntime = useProjectStore((s) => s.launchRuntime);

  const loadProjectScreens = useEditorStore((s) => s.loadProjectScreens);
  const health = useTagStore((s) => s.health);
  const admin = connection.user?.role === 'admin';
  const canDesign = (id:string) => (!restrictedScreens(id) && hasPermission('screens')) || hasPermission('alarmRules') || hasPermission('recipe');
  const canCreate = admin && !connection.user?.projects;
  const [importing, setImporting] = useState(false);
  const [versionProject, setVersionProject] = useState<Project | null>(null);
  const [notice, setNotice] = useState('');
  const [security, setSecurity] = useState(false);
  const [pending, setPending] = useState(false);
  const changeState = async (project: Project, action: 'start' | 'reload' | 'stop') => {
    if (pending) return;
    if (!await dialogs.decide((action === 'start' ? '启动采集' : action === 'stop' ? '停止采集' : '重载设备驱动') + ' · ' + project.name + '？')) return;
    setPending(true);
    try {
      await scadaApi.lifecycle(project.id, action);
      await loadProjects();
    } catch (e) {
      void dialogs.notice(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };

  const [query, setQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newGroup, setNewGroup] = useState('水务产线');
  const [newDesc, setNewDesc] = useState('');

  const groupedProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? projects.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.groupName.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q)
        )
      : projects;

    const map = new Map<string, Project[]>();
    for (const p of filtered) {
      const g = p.groupName || '默认工程组';
      const arr = map.get(g) ?? [];
      arr.push(p);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [projects, query]);

  const handleOpenWorkbench = async (projectId: string) => {
    await loadProjectScreens(projectId, false);
    openWorkbench(projectId, !restrictedScreens(projectId) && hasPermission('screens') ? 'pages' : hasPermission('alarmRules') ? 'alarms' : 'data');
  };

  const handleLaunchRuntime = async (projectId: string) => {
    await loadProjectScreens(projectId, true);
    const start = projects.find((p) => p.id === projectId)?.settings.startPageId;
    if (start) useEditorStore.getState().openScreen(start);
    launchRuntime(projectId);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const created = await createProject(
      newName.trim(),
      newGroup.trim() || '默认工程组',
      newDesc.trim()
    );
    setNewName('');
    setNewDesc('');
    setShowCreateModal(false);
    await handleOpenWorkbench(created.id);
  };

  const handleExportProject = async (project: Project) => {
    try {
      await downloadPackage(project);
    } catch (error) {
      void dialogs.notice(String(error));
    }
  };

  const handleConfigureServer = async () => {
    const next = await dialogs.server(platform.getCustomServerUrl());
    if (next === null) return;
    forgetSession(); platform.setCustomServerUrl(next);
    window.location.reload();
  };

  return (
    <div className="flex h-screen w-screen flex-col bg-[#161618] text-[#e4e4e7]">
      {/* 顶层系统标题栏（仿桌面工程管理器） */}
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-[#2b2b30] bg-[#1b1b1e] px-3 select-none">
        <div className="flex items-center gap-2.5">
          <BrandLogo size={24} className="shadow" />
          <span className="text-xs font-semibold tracking-wide text-zinc-200">
            SCADA Studio
          </span>
          <span className="rounded bg-[#27272c] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
            {platform.runtimeLabel}
          </span>
        </div>

        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <button className="flex items-center gap-1 rounded border border-blue-500/30 px-2 py-1 text-blue-300 hover:bg-blue-500/10" onClick={() => setSecurity(true)}>
            <ShieldCheck size={14} />{canManageUsers() ? '用户与审计' : '权限与审计'}
          </button>
          <button onClick={() => void signOut()} title="退出登录">{connection.user?.name} · 退出</button>
          {health ? (
            <span className="hidden items-center gap-1 font-mono text-[11px] text-zinc-400 sm:inline-flex">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              {health.storageBackend}
            </span>
          ) : null}
          <span
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] ${
              health
                ? 'bg-emerald-500/15 text-emerald-400'
                : 'bg-amber-500/15 text-amber-400'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                health ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            {health ? '引擎在线' : '连接中'}
          </span>
          <button
            type="button"
            onClick={handleConfigureServer}
            title="服务端连接配置"
            className="rounded p-1.5 text-zinc-400 hover:bg-[#2a2a30] hover:text-white"
          >
            <Server className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void platform.toggleFullscreen()}
            title="全屏模式"
            className="rounded p-1.5 text-zinc-400 hover:bg-[#2a2a30] hover:text-white"
          >
            <Maximize className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* 工程管理功能操作条 */}
      <div className="flex items-center justify-between border-b border-[#2b2b30] bg-[#1a1a1d] px-5 py-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-sm font-semibold text-zinc-100">工程管理</h1>
          <button
            type="button"
            onClick={() => void loadProjects()}
            title="刷新工程列表"
            className="rounded p-1 text-zinc-400 hover:bg-[#2a2a30] hover:text-zinc-100"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <span className="text-xs text-zinc-500">共 {projects.length} 个工程</span>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索工程名称 / 分组..."
              className="h-7 w-56 rounded border border-[#323238] bg-[#121214] pr-2.5 pl-8 text-xs text-zinc-200 placeholder-zinc-500 focus:border-blue-500 focus:outline-none"
            />
          </div>
          <button
            type="button"
            disabled={!canCreate}
            onClick={() => setShowCreateModal(true)}
            className="flex h-7 items-center gap-1 rounded bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-500"
          >
            <Plus className="h-3.5 w-3.5" /> 新建工程
          </button>
          <button
            type="button"
            onClick={() => setImporting(true)}
            disabled={!canCreate} title="导入工程包"
            className="flex h-7 items-center gap-1 rounded border border-[#34343b] bg-[#242429] px-2.5 text-xs text-zinc-300 hover:bg-[#2e2e35]"
          >
            <Upload className="h-3.5 w-3.5" /> 导入
          </button>
        </div>
      </div>

      {importing && <ImportDialog projects={projects} close={() => setImporting(false)}
        done={(project) => {
          setQuery('');
          setCollapsedGroups((prev) => ({ ...prev, [project.groupName]: false }));
          setNotice('已导入「' + project.name + '」，请核对设备连接和历史策略后启动采集。');
          setImporting(false);
        }} />}
      {versionProject && <VersionsDialog project={versionProject} close={() => setVersionProject(null)}
        restored={(project) => {
          setVersionProject(null);
          setQuery('');
          setNotice('已恢复「' + project.name + '」，回滚前的配置已存入版本列表。');
        }} />}
      {notice && <div role="status" className="flex justify-between bg-emerald-950 px-5 py-2 text-xs text-emerald-200">
        {notice}<button onClick={() => setNotice('')}>关闭</button>
      </div>}
      {/* 工程树表主体 */}
      <div className="flex-1 overflow-auto p-5">
        <div className="overflow-hidden rounded border border-[#2d2d33] bg-[#1d1d21]">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#2e2e34] bg-[#25252a] text-[11px] font-medium text-zinc-400">
                <th className="w-10 px-3 py-2.5">
                  <input type="checkbox" className="accent-blue-600" disabled />
                </th>
                <th className="px-3 py-2.5">工程名称</th>
                <th className="w-28 px-3 py-2.5">运行状态</th>
                <th className="px-3 py-2.5">工程说明</th>
                <th className="w-40 px-3 py-2.5">最近更新</th>
                <th className="w-[27rem] px-3 py-2.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {groupedProjects.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-16 text-center text-zinc-500">
                    暂无工程，点击右上角「+ 新建工程」创建第一个组态工程
                  </td>
                </tr>
              ) : (
                groupedProjects.map(([groupName, items]) => {
                  const collapsed = Boolean(collapsedGroups[groupName]);
                  return (
                    <React.Fragment key={groupName}>
                      {/* 工程分组行 */}
                      <tr
                        onClick={() =>
                          setCollapsedGroups((prev) => ({
                            ...prev,
                            [groupName]: !prev[groupName],
                          }))
                        }
                        className="cursor-pointer border-b border-[#29292f] bg-[#202025] hover:bg-[#27272d]"
                      >
                        <td className="px-3 py-2" />
                        <td
                          colSpan={5}
                          className="px-3 py-2 font-medium text-zinc-300"
                        >
                          <div className="flex items-center gap-1.5">
                            {collapsed ? (
                              <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
                            )}
                            <FolderOpen className="h-3.5 w-3.5 text-amber-400/90" />
                            <span>{groupName}</span>
                            <span className="ml-1 text-[11px] text-zinc-500">
                              ({items.length})
                            </span>
                          </div>
                        </td>
                      </tr>

                      {/* 工程子行 */}
                      {!collapsed
                        ? items.map((proj) => (
                            <tr
                              key={proj.id}
                              onDoubleClick={() => void (canDesign(proj.id) ? handleOpenWorkbench(proj.id) : handleLaunchRuntime(proj.id))}
                              className="border-b border-[#26262c] transition hover:bg-[#26262d]"
                            >
                              <td
                                className="px-3 py-2.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <input
                                  type="checkbox"
                                  checked={Boolean(checkedIds[proj.id])}
                                  onChange={(e) =>
                                    setCheckedIds((prev) => ({
                                      ...prev,
                                      [proj.id]: e.target.checked,
                                    }))
                                  }
                                  className="accent-blue-600"
                                />
                              </td>
                              <td className="px-3 py-2.5">
                                <button
                                  type="button"
                                  onClick={() => void (canDesign(proj.id) ? handleOpenWorkbench(proj.id) : handleLaunchRuntime(proj.id))}
                                  className="flex items-center gap-2 pl-4 font-medium text-zinc-100 hover:text-blue-400"
                                >
                                  <span className="inline-block h-2 w-2 rounded-xs bg-blue-500" />
                                  {proj.name}
                                </button>
                              </td>
                              <td className="px-3 py-2.5">
                                <span
                                  className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] ${
                                    proj.status === 'running'
                                      ? 'bg-emerald-500/15 text-emerald-400'
                                      : 'bg-zinc-800 text-zinc-400'
                                  }`}
                                >
                                  <span
                                    className={`h-1.5 w-1.5 rounded-full ${
                                      proj.status === 'running'
                                        ? 'bg-emerald-400'
                                        : 'bg-zinc-500'
                                    }`}
                                  />
                                  {proj.status === 'running' ? '运行中' : '未运行'}
                                </span>
                              </td>
                              <td className="max-w-md truncate px-3 py-2.5 text-zinc-400">
                                {proj.description || '—'}
                              </td>
                              <td className="px-3 py-2.5 font-mono text-[11px] text-zinc-500">
                                {new Date(proj.updatedAt).toLocaleString()}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2.5" onDoubleClick={(e) => e.stopPropagation()}>
                                <div className="flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    disabled={!canDesign(proj.id)} onClick={() => void handleOpenWorkbench(proj.id)}
                                    className="flex items-center gap-1 rounded bg-blue-600/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500"
                                  >
                                    <PencilRuler className="h-3 w-3" /> 组态开发
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleLaunchRuntime(proj.id)}
                                    className="flex items-center gap-1 rounded border border-[#35353d] bg-[#26262c] px-2.5 py-1 text-[11px] text-emerald-400 hover:bg-[#303038]"
                                  >
                                    <Play className="h-3 w-3" /> 监控
                                  </button>
                                  <RuntimeLink projectId={proj.id} compact />
                                  {hasPermission('lifecycle') && <>
                                    <button className="whitespace-nowrap rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-200" disabled={pending}
                                      onClick={() => void changeState(proj, proj.status === 'running' ? 'stop' : 'start')}>
                                      {proj.status === 'running' ? '停止' : '启动'}
                                    </button>
                                    {proj.status === 'running' && <button className="whitespace-nowrap text-xs text-zinc-300" disabled={pending}
                                      onClick={() => void changeState(proj, 'reload')}>重载</button>}
                                    {admin && !restrictedScreens(proj.id) && <button className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                                      onClick={() => setVersionProject(proj)} title="版本管理与工程校验">版本</button>}
                                  </>}
                                  <button
                                    type="button" disabled={!hasPermission('export') || restrictedScreens(proj.id)}
                                    onClick={() => void handleExportProject(proj)}
                                    title="导出完整工程包"
                                    className="rounded p-1.5 text-zinc-400 hover:bg-[#303038] hover:text-zinc-100"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      if (
                                        await dialogs.remove(
                                          `确认删除工程「${proj.name}」及其所有组态页面和历史版本？`
                                        )
                                      ) {
                                        await deleteProject(proj.id).catch(e => dialogs.notice(String(e), '删除失败'));
                                      }
                                    }}
                                    disabled={!admin || restrictedScreens(proj.id)} title="删除工程"
                                    className="rounded p-1.5 text-zinc-500 hover:bg-red-950/60 hover:text-red-400"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))
                        : null}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-3 text-[11px] text-zinc-500">
          提示：双击任意工程行或点击「组态开发」进入该工程的独立 IDE 工作台（包含变量、页面、历史库、基础、数据、报警、多语言、互联 8 大模块）。
        </div>
      </div>

      {security && <SecurityCenter projects={projects} close={() => setSecurity(false)} />}
      {/* 新建工程弹窗 */}
      {showCreateModal ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={handleCreateSubmit}
            className="w-full max-w-md rounded-lg border border-[#34343c] bg-[#1e1e22] p-5 shadow-2xl"
          >
            <h2 className="text-sm font-semibold text-zinc-100">新建组态工程</h2>
            <div className="mt-4 space-y-3 text-xs">
              <label className="block">
                <span className="text-zinc-400">工程名称 *</span>
                <input
                  required
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="例如：3# 污水处理厂组态工程"
                  className="mt-1 w-full rounded border border-[#36363e] bg-[#141417] px-2.5 py-2 text-zinc-100 focus:border-blue-500 focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">工程分组</span>
                <input
                  value={newGroup}
                  onChange={(e) => setNewGroup(e.target.value)}
                  placeholder="默认工程组"
                  className="mt-1 w-full rounded border border-[#36363e] bg-[#141417] px-2.5 py-2 text-zinc-100 focus:border-blue-500 focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">工程描述</span>
                <textarea
                  rows={2}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="选填：产线说明、PLC 型号、画面规模等"
                  className="mt-1 w-full rounded border border-[#36363e] bg-[#141417] px-2.5 py-2 text-zinc-100 focus:border-blue-500 focus:outline-none"
                />
              </label>
            </div>
            <div className="mt-5 flex justify-end gap-2 text-xs">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded border border-[#36363e] bg-[#26262c] px-4 py-1.5 text-zinc-300 hover:bg-[#303038]"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded bg-blue-600 px-4 py-1.5 font-medium text-white hover:bg-blue-500"
              >
                创建并进入组态
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
};
