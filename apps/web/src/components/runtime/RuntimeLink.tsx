import { useState } from 'react';
import { dialogs } from '../common/dialogs';
import { ExternalLink } from 'lucide-react';
import { platform } from '../../platform/adapter';

export function RuntimeLink({ projectId, screenId, compact = false }: {
  projectId: string; screenId?: string; compact?: boolean;
}) {
  const params = new URLSearchParams({ projectId });
  if (screenId) params.set('screenId', screenId);
  const [opening, setOpening] = useState(false);
  const style = 'inline-flex h-6 items-center gap-1 rounded border border-sky-800/60 bg-sky-950/40 px-2 text-[11px] whitespace-nowrap text-sky-300 hover:bg-sky-900 disabled:opacity-50';
  if (platform.isDesktop) return <button type="button" className={style} disabled={opening}
    title="使用 SCADA Runtime 打开已保存的画面" aria-label="独立监控"
    onDoubleClick={e => e.stopPropagation()} onClick={async () => {
      if (opening) return;
      setOpening(true);
      try { await platform.launchRuntime(projectId, screenId); }
      catch (e) { void dialogs.notice(String(e), '启动独立监控失败'); }
      finally { setOpening(false); }
    }}>
    <ExternalLink size={13} />{!compact && '独立监控'}
  </button>;
  return <a href={'./runtime.html?' + params} target="_blank" rel="noopener noreferrer"
    title="独立监控 · 在新窗口登录，读取已保存的画面" aria-label="独立监控"
    onDoubleClick={e => e.stopPropagation()}
    className={style}>
    <ExternalLink size={13} />{!compact && '独立监控'}
  </a>;
}
