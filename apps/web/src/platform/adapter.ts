/**
 * 平台适配层 (Web B/S 与 Tauri 2 桌面端统一隔离边界)
 *
 * - 浏览器环境：使用同源代理或用户设置的远程服务端地址 + Web Fullscreen API
 * - Tauri 2 桌面环境：通过 window.__TAURI_INTERNALS__.invoke 桥接原生 Kiosk 全屏、
 *   本地内嵌服务地址查询（单机一体版）或远程中心服务端地址切换（C/S 监控端）。
 */

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
    __SCADA_SERVER_URL__?: string;
  }
}

export interface DesktopInfo {
  mode: 'standalone' | 'remote';
  embeddedServerUrl: string | null;
  embeddedToken: string | null;
  remoteServerUrl: string | null;
  projectId: string | null;
  screenId: string | null;
  display?: boolean;
  interval?: number | null;
  version: string;
}

const STORAGE_KEY_SERVER_URL = 'scada.serverUrl.v1';
const SWITCHED_SERVER = 'scada.switchedServer';

const getTauri = (): TauriInternals | null =>
  typeof window !== 'undefined' && window.__TAURI_INTERNALS__?.invoke
    ? window.__TAURI_INTERNALS__
    : null;

export const platform = {
  get isDesktop(): boolean {
    return getTauri() !== null;
  },

  get runtimeLabel(): string {
    return this.isDesktop ? 'Tauri 2 Desktop' : 'B/S Web';
  },

  /** 获取用户覆盖的远程服务端地址（空字符串表示默认同源或桌面本地内嵌服务） */
  getCustomServerUrl(): string {
    try {
      return window.localStorage.getItem(STORAGE_KEY_SERVER_URL) ?? '';
    } catch {
      return '';
    }
  },

  setCustomServerUrl(url: string) {
    const clean = url.trim().replace(/\/$/, '');
    try {
      if (this.isDesktop) {
        // A manual switch supersedes the service and project passed by Studio for this window.
        window.sessionStorage.setItem(SWITCHED_SERVER, '1');
        const url = new URL(location.href);
        url.searchParams.delete('projectId');
        url.searchParams.delete('screenId');
        window.history.replaceState(null, '', url);
      }
      if (clean) {
        window.localStorage.setItem(STORAGE_KEY_SERVER_URL, clean);
      } else {
        window.localStorage.removeItem(STORAGE_KEY_SERVER_URL);
      }
    } catch {
      // ignore storage quota errors
    }
    window.__SCADA_SERVER_URL__ = clean || undefined;
  },

  /** 在 Tauri 2 桌面端初始化时同步查询内嵌 Rust 服务端监听地址 */
  async bootstrap(): Promise<DesktopInfo | null> {
    const custom = this.getCustomServerUrl();
    if (custom) {
      window.__SCADA_SERVER_URL__ = custom;
    }
    const tauri = getTauri();
    if (!tauri) return null;
    const info = await tauri.invoke<DesktopInfo>('get_desktop_info', {
      custom: !!custom, ignoreLaunch: window.sessionStorage.getItem(SWITCHED_SERVER) === '1',
    });
    const url = info.embeddedServerUrl || info.remoteServerUrl;
    if (url) window.__SCADA_SERVER_URL__ = url.replace(/\/$/, '');
    if ((info.projectId || info.display) && !location.search) {
      const target = new URL(location.href);
      if (info.projectId) target.searchParams.set('projectId', info.projectId);
      if (info.screenId) target.searchParams.set('screenId', info.screenId);
      if (info.display) {
        target.searchParams.set('display', '1');
        if (info.interval) target.searchParams.set('interval', String(info.interval));
      }
      window.history.replaceState(null, '', target);
    }
    return info;
  },

  async launchRuntime(projectId: string, screenId?: string) {
    const tauri = getTauri();
    if (!tauri) throw new Error('仅桌面版本支持启动 Runtime 程序');
    await tauri.invoke('launch_runtime', { projectId, screenId: screenId ?? null, server: this.getApiBaseUrl() });
  },

  getApiBaseUrl(): string {
    if (typeof window !== 'undefined' && window.__SCADA_SERVER_URL__) {
      return window.__SCADA_SERVER_URL__.replace(/\/$/, '');
    }
    const custom = this.getCustomServerUrl();
    if (custom) return custom;
    if (import.meta.env.VITE_SCADA_API_URL) {
      return String(import.meta.env.VITE_SCADA_API_URL).replace(/\/$/, '');
    }
    if (this.isDesktop) {
      return 'http://127.0.0.1:8080';
    }
    return '';
  },

  getWsUrl(): string {
    const base = this.getApiBaseUrl();
    if (base) {
      return `${base.replace(/^http/, 'ws')}/ws`;
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  },

  async toggleFullscreen(): Promise<boolean> {
    const tauri = getTauri();
    if (tauri) {
      try {
        return await tauri.invoke<boolean>('toggle_kiosk');
      } catch {
        // fallback to Web API
      }
    }
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      return true;
    }
    await document.exitFullscreen();
    return false;
  },

  exportJsonFile(filename: string, data: unknown) {
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    this.downloadBlob(filename, blob);
  },

  downloadBlob(filename: string, blob: Blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
};
