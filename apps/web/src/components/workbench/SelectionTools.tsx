import { useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasNode, DeviceTemplate, TagDefinition } from '../../types/scada';
import { useEditorStore } from '../../stores/useEditorStore';
import { useTagStore } from '../../stores/useTagStore';
import { deviceSubscriptions, mapNode, nodeTags, writesFor } from '../devices/templates';

const button = 'rounded border border-zinc-700 px-2 py-1 text-xs hover:bg-zinc-700 disabled:opacity-40';
const input = 'mt-1 block w-full rounded border border-zinc-700 bg-zinc-950 p-1.5';
const colors = [
  'fillColor',
  'strokeColor',
  'pipeColor',
  'flowStyle',
  'flowSpeed',
  'motion',
  'reverse',
  'fluidColor',
  'liquidColor',
  'onColor',
  'offColor',
  'accentColor',
  'bgColor',
  'color',
  'fontSize',
  'fontWeight',
  'align',
  'radius',
  'strokeWidth',
];

export function brushPatch(source: CanvasNode, target: CanvasNode) {
  const props = { ...target.props };
  if (source.type === target.type)
    for (const key of colors) {
      if (key in source.props) props[key] = source.props[key];
      else delete props[key];
    }
  return { style: { ...source.style, lockAspect: target.style?.lockAspect }, props };
}

export function SelectionTools({
  selection,
  masters,
  inspect,
}: {
  selection: CanvasNode[];
  masters: DeviceTemplate[];
  inspect: () => void;
}) {
  const [brush, setBrush] = useState<CanvasNode>();
  const [references, setReferences] = useState(false);
  const editable = selection.filter((n) => !n.locked);
  return (
    <div className="flex items-center gap-1 border-b border-zinc-800 p-1.5 text-[11px]">
      <button className={button} onClick={() => setReferences(true)}>
        变量引用
      </button>
      <button
        className={button}
        disabled={selection.length !== 1}
        title="复制选中图元的外观"
        onClick={() => setBrush(selection[0])}
      >
        取样
      </button>
      <button
        className={button}
        disabled={!brush || !editable.length}
        title={brush ? '应用「' + brush.name + '」的外观，保留数据绑定' : '请先取样'}
        onClick={() =>
          brush &&
          useEditorStore
            .getState()
            .updateNodesBatch(Object.fromEntries(editable.map((n) => [n.id, brushPatch(brush, n)])), true)
        }
      >
        格式刷
      </button>
      {references && (
        <ReferenceDialog masters={masters} close={() => setReferences(false)} inspect={inspect} />
      )}
    </div>
  );
}

export function BatchInspector({ selection }: { selection: CanvasNode[] }) {
  const nodes = selection.filter((n) => !n.locked);
  const [prefix, setPrefix] = useState('');
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  const [angle, setAngle] = useState('');
  const [opacity, setOpacity] = useState('');
  const apply = () => {
    const patches = nodes.map((node, i) => {
      const patch: Partial<CanvasNode> = {};
      if (prefix.trim()) patch.name = prefix.trim() + String(i + 1).padStart(2, '0');
      if (width) patch.width = Number(width);
      if (height) patch.height = Number(height);
      if (node.style?.lockAspect) {
        if (patch.width) patch.height = Math.max(1, Math.round((node.height * patch.width) / node.width));
        else if (patch.height)
          patch.width = Math.max(1, Math.round((node.width * patch.height) / node.height));
      }
      if (angle) patch.rotation = Number(angle);
      if (opacity) patch.style = { ...node.style, opacity: Number(opacity) };
      return [node.id, patch];
    });
    useEditorStore.getState().updateNodesBatch(Object.fromEntries(patches), true);
    setPrefix('');
    setWidth('');
    setHeight('');
    setAngle('');
    setOpacity('');
  };
  return (
    <form
      className="space-y-3 overflow-auto p-3 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      <strong>批量编辑 · {nodes.length} 个可修改</strong>
      <p className="text-zinc-400">跳过锁定图元。留空保留原值，等比图元优先按宽度缩放。</p>
      <label className="block">
        名称前缀
        <input
          className={input}
          placeholder="例：供水泵01、供水泵02"
          value={prefix}
          onChange={(e) => setPrefix(e.target.value)}
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label>
          宽度
          <input
            className={input}
            type="number"
            min="4"
            value={width}
            onChange={(e) => setWidth(e.target.value)}
          />
        </label>
        <label>
          高度
          <input
            className={input}
            type="number"
            min="4"
            value={height}
            onChange={(e) => setHeight(e.target.value)}
          />
        </label>
        <label>
          旋转 °
          <input className={input} type="number" value={angle} onChange={(e) => setAngle(e.target.value)} />
        </label>
        <label>
          不透明度 %
          <input
            className={input}
            type="number"
            min="0"
            max="100"
            value={opacity}
            onChange={(e) => setOpacity(e.target.value)}
          />
        </label>
      </div>
      <button
        className={button}
        disabled={!nodes.length || !(prefix.trim() || width || height || angle || opacity)}
      >
        应用到所选图元
      </button>
    </form>
  );
}

