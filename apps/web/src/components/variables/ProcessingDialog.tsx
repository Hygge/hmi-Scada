import { useState } from 'react';
import { ArrowUp, ArrowDown, Trash2, Play } from 'lucide-react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { scadaApi } from '../../transport/api';
import type { ProcessingRow, ProcessingStep as Step, TagDefinition as Tag } from '../../types/scada';
import { defaults, names, inputs, derived, isTotal } from './processing';
import { useTagStore } from '../../stores/useTagStore';

const field =
  'mt-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 w-full min-w-0 text-zinc-100 focus:border-sky-500';
const chip =
  'rounded border border-zinc-700 px-2 py-1.5 hover:border-sky-500 hover:text-white disabled:opacity-40';
const hints: Record<Step['kind'], string> = {
  curve: '输入须严格递增。越界标记坏质量，可写点的输出须严格单调。',
  mean: '按最近 N 个有效样本求平均，启动时使用已有样本。',
  median: '取滑动窗口的中位数，适合去除短时尖峰。',
  ema: '系数越小越平滑。首个有效样本作为初始值。',
  guard: '可按范围和相邻有效值的最大变化量判定。留空表示不检查跳变。',
  debounce: '大于等于阈值为 1。连续样本数和稳定时间同时达标才切换，首样本直接建立状态。',
  integrate: '按实际采样间隔做梯形积分。每小时用 3600，每分钟用 60，每秒用 1。',
  pulse: '大于等于阈值为高电平。首样本不计数，采样间隔内未观测到的边沿无法计入。',
};
const numeric = (s: string) => (s.trim() ? Number(s) : NaN);
const fmt = (v: unknown) =>
  v == null ? '—' : typeof v === 'number' ? String(Number(v.toPrecision(8))) : String(v);
