import { remapAnchors } from '../workbench/connections';
import { isMachine } from '../symbols/machineCatalog';
import { dialogs } from '../common/dialogs';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useEditorStore } from '../../stores/useEditorStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import type { CanvasNode, DeviceField, DeviceTemplate, Project } from '../../types/scada';
import { DeviceGraphic } from './DeviceGraphic';
import { bindingError, deviceToken, fromSelection, labelToken, nodeTags, prefixOf, presets, resolveId, resolveNodes, roles, writesFor } from './templates';

export interface DeviceRequest {
  master?: DeviceTemplate;
  selection?: CanvasNode[];
  instance?: CanvasNode;
  position?: { x: number; y: number };
  edit?: boolean;
}

const input = 'min-w-0 w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100 focus:border-blue-500';
const button = 'rounded border border-zinc-700 bg-zinc-800 px-2 py-1 hover:bg-zinc-700 disabled:opacity-40';
const primary = 'rounded bg-blue-600 px-3 py-1.5 text-white hover:bg-blue-500 disabled:opacity-40';

export function library(project: Project) {
  const saved = project.settings.deviceTemplates ?? [];
  return [...saved, ...presets.filter(p => !saved.some(t => p.id === t.id))];
}

async function persist(project: Project, id: string, master?: DeviceTemplate) {
  const store = useProjectStore.getState();
  const current = store.projects.find(p => p.id === project.id);
  if (!current || store.activeProjectId !== project.id) throw Error('工程已切换');
  const others = (current.settings.deviceTemplates ?? []).filter(t => t.id !== id);
  await store.updateActiveProject({ settings: { ...current.settings, deviceTemplates: master ? [...others, master] : others } });
}

export function DeviceLibrary({ project, query, selection, open }: {
  project: Project; query: string; selection: CanvasNode[]; open: (v: DeviceRequest) => void;
}) {
  const screens = useEditorStore(s => s.screens);
  const active = useEditorStore(s => s.activeScreen);
  const parked = useEditorStore(s => s.parked);
  const eligible = selection.length > 0 && selection.every(n => n.type !== 'component' && !n.locked);
  return <section className="mb-4 space-y-2 border-b border-zinc-700 pb-3 text-[11px]">
    <div className="flex items-center justify-between text-sky-300">设备模板
      <button className={button} disabled={!eligible} title="选择未锁定的普通图元后创建母版"
        onClick={() => open({ selection, edit: true })}>从所选新建</button>
    </div>
    <p className="text-zinc-400">拖到画布或点击插入。修改母版后，所有关联实例同步更新。</p>
    {library(project).filter(t => t.name.toLowerCase().includes(query.toLowerCase())).map(t => {
      const saved = project.settings.deviceTemplates?.some(m => m.id === t.id);
      const uses = screens.flatMap(s => (s.id === active?.id ? active : parked.get(s.id)?.activeScreen ?? s).content.nodes.filter(n => n.type === 'component' && n.props.templateId === t.id));
      return <div key={t.id} draggable onDragStart={e => e.dataTransfer.setData('application/scada-device', t.id)}
        className="cursor-grab space-y-2 rounded border border-zinc-700 bg-zinc-900 p-2">
        <div className="flex items-center justify-between gap-1">
          <b className="truncate">{t.name}</b>
          <span className="shrink-0 text-zinc-400">{saved ? 'v' + t.version : '预设'} · {uses.length} 实例</span>
        </div>
        <div className="flex flex-wrap gap-1">
          <button className={primary} title={'插入' + t.name} onClick={() => open({ master: t })}>插入</button>
          <button className={button} title={'编辑' + t.name} onClick={() => open({ master: t, edit: true })}>母版</button>
          {eligible && <button className={button} onClick={() => open({ master: t, edit: true, selection })}>用所选更新</button>}
          {saved && <button className="ml-auto text-rose-300 disabled:text-zinc-600" disabled={!!uses.length}
            title={uses.length ? '请先解除所有实例关联并保存画面' : '删除工程母版，内置预设会恢复默认'}
            onClick={async () => {
              if (await dialogs.remove('删除工程母版「' + t.name + '」？')) void persist(project, t.id).catch(e => dialogs.notice(String(e)));
            }}>删除</button>}
        </div>
      </div>;
    })}
  </section>;
}

