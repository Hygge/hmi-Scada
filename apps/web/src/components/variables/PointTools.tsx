import { useEffect, useMemo, useState } from 'react';
import { dialogCancel, dialogPrimary, DialogSurface } from '../common/DialogHost';
import { scadaApi, type Inspection } from '../../transport/api';
import { isModbus, isReadOnlyAddress } from '../../transport/protocols';
import type { TagDefinition as Tag, DeviceConfig as Device } from '../../types/scada';
import { changes, issue, kinds } from './workbook';
import { incrementTrailingNumber, isSmart, nextAddress, remap } from './sequences';
import { modes } from './AcquisitionDialog';

export function PointTools(p: Props) {
  const { panel } = p;
  const [draft, setDraft] = useState<Tag[]>();
  if ('ids' in panel) return <Impact {...p} panel={panel} />;
  if ('items' in panel) return <Preview {...p} items={panel.items} />;
  return (
    <>
      <Builder {...p} panel={panel} preview={setDraft} hidden={!!draft} />
      {draft && <Preview {...p} items={draft} back={() => setDraft(undefined)} />}
    </>
  );
}
function Impact({
  panel,
  rows,
  dirty,
  deleted,
  close,
  commit,
  show,
}: Props & { panel: Extract<Panel, { ids: string[] }> }) {
  const scan = panel.kind === 'scan',
    del = panel.kind === 'delete';
  const [result, setResult] = useState<Inspection>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [query, setQuery] = useState('');
  const byId = useMemo(() => new Map(rows.map((t) => [t.id, t])), [rows]);
  useEffect(() => {
    let live = true;
    inspectDraft(rows, dirty, deleted, [], panel.ids, del)
      .then((data) => {
        if (live) setResult(data);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [panel, del, rows, dirty, deleted]);
  const hits = result?.conflicts ?? [],
    refs = result?.refs ?? [];
  const match = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());
  const ids = [...new Set(hits.flatMap((h) => [h.id, h.other]))];
  const canApply = !!result && !busy && (!del || refs.length === 0);
  const info = (id: string) => {
    const t = byId.get(id);
    return id + '   ' + (t?.address || '') + ' · ' + (t?.dataType ?? '');
  };
  return (
    <DialogSurface
      wide="full"
      title={scan ? '地址冲突检测' : del ? '删除前影响分析' : '重命名变量 · 全工程引用'}
      tone={del ? 'danger' : 'form'}
      cancel={close}
    >
      <div className="mt-4 flex items-center gap-4 px-5 text-sm">
        <strong className="min-w-0 flex-1 break-all">
          {scan
            ? '全工程 ' + rows.length + ' 个变量'
            : del
              ? (panel.device ? '设备 ' + panel.device.name + ' · ' : '') +
                '拟删除 ' +
                panel.ids.length +
                ' 个变量'
              : panel.ids[0] + ' → ' + panel.next}
        </strong>
        <span className={del && refs.length ? 'text-rose-300' : 'text-blue-300'}>
          {!result
            ? '正在检查…'
            : scan
              ? hits.length + ' 处冲突 · ' + ids.length + ' 个变量'
              : refs.length + ' 处引用 · ' + refs.filter((r) => r.write).length + ' 处写入'}
        </span>
        <div className="w-52">
          <input
            className={field}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选 ID 或位置"
          />
        </div>
      </div>
      {!!result?.affected?.length && (
        <p className="mx-5 mt-3 max-h-20 overflow-auto text-xs text-amber-200">
          受影响的计算变量（含间接依赖） · {result.affected.join('、')}
        </p>
      )}
      {del && (
        <details className="mx-5 mt-3 text-xs text-zinc-300">
          <summary className="cursor-pointer">
            查看待删除清单 · {panel.ids.filter((id) => byId.get(id)?.retain).length} 个保持值将清除 ·{' '}
            {panel.ids.filter((id) => byId.get(id)?.archive).length} 个归档点
          </summary>
          <p className="mt-2 max-h-24 overflow-auto break-all">{panel.ids.join('、')}</p>
        </details>
      )}
      <div className={box + ' max-h-[43vh]'}>
        {scan
          ? hits
              .filter((h) => match(info(h.id) + info(h.other) + h.reason))
              .map((h, i) => (
                <div key={i} className={rowStyle + ' grid-cols-[94px_1fr_1fr_1fr_80px]'}>
                  <b className="text-amber-300">{h.reason}</b>
                  <span>{byId.get(h.id)?.deviceId}</span>
                  <span>{info(h.other)}</span>
                  <span>{info(h.id)}</span>
                  <span className={h.writable ? 'text-rose-300' : 'text-zinc-500'}>
                    {h.writable ? '涉及写入' : '均只读'}
                  </span>
                </div>
              ))
          : refs
              .filter((r) => match(r.location + r.tagId))
              .map((r, i) => (
                <div key={i} className={rowStyle + ' grid-cols-[74px_1fr_3fr]'}>
                  <span className={r.write ? 'text-amber-300' : 'text-sky-300'}>{r.write ? '写入' : '读取'}</span>
                  <span>{r.tagId}</span>
                  <span>{r.location}</span>
                </div>
              ))}
        {result && !(scan ? hits : refs).length && (
          <p className="py-8 text-center text-zinc-400">
            {scan ? '未发现已解析地址冲突' : '未发现其他配置引用这些变量'}
          </p>
        )}
      </div>
      <div className="px-5 pb-4 text-xs leading-6 text-zinc-400">
        {scan
          ? '按设备、从站、存储区和实际位范围比较。共享地址请核实写入风险。'
          : del
            ? refs.length
              ? '存在外部引用，删除已锁定。请先解除以上绑定或将依赖变量一并勾选。'
              : '仅移除配置，历史数据保留。'
            : '确认后立即备份并更新工程。历史记录、旧版本和账户权限仍使用原 ID。'}
        {!scan && <p>脚本仅匹配可识别的固定 ID。请另行检查动态拼接、外部客户端和访问授权。</p>}
        {(error || (scan && result?.problem)) && <p className="text-rose-300">{error || result?.problem}</p>}
      </div>
      <footer className={foot}>
        <button className={dialogCancel} onClick={close}>
          {scan ? '关闭' : '取消'}
        </button>
        {scan ? (
          <button disabled={!ids.length} className={dialogPrimary} onClick={() => show(ids)}>
            只看冲突变量
          </button>
        ) : (
          <button
            className={del ? dialogPrimary + ' bg-rose-700' : dialogPrimary}
            disabled={!canApply}
            onClick={async () => {
              setBusy(true);
              try {
                await commit(result!.revision);
              } catch (e) {
                setError(String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {del ? (panel.device ? '删除设备及变量' : '从草稿删除') : '确认联动改名'}
          </button>
        )}
      </footer>
    </DialogSurface>
  );
}
export type Filter = Partial<
  Record<
    | 'scope'
    | 'deviceId'
    | 'groupName'
    | 'dataType'
    | 'acquisitionMode'
    | 'archive'
    | 'state'
    | 'unit'
    | 'address'
    | 'quality',
    string
  >
>;
export function Advanced({
  rows,
  devices,
  value,
  apply,
  close,
}: {
  rows: Tag[];
  devices: Map<string, Device>;
  value: Filter;
  apply: (f: Filter) => void;
  close: () => void;
}) {
  const [f, set] = useState(value);
  function select(k: keyof Filter, title: string, list: Record<string, string>) {
    return (
      <label>
        {title}
        <select
          aria-label={title}
          className={field}
          value={f[k] ?? ''}
          onChange={(e) => set({ ...f, [k]: e.target.value })}
        >
          <option value="">全部</option>
          {Object.entries(list).map(([id, text]) => (
            <option key={id} value={id}>
              {text}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <DialogSurface wide title="高级筛选" cancel={close}>
      <div className="grid grid-cols-2 gap-4 p-5 text-xs leading-6 text-zinc-300">
        {select('scope', '变量范围', {
          external: '外部',
          internal: '内部',
          calculated: '计算',
          shared: '共享',
          system: '系统',
        })}
        {select('deviceId', '设备', Object.fromEntries([...devices].map(([id, d]) => [id, d.name])))}
        {select('groupName', '变量组', {
          '-': '未分组',
          ...Object.fromEntries(
            rows.filter((t) => t.groupName && t.groupName !== '-').map((t) => [t.groupName, t.groupName]),
          ),
        })}
        {select('dataType', '精确类型', Object.fromEntries(kinds.map((k) => [k, k])))}
        {select('acquisitionMode', '采集模式', modes)}
        {select('quality', '实时质量', { good: '正常', bad: '异常', uncertain: '不确定', missing: '暂无数据' })}
        {select('archive', '归档状态', { true: '已启用', false: '未启用' })}
        {select('state', '配置状态', {
          dirty: '待保存',
          scale: '工程量换算',
          processing: '数据处理链',
          feedback: '写入反馈',
          retain: '保持值',
          udt: '结构体成员',
        })}
        {(['unit', 'address'] as const).map((k) => (
          <label key={k}>
            {k === 'unit' ? '单位包含' : '地址包含'}
            <input className={field} value={f[k] ?? ''} onChange={(e) => set({ ...f, [k]: e.target.value })} />
          </label>
        ))}
      </div>
      <footer className={foot}>
        <button className={dialogCancel} onClick={() => set({})}>
          清空条件
        </button>
        <button className={dialogPrimary} onClick={() => apply(f)}>
          应用筛选
        </button>
      </footer>
    </DialogSurface>
  );
}
export function matches(t: Tag, f: Filter, dirty: boolean, quality?: string) {
  for (const k of ['scope', 'deviceId', 'dataType', 'acquisitionMode'] as const)
    if (f[k] && t[k] !== f[k]) return false;
  for (const k of ['address', 'unit'] as const)
    if (f[k] && !t[k].toLowerCase().includes(f[k]!.trim().toLowerCase())) return false;
  if (
    (f.groupName && (t.groupName || '-') !== f.groupName) ||
    (f.quality && (quality ?? 'missing') !== f.quality) ||
    (f.archive && String(t.archive) !== f.archive)
  )
    return false;
  return (
    !f.state ||
    !!(
      {
        dirty,
        scale: t.numeric?.scale || t.processing?.some(s=>s.kind==='curve'),
        processing: t.processing?.length,
        feedback: t.acquisition?.feedback,
        retain: t.retain,
        udt: t.udtName,
      } as Record<string, unknown>
    )[f.state]
  );
}
const field =
  'h-8 rounded border border-zinc-700 bg-[#121419] px-2 text-xs text-zinc-100 focus:border-blue-500 min-w-0 w-full';
const box = 'mx-5 my-4 overflow-auto rounded-lg border border-zinc-700/80 bg-black/15 text-xs';
const foot = 'flex flex-wrap items-center justify-end gap-2 border-t border-zinc-700/70 px-5 py-3 text-sm';
const rowStyle = 'grid items-center gap-3 border-b border-zinc-800 px-3 py-2.5 break-all last:border-0';
const grid = 'grid-cols-[20px_74px_1fr_1.2fr_2fr]';
export type Panel =
  | { kind: 'generate' | 'copy'; sources: Tag[]; device?: Device; group?: string }
  | { kind: 'excel' | 'duplicate' | 'bits'; items: Tag[] }
  | { kind: 'delete' | 'rename' | 'scan'; ids: string[]; next?: string; device?: Device };
type Props = {
  panel: Panel;
  rows: Tag[];
  devices: Map<string, Device>;
  dirty: Set<string>;
  deleted: Set<string>;
  projectId: string;
  close: () => void;
  stage: (items: Tag[]) => void;
  commit: (revision: string) => Promise<void>;
  show: (ids: string[]) => void;
};
export function inspectDraft(
  rows: Tag[],
  dirty: Set<string>,
  deleted: Set<string>,
  extra: Tag[] = [],
  ids: string[] = [],
  deleting = false,
) {
  const tags = new Map(rows.filter((t) => dirty.has(t.id)).map((t) => [t.id, t]));
  for (const t of extra) tags.set(t.id, t);
  const removed = [...deleted].filter((id) => !tags.has(id));
  const pending = [...tags.values()];
  if (new Blob([JSON.stringify({ tags: pending, removed, ids, deleting })]).size > 2097000)
    throw Error('本次变更超过 2 MB，请先保存已有草稿，或分批导入');
  return scadaApi.inspectTags(pending, removed, ids, deleting);
}
function startAddress(d: Device | undefined, k: string) {
  const p = d?.driverType,
    b = k === 'bool',
    s = k === 'string';
  if (!d) return '';
  if (p === 'siemens_s7') {
    const smart = isSmart(d.config);
    return (
      (smart ? 'V' : 'DB1.DB') +
      (b ? (smart ? '0.0' : 'X0.0') : s ? 'S0/20' : k.endsWith('64') ? 'L0' : k.endsWith('16') ? 'W0' : 'D0')
    );
  }
  if (p === 'mitsubishi_mc') return b ? 'M0' : s ? 'D0/8' : 'D0';
  if (p === 'omron_fins') return b ? 'CIO0.00' : s ? 'DM0/8' : 'DM0';
  if (p === 'opc_ua') return 'ns=2;s=Tag001';
  if (p === 'mqtt') return 'plant/tag001';
  return (b ? 'coil:' : 'hr:') + String(isModbus(p) ? (d.config.baseAddr ?? 0) : 0) + (s ? '/8' : '');
}

function Builder({
  panel,
  devices,
  projectId,
  preview,
  close,
  hidden,
}: {
  hidden: boolean;
  panel: Extract<Panel, { sources: Tag[] }>;
  devices: Map<string, Device>;
  projectId: string;
  preview: (items: Tag[]) => void;
  close: () => void;
}) {
  const { sources } = panel,
    copy = panel.kind === 'copy',
    src = sources[0];
  const [device, setDevice] = useState(
    (copy
      ? [...devices.values()].find((d) => !sources.some((t) => t.deviceId === d.id))?.id
      : (panel.device?.id ?? src?.deviceId)) ??
      devices.keys().next().value ??
      'internal',
  );
  const d = devices.get(device);
  const [kind, setKind] = useState<Tag['dataType']>(src?.dataType ?? 'float32');
  const [count, setCount] = useState('10'),
    [step, setStep] = useState(copy ? '0' : '1');
  const [prefix, setPrefix] = useState(copy ? device + '.' : src ? incrementTrailingNumber(src.id) : 'TAG001');
  const [name, setName] = useState(''),
    [group, setGroup] = useState(panel.group ?? (copy ? '' : (src?.groupName ?? '')));
  const [base, setBase] = useState(copy ? '' : src ? nextAddress(src, 1, d) : startAddress(d, kind));
  const [error, setError] = useState('');
  const [write, setWrite] = useState(false);
  const [array, setArray] = useState(false);
  if (hidden) return null;
  const create = () => {
    const n = copy ? sources.length : Number(count),
      stride = Number(step);
    if (
      !Number.isInteger(n) ||
      n < 1 ||
      n > 2000 ||
      !Number.isSafeInteger(stride) ||
      stride < (copy ? 0 : 1) ||
      stride > 1000000
    )
      return setError('数量为 1–2000，步长须为正整数，复制时可为 0。');
    if (!prefix.trim() || (!copy && d && !base.trim())) return setError('请填写 ID 和外部变量起始地址');
    if (src && !d) return setError('请选择有效的目标设备');
    if (copy && (!d || sources.some((s) => s.deviceId === device))) return setError('请选择不同于来源的目标设备');
    if (
      copy &&
      !base &&
      sources.some((s) => {
        const p = devices.get(s.deviceId)?.driverType;
        return p !== d?.driverType && !(isModbus(p) && isModbus(d?.driverType));
      })
    )
      return setError('不同协议请指定目标起始地址，并在预览中逐行核对');
    const ids = new Map(sources.map((t) => [t.id, prefix.trim() + t.id]));
    const list: Tag[] = [];
    for (let i = 0; i < n; i++) {
      const seed = copy ? sources[i] : src;
      const id = copy
        ? ids.get(seed.id)!
        : array
          ? prefix.trim() + '[' + i + ']'
          : incrementTrailingNumber(prefix.trim(), i);
      const type = copy ? seed.dataType : kind;
      const common: Tag = seed
        ? remap(seed, copy ? ids : new Map([[seed.id, id]]))
        : {
            id,
            projectId,
            name: id,
            scope: d ? 'external' : device,
            deviceId: device,
            dataType: type,
            groupName: '',
            address: '',
            description: '',
            unit: '',
            writable: false,
            archive: false,
            minValue: null,
            maxValue: null,
            deadband: 0,
            acquisitionMode: 'service',
            byteOrder: 'device',
            pollIntervalMs: 1000,
          };
      const t: Tag = {
        ...common,
        id,
        deviceId: device,
        scope: d ? 'external' : device,
        name: copy ? seed.name : name.trim() ? incrementTrailingNumber(name.trim(), i) : id,
        groupName: group.trim() || (copy ? seed.groupName : ''),
        address: base.trim() || seed?.address || '',
        dataType: type,
        udtName: null,
      };
      if (d) {
        if (copy && base && i) t.address = nextAddress(list[i - 1], stride || 1, d);
        else t.address = nextAddress(t, copy ? (base ? 0 : stride) : i * stride, d);
        if ((!copy || base) && i > 0 && t.address === list[i - 1].address)
          return setError('地址无法递增，请检查格式或使用 Excel 指定每行地址');
      }
      t.writable = (copy ? seed.writable : write) && !isReadOnlyAddress(d?.driverType, t.address);
      if (!t.writable && t.acquisition) t.acquisition = { ...t.acquisition, writeWhen: '', feedback: null };
      list.push(t);
    }
    preview(list);
  };
  const input = (title: string, value: string, set: (s: string) => void, hint = '') => (
    <label>
      {title}
      <input
        aria-label={title}
        className={field}
        value={value}
        onChange={(e) => set(e.target.value)}
        placeholder={hint}
      />
    </label>
  );
  return (
    <DialogSurface wide title={copy ? '跨设备复制' : '批量创建变量'} cancel={close}>
      <div className="grid grid-cols-2 gap-4 p-5 text-xs leading-6 text-zinc-300">
        <label>
          目标设备
          <select
            className={field}
            aria-label="目标设备"
            value={device}
            onChange={(e) => {
              const id = e.target.value;
              setDevice(id);
              setBase(copy ? '' : startAddress(devices.get(id), kind));
              if (copy) setPrefix(id + '.');
            }}
          >
            {[...devices.values()].map((dev) => (
              <option key={dev.id} value={dev.id}>
                {dev.name} · {dev.driverType}
              </option>
            ))}
            {!copy && !src && (
              <>
                <option value="internal">内部变量</option>
                <option value="shared">共享变量</option>
              </>
            )}
          </select>
        </label>
        {input('变量组', group, setGroup, copy ? '留空沿用原组' : '未分组')}
        {input(copy ? '目标 ID 前缀' : array ? '数组名称' : '首个变量 ID', prefix, setPrefix)}
        {!copy ? (
          input('首个变量名称', name, setName, '留空跟随 ID')
        ) : (
          <p>已选 {sources.length} 个外部变量。选中点之间的采集条件和反馈引用随副本更新。</p>
        )}
        {!copy && (
          <>
            <label>
              数据类型
              <select
                className={field}
                value={kind}
                disabled={!!src}
                onChange={(e) => {
                  setKind(e.target.value as Tag['dataType']);
                  setBase(startAddress(d, e.target.value));
                }}
              >
                {kinds
                  .filter((k) => k !== 'struct')
                  .map((k) => (
                    <option key={k}>{k}</option>
                  ))}
              </select>
            </label>
            {input('创建数量', count, setCount)}
            <label className="col-span-2">
              <input type="checkbox" checked={array} onChange={(e) => setArray(e.target.checked)} /> 创建数组 ·{' '}
              {prefix.trim() || 'Tag'}[0] … {prefix.trim() || 'Tag'}[{Math.max(0, Number(count) - 1) || 0}]
            </label>
          </>
        )}
        {d && (
          <>
            {input('起始地址', base, setBase, copy ? '留空沿用源地址' : '')}
            {input(copy && !base ? '地址偏移（变量宽度）' : '地址步长（变量宽度）', step, setStep)}
          </>
        )}
        {!copy && (
          <label>
            <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} />{' '}
            允许写入（只读区自动关闭）
          </label>
        )}
        <p className="col-span-2 rounded-md bg-sky-950/40 px-3 py-2 text-sky-200">
          {copy
            ? '指定起始地址时按列表顺序连续分配，步长 0 按 1 处理。仅复制点表配置，独立报警和归档组不复制。'
            : (src ? '使用 ' + src.id + ' 的类型与采集配置。' : '') +
              '编号保留前导零。步长 1 按数据宽度排列，位号自动进位。'}
        </p>
        {error && <p className="col-span-2 text-rose-300">{error}</p>}
      </div>
      <footer className={foot}>
        <button className={dialogCancel} onClick={close}>
          取消
        </button>
        <button className={dialogPrimary} onClick={create}>
          预览点表
        </button>
      </footer>
    </DialogSurface>
  );
}

function Preview({ items, back, ...p }: Props & { items: Tag[]; back?: () => void }) {
  const excel = p.panel.kind === 'excel';
  const current = useMemo(() => new Map(p.rows.map((t) => [t.id, t])), [p.rows]);
  const [draft, setDraft] = useState(items);
  const lines = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of draft) counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
    return draft.map((t, i) => {
      const old = current.get(t.id),
        diff = old ? changes(old, t) : [];
      const error =
        counts.get(t.id)! > 1
          ? '批次内重复 ID'
          : old && !excel
            ? 'ID 已存在'
            : p.deleted.has(t.id)
              ? 'ID 已在草稿删除'
              : (old?.scope === 'system' || t.scope === 'system') && (diff.length || !old)
                ? '系统点不可修改'
                : issue(t, p.devices);
      return { t, i, error, diff, status: error ? '异常' : old ? (diff.length ? '修改' : '未变') : '新增' };
    });
  }, [draft, current, excel, p.deleted, p.devices]);
  const [pick, setPick] = useState(() => new Set(lines.filter((l) => l.status === '新增').map((l) => l.i)));
  const [status, setStatus] = useState(''),
    [page, setPage] = useState(0);
  const filtered = lines.filter((l) => !status || l.status === status);
  if (excel) filtered.sort((a, b) => Number(a.status === '未变') - Number(b.status === '未变'));
  const selected = lines.filter((l) => pick.has(l.i) && !l.error && l.status !== '未变');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const stage = async () => {
    setBusy(true);
    try {
      const list = selected.map((l) => l.t);

      const check = await inspectDraft(p.rows, p.dirty, p.deleted, list);
      if (check.problem) throw Error(check.problem);
      const ids = new Set(list.map((t) => t.id));
      const hits = check.conflicts.filter((h) => ids.has(h.id) || ids.has(h.other));
      if (hits.length) {
        const { dialogs } = await import('../common/dialogs');
        if (
          !(await dialogs.decide(
            '发现 ' +
              hits.length +
              ' 处地址冲突，仍应用到草稿？\n' +
              hits
                .slice(0, 20)
                .map((h) => h.id + ' ↔ ' + h.other + ' · ' + h.reason + (h.writable ? ' · 涉及写入' : ''))
                .join('\n'),
          ))
        )
          return;
      }
      p.stage(list);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <DialogSurface
      wide="full"
      title={
        (excel
          ? 'Excel 导入'
          : p.panel.kind === 'copy'
            ? '跨设备复制'
            : p.panel.kind === 'bits'
              ? '位域拆分'
              : '批量创建') + ' · 差异预览'
      }
      cancel={p.close}
    >
      <div className="mt-4 flex flex-wrap items-center gap-2 px-5 text-xs">
        {['', '新增', '修改', '未变', '异常'].map((s) => (
          <button
            key={s}
            onClick={() => {
              setStatus(s);
              setPage(0);
            }}
            className={'rounded px-3 py-1.5 ' + (status === s ? 'bg-blue-600' : 'bg-zinc-800')}
          >
            {s || '全部'} {lines.filter((l) => !s || l.status === s).length}
          </button>
        ))}
        <span className="ml-auto text-zinc-400">
          {excel ? '默认只选新增项，未列出的旧点保持不变' : '核对目标地址和写入权限，可直接修改地址'}
        </span>
        <button
          className="text-blue-300"
          onClick={() => setPick(new Set(lines.filter((l) => !l.error && l.status !== '未变').map((l) => l.i)))}
        >
          全选可用变更
        </button>
        <button onClick={() => setPick(new Set())}>清空</button>
      </div>
      <div className={box + ' max-h-[48vh]'}>
        <div className={rowStyle + ' ' + grid + ' sticky top-0 bg-[#292c35] text-zinc-400'}>
          <span />
          <span>状态</span>
          <span>变量 ID</span>
          <span>目标设备 / 地址</span>
          <span>变更内容</span>
        </div>
        {filtered.slice(page * 80, page * 80 + 80).map(({ t, i, diff, status, error }) => (
          <div key={i} className={rowStyle + ' ' + grid}>
            <input
              type="checkbox"
              aria-label={'选择 ' + t.id}
              disabled={!!error || status === '未变'}
              checked={pick.has(i) && !error && status !== '未变'}
              onChange={(e) => {
                const n = new Set(pick);
                if (e.target.checked) n.add(i);
                else n.delete(i);
                setPick(n);
              }}
            />
            <span
              className={
                error
                  ? 'text-rose-400'
                  : status === '新增'
                    ? 'text-emerald-300'
                    : status === '修改'
                      ? 'text-amber-300'
                      : 'text-zinc-500'
              }
            >
              {status}
            </span>
            <div>
              {t.id}
              <div className="mt-1 text-zinc-500">{t.name}</div>
            </div>
            <div>
              {t.deviceId}
              {!excel && t.scope === 'external' ? (
                <input
                  aria-label={'地址 ' + t.id}
                  className={field}
                  value={t.address}
                  onChange={(e) =>
                    setDraft((d) => d.map((x, k) => (i === k ? { ...t, address: e.target.value } : x)))
                  }
                />
              ) : (
                <div className="font-mono text-blue-300">{t.address}</div>
              )}
            </div>
            <div className={'whitespace-pre-wrap ' + (error ? 'text-rose-300' : 'text-zinc-300')}>
              {error ||
                diff.join('\n') ||
                [t.dataType, t.writable ? '读写' : '只读', t.groupName, t.unit].filter(Boolean).join(' · ')}
            </div>
          </div>
        ))}
      </div>
      {error && <p className="px-5 pb-3 text-xs text-rose-300">{error}</p>}
      <footer className={foot}>
        <span className="mr-auto text-xs text-zinc-400">已选 {selected.length} 项 · 先校验，再应用到草稿</span>
        {filtered.length > 80 && (
          <>
            <button disabled={!page} onClick={() => setPage(page - 1)}>
              上一页
            </button>
            {page + 1}/{Math.ceil(filtered.length / 80)}
            <button disabled={(page + 1) * 80 >= filtered.length} onClick={() => setPage(page + 1)}>
              下一页
            </button>
          </>
        )}
        {back && (
          <button className={dialogCancel} onClick={back}>
            返回设置
          </button>
        )}
        <button className={dialogCancel} onClick={p.close}>
          取消
        </button>
        <button className={dialogPrimary} disabled={!selected.length || busy} onClick={stage}>
          应用到草稿
        </button>
      </footer>
    </DialogSurface>
  );
}
