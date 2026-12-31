import { useEffect, useRef, useState } from 'react';
import { Calculator, HardDrive, Search, X } from 'lucide-react';
import { scadaApi, type CalculationPreview, type TagDependencies, type TagReference } from '../../transport/api';
import type { TagDefinition, TagValue } from '../../types/scada';

const field = 'rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs focus:border-blue-500 focus:outline-none';
const button = 'inline-flex items-center justify-center gap-1.5 rounded border border-zinc-600 bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700 disabled:opacity-40';
const explain = (e: unknown) => e instanceof Error ? e.message : String(e);

function initial(tag: TagDefinition, value: string): TagValue {
  if (tag.dataType === 'bool') return value === 'true';
  if (['string', 'datetime', 'uint64', 'int64'].includes(tag.dataType)) return value;
  if (!value.trim() || !Number.isFinite(Number(value))) throw new Error('请输入有效数字');
  const n = Number(value);
  if (tag.dataType.includes('int') && !Number.isSafeInteger(n)) throw new Error('请输入有效整数');
  return n;
}

function DependencyList({ graph }: { graph: TagDependencies }) {
  return <dl className="grid max-h-44 grid-cols-[auto_1fr] gap-x-4 gap-y-2 overflow-auto rounded bg-zinc-950 p-3 leading-5">
    {graph.order.length > 0 && <>
      <dt className="text-zinc-400">直接输入</dt><dd className="break-all">{graph.inputs.join('、') || '常量'}</dd>
      <dt className="text-zinc-400">计算顺序</dt><dd className="break-all text-sky-300">{graph.order.join(' → ')}</dd>
    </>}
    <dt className="text-zinc-400">影响下游</dt><dd className="break-all">{graph.affected.join('、') || '无'}</dd>
  </dl>;
}

type Props = {
  tag: TagDefinition;
  references: boolean;
  rows: TagDefinition[];
  changed: Set<string>;
  removed: Set<string>;
  apply: (tag: TagDefinition) => void;
  close: () => void;
};