export function DeviceInspector({ master, instance, open }: {
  master?: DeviceTemplate; instance: CanvasNode; open: (v: DeviceRequest) => void;
}) {
  if (!master) return <div className="p-2 text-xs text-rose-300">找不到关联的设备母版</div>;
  const expand = async () => {
    if (!await dialogs.decide('解除关联并展开为普通图元？实例级动画、样式和面板将移除，可撤销。')) return;
    const sx = instance.width / master.width, sy = instance.height / master.height;
    const angle = (instance.rotation ?? 0) * Math.PI / 180;
    const resolved = resolveNodes(instance,master);
    const ids = new Map(resolved.map((n,i)=>[n.id,instance.id+'-'+i]));
    const children = resolved.map((n, i) => {
      const dx = (n.x + n.width / 2) * sx - instance.width / 2;
      const dy = (n.y + n.height / 2) * sy - instance.height / 2;
      return { ...remapAnchors(n,ids), hidden: instance.hidden || n.hidden, id: instance.id + '-' + i, width: n.width * sx, height: n.height * sy,
        rotation: (n.rotation ?? 0) + (instance.rotation ?? 0),
        x: instance.x + (instance.width - n.width * sx) / 2 + dx * Math.cos(angle) - dy * Math.sin(angle),
        y: instance.y + (instance.height - n.height * sy) / 2 + dx * Math.sin(angle) + dy * Math.cos(angle) };
    });
    useEditorStore.getState().replaceNodes([instance.id], children);
  };
  return <div className="space-y-2 border-b border-zinc-700 p-3 text-xs">
    <div className="truncate text-sky-300">{master.name} v{master.version} · {String(instance.props.device)}</div>
    <div className="flex gap-2">
      <button disabled={instance.locked} className={primary} onClick={() => open({ master, instance })}>实例参数</button>
      <button disabled={instance.locked} className={button} onClick={expand}>解除关联</button>
    </div>
  </div>;
}

function mergeFields(layout: DeviceTemplate, previous: DeviceField[], previousNodes: CanvasNode[]) {
  const oldBindings = new Set(nodeTags(previousNodes));
  const matched = layout.fields.map(f => previous.find(old => old.pattern === f.pattern) ?? f);
  const extras = previous.filter(f => !oldBindings.has(f.pattern) && !matched.some(m => m.pattern === f.pattern));
  return [...matched, ...extras];
}

