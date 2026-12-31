import { boardStyle } from '../symbols/boardTheme';
import {
  applyPatches,
  closestPoint,
  editBend,
  links,
  offsetSegment,
  pathPatch,
  routeEnds,
  snapTargets,
  type SnapPoint,
} from './connections';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as Pointer } from 'react';
import { SYMBOL_PALETTE, useEditorStore } from '../../stores/useEditorStore';
import type { Screen, CanvasNode, Project } from '../../types/scada';
import { DeviceGraphic } from '../devices/DeviceGraphic';
import { library, type DeviceRequest } from '../devices/DeviceLibrary';
import { computeNodeStyleCss, SymbolRenderer } from '../symbols/SymbolRenderer';
import {
  appendPoint,
  axes,
  bounds,
  extent,
  grid,
  handles,
  hit,
  pathGeometry,
  projection,
  resize,
  worldPath,
} from './geometry';
import type { Box, Handle, Point } from './geometry';

const Graphic = memo(function Graphic({
  node,
  selected,
  project,
}: {
  node: CanvasNode;
  selected: boolean;
  project: Project;
}) {
  const css = computeNodeStyleCss(node.style);
  return (
    <div
      style={{
        ...css,
        position: 'absolute',
        left: node.x,
        top: node.y,
        width: node.width,
        height: node.height,
        opacity: node.hidden ? 0.25 : css.opacity,
        transform: 'rotate(' + (node.rotation ?? 0) + 'deg)',
      }}
      className={'pointer-events-none ' + (selected ? 'ring-1 ring-sky-400' : '')}
    >
      {node.type === 'component' ? (
        <DeviceGraphic
          node={node}
          master={project.settings.deviceTemplates?.find((t) => t.id === node.props.templateId)}
        />
      ) : (
        <SymbolRenderer node={node} interactive={false} />
      )}
    </div>
  );
});

type Drag = { move: (event: Pointer, p: Point) => void; end: () => void; pointer: number };
const intersects = (a: Box, b: Box) =>
  a.x + a.width >= b.x && a.y + a.height >= b.y && a.x <= b.x + b.width && a.y <= b.y + b.height;
const rectOf = (points: Point[]) => extent(points.map((p) => ({ ...p, width: 0, height: 0 })));
const coords = (points: Point[]) => points.map((p) => p.x + ',' + p.y).join(' ');
const axisKeys = ['x', 'y'] as const;

