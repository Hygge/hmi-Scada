import { GroupAlerts, resetGroupAlerts, refreshStorms, receiveGroupAlert } from './components/alarms/GroupAlerts';
import { dialogs } from './components/common/dialogs';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { deviceSubscriptions } from './components/devices/templates';
import { ArchivePanel } from './components/history/ArchivePanel';
import type { RuntimeScreens } from './components/runtime/RuntimeView';
import { RuntimeView } from './components/runtime/RuntimeView';
import { DialogHost } from './components/common/DialogHost';
import { platform } from './platform/adapter';
import { useAlarmStore } from './stores/useAlarmStore';
import { useProjectStore } from './stores/useProjectStore';
import { useTagStore } from './stores/useTagStore';
import { connection, scadaApi, forgetSession, rememberSession, savedSession, automaticLogin, passwordTransport, insecureMessage } from './transport/api';
import { ScadaWsClient } from './transport/wsClient';

interface AppProps extends RuntimeScreens {
  hub: React.ReactNode;
  workbench?: React.ReactNode;
}

export function App(props: AppProps) {
  return <><Session {...props} /><DialogHost /></>;
}

function Session({ hub, workbench, ...runtime }: AppProps) {
  const { screens, activeScreen, standalone, exit } = runtime;
  const shellView = useProjectStore((s) => s.shellView);
  const activeModule = useProjectStore((s) => s.activeModule);
  const loadProjects = useProjectStore((s) => s.loadProjects);

  const definitionList = useTagStore((s) => s.definitionList);
  const loadMetadata = useTagStore((s) => s.loadMetadata);
  const applyBatch = useTagStore((s) => s.applyBatch);
  const setWsStatus = useTagStore((s) => s.setWsStatus);

  const loadAlarms = useAlarmStore((s) => s.loadAlarms);
  const applyAlarmUpdate = useAlarmStore((s) => s.applyAlarmUpdate);

  const [bootError, setBootError] = useState<string | null>(null);
  const wsRef = useRef<ScadaWsClient | null>(null);

  const [ready, setReady] = useState(false);
  const [startupFailed, setStartupFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [token, setToken] = useState('');
  const [allowPassword, setAllowPassword] = useState(false);
  const [passwordMode, setPasswordMode] = useState(false);
  const [embedded, setEmbedded] = useState(false);
  const [username, setUsername] = useState('');
  const projectId = useProjectStore((s) => s.activeProjectId);
  const masters = useProjectStore(s => s.projects.find(p => p.id === projectId)?.settings.deviceTemplates);
  const extra = useTagStore(s => s.extraSubscriptions);
  const [loaded, setLoaded] = useState<string | null>(null);

  const login = React.useCallback(async (credential: string, account?: string) => {
    setBusy(true);
    setBootError(null);
    connection.authenticate(account === undefined ? credential : '');
    try {
      if (account !== undefined) {
        const issued = await scadaApi.passwordLogin(account, credential);
        connection.authenticate(issued.token);
        rememberSession(issued.token, issued.expiresIn);
      }
      connection.user = await scadaApi.session();
      await loadProjects();
      useTagStore.getState().setHealth(await scadaApi.health());
      setToken('');
      setReady(true);
    } catch (err) {
      connection.user = null;
      forgetSession();
      connection.authenticate('');
      setBootError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [loadProjects]);

  useEffect(() => {
    let active = true;
    void platform.bootstrap().then(async (info) => {
      if (!active) return;
      const localToken = info?.embeddedServerUrl === platform.getApiBaseUrl() && info?.embeddedToken;
      setEmbedded(!!localToken);
      if (localToken && automaticLogin()) {
        void login(localToken);
      } else {
        const enabled = passwordTransport();
        if (!active) return;
        setAllowPassword(enabled);
        setPasswordMode(enabled);
        const saved = enabled && savedSession();
        if (saved) void login(saved);
        else setBusy(false);
      }
    }).catch((error: unknown) => {
      if (active) {
        setStartupFailed(true);
        setBootError(String(error));
        setBusy(false);
      }
    });
    const unauthorized = () => {
      forgetSession();
      if (connection.user) window.location.reload();
    };
    const denied = (e: Event) => setBootError((e as CustomEvent<string>).detail);
    window.addEventListener('scada:unauthorized', unauthorized);
    window.addEventListener('scada:denied', denied);
    return () => {
      active = false;
      window.removeEventListener('scada:unauthorized', unauthorized);
      window.removeEventListener('scada:denied', denied);
    };
  }, [login]);

  useEffect(() => {
    // The project picker has no live socket to announce revocation or session expiry.
    if (!ready || projectId) return;
    const check = () => { void scadaApi.health().catch(() => {}); };
    const timer = window.setInterval(check, 30000);
    window.addEventListener('focus', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [ready, projectId]);

  React.useLayoutEffect(() => {
    if (!ready || !projectId) {
      setLoaded(null);
      return;
    }
    let active = true;
    setBootError(null);
    useTagStore.setState({ devices: [], definitions: {}, definitionList: [], points: {}, trends: {} });
    useAlarmStore.setState({ rules: [], activeAlarms: [], recentAlarms: [], unackedCount: 0 });
    resetGroupAlerts(projectId);
    let revision = 0;
    let syncError: string | null = null;
    const refresh = async () => {
      const current = ++revision;
      void refreshStorms(projectId).catch(()=>{});
      try {
        await Promise.all([loadMetadata(), loadAlarms(), loadProjects()]);
        if (active && revision === current) {
          setLoaded(projectId);
          const previous = syncError;
          if (previous) setBootError(message => message === previous ? null : message);
          syncError = null;
        }
      } catch (err) {
        if (active && revision === current) {
          syncError = err instanceof Error ? err.message : String(err);
          setBootError(syncError);
        }
        throw err;
      }
    };
    const ws = new ScadaWsClient(applyBatch, setWsStatus, event=>{if(active){applyAlarmUpdate(event);receiveGroupAlert(projectId,event);}}, projectId, refresh);
    wsRef.current = ws;
    ws.connect();
    void refresh().catch(() => {});
    return () => {
      active = false;
      ws.disconnect();
      wsRef.current = null;
      setWsStatus('disconnected');
    };
  }, [ready, projectId, applyAlarmUpdate, applyBatch, loadAlarms, loadMetadata, loadProjects, setWsStatus]);

  // 按需订阅当前视图用到的测点（变量表/报警模块订阅全量，画布/运行态按当前画面精准订阅）
  const subscribedTagIds = useMemo(() => {
    if (
      shellView === 'workbench' &&
      (activeModule === 'variables' ||
        activeModule === 'alarms' ||
        activeModule === 'data' ||
        activeModule === 'automation')
    ) {
      return definitionList.map((d) => d.id);
    }
    const targetScreen = activeScreen ?? (shellView === 'runtime' ? screens[0] : null);
    const visible = deviceSubscriptions(targetScreen?.content.nodes ?? [], masters ?? []);
    return [...new Set([...visible, ...extra])];
  }, [activeModule, activeScreen, definitionList, screens, shellView, masters, extra]);

  React.useLayoutEffect(() => {
    const added = wsRef.current?.setSubscriptions(subscribedTagIds);
    // Previously unsubscribed points may still carry good quality from the
    // last visit. Wait for their new snapshot before rendering or controlling.
    if (shellView !== 'runtime' || !added?.length || useTagStore.getState().wsStatus !== 'connected') return;
    useTagStore.setState(state => {
      const points = { ...state.points };
      const trends = { ...state.trends };
      for (const id of added) {
        delete points[id];
        delete trends[id];
      }
      return { points, trends };
    });
  }, [subscribedTagIds, projectId, ready, shellView]);

  if (!ready) return (
    <main className="grid h-screen place-items-center bg-[#141417] text-zinc-100">
      <form className="grid w-96 max-w-full gap-4 rounded-xl border border-zinc-700 bg-zinc-900 p-7 shadow-xl"
        onSubmit={e => { e.preventDefault(); if (!busy && !startupFailed) void login(passwordMode ? token : token.trim(), passwordMode ? username.trim() : undefined); }}>
        <h1 className="text-xl font-semibold">{standalone ? '登录 SCADA 运行监控' : '登录 SCADA Studio'}</h1>
        {!startupFailed && <>
          {passwordMode && <label className="grid gap-2 text-sm">用户名
            <input name="username" autoFocus autoComplete="username" required value={username} disabled={busy}
              onChange={e => setUsername(e.target.value)}
              className="rounded border border-zinc-600 bg-zinc-950 px-3 py-2" />
          </label>}
          <label className="grid gap-2 text-sm">{passwordMode ? '密码' : '个人访问令牌'}
            <input key={String(passwordMode)} name={passwordMode ? 'password' : 'token'} autoFocus={!passwordMode}
              autoComplete={passwordMode ? 'current-password' : 'off'} type="password" required value={token}
              disabled={busy} onChange={e => setToken(e.target.value)}
              className="rounded border border-zinc-600 bg-zinc-950 px-3 py-2" />
          </label>
          {allowPassword ? <button type="button" disabled={busy} className="text-left text-xs text-blue-400"
            onClick={() => { setPasswordMode(!passwordMode); setToken(''); setBootError(null); }}>
            {passwordMode ? '使用个人访问令牌登录' : '使用用户名和密码登录'}
          </button> : <p className="text-xs leading-5 text-zinc-400">{insecureMessage}。也可使用个人访问令牌。</p>}
        </>}
        {embedded && !startupFailed && <button type="button" disabled={busy} className="text-left text-xs text-blue-400"
          onClick={() => { automaticLogin(true); forgetSession(); location.reload(); }}>使用本机内置身份</button>}
        {bootError && <p role="alert" className="text-sm text-red-300">{bootError}</p>}
        {startupFailed
          ? <button type="button" className="rounded bg-blue-600 py-2 text-sm" onClick={() => location.reload()}>重试连接</button>
          : <button disabled={busy || !token.trim() || (passwordMode && !username.trim())} className="rounded bg-blue-600 py-2 text-sm disabled:opacity-50">登录</button>}
        <button className="break-all text-xs text-zinc-400" type="button" onClick={async () => {
          const url = await dialogs.server(platform.getCustomServerUrl());
          if (url !== null) { forgetSession(); platform.setCustomServerUrl(url); window.location.reload(); }
        }}>切换服务{!startupFailed && ' · ' + (platform.getApiBaseUrl() || window.location.origin)}</button>
      </form>
    </main>
  );

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#121212]">
      {projectId && loaded === projectId && shellView!=='hub' && <GroupAlerts key={'alerts:' + projectId} project={projectId}/>}
      {bootError ? (
        <div className="fixed right-4 bottom-4 z-50 rounded border border-red-500/50 bg-red-950/90 px-4 py-2 text-xs text-red-200 shadow-xl">
          {bootError} <button onClick={() => setBootError(null)}>关闭</button>
        </div>
      ) : null}

      {projectId && loaded === projectId && shellView !== 'hub' &&
        (shellView !== 'workbench' || activeModule !== 'history') && (
          <ArchivePanel key={'archive:' + projectId} projectId={projectId} warningsOnly />
        )}
      {shellView === 'hub' ? (
        hub
      ) : loaded !== projectId ? (
        <button className="p-5 text-sm text-zinc-200" onClick={exit}>正在载入工程 · 返回工程列表</button>
      ) : shellView === 'workbench' && !standalone ? (
        workbench
      ) : (
        <RuntimeView key={'runtime:' + projectId} {...runtime} />
      )}
    </div>
  );
};
