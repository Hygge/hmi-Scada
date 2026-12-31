import { useMemo, useState, type ComponentType } from 'react';
import { FolderTree, ChevronDown, ChevronRight, Binary } from 'lucide-react';
import { useTagStore } from '../../stores/useTagStore';
import { DialogSurface, dialogCancel, dialogInput, dialogPrimary } from '../common/DialogHost';
import { isModbus } from '../../transport/protocols';
import type { TagDefinition as Tag, TagFormat } from '../../types/scada';
import { bitPoint, branches, defaults, formatted, parseLabels, wordWidth, type Branch } from './valueFormats';

const foot = 'flex justify-end gap-2 border-t border-zinc-800 px-5 py-3 text-sm';
const tip = 'rounded-lg bg-sky-950/40 p-3 text-xs leading-5 text-sky-200';
type TagProps = { tag: Tag; driver?: string; close: () => void };
export function FormatDialog({ tag, driver, apply, close }: TagProps & { apply: (t: Tag) => void }) {
  const point = useTagStore((s) => s.points[tag.id]);
  const [f, set] = useState<TagFormat>({ ...defaults, ...tag.format });
  const [raw, setRaw] = useState(
    Object.entries(f.labels)
      .map(([k, v]) => k + '=' + v)
      .join('\n'),
  );
  const labels = tag.dataType === 'bool' || tag.dataType.includes('int');
  const plcText =
    tag.scope === 'external' &&
    tag.dataType === 'string' &&
    (isModbus(driver) || ['siemens_s7', 'mitsubishi_mc', 'omron_fins'].includes(driver ?? ''));
  let error = '',
    next: TagFormat = { ...f, labels: {} };
  try {
    if (!f.timeUnit && labels && raw.trim()) next.labels = parseLabels(raw, tag, driver);
    if (f.timeUnit && tag.numeric?.scale) error = '请先关闭量程换算';
  } catch (e) {
    error = (e as Error).message;
  }
  const preview = point?.value == null ? '暂无数据' : (formatted(next, point.value) ?? String(point.value));
  return (
    <DialogSurface title={'变量格式 · ' + tag.id} wide cancel={close}>
      <div className="grid gap-4 p-5 text-sm">
        {plcText && (
          <label>
            PLC 字符编码
            <select
              aria-label="PLC 字符编码"
              className={dialogInput}
              value={f.encoding}
              onChange={(e) => set({ ...f, encoding: e.target.value as TagFormat['encoding'] })}
            >
              <option value="utf8">UTF-8</option>
              <option value="gbk">GBK · 简体中文</option>
              <option value="ascii">ASCII</option>
            </select>
            <p className="mt-1 text-xs text-zinc-400">
              容量由地址 {tag.address} 指定。Modbus、MC 和 FINS 按字，S7
              按字节。编码后超长或含不可编码字符会拒绝写入。
            </p>
          </label>
        )}
        {tag.dataType !== 'bool' && (
          <label>
            时间转换
            <select
              className={dialogInput}
              aria-label="时间转换"
              value={f.timeUnit}
              onChange={(e) => set({ ...f, timeUnit: e.target.value as TagFormat['timeUnit'] })}
            >
              <option value="">保持原值</option>
              {labels ? (
                <>
                  <option value="s">Unix 时间戳 · 秒</option>
                  <option value="ms">Unix 时间戳 · 毫秒</option>
                </>
              ) : (
                <option value="iso">ISO 8601 日期文本</option>
              )}
            </select>
          </label>
        )}
        {f.timeUnit ? (
          <>
            <label>
              <input type="checkbox" checked={f.utc} onChange={(e) => set({ ...f, utc: e.target.checked })} /> 按
              UTC 显示和输入（默认使用本机时区）
            </label>
            <p className={tip}>
              时间转换用于显示和调试输入。计算、报警和归档继续使用原值。启用时间转换后清除原有枚举。
            </p>
          </>
        ) : (
          labels && (
            <label>
              枚举与状态文本
              <textarea
                aria-label="枚举与状态文本"
                className={dialogInput + ' mt-2 h-36 font-mono'}
                placeholder={tag.dataType === 'bool' ? '0=停止\n1=运行' : '0=停止\n1=运行\n2=故障'}
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
              <p className="mt-1 text-xs text-zinc-400">
                每行填写 数字=状态文本。布尔使用 0 和 1。未匹配的值按原值显示。
              </p>
            </label>
          )
        )}
        <div className={tip}>
          当前值　{String(point?.value ?? '—')}　→　{preview}
        </div>
        {error && (
          <p role="alert" className="text-rose-300">
            {error}
          </p>
        )}
      </div>
      <footer className={foot}>
        <button
          className={dialogCancel + ' mr-auto'}
          onClick={() => {
            setRaw('');
            set(defaults);
          }}
        >
          恢复默认
        </button>
        <button className={dialogCancel} onClick={close}>
          取消
        </button>
        <button
          className={dialogPrimary}
          disabled={!!error}
          onClick={() =>
            apply({
              ...tag,
              format:
                next.encoding === 'utf8' && !next.timeUnit && !Object.keys(next.labels).length ? undefined : next,
            })
          }
        >
          应用到点表
        </button>
      </footer>
    </DialogSurface>
  );
}
export function BitDialog({ tag, driver, close, preview }: TagProps & { preview: (tags: Tag[]) => void }) {
  const width = wordWidth(tag, driver);
  const bits = Array.from({ length: width }, (_, i) => i);
  const [base, setBase] = useState(tag.id + '.Bit');
  const [picked, setPicked] = useState(new Set(bits));
  const [names, setNames] = useState<Record<number, string>>({});
  const pt = useTagStore((s) => s.points[tag.id]);
  let raw: bigint | undefined;
  try {
    if (pt?.quality === 'good' && pt.value != null) raw = BigInt(pt.value);
  } catch {
    raw = undefined;
  }
  return (
    <DialogSurface wide title={'位域拆分 · ' + tag.id} cancel={close}>
      <div className="grid gap-3 p-5 text-sm">
        <p className={tip}>
          每位生成一个只读计算点。位 0 为最低位，共享源变量的采集结果和质量，支持单独绑定画面、报警和归档。
        </p>
        <label>
          目标数组名称
          <input
            aria-label="目标数组名称"
            className={dialogInput}
            value={base}
            onChange={(e) => setBase(e.target.value)}
          />
        </label>
        <div className="flex gap-4 text-xs text-sky-300">
          <span className="mr-auto text-zinc-300">
            {width} 位 · 已选 {picked.size}
          </span>
          <button onClick={() => setPicked(new Set(bits))}>全选</button>
          <button onClick={() => setPicked(new Set())}>清空</button>
        </div>
        <div className="grid max-h-[42vh] grid-cols-2 gap-2 overflow-auto">
          {bits.map((i) => (
            <div key={i} className="flex items-center gap-2 rounded bg-zinc-900 px-2 py-1.5 text-xs">
              <label className="flex w-14 items-center gap-1">
                <input
                  type="checkbox"
                  aria-label={'选择位 ' + i}
                  checked={picked.has(i)}
                  onChange={(e) => {
                    const n = new Set(picked);
                    if (e.target.checked) n.add(i);
                    else n.delete(i);
                    setPicked(n);
                  }}
                />
                位 {i}
              </label>
              <span className="text-sky-300">{raw === undefined ? '—' : String((raw >> BigInt(i)) & 1n)}</span>
              <input
                className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5"
                aria-label={'位名称 ' + i}
                placeholder={base + '[' + i + ']'}
                value={names[i] ?? ''}
                onChange={(e) => setNames({ ...names, [i]: e.target.value })}
              />
            </div>
          ))}
        </div>
      </div>
      <footer className={foot}>
        <button className={dialogCancel} onClick={close}>
          取消
        </button>
        <button
          disabled={!picked.size || !base.trim()}
          className={dialogPrimary}
          onClick={() =>
            preview(bits.filter((i) => picked.has(i)).map((i) => bitPoint(tag, base.trim(), i, names[i] ?? '')))
          }
        >
          预览 {picked.size} 个位变量
        </button>
      </footer>
    </DialogSurface>
  );
}