export function replacement(
  nodes: CanvasNode[],
  source: string,
  target: TagDefinition,
  definitions: Record<string, TagDefinition>
) {
  const matches = nodes.filter(
    (n) => !n.locked && n.type !== 'component' && nodeTags([n]).includes(source)
  );
  if (definitions[source] && definitions[source].dataType !== target.dataType)
    throw Error('源变量与目标变量类型不同');
  if (
    writesFor(matches).has(source) &&
    (!target.writable || ['calculated', 'system'].includes(target.scope))
  )
    throw Error('选择范围含写入操作，目标变量只读');
  return Object.fromEntries(
    matches.map((n) => [
      n.id,
      mapNode(
        n,
        (id) => (id === source ? target.id : id),
        (s) => s
      ),
    ])
  );
}

function ReferenceDialog({
  masters,
  close,
  inspect,
}: {
  masters: DeviceTemplate[];
  close: () => void;
  inspect: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const { screens, activeScreen, parked, selectedNodeIds, openScreen, selectNodes, updateNodesBatch } =
    useEditorStore();
  const definitions = useTagStore((s) => s.definitions);
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(selectedNodeIds.length > 0);
  const entries = useMemo(
    () =>
      screens.flatMap((saved) => {
        const screen =
          activeScreen?.id === saved.id ? activeScreen : (parked.get(saved.id)?.activeScreen ?? saved);
        return screen.content.nodes.flatMap((node) =>
          deviceSubscriptions([node], masters).map((tag) => ({ screen, node, tag }))
        );
      }),
    [screens, activeScreen, parked, masters]
  );
  const rows = entries.filter((row) => row.tag === source);
  const matches = rows.filter(
    ({ screen, node }) =>
      screen.id === activeScreen?.id &&
      !node.locked &&
      node.type !== 'component' &&
      (!selectedOnly || selectedNodeIds.includes(node.id))
  );
  let error = '';
  let patches: Record<string, Partial<CanvasNode>> = {};
  if (source && target && source !== target && definitions[target]) {
    try {
      patches = replacement(
        matches.map((m) => m.node),
        source,
        definitions[target],
        definitions
      );
    } catch (reason) {
      error = String(reason);
    }
  }
  return (
    <dialog
      className="m-auto w-[640px] rounded-lg border border-zinc-700 bg-zinc-900 p-5 text-xs text-zinc-200 backdrop:bg-black/60"
      ref={dialog}
      onCancel={close}
    >
      <div className="mb-4 flex items-center justify-between">
        <strong className="text-sm">工程画面 · 变量引用与替换</strong>
        <button className={button} onClick={close}>
          关闭
        </button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label>
          源变量
          <input
            className={input}
            list="source-tags"
            placeholder="输入或选择完整 ID"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          />
        </label>
        <datalist id="source-tags">
          {[...new Set(entries.map((e) => e.tag))].map((id) => (
            <option value={id} key={id} />
          ))}
        </datalist>
        <label>
          替换为
          <input
            className={input}
            list="target-tags"
            placeholder="选择工程中的变量"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
        <datalist id="target-tags">
          {Object.keys(definitions).map((id) => (
            <option key={id} value={id} />
          ))}
        </datalist>
      </div>
      <p className="my-3 text-zinc-400">
        共 {rows.length}{' '}
        个引用图元，点击跳转。仅替换当前画面的普通图元，包含动画和写入事件。设备实例请使用实例参数。
      </p>
      <div className="max-h-64 min-h-20 overflow-auto rounded border border-zinc-700">
        {rows.map(({ screen, node }) => (
          <button
            key={screen.id + '/' + node.id}
            className="flex w-full items-center justify-between border-b border-zinc-800 p-2 text-left hover:bg-zinc-800"
            onClick={() => {
              openScreen(screen.id);
              selectNodes([node.id]);
              inspect();
              close();
            }}
          >
            {screen.folder} / {screen.name} · {node.name}
            <span className="text-sky-300">
              {matches.some((m) => m.node === node)
                ? '待替换'
                : node.locked
                  ? '已锁定'
                  : node.type === 'component'
                    ? '设备实例'
                    : '仅查询'}
            </span>
          </button>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-between">
        <label>
          <input
            type="checkbox"
            disabled={!selectedNodeIds.length}
            checked={selectedOnly}
            onChange={(e) => setSelectedOnly(e.target.checked)}
          />{' '}
          仅限当前选中图元
        </label>
        <span className="text-amber-400">
          {error || (target && !definitions[target] ? '目标变量不存在' : '')}
        </span>
        <button
          className={button}
          disabled={!Object.keys(patches).length}
          onClick={() => {
            updateNodesBatch(patches, true);
            close();
          }}
        >
          替换当前画面 {matches.length} 个图元
        </button>
      </div>
    </dialog>
  );
}