export function DeviceDialog({ project, request, close }: {
  project: Project; request: DeviceRequest; close: () => void;
}) {
  const { selection, master, edit, instance, position } = request;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const definitions = useTagStore(s => s.definitions);
  const tags = useTagStore(s => s.definitionList);
  const prefixes = useMemo(() => [...new Set(tags.map(t => prefixOf(t.id)).filter(Boolean))], [tags]);
  const [source, setSource] = useState(() => selection ? nodeTags(selection).map(prefixOf).find(Boolean) ?? '' : '');
  const [layout] = useState(() => selection ? fromSelection(selection, source) : master!);
  const base = master ?? layout;
  const [name, setName] = useState(base.name);
  const [label, setLabel] = useState(instance?.name === instance?.props.device ? '' : instance?.name ?? '');
  const [prefix, setPrefix] = useState(() => String(instance?.props.device ?? (source ||
    prefixes.find(p => base.fields.every(f => definitions[resolveId({ device: p }, f.pattern)])) || '')));
  const [overrides, setOverrides] = useState<Record<string,string>>((instance?.props.overrides ?? {}) as Record<string,string>);
  const [fields, setFields] = useState(() => selection ? mergeFields(layout, base.fields, base.nodes) : base.fields);
  const [nodes, setNodes] = useState(layout.nodes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const saved = project.settings.deviceTemplates?.find(t => t.id === base.id);
  const device = prefix.trim();
  const next = { ...base, nodes, fields, name: name.trim(), width: layout.width, height: layout.height,
    version: edit ? (saved?.version ?? 0) + 1 : base.version };
  const props = { ...instance?.props, templateId: base.id, device, overrides };
  const scale = Math.min(1, 284 / next.width, 180 / next.height);
  const sample: CanvasNode = { type: 'component', name: label.trim() || device || name, x: 0, y: 0,
    width: next.width * scale, height: next.height * scale, props, id: 'sample' };
  const required = new Set(nodeTags(nodes));
  const fixed = (f: DeviceField, i: number) => required.has(f.pattern) && fields.findIndex(v => v.pattern === f.pattern) === i;
  const invalid = fields.some(f => !f.label.trim() || !f.pattern.trim()) || new Set(fields.map(f => f.pattern)).size !== fields.length;
  const controls = writesFor(nodes);
  const signals = new Set(nodes.flatMap(n=>[isMachine(n.type)?n.tagId:undefined,n.props.faultTagId,n.props.panelControlTagId,n.props.panelStopTagId,n.props.panelPermitTagId]));
  const checkField = (id:string,f:DeviceField) => bindingError(definitions[id], f.role, controls.has(f.pattern))
    || (signals.has(f.pattern) && definitions[id]?.dataType!=='bool' ? '设备状态需要开关量' : '');
  const errors = fields.map(f => checkField(resolveId(props, f.pattern),f));
  const patch = (i: number, change: Partial<DeviceField>) => setFields(fields.map((f, j) => j === i ? { ...f, ...change } : f));
  const apply = async () => {
    if (busy) return;
    if (edit) {
      const editor = useEditorStore.getState();
      for (const {activeScreen:draft} of [editor,...editor.parked.values()]) for (const n of draft?.content.nodes ?? []) {
        if (n.type !== 'component' || n.props.templateId !== next.id) continue;
        for (const f of fields) {
          const id = resolveId(n.props, f.pattern);
          const problem = checkField(id,f);
          if (problem) { setError(n.name + ' · ' + id + ' · ' + problem); return; }
        }
        if (Object.keys(n.props.overrides ?? {}).some(k => !fields.some(f => f.pattern === k))) {
          setError('请先清除实例「' + n.name + '」中已移除字段的手动映射'); return;
        }
      }
    }
    if (edit && saved && !await dialogs.decide('更新「' + saved.name + '」母版？所有关联画面立即生效，实例的单独映射保持不变。')) return;
    setBusy(true);
    setError('');
    try {
      if (edit || !saved) await persist(project, base.id, next);
      const store = useEditorStore.getState();
      if (!edit && store.activeScreen?.projectId === project.id) {
        if (instance) store.updateNode(instance.id, { name: sample.name, props }, true);
        else {
          const screen = store.activeScreen;
          const index = screen.content.nodes.filter(n => n.type === 'component').length;
          const columns = Math.max(1, Math.floor((screen.width - 40) / (next.width + 16)));
          const x = position ? position.x - next.width / 2 : 40 + (index % columns) * (next.width + 16);
          const y = position ? position.y - next.height / 2 : 40 + Math.floor(index / columns) * (next.height + 16);
          store.replaceNodes([], [{ ...sample, id: 'component-' + Date.now().toString(36),
            x: Math.max(0, Math.min(screen.width - next.width, Math.round(x))),
            y: Math.max(0, Math.min(screen.height - next.height, Math.round(y))),
            width: next.width, height: next.height }]);
        }
      }
      close();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  return <dialog ref={dialog} onCancel={e => { e.preventDefault(); if (!busy) close(); }}
    className="m-auto max-h-[90vh] w-[910px] max-w-[96vw] rounded-xl border border-zinc-700 bg-zinc-900 p-5 text-xs text-zinc-200 shadow-xl backdrop:bg-black/70">
    <h2 className="mb-4 text-base font-semibold">{edit ? '设备母版' : instance ? '修改实例参数' : '插入设备实例'} · {next.name} v{next.version}</h2>
    <div className="grid gap-5 md:grid-cols-[300px_1fr]">
      <div className="space-y-3">
        <div className="grid h-48 place-items-center overflow-hidden rounded-lg border border-zinc-800 bg-[#101216]">
          <div style={{ width: sample.width, height: sample.height }}><DeviceGraphic node={sample} master={next} /></div>
        </div>
        {edit && <label className="block">母版名称<input className={input} value={name} onChange={e => setName(e.target.value)} /></label>}
        {selection && <label className="block">原设备前缀 · 留空保留固定测点
          <input className={input} value={source} onChange={e => {
            const original = e.target.value;
            setSource(original); setPrefix(original);
            const t = fromSelection(selection, original);
            setNodes(t.nodes); setFields(mergeFields(t, fields, nodes));
          }} />
        </label>}
        <label className="block">{edit ? '预览设备' : '设备前缀'} · {deviceToken}
          <input className={input} aria-label="设备前缀" value={prefix} list="equipment-prefixes" onChange={e => setPrefix(e.target.value)} placeholder="PUMP01" />
        </label>
        <label className="block">显示名称 · {labelToken}
          <input className={input} aria-label="显示名称" value={label} onChange={e => setLabel(e.target.value)} placeholder={device || '默认使用设备前缀'} />
        </label>
        <p className="leading-5 text-zinc-400">{edit ? '母版保存到工程。普通图元保持原样，插入实例后即可联动。' : '默认按前缀匹配。手动映射的测点固定不变，清空后恢复自动匹配。插入后请保存画面。'}</p>
      </div>
      <div className="min-w-0 space-y-3">
        <b>{edit ? '面板字段与控制方式' : '测点映射'} · {fields.length}</b>
        {fields.map((f,i) => {
          const id = resolveId(props, f.pattern);
          const automatic = resolveId({ device }, f.pattern);
          return <div key={i} className="space-y-1 rounded border border-zinc-800 bg-zinc-950/40 p-2">
            {edit ? <div className="flex gap-1">
              <input className={input} value={f.label} placeholder="字段名" onChange={e => patch(i,{label:e.target.value})} />
              <input className={input + ' min-w-[155px] disabled:text-zinc-400'} disabled={fixed(f, i)} value={f.pattern}
                placeholder={deviceToken + '.START'} onChange={e => patch(i,{pattern:e.target.value.trim()})} />
              <select className={input} value={f.role} onChange={e => patch(i,{role:e.target.value as DeviceField['role']})}>
                {Object.entries(roles).map(([v,l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              {!fixed(f, i) && <button className={button} onClick={() => setFields(fields.filter((_,j) => j !== i))}>×</button>}
            </div> : <div className="grid grid-cols-2 items-center gap-2">
              <div>{f.label} · {roles[f.role]}<div className="font-mono text-zinc-400">{f.pattern}</div></div>
              <input className={input} list="equipment-tags" aria-label={f.pattern} value={Object.hasOwn(overrides,f.pattern) ? overrides[f.pattern] : ''}
                placeholder={automatic} onChange={e => {
                  const map = { ...overrides, [f.pattern]: e.target.value.trim() };
                  if (!map[f.pattern]) delete map[f.pattern];
                  setOverrides(map);
                }} />
            </div>}
            <div className={errors[i] ? 'text-amber-400' : 'text-emerald-400'}>{id} · {errors[i] || definitions[id]?.dataType}
              {Object.hasOwn(overrides,f.pattern) && ' · 手动映射'}{controls.has(f.pattern) && ' · 图元可写'}</div>
          </div>;
        })}
        {edit && <>
          <button className={button} onClick={() => setFields([...fields,{pattern:'',label:'',role:'monitor'}])}>＋ 添加面板字段</button>
          <p className="text-zinc-400">图元绑定自动列入。可补充运行时间、启停命令等测点。命令只写一次 true，不自动复位。</p>
          <details><summary className="cursor-pointer text-sky-300">图元显示文字 · {nodes.length}</summary>
            {nodes.map((n,i) => {
              const key = n.type === 'text' ? 'text' : 'label';
              return <label key={n.id} className="mt-2 flex items-center gap-2"><span className="w-28 truncate">{n.name}</span>
                <input className={input} value={String(n.props[key] ?? n.name)} onChange={e => setNodes(nodes.map((child,j) =>
                  j === i ? {...child,props:{...child.props,[key]:e.target.value}} : child))} /></label>;
            })}
          </details>
        </>}
      </div>
    </div>
    <datalist id="equipment-prefixes">{prefixes.map(p => <option key={p} value={p} />)}</datalist>
    <datalist id="equipment-tags">{tags.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</datalist>
    <div className="mt-5 flex items-center justify-end gap-2 border-t border-zinc-700 pt-4">
      <span className="mr-auto text-amber-400">{error || (invalid ? '请补全字段并检查重复参数' : !edit && errors.some(Boolean) ? '请先修正测点映射' : '')}</span>
      <button className={button} disabled={busy} onClick={close}>取消</button>
      <button className={primary} disabled={busy || invalid || !next.name || (!edit && (!device || device.includes('${') || errors.some(Boolean)))}
        onClick={() => void apply()}>{edit ? '保存母版' : instance ? '应用参数' : '插入画布'}</button>
    </div>
  </dialog>;
}
