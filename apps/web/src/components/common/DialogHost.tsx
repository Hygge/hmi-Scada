import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { CircleAlert, CircleHelp, PencilLine, Trash2, X } from 'lucide-react';
import { fieldError, finishDialog, useDialogQueue } from './dialogs';

type Request = ReturnType<typeof useDialogQueue.getState>[number];

export const dialogInput = 'w-full min-w-0 rounded-md border border-zinc-700 bg-[#121419] px-3 py-2 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-600 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 aria-invalid:border-rose-500';
export const dialogCancel = 'rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-blue-400';
export const dialogPrimary = 'rounded-md bg-blue-600 px-5 py-2 text-sm font-medium text-white transition hover:bg-blue-500 disabled:opacity-50';

export function DialogSurface({ title, description, tone = 'form', wide, children, cancel }: {
  title: string; description?: string; tone?: Request['tone']; wide?: boolean | 'full'; children: ReactNode; cancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    const first = el.querySelector<HTMLElement>('input, select, [data-focus]');
    first?.focus();
    if (first instanceof HTMLInputElement) first.select();
    return () => el.close();
  }, []);
  const Icon = tone === 'danger' ? Trash2 : tone === 'form' ? PencilLine : tone === 'notice' ? CircleAlert : CircleHelp;
  return <dialog ref={ref} aria-label={title}
    onKeyDown={e => {
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) cancel();
      }
    }}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); cancel(); }}
    className={'m-auto max-h-[90dvh] max-w-[94vw] rounded-2xl border border-zinc-700 bg-[#1c1e24] p-0 text-zinc-100 shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-[3px] ' + (wide === 'full' ? 'w-[1100px]' : wide ? 'w-[650px]' : 'w-[448px]')}>
    <header className="flex items-center gap-3 px-5 pt-5">
      <span className={'grid size-9 shrink-0 place-items-center rounded-xl ' + (tone === 'danger' ? 'bg-rose-500/15 text-rose-400' : 'bg-blue-500/15 text-blue-400')}><Icon size={18} /></span>
      <h2 className="min-w-0 flex-1 text-base font-semibold break-words">{title}</h2>
      <button type="button" aria-label="关闭" className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-700 hover:text-white" onClick={cancel}><X size={17} /></button>
    </header>
    {description && <p className="mt-4 max-h-[45vh] overflow-y-auto px-5 text-sm leading-6 break-words whitespace-pre-wrap text-zinc-300">{description}</p>}
    {children}
  </dialog>;
}

function Prompt({ request }: { request: Request }) {
  const { fields = [], title, description, tone, action } = request;
  const [errors, setErrors] = useState<Record<string,string>>({});
  const cancel = () => finishDialog(request, null);
  return <DialogSurface title={title} description={description} tone={tone} cancel={cancel}>
    <form noValidate onSubmit={e => {
      e.preventDefault();
      const form = e.currentTarget;
      const data = new FormData(form);
      const values = Object.fromEntries(fields.map(f => [f.key, String(data.get(f.key) ?? '').trim()]));
      const invalid: Record<string,string> = {};
      for (const field of fields) {
        const message = fieldError(field, values);
        if (message) invalid[field.key] = message;
      }
      setErrors(invalid);
      const first = Object.keys(invalid)[0];
      if (first) (form.elements.namedItem(first) as HTMLElement)?.focus();
      else finishDialog(request, values);
    }}>
      {fields.length > 0 && <div className="space-y-4 px-5 pt-5">
        {fields.map(f => {
          const attrs = { name: f.key, defaultValue: f.initial, className: dialogInput,
            'aria-invalid': !!errors[f.key], 'aria-label': f.label, required: !f.optional,
            onChange: () => { if (errors[f.key]) setErrors(prev => ({ ...prev, [f.key]: '' })); } };
          return <label key={f.key} className="grid gap-1.5 text-xs font-medium text-zinc-300">
            {f.label}
            {f.options ? <select {...attrs}>{f.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
              : <input {...attrs} inputMode={f.integer ? 'numeric' : 'text'} autoComplete="off" placeholder={f.placeholder} />}
            {errors[f.key] ? <span role="alert" className="text-rose-400">{errors[f.key]}</span>
              : f.hint && <span className="font-normal leading-5 text-zinc-400">{f.hint}</span>}
          </label>;
        })}
      </div>}
      <footer className="mt-5 flex justify-end gap-2 border-t border-zinc-700/70 bg-black/10 px-5 py-3.5">
        {tone !== 'notice' && <button data-focus type="button" onClick={cancel} className={dialogCancel}>取消</button>}
        <button type="submit" data-focus className={tone === 'danger' ? 'rounded-md bg-rose-600 px-5 py-2 text-sm font-medium text-white hover:bg-rose-500' : dialogPrimary}>{action}</button>
      </footer>
    </form>
  </DialogSurface>;
}

export function DialogHost() {
  const request = useDialogQueue(s => s[0]);
  return request ? <Prompt key={request.id} request={request} /> : null;
}
