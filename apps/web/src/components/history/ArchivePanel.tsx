import { useEffect, useState } from 'react';
import { connection, scadaApi, type ArchiveStatus } from '../../transport/api';

const time = (ms: number) => new Date(ms).toLocaleString();

export function ArchivePanel({ projectId, warningsOnly = false }: { projectId: string; warningsOnly?: boolean }) {
  const [status, setStatus] = useState<ArchiveStatus>();
  const [error, setError] = useState('');
  const [retryError, setRetryError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const next = await scadaApi.archiveStatus(projectId);
        if (active) {
          setStatus(next);
          setError('');
          if (!next.attempts) setRetryError('');
        }
      } catch (e) {
        if (active) setError(String(e));
      } finally {
        if (active) timer = window.setTimeout(refresh, warningsOnly ? 30000 : 2000);
      }
    };
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [projectId, warningsOnly]);

  const retry = async () => {
    setBusy(true);
    setRetryError('');
    try {
      await scadaApi.retryArchive(projectId);
    } catch (e) {
      setRetryError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (warningsOnly) {
    if (!status?.durable || error) return null;
    const message = status.bufferError ? '历史缓冲写入受阻'
      : status.diskWarning ? '历史数据磁盘预警 · 可用 ' + ((status.diskAvailableBytes ?? 0) / 2 ** 30).toFixed(2) + ' GiB'
      : status.cleanupError ? '历史过期数据清理失败'
      : status.diskError ? '历史数据磁盘检测失败' : null;
    return message ? (
      <div role="alert" className="pointer-events-none fixed bottom-4 left-4 z-40 rounded border border-amber-500/50 bg-amber-950/95 px-3 py-2 text-xs text-amber-200 shadow-lg">
        {message} · 请查看历史库
      </div>
    ) : null;
  }
  const failure = status?.bufferError || status?.lastError;
  return (
    <section aria-label="归档状态" className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[#2b2b31] bg-[#19191e] px-3 py-2 text-xs text-zinc-400">
      {error ? (
        <span role="alert" className="text-amber-300">归档状态获取失败 · {error}</span>
      ) : !status ? (
        <span>正在读取归档状态…</span>
      ) : !status.durable ? (
        <span className="text-amber-300">内存模式 · 未启用持久化和断点补传</span>
      ) : (
        <>
          <span className="font-medium text-zinc-200">{status.backend === 'sqlite' ? 'SQLite' : status.backend}</span>
          <span className={failure ? 'text-amber-300' : 'text-emerald-400'}>
            {status.bufferError ? '本地写入受阻' : status.lastError ? '归档重试中' : status.pendingPoints ? '传输中' : '无积压'}
          </span>
          <span>待传 {status.pendingPoints.toLocaleString()} 点 / {status.pendingBatches} 批</span>
          <span>确认序号 {status.lastSeq}</span>
          <span>最近成功 {status.lastSuccessMs ? time(status.lastSuccessMs) : '—'}</span>
          {status.diskTotalBytes && status.diskAvailableBytes != null ? (
            <span className={status.diskWarning ? 'font-semibold text-amber-300' : ''} role={status.diskWarning ? 'alert' : undefined}>
              {status.diskWarning ? '磁盘预警 · ' : ''}本地磁盘已用 {(100 * (1 - status.diskAvailableBytes / status.diskTotalBytes)).toFixed(1)}%
              {' · 可用 '}{(status.diskAvailableBytes / 2 ** 30).toFixed(2)} GiB · 阈值 {status.diskWarningPercent}%
            </span>
          ) : null}
          {status.diskError && <span role="alert" className="text-amber-300">磁盘检测失败 · {status.diskError}</span>}
          {status.lastCleanupMs && (
            <span>最近清理 {time(status.lastCleanupMs)} · 本次运行累计 {status.cleanedPoints.toLocaleString()} 点</span>
          )}
          {status.cleanupError && <span role="alert" className="text-red-300">过期清理失败 · {status.cleanupError}</span>}
          {status.attempts > 0 && (
            <>
              <span>连续失败 {status.attempts} 次 · {status.retryAtMs ? '下次重试 ' + time(status.retryAtMs) : '已安排重试'}</span>
              {connection.user?.role === 'admin' && (
                <button type="button" disabled={busy} onClick={retry}
                  className="rounded border border-blue-400/50 px-2 py-1 text-blue-300 hover:bg-blue-400/10 disabled:opacity-50">
                  {busy ? '提交中…' : '立即重试'}
                </button>
              )}
            </>
          )}
          {failure && <span className="w-full truncate text-amber-300" title={failure}>{failure}</span>}
          {retryError && <span role="alert" className="text-red-300">{retryError}</span>}
        </>
      )}
    </section>
  );
}