export function EditorCanvas({
  screen,
  project,
  inspect,
  device,
}: {
  screen: Screen;
  project: Project;
  inspect: () => void;
  device: (request: DeviceRequest) => void;
}) {
  const [previewNodes, setPreviewNodes] = useState<CanvasNode[]>();
  const nodes = previewNodes ?? screen.content.nodes;
  const zoom = useEditorStore((s) => s.zoom);
  const tilt = useEditorStore((s) => s.isometricView);
  const snap = useEditorStore((s) => s.snapToGrid);
  const showGrid = useEditorStore((s) => s.showGrid);
  const ids = useEditorStore((s) => s.selectedNodeIds);
  const selectedIds = useMemo(() => new Set(ids), [ids]);
  const selected = nodes.filter((n) => selectedIds.has(n.id));
  const movable = selected.filter((n) => !n.locked);
  const single = movable.length === 1 ? movable[0] : undefined;
  const box = single ?? (movable.length ? extent(movable.map(bounds)) : null);
  const view = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [space, setSpace] = useState(false);
  const [marquee, setMarquee] = useState<Box>();
  const [guides, setGuides] = useState<Partial<Point>>({});
  const [tool, setTool] = useState<'line' | 'pipe'>();
  const [clicks, setClicks] = useState<SnapPoint[]>([]);
  const path = useMemo(
    () => clicks.reduce<Point[]>((points, p) => appendPoint(points, p, tool === 'pipe'), []),
    [clicks, tool]
  );
  const [hover, setHover] = useState<SnapPoint>();
  const cursor = useRef<Point | undefined>(undefined);
  const [attached, setAttached] = useState<SnapPoint>();
  const anchors = useMemo(
    () => (tool ? snapTargets(screen.content.nodes) : []),
    [tool, screen.content.nodes]
  );
  const selectedPath = single ? worldPath(single) : [];
  const endpointName = (id?: string) => nodes.find((n) => n.id === id)?.name ?? '自由端';
  const [menu, setMenu] = useState<{ nodes: CanvasNode[]; x: number; y: number }>();
  const [clip, setClip] = useState<Box>();
  const { getState: editor } = useEditorStore;
  const matrix = useMemo(
    () => projection(screen.width, screen.height, zoom, tilt),
    [screen.width, screen.height, zoom, tilt]
  );
  const anchor = useRef<{ x: number; y: number; u: number; v: number } | undefined>(undefined);
  const canvasPoint = (e: { clientX: number; clientY: number }) => {
    const r = surface.current!.getBoundingClientRect();
    return matrix.invert(e.clientX - r.left, e.clientY - r.top);
  };
  const focus = (items: CanvasNode[]) => {
    if (!items.length) return;
    const b = extent(items.map(bounds)),
      v = view.current!,
      r = surface.current!.getBoundingClientRect(),
      outer = v.getBoundingClientRect();
    const p = new DOMMatrix(matrix.transform).transformPoint({
      x: b.x + b.width / 2,
      y: b.y + b.height / 2,
    });
    v.scrollBy(r.left - outer.left + p.x - v.clientWidth / 2, r.top - outer.top + p.y - v.clientHeight / 2);
  };
  const fit = () => {
    const el = view.current!;
    const full = projection(screen.width, screen.height, 1, tilt);
    editor().setZoom(
      Math.floor(100 * Math.min((el.clientWidth - 50) / full.width, (el.clientHeight - 50) / full.height)) /
        100
    );
    el.scrollTo(0, 0);
  };
  useLayoutEffect(() => {
    const el = view.current!;
    if (anchor.current) {
      const a = anchor.current,
        r = surface.current!.getBoundingClientRect();
      el.scrollBy(r.left + a.u * zoom - a.x, r.top + a.v * zoom - a.y);
      anchor.current = undefined;
    }
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (drag.current) return;
      const r = surface.current!.getBoundingClientRect();
      anchor.current = {
        x: e.clientX,
        y: e.clientY,
        u: (e.clientX - r.left) / zoom,
        v: (e.clientY - r.top) / zoom,
      };
      editor().setZoom(zoom * (e.deltaY > 0 ? 0.85 : 1.18));
      if (editor().zoom === zoom) anchor.current = undefined;
    };
    let frame = 0;
    const update = () => {
      const r = surface.current!.getBoundingClientRect(),
        v = el.getBoundingClientRect();
      const b = rectOf(
        [v.left - r.left, v.right - r.left].flatMap((x) =>
          [v.top - r.top, v.bottom - r.top].map((y) => matrix.invert(x, y))
        )
      );
      setClip({ x: b.x - 100, y: b.y - 100, width: b.width + 200, height: b.height + 200 });
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    update();
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    el.addEventListener('scroll', schedule);
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', schedule);
      el.removeEventListener('wheel', wheel);
      cancelAnimationFrame(frame);
    };
  }, [matrix, zoom]);

  const abortDrag = () => {
    const current = drag.current;
    drag.current = null;
    if (current && view.current?.hasPointerCapture(current.pointer))
      view.current.releasePointerCapture(current.pointer);
    setGuides({});
    setAttached(undefined);
    setMarquee(undefined);
    setPreviewNodes(undefined);
  };
  const cancel = () => {
    abortDrag();
    cursor.current = undefined;
    setTool(undefined);
    setClicks([]);
    setHover(undefined);
    setMenu(undefined);
  };
  const finish = (points: Point[]) => {
    if (!tool || points.length < 2) return;
    const { pathPoints, ...geometry } = pathGeometry(points);
    const item = SYMBOL_PALETTE.find((n) => n.type === tool)!;
    editor().replaceNodes(
      [],
      [
        {
          ...geometry,
          type: tool,
          name: item.label,
          id: tool + '-' + Date.now().toString(36),
          anchors: links(clicks[0]?.anchor, clicks.at(-1)?.anchor),
          props: { ...item.defaultProps, pathPoints },
        },
      ]
    );
    setClicks([]);
    setHover(undefined);
  };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (
        document.querySelector('dialog[open]') ||
        (e.target as HTMLElement)?.closest?.('input,textarea,select,[contenteditable]')
      )
        return;
      if (drag.current) {
        if (e.key === 'Escape') abortDrag();
        if (e.key !== 'Shift' && e.key !== 'Alt') {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        return;
      }
      if (tool && cursor.current && (e.key === 'Alt' || e.key === 'Shift'))
        setHover(snapPoint(cursor.current, e.altKey, e.shiftKey));
      if (e.code === 'Space') {
        e.preventDefault();
        setSpace(true);
      }
      if (e.key === 'Escape') {
        if (!tool && !menu) editor().selectNode(null);
        cancel();
      }
      const undoPoint =
        clicks.length && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z';
      if (tool && (undoPoint || ['Enter', 'Backspace', 'Delete'].includes(e.key))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.key === 'Enter') finish(path);
        else {
          setClicks((p) => p.slice(0, -1));
          setHover(undefined);
        }
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpace(false);
      if (tool && cursor.current && (e.key === 'Alt' || e.key === 'Shift'))
        setHover(snapPoint(cursor.current, e.altKey, e.shiftKey));
    };
    const blur = () => {
      setSpace(false);
      abortDrag();
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  });
  const snapPoint = (p: Point, alt: boolean, shift: boolean): SnapPoint => {
    const last = path.at(-1);
    if (tool === 'line' && last && shift) {
      const dx = p.x - last.x,
        dy = p.y - last.y;
      const angle = (Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI) / 4;
      const length = grid(Math.hypot(dx, dy), snap && !alt);
      return {
        x: last.x + Math.round(length * Math.cos(angle)),
        y: last.y + Math.round(length * Math.sin(angle)),
      };
    }
    return closestPoint(p, anchors, zoom, snap && !alt);
  };
  const hits = (p: Point) => nodes.filter((n) => !n.hidden && hit(n, p)).reverse();
  const begin = (e: Pointer, handle?: Handle | 'rotate' | 'segment', index?: number) => {
    if (drag.current || e.button === 2) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu(undefined);
    view.current?.focus({ preventScroll: true });
    const start = canvasPoint(e);
    const capture = (move: Drag['move'], end: Drag['end'] = () => {}) => {
      view.current!.setPointerCapture(e.pointerId);
      drag.current = { move, end, pointer: e.pointerId };
    };
    if (space || e.button === 1) {
      const v = view.current!,
        x = e.clientX + v.scrollLeft,
        y = e.clientY + v.scrollTop;
      return capture((ev) => v.scrollTo(x - ev.clientX, y - ev.clientY));
    }
    if (tool) {
      if (start.x < 0 || start.x > screen.width || start.y < 0 || start.y > screen.height) return;
      const point = snapPoint(start, e.altKey, e.shiftKey);
      const last = clicks.at(-1);
      if (!last || point.x !== last.x || point.y !== last.y) setClicks([...clicks, point]);
      setHover(point);
      return;
    }
    // Pointer moves only change this component. Saving, undo and backups see committed edits.
    let staged: Record<string, Partial<CanvasNode>> | undefined;
    const stage = (patches: Record<string, Partial<CanvasNode>>) => {
      staged = patches;
      setPreviewNodes(applyPatches(nodes, patches));
    };
    const commit = () => {
      setGuides({});
      setAttached(undefined);
      setPreviewNodes(undefined);
      const current = editor().activeScreen;
      if (staged && current?.id === screen.id && current.content.nodes === nodes)
        editor().updateNodesBatch(staged, true);
    };
    if (index != null && single) {
      const original = worldPath(single);
      const endpoint = index === 0 || index === original.length - 1;
      const targets =
        endpoint && handle !== 'segment' ? snapTargets(nodes.filter((n) => n.id !== single.id)) : [];
      return capture((event, p) => {
        if (Math.hypot(p.x - start.x, p.y - start.y) * zoom < 2 && !staged) return;
        const result = closestPoint(p, targets, zoom, snap && !event.altKey);
        setAttached(result.anchor ? result : undefined);
        let connection = single.anchors;
        let edited: Point[];
        if (handle === 'segment') {
          edited = offsetSegment(original, index, result);
        } else if (endpoint) {
          const first = index === 0;
          connection = links(
            first ? result.anchor : connection?.start,
            first ? connection?.end : result.anchor
          );
          edited = routeEnds(
            original,
            first ? result : original[0],
            first ? original.at(-1)! : result,
            single.type === 'pipe'
          );
        } else if (single.type === 'pipe') {
          edited = editBend(original, index, result, connection ?? {});
        } else {
          edited = original.map((v, i) => (i === index ? result : v));
        }
        if (edited.length > 1) stage({ [single.id]: pathPatch(single, edited, connection) });
      }, commit);
    }
    if (handle && box) {
      const cx = box.x + box.width / 2,
        cy = box.y + box.height / 2;
      const angle = (p: Point) => (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI;
      return capture((ev, p) => {
        if (handle === 'rotate' && single) {
          const step = ev.shiftKey ? 15 : 1;
          const a = (single.rotation ?? 0) + angle(p) - angle(start);
          stage({ [single.id]: { rotation: (((Math.round(a / step) * step) % 360) + 360) % 360 } });
        } else if (handle !== 'rotate') {
          if (handle !== 'segment')
            stage(
              resize(
                movable,
                handle,
                { x: p.x - start.x, y: p.y - start.y },
                ev.shiftKey,
                snap && !ev.altKey
              )
            );
        }
      }, commit);
    }
    const node = hits(start)[0];
    if (!node) {
      let area: Box | undefined;
      capture(
        (_, p) => {
          if (Math.hypot(start.x - p.x, start.y - p.y) * zoom > 3) {
            area = rectOf([p, start]);
            setMarquee(area);
          }
        },
        () => {
          const next = area ? nodes.filter((n) => !n.hidden && intersects(bounds(n), area!)) : [];
          const groups = new Set(next.map((n) => n.groupId).filter(Boolean));
          const result = new Set(e.shiftKey ? ids : []);
          next.forEach((n) => result.add(n.id));
          nodes.forEach((n) => {
            if (n.groupId && groups.has(n.groupId)) result.add(n.id);
          });
          editor().selectNodes([...result]);
          setMarquee(undefined);
        }
      );
      return;
    }
    inspect();
    if (e.shiftKey) return editor().selectNode(node.id, true);
    if (!selectedIds.has(node.id)) editor().selectNode(node.id);
    if (node.locked) return;
    const selection = new Set(editor().selectedNodeIds);
    const moving = nodes.filter((n) => selection.has(n.id) && !n.locked);
    const limits = extent(moving);
    const other = nodes.filter((n) => !n.hidden && !selection.has(n.id));
    const targets = { x: new Set<number>(), y: new Set<number>() };
    if (snap && moving.length === 1)
      for (const n of other)
        for (const key of axisKeys) {
          const size = key === 'x' ? n.width : n.height;
          for (const ratio of [0, 0.5, 1]) targets[key].add(n[key] + size * ratio);
        }
    capture((event, p) => {
      const delta = { x: p.x - start.x, y: p.y - start.y },
        lines: Partial<Point> = {};
      if (Math.hypot(delta.x, delta.y) * zoom < 2) {
        staged = undefined;
        setPreviewNodes(undefined);
        setGuides({});
        return;
      }
      if (event.shiftKey) {
        if (Math.abs(delta.x) > Math.abs(delta.y)) delta.y = 0;
        else delta.x = 0;
      }
      for (const k of axisKeys) {
        const size = k === 'x' ? node.width : node.height;
        if (event.shiftKey && delta[k] === 0) continue;
        let closest = event.altKey ? 0 : 6 / zoom;
        let shift = grid(node[k] + delta[k], snap && !event.altKey) - node[k];
        for (const target of targets[k])
          for (const ratio of [0, 0.5, 1]) {
            const value = target - node[k] - size * ratio;
            const distance = Math.abs(value - delta[k]);
            if (distance < closest) {
              closest = distance;
              shift = value;
              lines[k] = target;
            }
          }
        delta[k] = Math.max(-limits[k], shift);
      }
      setGuides(lines);
      stage(Object.fromEntries(moving.map((n) => [n.id, { x: n.x + delta.x, y: n.y + delta.y }])));
    }, commit);
  };
  const end = (e: Pointer) => {
    if (drag.current?.pointer !== e.pointerId) return;
    const current = drag.current;
    drag.current = null;
    current.end();
  };
  const size = Math.max(4, 10 / zoom);
  const visible =
    clip && nodes.length > 100
      ? nodes.filter((n) => selectedIds.has(n.id) || intersects(clip, bounds(n)))
      : nodes;
  const preview = hover ? appendPoint(path, hover, tool === 'pipe') : path;
  return (
    <>
      <div className="flex min-h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-zinc-800 bg-[#1c1c20] px-2 text-[11px] whitespace-nowrap text-zinc-300 [&_button]:rounded [&_button]:px-2 [&_button]:py-1 hover:[&_button]:bg-zinc-700 [&_button[aria-pressed=true]]:bg-blue-700">
        <button onClick={fit}>适应窗口</button>
        <button onClick={() => focus(selected)} disabled={!selected.length} className="disabled:opacity-40">
          定位选中
        </button>
        <button onClick={editor().toggleGrid} aria-pressed={showGrid}>
          网格
        </button>
        <button onClick={editor().toggleSnap} aria-pressed={snap}>
          吸附
        </button>
        {(['line', 'pipe'] as const).map((kind) => (
          <button
            key={kind}
            aria-pressed={tool === kind}
            onClick={() => {
              cancel();
              if (tool !== kind) setTool(kind);
            }}
          >
            {kind === 'line' ? '画折线' : '画管道'}
          </button>
        ))}
        {!tool && single?.anchors && (
          <>
            <span className="max-w-52 truncate text-emerald-300">
              {endpointName(single.anchors.start?.nodeId)} → {endpointName(single.anchors.end?.nodeId)}
            </span>
            <button onClick={() => editor().updateNode(single.id, { anchors: undefined }, true)}>
              解除连接
            </button>
          </>
        )}
        <span className="ml-1 text-zinc-400">
          {tool
            ? hover?.anchor
              ? '连接到 ' + endpointName(hover.anchor.nodeId) + ' · Alt 临时取消吸附'
              : '单击布点 · 双击或 Enter 完成 · 退格撤点 · Esc 退出' +
                (tool === 'line' ? ' · Shift 45°' : '')
            : single?.anchors
              ? '绿色端点已连接 · 单独移动整条管线会断开'
              : 'Ctrl + 滚轮缩放 · 空格拖动 · 右键选层'}
        </span>
      </div>
      <div
        ref={view}
        tabIndex={-1}
        aria-label="组态画布"
        className="outline-none relative min-h-0 flex-1 touch-none overflow-auto p-6 select-none"
        style={{ cursor: space ? 'grab' : tool ? 'crosshair' : 'default' }}
        onPointerDown={(e) => begin(e)}
        onPointerMove={(e) => {
          if (drag.current?.pointer === e.pointerId) drag.current.move(e, canvasPoint(e));
          else if (tool) {
            cursor.current = canvasPoint(e);
            setHover(snapPoint(cursor.current, e.altKey, e.shiftKey));
          }
        }}
        onPointerLeave={() => {
          if (!drag.current) {
            cursor.current = undefined;
            setHover(undefined);
          }
        }}
        onDoubleClick={() => {
          if (tool) finish(path);
        }}
        onPointerUp={end}
        onPointerCancel={abortDrag}
        onLostPointerCapture={(e) => {
          if (drag.current?.pointer === e.pointerId) abortDrag();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (tool) {
            cancel();
            return;
          }
          const list = hits(canvasPoint(e));
          setMenu(
            list.length
              ? {
                  nodes: list,
                  x: Math.min(e.clientX, innerWidth - 220),
                  y: Math.min(e.clientY, innerHeight - 230),
                }
              : undefined
          );
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const p = canvasPoint(e);
          const templateId = e.dataTransfer.getData('application/scada-device');
          if (templateId) {
            const master = library(project).find((t) => t.id === templateId);
            if (master) device({ master, position: p });
            return;
          }
          const item = SYMBOL_PALETTE.find(
            (n) => n.type === e.dataTransfer.getData('application/scada-symbol')
          );
          if (item) editor().addNode(item, p.x - item.defaultWidth / 2, p.y - item.defaultHeight / 2);
        }}
      >
        <div
          ref={surface}
          className="relative mx-auto overflow-hidden"
          style={{ width: matrix.width, height: matrix.height }}
        >
          <div
            className="relative origin-top-left overflow-hidden ring-1 ring-zinc-700"
            style={{
              ...boardStyle(screen.content.theme),
              width: screen.width,
              height: screen.height,
              backgroundColor: screen.background,
              transform: matrix.transform,
              backgroundSize: '10px 10px',
              backgroundImage: showGrid
                ? 'linear-gradient(to right,#ffffff0a 1px,transparent 1px),linear-gradient(to bottom,#ffffff0a 1px,transparent 1px)'
                : undefined,
            }}
          >
            <div inert>
              {visible.map((node) => (
                <Graphic key={node.id} node={node} project={project} selected={selectedIds.has(node.id)} />
              ))}
            </div>
            {marquee && (
              <div
                className="absolute border border-sky-400 bg-sky-500/15"
                style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }}
              />
            )}
            {guides.x != null && (
              <div className="absolute inset-y-0 w-px bg-fuchsia-400" style={{ left: guides.x }} />
            )}
            {guides.y != null && (
              <div className="absolute inset-x-0 h-px bg-fuchsia-400" style={{ top: guides.y }} />
            )}
            {box && !tool && (
              <div
                className="pointer-events-none absolute ring-1 ring-blue-400"
                style={{
                  left: box.x,
                  top: box.y,
                  width: box.width,
                  height: box.height,
                  transform: 'rotate(' + (single?.rotation ?? 0) + 'deg)',
                }}
              >
                {handles.map((h) => {
                  const a = axes(h);
                  return (
                    <div
                      key={h}
                      className="pointer-events-auto absolute border border-white bg-blue-500"
                      title="调整尺寸 · Shift 等比"
                      onPointerDown={(e) => begin(e, h)}
                      style={{
                        cursor: h + '-resize',
                        left: ((a.x + 1) * box.width) / 2 - size / 2,
                        top: ((a.y + 1) * box.height) / 2 - size / 2,
                        width: size,
                        height: size,
                      }}
                    />
                  );
                })}
                {single && (
                  <div
                    onPointerDown={(e) => begin(e, 'rotate')}
                    title="旋转 · Shift 每次 15°"
                    className="pointer-events-auto absolute cursor-grab rounded-full border border-white bg-teal-500"
                    style={{
                      left: box.width / 2 - size / 2,
                      top: box.y > size * 3 ? -size * 3 : box.height + size * 2,
                      width: size,
                      height: size,
                    }}
                  />
                )}
              </div>
            )}
            {!tool &&
              single?.type === 'pipe' &&
              selectedPath.slice(1).map((p, i) => {
                const a = selectedPath[i];
                const flat = Math.abs(p.y - a.y) < 1e-6;
                const length = Math.hypot(p.x - a.x, p.y - a.y);
                if ((!flat && Math.abs(a.x - p.x) > 1e-6) || length < 4 * size) return null;
                return (
                  <div
                    key={'segment' + i}
                    title="平移管段，保持两端不动"
                    onPointerDown={(e) => begin(e, 'segment', i)}
                    className="absolute rotate-45 border border-white bg-sky-500"
                    style={{
                      left: (a.x + p.x - size) / 2,
                      top: (a.y + p.y - size) / 2,
                      width: size,
                      height: size,
                      cursor: flat ? 'ns-resize' : 'ew-resize',
                    }}
                  />
                );
              })}
            {!tool &&
              single &&
              selectedPath.map((p, i) => {
                const link =
                  i === 0
                    ? single.anchors?.start
                    : i === selectedPath.length - 1
                      ? single.anchors?.end
                      : undefined;
                return (
                  <div
                    key={i}
                    title={
                      link ? '已连接 ' + endpointName(link.nodeId) + ' · 拖动重新连接' : '拖动端点或拐点'
                    }
                    onPointerDown={(e) => begin(e, undefined, i)}
                    className={
                      'absolute cursor-move rounded-full border border-white ' +
                      (link ? 'bg-emerald-500' : 'bg-amber-500')
                    }
                    style={{ left: p.x - size / 2, top: p.y - size / 2, width: size, height: size }}
                  />
                );
              })}
            {attached && (
              <div
                className="pointer-events-none absolute rounded-full ring-2 ring-emerald-400"
                style={{
                  left: attached.x - size,
                  top: attached.y - size,
                  width: size * 2,
                  height: size * 2,
                }}
              />
            )}
            {tool && (
              <svg className="pointer-events-none absolute inset-0" width="100%" height="100%">
                <polyline
                  points={coords(preview)}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth={tool === 'pipe' ? 10 : 3}
                  strokeLinejoin="round"
                />
                {hover?.anchor && (
                  <circle
                    cx={hover.x}
                    cy={hover.y}
                    r={size}
                    stroke="#34d399"
                    strokeWidth={2 / zoom}
                    fill="none"
                  />
                )}
                {preview.map((p, i) => (
                  <circle key={i} cx={p.x} cy={p.y} r={size / 2} fill="#fbbf24" />
                ))}
              </svg>
            )}
          </div>
        </div>
        {menu && (
          <div
            className="fixed z-50 max-h-52 w-52 overflow-auto rounded border border-zinc-600 bg-zinc-900 p-1 text-xs shadow-xl"
            style={{ left: menu.x, top: menu.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {menu.nodes.map((n) => (
              <button
                key={n.id}
                className="block w-full truncate rounded p-2 text-left hover:bg-blue-700"
                onClick={() => {
                  editor().selectNodes([n.id]);
                  inspect();
                  setMenu(undefined);
                }}
              >
                {n.name} · {n.type}
                {n.locked ? ' · 已锁定' : ''}
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