export function VariableDialog({ tag, references, rows, changed, removed, apply, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const calc = tag.scope === 'calculated';
  const [graph, setGraph] = useState<TagDependencies>();
  const [refs, setRefs] = useState<TagReference[]>();
  const [expr, setExpr] = useState(tag.expression ?? '');
  const [enabled, setEnabled] = useState(tag.initialValue != null);
  const [start, setStart] = useState(String(tag.initialValue ?? (tag.dataType === 'bool' ? false : '')));
  const [retain, setRetain] = useState(tag.retain ?? false);
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState<CalculationPreview>();
  const [limits, setLimits] = useState(['4', '20', '0', '100']);
  const [clamp, setClamp] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const el = dialog.current!;
    let live = true;
    el.showModal();
    if (references) {
      const failed = (e: unknown) => { if (live) setError(explain(e)); };
      scadaApi.tagReferences(tag.id).then((list) => { if (live) setRefs(list); }).catch(failed);
      scadaApi.tagDependencies(tag.id).then((deps) => { if (live) setGraph(deps); }).catch(failed);
    }
    return () => { live = false; el.close(); };
  }, [references, tag.id]);

  const matches = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());
  const insert = (part: string, wrap = false) => {
    const el = editor.current!;
    const whole = wrap && el.selectionStart === el.selectionEnd;
    const from = whole ? 0 : el.selectionStart;
    const to = whole ? expr.length : el.selectionEnd;
    if (wrap) {
      const [low, high, start, finish] = limits.map(Number);
      if (limits.some((n) => !n.trim() || !Number.isFinite(Number(n))) || low === high) {
        setError('请输入四个有效的量程端点，原始起点与终点不能相同。');
        return;
      }
      part = 'scale(' + expr.slice(from, to) + ', ' + [low, high, start, finish].join(', ') + ')';
      if (clamp) part = 'clamp(' + part + ', ' + Math.min(start, finish) + ', ' + Math.max(start, finish) + ')';
    }
    const end = from + part.length;
    setExpr(expr.slice(0, from) + part + expr.slice(to));
    setPreview(undefined);
    setError('');
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(end, end); });
  };
  const candidate = (): TagDefinition => calc
    ? { ...tag, writable: false, expression: expr.trim() }
    : { ...tag, retain, initialValue: enabled ? initial(tag, start) : undefined };

  async function test() {
    setBusy(true);
    setPreview(undefined);
    setError('');
    try {
      const draft = rows.filter((t) => changed.has(t.id) && t.id !== tag.id);
      const result = await scadaApi.previewCalculation(tag.id, [...draft, candidate()], [...removed]);
      setPreview(result);
    } catch (e) { setError(explain(e)); } finally { setBusy(false); }
  }

  return <dialog ref={dialog} onCancel={close} aria-label={references ? '变量交叉引用' : '变量配置'}
    className="m-auto w-[640px] max-w-[95vw] rounded-lg border border-zinc-700 bg-[#1b1b20] p-0 text-xs text-zinc-200 shadow-xl backdrop:bg-black/55">
    <header className="flex items-center gap-2 border-b border-zinc-700 px-5 py-3">
      {references ? <Search size={16} /> : calc ? <Calculator size={16} /> : <HardDrive size={16} />}
      <h2 className="flex-1 truncate text-sm font-medium">{references ? '变量交叉引用' : calc ? '计算公式' : '启动初值与保持'} · {tag.id}</h2>
      <span className="text-zinc-400">{tag.dataType}</span>
      <button onClick={close} aria-label="关闭"><X size={16} /></button>
    </header>
    <div className="max-h-[75vh] space-y-4 overflow-auto p-5">
      {references ? <>
        <p className="leading-5 text-zinc-400">查询当前工程已保存的配置。脚本只检查直接使用字符串的测点调用，动态拼接的 ID 需手动核对。</p>
        {graph && <DependencyList graph={graph} />}
        <input className={field + ' w-full'} value={query} placeholder="筛选计算变量、画面、报警、历史组、配方或脚本…" onChange={(e) => setQuery(e.target.value)} />
        {refs ? <>
          <p>共 {refs.length} 处引用　·　{refs.filter((r) => r.write).length} 处涉及写入</p>
          <div className="max-h-72 divide-y divide-zinc-800 overflow-auto">
            {refs.filter((r) => matches(r.location)).map((r, i) => <div key={i} className="flex gap-3 py-2.5">
              <span className={r.write ? 'text-amber-300' : 'text-sky-300'}>{r.write ? '写入' : '读取'}</span>
              <span className="flex-1 break-all">{r.location}</span>
              {r.script && <span className="text-zinc-400">静态识别</span>}
            </div>)}
          </div>
        </> : !error && <p>正在查询…</p>}
      </> : calc ? <>
        <textarea ref={editor} aria-label="表达式" disabled={busy} className={field + ' h-24 w-full font-mono text-sm'} value={expr}
          onChange={(e) => { setExpr(e.target.value); setPreview(undefined); setError(''); }} placeholder="例如 [PIPE.FLOW] * 60" />
        <p className="leading-5 text-zinc-400">点击下方测点插入 [ID]。支持 + − * / %、比较、&&、||、! 及 min、max、abs、sqrt、round、trunc、floor、ceil、bool、if、scale、clamp。整数输出需先消除小数。</p>
        <details className="rounded border border-zinc-700 bg-zinc-900 p-3">
          <summary className="cursor-pointer text-blue-300">量程换算</summary>
          <p className="my-2 text-zinc-400">将选中部分或整个表达式线性换算为工程值。支持反向量程，默认允许超出量程。</p>
          <div className="grid grid-cols-4 gap-2">
            {['原始起点', '原始终点', '工程起点', '工程终点'].map((label, i) =>
              <label key={label}>{label}
                <input className={field + ' mt-1 w-full'} type="number" step="any" value={limits[i]}
                  onChange={(e) => setLimits(limits.map((v, j) => i === j ? e.target.value : v))} />
              </label>)}
          </div>
          <div className="mt-3 flex items-center justify-between">
            <label className="flex items-center gap-2"><input type="checkbox" checked={clamp} onChange={(e) => setClamp(e.target.checked)} />限制到工程量程内</label>
            <button className={button} disabled={busy || !expr.trim()} onClick={() => insert('', true)}>生成换算公式</button>
          </div>
        </details>
        <input className={field + ' w-full'} value={query} placeholder="按变量名或描述查找输入…" onChange={(e) => setQuery(e.target.value)} />
        <div className="flex max-h-36 flex-wrap gap-2 overflow-auto">
          {rows.filter((t) => t.id !== tag.id && !['string','datetime','struct'].includes(t.dataType) && matches(t.id + ' ' + t.name + ' ' + t.description))
            .slice(0, 100).map((t) => <button key={t.id} disabled={busy} className={button + ' font-mono text-blue-300'} title={t.description || t.name} onClick={() => insert('[' + t.id + ']')}>{t.id}</button>)}
        </div>
        <div className="flex items-center gap-3">
          <button className={button} disabled={busy || !expr.trim()} onClick={() => void test()}>{busy ? '试算中…' : '试算'}</button>
          {!preview ? <span className="text-zinc-400">按实时值、保持值或初值试算，不下发指令。</span> :
            preview.quality === 'good' ? <strong className="break-all text-emerald-300">试算结果　{String(preview.value)} {tag.unit}</strong> :
            <span role="alert" className={'break-all ' + (preview.quality === 'bad' ? 'text-red-300' : 'text-amber-300')}>
              {preview.quality === 'bad' ? '计算无效' : '等待有效输入'} · {preview.message}
            </span>}
        </div>
        {preview && <DependencyList graph={preview} />}
      </> : <>
        <label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />设置启动初值</label>
        {enabled && (tag.dataType === 'bool' ?
          <select aria-label="启动初值" className={field + ' w-full'} value={start} onChange={(e) => setStart(e.target.value)}>
            <option value="false">FALSE · 0</option><option value="true">TRUE · 1</option>
          </select> :
          <input className={field + ' w-full'} aria-label="启动初值" value={start} onChange={(e) => setStart(e.target.value)} />)}
        <label className="flex items-center gap-2"><input type="checkbox" checked={retain} onChange={(e) => setRetain(e.target.checked)} />断电保持</label>
        <p className="leading-5 text-zinc-400">启用后，启动时优先恢复上次成功写入的值。关闭保持会清除已保存的保持值。内存模式仅支持本次服务进程内的停启恢复。重命名或回滚工程会清除保持值。</p>
      </>}
      {error && <div role="alert" className="break-all text-red-300">{error}</div>}
      {!references && <footer className="flex items-center justify-end gap-2 border-t border-zinc-700 pt-4">
        <span className="mr-auto text-zinc-400">应用后请保存点表。</span>
        <button className={button} onClick={close}>取消</button>
        <button className="rounded bg-blue-600 px-4 py-2 text-white disabled:opacity-40" disabled={busy || (calc && !expr.trim())}
          onClick={() => { try { apply(candidate()); close(); } catch (e) { setError(explain(e)); } }}>应用</button>
      </footer>}
    </div>
  </dialog>;
}
