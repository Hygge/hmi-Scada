import React from 'react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import type { SymbolActionRequest } from '../symbols/SymbolRenderer';

interface ControlConfirmModalProps {
  request: SymbolActionRequest | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ControlConfirmModal: React.FC<ControlConfirmModalProps> = ({
  request,
  busy,
  error,
  onCancel,
  onConfirm,
}) => {
  if (!request) return null;

  const targetText = request.pulseMs ? 'TRUE → '+request.pulseMs+' ms → FALSE' :
    typeof request.nextValue === 'boolean'
      ? request.nextValue
        ? '开启 / 启动 (TRUE)'
        : '关闭 / 停止 (FALSE)'
      : String(request.nextValue);

  return (
    <DialogSurface title="工业设备反控二次确认" tone="confirm" cancel={() => { if (!busy) onCancel(); }}>
      <div className="px-5 pb-5">
        <div className="mt-4 space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-sm">
          <div className="flex justify-between gap-3 break-all [&>span:first-child]:shrink-0 [&>span:last-child]:text-right">
            <span className="text-slate-400">控制对象</span>
            <span className="font-medium text-slate-100">{request.label}</span>
          </div>
          <div className="flex justify-between gap-3 break-all [&>span:first-child]:shrink-0 [&>span:last-child]:text-right">
            <span className="text-slate-400">绑定测点</span>
            <span className="font-mono text-sky-400">{request.tagId}</span>
          </div>
          <div className="flex justify-between gap-3 break-all [&>span:first-child]:shrink-0 [&>span:last-child]:text-right">
            <span className="text-slate-400">下发目标值</span>
            <span className="font-mono font-bold text-amber-300">{targetText}</span>
          </div>
        </div>

        {error ? (
          <div className="mt-3 rounded-lg border border-red-500/50 bg-red-950/50 px-3 py-2 text-xs text-red-300">
            下发失败：{error}
          </div>
        ) : null}

        <div className="mt-5 flex justify-end gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            data-focus className={dialogCancel}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={dialogPrimary}
          >
            {busy ? '下发中...' : '确认执行'}
          </button>
        </div>
      </div>
    </DialogSurface>
  );
};