function Parameters({ step: s, change }: { step: Step; change: (x: Step) => void }) {
  const patch = (key: string, n: unknown) => change({ ...s, [key]: n });
  const num = (key: string, title: string, optional = false) => {
    const n = (s as unknown as Record<string, number>)[key];
    return (
      <label>
        {title}
        <input
          type="number"
          step="any"
          aria-label={title}
          className={field}
          value={n == null || Number.isNaN(n) ? '' : n}
          onChange={(e) => patch(key, optional && !e.target.value ? null : numeric(e.target.value))}
        />
      </label>
    );
  };
  const select = (key: string, title: string, opts: Record<string, string>) => (
    <label>
      {title}
      <select
        className={field}
        aria-label={title}
        value={s[key as keyof Step]}
        onChange={(e) => patch(key, e.target.value)}
      >
        {Object.entries(opts).map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <>
      <p className="my-2 text-zinc-400 leading-5">{hints[s.kind]}</p>
      {s.kind === 'curve' && (
        <div className="grid grid-cols-[1fr_1fr_auto] items-center gap-x-2">
          <span>输入</span>
          <span>输出</span>
          <span />
          {s.points.map((p, i) => (
            <div key={i} className="contents">
              {p.map((val, j) => (
                <input
                  key={j}
                  aria-label={(j ? '输出 ' : '输入 ') + (i + 1)}
                  className={field}
                  type="number"
                  step="any"
                  value={Number.isNaN(val) ? '' : val}
                  onChange={(e) =>
                    patch(
                      'points',
                      s.points.map((q, k) =>
                        i === k ? q.map((n, col) => (j === col ? numeric(e.target.value) : n)) : q,
                      ),
                    )
                  }
                />
              ))}
              <button
                className="ml-1 disabled:opacity-30"
                disabled={s.points.length <= 2}
                onClick={() =>
                  patch(
                    'points',
                    s.points.filter((_, k) => i !== k),
                  )
                }
                aria-label={'删除坐标 ' + (i + 1)}
              >
                移除
              </button>
            </div>
          ))}
          <button
            disabled={s.points.length >= 64}
            className="text-sky-300 mt-3 text-left"
            onClick={() => {
              const [x, y] = s.points[s.points.length - 1];
              patch('points', [...s.points, [x + 1, y + 1]]);
            }}
          >
            + 添加坐标
          </button>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        {(s.kind === 'mean' || s.kind === 'median') && num('window', '窗口样本数')}
        {s.kind === 'ema' && num('alpha', '平滑系数 (0, 1]')}
        {s.kind === 'guard' && (
          <>
            {num('low', '有效下限')}
            {num('high', '有效上限')}
            {num('jump', '最大跳变（可选）', true)}
            {select('action', '异常策略', {
              bad: '标记坏质量',
              hold: '保持上次正常输出',
              clamp: '限幅',
              replace: '替代值',
            })}
            {s.action === 'replace' && num('replacement', '替代值')}
          </>
        )}
        {(s.kind === 'debounce' || s.kind === 'pulse') && num('threshold', '高电平阈值')}
        {s.kind === 'debounce' && (
          <>
            {num('samples', '连续样本数')}
            {num('stableMs', '稳定时间 (ms)')}
          </>
        )}
        {s.kind === 'integrate' && num('seconds', '时间基准 (秒)')}
        {s.kind === 'pulse' && (
          <>
            {select('edge', '计数边沿', { rising: '上升沿', falling: '下降沿', both: '双边沿' })}
            {num('increment', '脉冲当量')}
          </>
        )}
        {isTotal(s) && (
          <>
            {num('initial', '累计初值')}
            {num('gapMs', '最大采样间隔 (ms)')}
          </>
        )}
      </div>
    </>
  );
}

const reasons: Record<string, string> = {
  held: '保持',
  clamped: '限幅',
  replaced: '替代',
  rejected: '拒绝',
  sample_gap: '间隔过长',
  curve_range: '曲线越界',
  out_of_range: '读取越界',
  communication: '通信失败',
  processing_overflow: '处理溢出',
  conversion_error: '换算失败',
};
function Report({ data, steps }: { data: ProcessingRow[]; steps: Step[] }) {
  const series = data
    .flatMap((r) => [r.input, r.value])
    .filter((v) => v != null)
    .map(Number);
  const min = Math.min(...series),
    max = Math.max(...series);
  const x = (i: number) => 8 + (i * 404) / Math.max(1, data.length - 1);
  const y = (v: number) => 104 - ((v - min) / (max - min || 1)) * 96;
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex gap-3">
        <span className="text-sky-300">● 输入</span>
        <span className="text-teal-300">● 输出</span>
        <span className="ml-auto">
          {data.length} 个样本 · {data.filter((r) => r.quality !== 'good').length} 个异常
        </span>
      </div>
      <svg className="w-full rounded-lg bg-zinc-950" viewBox="0 0 420 112" aria-label="输入和输出对比">
        {[8, 32, 56, 80, 104].map((a) => (
          <path key={a} d={'M8 ' + a + 'H412'} stroke="#27272a" />
        ))}
        {(['input', 'value'] as const).map((key, j) => (
          <g key={key} stroke={j ? '#5eead4' : '#38bdf8'} strokeWidth={1.6}>
            {data.map((row, i) => {
              const v = row[key],
                prev = data[i - 1]?.[key];
              if (v == null) return null;
              return (
                <g key={i}>
                  {prev != null && <line x1={x(i - 1)} y1={y(Number(prev))} x2={x(i)} y2={y(Number(v))} />}
                  <circle cx={x(i)} cy={y(Number(v))} r={2}>
                    <title>{fmt(v)}</title>
                  </circle>
                </g>
              );
            })}
          </g>
        ))}
      </svg>
      <div className="max-h-56 overflow-auto rounded-lg border border-zinc-700">
        <table className="w-full whitespace-nowrap text-right text-xs">
          <thead className="sticky top-0 bg-zinc-800">
            <tr>
              {['ms', '输入', ...steps.map((s, i) => i + 1 + ' · ' + names[s.kind]), '输出', '质量'].map((k) => (
                <th className="px-2 py-2 font-medium" key={k}>
                  {k}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((r) => (
              <tr key={r.ms} className="border-t border-zinc-800 font-mono">
                <td className="p-2">{r.ms}</td>
                <td className="px-2 text-sky-300">{fmt(r.input)}</td>
                {steps.map((_, i) => (
                  <td key={i} className="px-2">
                    {fmt(r.trace[i])}
                  </td>
                ))}
                <td className="px-2 text-teal-300">{fmt(r.value)}</td>
                <td
                  className={
                    'px-2 ' +
                    (r.quality === 'good'
                      ? 'text-emerald-400'
                      : r.quality === 'bad'
                        ? 'text-rose-400'
                        : 'text-amber-300')
                  }
                >
                  {reasons[r.reason] ?? (r.quality === 'good' ? '正常' : '异常')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ProcessingDialog({
  tag,
  rows,
  close,
  apply,
}: {
  tag: Tag;
  rows: Tag[];
  close: () => void;
  apply: (t: Tag) => void;
}) {
  const bool = tag.dataType === 'bool';
  const direct =
    (tag.scope === 'external' && !['uint64', 'int64'].includes(tag.dataType)) ||
    (tag.scope === 'calculated' && (bool || tag.dataType.startsWith('float')));
  const [derive, setDerive] = useState(!direct || (!tag.processing?.length && tag.writable));
  const [steps, setSteps] = useState<Step[]>(tag.processing ?? []);
  const [alternate, setAlternate] = useState<Step[]>([]);
  const [id, setId] = useState(tag.id + '.Processed');
  const [unit, setUnit] = useState(tag.unit);
  const [keep, setKeep] = useState(tag.processing?.some(isTotal) ? !!tag.retain : true);
  const [samples, setSamples] = useState(bool ? '0, 1, 0, 1, 1, 0, 0, 1, 1' : '10, 20, 30, 95, 28, 30, 34, 40');
  const [interval, setInterval] = useState(String(tag.pollIntervalMs || 1000));
  const [result, setResult] = useState<ProcessingRow[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const point = useTagStore((s) => s.points[tag.id]);
  const total = steps.some(isTotal);
  const output: Tag = derive
    ? derived(tag, id.trim(), unit, steps, keep)
    : { ...tag, processing: steps.length ? steps : undefined, retain: keep && total, unit };
  function clear() {
    setError('');
    setResult([]);
  }
  function update(s: Step[]) {
    clear();
    setSteps(s);
  }
  function move(i: number, j: number) {
    const a = steps.slice();
    [a[i], a[j]] = [a[j], a[i]];
    update(a);
  }
  const issue =
    derive && (!id.trim() || rows.some((t) => t.id === id.trim()) || id.includes('/'))
      ? '请输入未占用的结果变量 ID'
      : derive && !steps.length
        ? '请先添加处理步骤'
        : !derive && tag.writable && steps.length && !(steps.length === 1 && steps[0].kind === 'curve')
          ? '可写点仅支持单独的可逆分段曲线，其他步骤请切换至派生计算点'
          : steps.some((s, i) => isTotal(s) && i !== steps.length - 1)
            ? '累计或计数必须是最后一步'
            : !derive && bool && steps.some((s) => s.kind !== 'debounce')
              ? '布尔点仅支持防抖，脉冲计数请切换至派生计算点'
              : '';
  async function run(save: boolean) {
    setBusy(true);
    clear();
    try {
      if (steps.length) {
        for (const step of steps) {
          const values = step.kind === 'curve' ? step.points.flat() : Object.values(step);
          if (values.some((v) => typeof v === 'number' && !Number.isFinite(v))) throw Error('请补全处理参数');
        }
        if (!save && (!Number.isInteger(Number(interval)) || +interval < 1 || +interval > 86400000))
          throw Error('试算间隔应为 1–86400000 的整数');
        const data = await scadaApi.previewProcessing(
          output,
          save ? [0] : inputs(samples),
          save ? 1000 : Number(interval),
        );
        if (!save) setResult(data);
      }
      if (save) apply(output);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <DialogSurface wide="full" title={'数据处理链 · ' + tag.id} cancel={close}>
      <fieldset disabled={busy} className="min-w-0">
        <div className="max-h-[64vh] overflow-auto px-5 py-4 text-xs text-zinc-300">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <select
              className={field + ' max-w-48'}
              aria-label="处理目标"
              value={derive ? 'new' : 'self'}
              onChange={(e) => {
                clear();
                setDerive(e.target.value === 'new');
                setAlternate(steps);
                setSteps(tag.processing?.length ? alternate : steps);
              }}
            >
              <option value="self" disabled={!direct}>
                当前变量
              </option>
              <option value="new">派生只读计算点</option>
            </select>
            {derive && (
              <input
                aria-label="结果变量 ID"
                value={id}
                className={field + ' max-w-60'}
                onChange={(e) => setId(e.target.value)}
              />
            )}
            <input
              aria-label="输出单位"
              placeholder="输出单位"
              value={unit}
              className={field + ' max-w-28'}
              onChange={(e) => setUnit(e.target.value)}
            />
            <span className="ml-auto">
              当前值　<span className="text-sky-300">{fmt(point?.value)}</span>
            </span>
          </div>
          <div className="grid gap-5 md:grid-cols-[1fr_46%]">
            <div className="min-w-0">
              <h3 className="mb-3 text-sm font-medium text-white">
                处理顺序　<span className="text-xs text-zinc-400">{steps.length} / 12</span>
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(names) as Step['kind'][]).map((k) => (
                  <button
                    key={k}
                    className={chip}
                    disabled={steps.length >= 12}
                    onClick={() => update([...steps, defaults[k]])}
                  >
                    + {names[k]}
                  </button>
                ))}
              </div>
              <p className="my-3 leading-5 text-sky-300">
                {derive
                  ? '读取源点工程值，保留原变量和写入设置。'
                  : tag.numeric?.scale
                    ? '先执行线性换算，再按顺序处理。'
                    : '按顺序处理输入，最后检查读取范围。'}
              </p>
              {steps.map((s, i) => (
                <section key={i} className="mt-2 rounded-lg border border-zinc-700 bg-zinc-900/70 p-3">
                  <header className="flex items-center gap-3">
                    <span className="rounded bg-sky-900/60 px-2 py-1 text-sky-300">{i + 1}</span>
                    <b className="mr-auto text-zinc-100">{names[s.kind]}</b>
                    <button
                      className="disabled:opacity-20"
                      disabled={!i}
                      aria-label={'上移步骤 ' + (i + 1)}
                      onClick={() => move(i, i - 1)}
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      className="disabled:opacity-20"
                      disabled={i === steps.length - 1}
                      aria-label={'下移步骤 ' + (i + 1)}
                      onClick={() => move(i, i + 1)}
                    >
                      <ArrowDown size={15} />
                    </button>
                    <button
                      className="hover:text-rose-300"
                      aria-label={'移除步骤 ' + (i + 1)}
                      onClick={() => update(steps.filter((_, j) => j !== i))}
                    >
                      <Trash2 size={15} />
                    </button>
                  </header>
                  <Parameters step={s} change={(next) => update(steps.map((a, j) => (i === j ? next : a)))} />
                </section>
              ))}
              {total && (
                <div className="mt-3 rounded-md bg-amber-950/30 p-3 leading-5 text-amber-200">
                  <label>
                    <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />{' '}
                    断电保持累计结果（约每秒保存）
                  </label>
                  <p>修改来源或处理参数会从累计初值重新开始。坏质量和超时期间不补算。</p>
                </div>
              )}
            </div>
            <div className="min-w-0 self-start md:sticky md:top-0">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-medium text-white">离线试算</h3>
                <span className="text-zinc-400">不写设备 · 每次从初值开始</span>
              </div>
              <label className="mt-3 block">
                样本序列（用 ? 模拟通信失败）
                <textarea
                  className={field + ' h-16 font-mono'}
                  aria-label="样本序列"
                  value={samples}
                  onChange={(e) => {
                    clear();
                    setSamples(e.target.value);
                  }}
                />
              </label>
              <div className="my-3 flex items-center gap-3">
                间隔 (ms)
                <input
                  type="number"
                  aria-label="试算间隔"
                  className={field + ' max-w-28'}
                  value={interval}
                  onChange={(e) => {
                    clear();
                    setInterval(e.target.value);
                  }}
                />
                <button
                  className={chip + ' ml-auto inline-flex items-center gap-2 text-sky-300'}
                  disabled={!!issue || !steps.length}
                  onClick={() => run(false)}
                >
                  <Play size={13} />
                  试算处理链
                </button>
              </div>
              {result.length ? (
                <Report data={result} steps={steps} />
              ) : (
                <div className="rounded-lg border border-dashed border-zinc-700 p-6 leading-6 text-zinc-400">
                  添加步骤后试算，查看输入、每步结果与质量变化。
                  <br />
                  例如，先用中值滤波去除尖峰，再用指数平滑减小波动。
                </div>
              )}
            </div>
          </div>
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-zinc-700 px-5 py-3">
          <p role="status" className="mr-auto max-h-16 overflow-auto text-xs text-amber-300">
            {error || issue || (!steps.length && tag.processing?.length ? '应用后移除当前处理链' : '')}
          </p>
          <button className={dialogCancel} onClick={close}>
            取消
          </button>
          <button disabled={!!issue} className={dialogPrimary} onClick={() => run(true)}>
            {busy ? '校验中…' : '应用到草稿'}
          </button>
        </footer>
      </fieldset>
    </DialogSurface>
  );
}
