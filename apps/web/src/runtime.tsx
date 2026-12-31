import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronRight, Monitor } from 'lucide-react';
import { App } from './App';
import { platform } from './platform/adapter';
import { dialogs } from './components/common/dialogs';
import { useProjectStore } from './stores/useProjectStore';
import { connection, scadaApi, signOut, forgetSession } from './transport/api';
import type { Project, Screen } from './types/scada';
import './index.css';

function setAddress(projectId?: string, screenId?: string) {
  const url = new URL('runtime.html', location.href);
  if (projectId) {
    const params = new URLSearchParams(location.search);
    for (const key of ['display', 'interval']) {
      const value = params.get(key);
      if (value) url.searchParams.set(key, value);
    }
  }
  if (projectId) url.searchParams.set('projectId', projectId);
  if (screenId) url.searchParams.set('screenId', screenId);
  window.history.replaceState(null, '', url);
}

function ProjectPicker({ launch }: { launch: (id: string, screens: Screen[], screen?: Screen) => void }) {
  const projects = useProjectStore(s => s.projects);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const [params] = useState(() => new URLSearchParams(location.search));
  const started = useRef(false);

  const open = useCallback(async (project: Project, screenId?: string | null) => {
    setPending(project.id);
    setError('');
    try {
      const screens = await scadaApi.listScreens(project.id);
      const target = screens.find(s => s.id === (screenId || project.settings.startPageId));
      if (screenId && !target) throw new Error('指定画面不存在或无权访问，请重新选择工程打开首页。');
      if (!screens.length && connection.user?.restrictedProjects?.includes(project.id)) throw new Error('当前角色没有可访问的画面，请切换工程或联系管理员。');
      launch(project.id, screens, target ?? screens[0]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPending('');
    }
  }, [launch]);

  useEffect(() => {
    const id = params.get('projectId');
    if (started.current || !id) return;
    started.current = true;
    const project = projects.find(p => p.id === id);
    if (project) void open(project, params.get('screenId'));
    else setError('工程不存在或当前账号无权访问，请选择可用工程。');
  }, [open, params, projects]);

  return <main className="grid h-screen place-items-center overflow-auto bg-[#0c121c] p-6">
    <section className="w-full max-w-2xl space-y-5">
      <header className="flex items-center gap-3">
        <Monitor className="text-blue-400" />
        <h1 className="flex-1 text-xl font-semibold">运行监控</h1>
        <span className="text-sm text-slate-400">{connection.user?.name}</span>
        {platform.isDesktop && <button className="rounded border border-slate-700 px-3 py-1 text-sm hover:bg-slate-800"
          title={platform.getApiBaseUrl()} disabled={!!pending} onClick={async () => {
            const url = await dialogs.server(platform.getCustomServerUrl());
            if (url === null) return;
            forgetSession(); platform.setCustomServerUrl(url);
            location.reload();
          }}>切换服务</button>}
        <button className="rounded border border-slate-700 px-3 py-1 text-sm hover:bg-slate-800" onClick={() => void signOut()}>退出登录</button>
      </header>
      {error && <p role="alert" className="text-sm text-amber-300">{error}</p>}
      {!projects.length && <p className="text-slate-400">没有可监控的工程</p>}
      <div className="space-y-2">{projects.map(p =>
        <button key={p.id} disabled={!!pending} onClick={() => void open(p)}
          className="flex w-full items-center gap-4 rounded-xl border border-slate-700/70 bg-slate-900 p-5 text-left hover:border-blue-500 disabled:opacity-60">
          <span className={'size-2 rounded-full ' + (p.status === 'running' ? 'bg-emerald-400' : 'bg-slate-500')} />
          <span className="min-w-0 flex-1">
            <b className="block truncate">{p.name}</b>
            <span className="mt-1 block truncate text-xs text-slate-400">{p.groupName} · {p.status === 'running' ? '采集中' : '已停止'}</span>
          </span>
          <span className="text-sm text-blue-300">{pending === p.id ? '载入中…' : '打开监控'}</span>
          <ChevronRight size={16} />
        </button>)}</div>
    </section>
  </main>;
}

function MonitorApp() {
  const [screens, setScreens] = useState<Screen[]>([]);
  const [activeScreen, setActiveScreen] = useState<Screen | null>(null);
  const launch = useCallback((projectId: string, list: Screen[], page?: Screen) => {
    setScreens(list);
    setActiveScreen(page ?? null);
    setAddress(projectId, page?.id);
    useProjectStore.getState().launchRuntime(projectId);
  }, []);
  const openScreen = (id: string) => {
    const page = screens.find(s => s.id === id);
    if (!page) return;
    setActiveScreen(page);
    setAddress(page.projectId, page.id);
  };
  const exit = () => {
    setAddress();
    setScreens([]);
    setActiveScreen(null);
    useProjectStore.getState().backToHub();
  };
  return <App standalone screens={screens} activeScreen={activeScreen} openScreen={openScreen}
    exit={exit} hub={<ProjectPicker launch={launch} />} />;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><MonitorApp /></React.StrictMode>);
