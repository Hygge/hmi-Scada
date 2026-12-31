import { useState, type FormEvent } from 'react';
import { scadaApi } from '../../transport/api';
import type { AlarmRule } from '../../types/scada';

export function SuppressionDialog({ rule, close, saved }: {
  rule: AlarmRule;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [suppression] = useState(() => rule.suppression && Date.parse(rule.suppression.until) > Date.now() ? rule.suppression : null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      if (suppression) await scadaApi.releaseRule(rule.id);
      else await scadaApi.suppressRule(rule.id, Number(form.get('minutes')) * 60, String(form.get('reason')).trim());
      await saved();
      close();
    } catch (error) {
      setError(String(error));
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
      <form onSubmit={submit} role="dialog" aria-label="报警抑制" className="w-full max-w-md space-y-4 rounded-lg border border-zinc-700 bg-[#202025] p-5 text-xs shadow-xl">
        <h3 className="text-sm font-semibold">{suppression ? '解除抑制' : '限时抑制'} · {rule.name}</h3>
        {suppression ? (
          <div className="space-y-2">
            <p>{suppression.operator} · 截止 {new Date(suppression.until).toLocaleString()}</p>
            <p className="break-words text-amber-300">{suppression.reason}</p>
            <p>解除后按最新样本重新判断，持续越限的变量将重新计时。</p>
          </div>
        ) : (
          <>
            <p className="leading-5 text-amber-300">抑制期间不会触发本规则的新报警。已有报警仍可恢复和确认。到期后自动恢复判断。</p>
            <label className="block">抑制时长（分钟）
              <input name="minutes" type="number" min={1} max={1440} required defaultValue={15}
                className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-2" />
            </label>
            <label className="block">抑制原因
              <textarea name="reason" maxLength={500} required rows={3} className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-2" />
            </label>
          </>
        )}
        {error && <p role="alert" className="text-red-300">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={close} className="rounded border border-zinc-700 px-3 py-2">取消</button>
          <button type="submit" disabled={busy} className="rounded bg-amber-700 px-3 py-2 text-white">{suppression ? '确认解除' : '确认抑制'}</button>
        </div>
      </form>
    </div>
  );
}