type Cells = ComponentType<{ tag: Tag; isUnsaved: boolean }>;
export function MemberTree({
  rows,
  dirty,
  close,
  Debug,
}: {
  rows: Tag[];
  dirty: Set<string>;
  close: () => void;
  Debug: Cells;
}) {
  const [query, setQuery] = useState('');
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const tree = useMemo(
    () =>
      branches(
        rows.filter((t) =>
          (t.id + ' ' + t.name + ' ' + t.description).toLowerCase().includes(query.trim().toLowerCase()),
        ),
      ),
    [query, rows],
  );
  const lines: { node: Branch; depth: number }[] = [];
  function walk(b: Branch, depth: number) {
    for (const node of b.children.values()) {
      lines.push({ node, depth });
      if (!folded.has(node.path)) walk(node, depth + 1);
    }
  }
  walk(tree, 0);
  return (
    <DialogSurface wide="full" title="变量树 · 在线调试" cancel={close}>
      <div className="flex items-center gap-4 px-5 py-4 text-xs">
        <input
          className={dialogInput + ' flex-1'}
          placeholder="搜索 ID、数组下标、名称和描述"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setFolded(new Set());
          }}
        />
        <span className="text-zinc-400">当前列表 {rows.length} 点</span>
        <button className="text-sky-300" onClick={() => setFolded(new Set())}>
          全部展开
        </button>
        <button className="text-sky-300" onClick={() => setFolded(new Set([...tree.children.keys()]))}>
          收起根节点
        </button>
      </div>
      <div className="mx-5 mb-4 max-h-[60vh] overflow-auto rounded-lg border border-zinc-700">
        <table className="w-full text-left text-xs [&_th]:p-3 [&_td]:py-2">
          <thead className="sticky top-0 bg-zinc-800 text-zinc-400">
            <tr>
              <th>层级 / 名称</th>
              <th>类型</th>
              <th>地址 / 表达式</th>
              <th>实时值</th>
              <th>质量</th>
              <th>调试写入</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(({ node, depth }) => {
              const t = node.tag,
                has = !!node.children.size,
                closed = folded.has(node.path);
              return (
                <tr
                  key={node.path}
                  className={'border-t border-zinc-800 ' + (has ? 'bg-sky-950/30' : 'bg-zinc-950/30')}
                >
                  <td colSpan={t ? 1 : 6} style={{ paddingLeft: 12 + depth * 18 }} title={node.path}>
                    <button
                      disabled={!has}
                      aria-expanded={has ? !closed : undefined}
                      onClick={() => {
                        const set = new Set(folded);
                        if (closed) set.delete(node.path);
                        else set.add(node.path);
                        setFolded(set);
                      }}
                      className={
                        'flex items-center gap-1.5 whitespace-nowrap ' + (has ? 'text-sky-300' : 'text-zinc-200')
                      }
                    >
                      {has ? (
                        <>
                          {closed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                          <FolderTree size={14} />
                        </>
                      ) : (
                        <Binary size={14} />
                      )}
                      {node.name}
                      {t && t.name !== t.id && <span className="text-zinc-400">{t.name}</span>}
                      {has && <small className="text-zinc-400">{node.children.size}</small>}
                    </button>
                  </td>
                  {t && (
                    <>
                      <td className="px-3 text-zinc-400">{t.dataType}</td>
                      <td className="max-w-48 break-all px-3 font-mono">{t.expression || t.address}</td>
                      <Debug tag={t} isUnsaved={dirty.has(t.id)} />
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!lines.length && <p className="p-6 text-center text-zinc-400">没有匹配的成员</p>}
      </div>
      <footer className={foot}>
        <span className="mr-auto text-xs text-amber-300">调试写入会发送真实命令。请核对工程、变量和反馈。</span>
        <button className={dialogCancel} onClick={close}>
          关闭
        </button>
      </footer>
    </DialogSurface>
  );
}
