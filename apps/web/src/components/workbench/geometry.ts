import type { CanvasNode } from '../../types/scada';

export type Point = { x: number; y: number };
export type Box = Point & { width: number; height: number };
export const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type Handle = (typeof handles)[number];
export const axes = (h: Handle) => ({
  x: h.includes('w') ? -1 : h.includes('e') ? 1 : 0,
  y: h.includes('n') ? -1 : h.includes('s') ? 1 : 0,
});
export const grid = (value: number, snap: boolean) =>
  snap ? Math.round(value / 10) * 10 : Math.round(value);
export function rotate({ x, y }: Point, degrees: number) {
  const angle = (degrees * Math.PI) / 180;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  return { x: x * c - y * s, y: x * s + y * c };
}
export function extent(nodes: Box[]): Box {
  const x = Math.min(...nodes.map((n) => n.x)),
    y = Math.min(...nodes.map((n) => n.y));
  return {
    x,
    y,
    width: Math.max(...nodes.map((n) => n.x + n.width)) - x,
    height: Math.max(...nodes.map((n) => n.y + n.height)) - y,
  };
}
export function bounds(n: Box & { rotation?: number }): Box {
  if (!n.rotation) return n;
  const u = rotate({ x: n.width, y: 0 }, n.rotation),
    v = rotate({ x: 0, y: n.height }, n.rotation);
  const width = Math.abs(u.x) + Math.abs(v.x),
    height = Math.abs(u.y) + Math.abs(v.y);
  return { x: n.x + (n.width - width) / 2, y: n.y + (n.height - height) / 2, width, height };
}
export function projection(width: number, height: number, zoom: number, tilt: boolean) {
  const angle = tilt ? -14 : 0;
  const squash = tilt ? Math.cos((34 * Math.PI) / 180) : 1;
  const { x: c, y: s } = rotate({ x: zoom, y: 0 }, angle);
  const top = -s * width * squash;
  return {
    width: c * width - s * height,
    height: c * height * squash + top,
    transform: 'matrix(' + [c, s * squash, -s, c * squash, 0, top].join(',') + ')',
    invert: (x: number, y: number) => rotate({ x: x / zoom, y: (y - top) / zoom / squash }, -angle),
  };
}

// Resize around the opposite anchor, including rotated single objects.
export function resize(nodes: CanvasNode[], handle: Handle, delta: Point, uniform: boolean, snap: boolean) {
  if (!nodes.length) return {};
  nodes = nodes.map((n) =>
    n.width > 0 && n.height > 0 ? n : { ...n, width: Math.max(1, n.width), height: Math.max(1, n.height) }
  );
  const single = nodes.length === 1;
  const angle = single ? (nodes[0].rotation ?? 0) : 0;
  const box = single ? nodes[0] : extent(nodes.map(bounds));
  const a = axes(handle),
    d = rotate(delta, -angle);
  const sx = a.x ? grid(box.width + a.x * d.x, snap) / box.width : 1;
  const sy = a.y ? grid(box.height + a.y * d.y, snap) / box.height : 1;
  const minX = Math.max(...nodes.map((n) => Math.min(1, 4 / n.width)));
  const minY = Math.max(...nodes.map((n) => Math.min(1, 4 / n.height)));
  let fx = Math.max(minX, sx),
    fy = Math.max(minY, sy);
  if (uniform || nodes.some((n) => n.style?.lockAspect || (!single && n.rotation))) {
    fx = fy = Math.max(minX, minY, Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy);
  }
  const shift = rotate(
    { x: (a.x * box.width * (fx - 1)) / 2, y: (a.y * box.height * (fy - 1)) / 2 },
    angle
  );
  const cx = box.x + box.width / 2,
    cy = box.y + box.height / 2;
  return Object.fromEntries(
    nodes.map((n) => [
      n.id,
      {
        x: Math.round(cx + shift.x + (n.x - cx) * fx),
        y: Math.round(cy + shift.y + (n.y - cy) * fy),
        width: Math.round(n.width * fx),
        height: Math.round(n.height * fy),
      },
    ])
  );
}

export function appendPoint(path: Point[], p: Point, orthogonal: boolean) {
  const last = path.at(-1);
  if (!last) return [p];
  if (last.x === p.x && last.y === p.y) return path;
  if (!orthogonal) return [...path, p];
  if (last.x === p.x || last.y === p.y) {
    const before = path.at(-2);
    if (before && ((before.x === last.x && last.x === p.x) || (before.y === last.y && last.y === p.y))) {
      return before.x === p.x && before.y === p.y ? path.slice(0, -1) : [...path.slice(0, -1), p];
    }
    return [...path, p];
  }
  const prev = path.at(-2);
  const horizontal = prev ? prev.x === last.x : Math.abs(p.x - last.x) >= Math.abs(p.y - last.y);
  return [...path, horizontal ? { x: p.x, y: last.y } : { x: last.x, y: p.y }, p];
}
export function editPoint(points: Point[], index: number, p: Point, ortho: boolean) {
  const next = points.map((v) => ({ ...v }));
  const original = points[index];
  next[index] = p;
  if (!ortho) return next;
  if (points.length === 2) return appendPoint([next[0]], next[1], true);
  for (const i of [index - 1, index + 1]) {
    const v = next[i];
    if (!v) continue;
    if (v.x === original.x) v.x = p.x;
    else v.y = p.y;
  }
  return next;
}
export function pathGeometry(points: Point[]) {
  const box = extent(points.map((p) => ({ ...p, width: 0, height: 0 })));
  const x = box.x - 8,
    y = box.y - 8,
    width = box.width + 16,
    height = box.height + 16;
  const pathPoints = points.map((p) => ({ x: (p.x - x) / width, y: (p.y - y) / height }));
  return { x, y, width, height, pathPoints };
}
export function pathOf(n: CanvasNode): Point[] {
  if (n.type !== 'pipe' && n.type !== 'line') return [];
  const pts = n.props.pathPoints;
  if (
    Array.isArray(pts) &&
    pts.length > 1 &&
    pts.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
  )
    return pts.map((p) => ({ x: p.x * n.width, y: p.y * n.height }));
  return n.props.orientation === 'vertical'
    ? [
        { x: n.width / 2, y: 0 },
        { x: n.width / 2, y: n.height },
      ]
    : [
        { x: 0, y: n.height / 2 },
        { x: n.width, y: n.height / 2 },
      ];
}
export function worldPath(n: CanvasNode) {
  return pathOf(n).map((p) => {
    const v = rotate({ x: p.x - n.width / 2, y: p.y - n.height / 2 }, n.rotation ?? 0);
    return { x: n.x + n.width / 2 + v.x, y: n.y + n.height / 2 + v.y };
  });
}
export function hit(n: CanvasNode, p: Point) {
  const v = rotate({ x: p.x - n.x - n.width / 2, y: p.y - n.y - n.height / 2 }, -(n.rotation ?? 0));
  if (Math.abs(v.x) > n.width / 2 || Math.abs(v.y) > n.height / 2) return false;
  const path = pathOf(n);
  if (!path.length) return true;
  const x = v.x + n.width / 2,
    y = v.y + n.height / 2;
  return path.slice(1).some((b, i) => {
    const a = path[i],
      dx = b.x - a.x,
      dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return (
      Math.hypot(x - a.x - t * dx, y - a.y - t * dy) <= Math.max(7, Number(n.props.strokeWidth ?? 14) / 2)
    );
  });
}
