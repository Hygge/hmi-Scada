import type { CanvasNode, EndpointAnchor } from '../../types/scada';
import { grid, pathGeometry, rotate, worldPath, type Point } from './geometry';

export type SnapPoint = Point & { anchor?: EndpointAnchor };
type Links = NonNullable<CanvasNode['anchors']>;
const sides = ['left', 'right', 'top', 'bottom'] as const;
const epsilon = 1e-6;
const same = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) < epsilon;
const horizontal = (a: Point, b: Point) => Math.abs(a.y - b.y) < epsilon;
const vertical = (a: Point, b: Point) => Math.abs(a.x - b.x) < epsilon;
const isPath = (n: CanvasNode) => n.type === 'line' || n.type === 'pipe';

export function anchorPosition(n: CanvasNode, side: EndpointAnchor['side']): Point {
  const v = rotate(
    {
      x: side === 'left' ? -n.width / 2 : side === 'right' ? n.width / 2 : 0,
      y: side === 'top' ? -n.height / 2 : side === 'bottom' ? n.height / 2 : 0,
    },
    n.rotation ?? 0
  );
  return { x: n.x + n.width / 2 + v.x, y: n.y + n.height / 2 + v.y };
}

// Only solid objects can own a persistent endpoint. Snapping to another path is positional.
export function snapTargets(nodes: CanvasNode[]): SnapPoint[] {
  return nodes.flatMap<SnapPoint>((n) => {
    if (n.hidden) return [];
    if (isPath(n)) {
      const points = worldPath(n);
      return [points[0], points.at(-1)!];
    }
    return sides.map((side) => ({ ...anchorPosition(n, side), anchor: { nodeId: n.id, side } }));
  });
}
export function closestPoint(p: Point, targets: SnapPoint[], zoom: number, snap: boolean): SnapPoint {
  let result: SnapPoint = { x: grid(p.x, snap), y: grid(p.y, snap) };
  if (!snap) return result;
  let best = 10 / zoom;
  for (const a of targets) {
    const d = Math.hypot(p.x - a.x, p.y - a.y);
    if (d < best || (d === best && a.anchor && !result.anchor)) {
      best = d;
      result = a;
    }
  }
  return result;
}
export function links(start?: EndpointAnchor, end?: EndpointAnchor) {
  return start || end ? { start, end } : undefined;
}

// Normalize consecutive collinear segments without losing the user's intermediate bends.
export function simplify(points: Point[]) {
  const result: Point[] = [];
  for (const p of points) {
    while (result.length > 1) {
      const a = result.at(-2)!,
        b = result.at(-1)!;
      if ((horizontal(a, b) && horizontal(b, p)) || (vertical(a, b) && vertical(b, p))) result.pop();
      else break;
    }
    if (!result.length || !same(result.at(-1)!, p)) result.push(p);
  }
  return result.length > 1 ? result : [points[0], points.at(-1)!];
}

export function routeEnds(points: Point[], start: Point, end: Point, ortho: boolean): Point[] {
  const path = points.map((p) => ({ ...p }));
  const last = path.length - 1;
  path[0] = start;
  path[last] = end;
  if (!ortho) return path;
  const firstHorizontal = horizontal(points[0], points[1]);
  const lastHorizontal = horizontal(points[last - 1], points[last]);
  if (last === 1) {
    if (vertical(start, end) || horizontal(start, end)) return path;
    const mid = firstHorizontal ? (start.x + end.x) / 2 : (start.y + end.y) / 2;
    return firstHorizontal
      ? [start, { x: mid, y: start.y }, { x: mid, y: end.y }, end]
      : [start, { x: start.x, y: mid }, { x: end.x, y: mid }, end];
  }
  if (firstHorizontal) path[1].y = start.y;
  else path[1].x = start.x;
  if (lastHorizontal) path[last - 1].y = end.y;
  else path[last - 1].x = end.x;
  return simplify(path);
}

export function pathPatch(
  node: CanvasNode,
  points: Point[],
  anchors: CanvasNode['anchors']
): Partial<CanvasNode> {
  const { pathPoints, ...geometry } = pathGeometry(points);
  return { ...geometry, rotation: 0, anchors, props: { ...node.props, pathPoints } };
}

// Drag a segment parallel to itself. Keep both endpoints fixed even on a two-point pipe.
export function offsetSegment(points: Point[], index: number, p: Point): Point[] {
  const a = points[index],
    b = points[index + 1];
  if (!a || !b || (!horizontal(a, b) && !vertical(a, b))) return points;
  const shifted = (v: Point) => (horizontal(a, b) ? { x: v.x, y: p.y } : { x: p.x, y: v.y });
  const prefix = points.slice(0, Math.max(1, index));
  const suffix = points.slice(Math.min(points.length - 1, index + 2));
  return simplify([...prefix, shifted(a), shifted(b), ...suffix]);
}

export function remapAnchors(node: CanvasNode, ids: Map<string, string>): CanvasNode {
  if (!node.anchors) return node;
  const remap = (link?: EndpointAnchor) => {
    const nodeId = link && ids.get(link.nodeId);
    return nodeId ? { ...link!, nodeId } : undefined;
  };
  return { ...node, anchors: links(remap(node.anchors.start), remap(node.anchors.end)) };
}
export function detachRemoved(nodes: CanvasNode[], removed: Set<string>): CanvasNode[] {
  if (!removed.size) return nodes;
  return nodes.map((n) => {
    if (!n.anchors) return n;
    const { start, end } = n.anchors;
    if (!(start && removed.has(start.nodeId)) && !(end && removed.has(end.nodeId))) return n;
    return {
      ...n,
      anchors: links(
        start && !removed.has(start.nodeId) ? start : undefined,
        end && !removed.has(end.nodeId) ? end : undefined
      ),
    };
  });
}

function follow(node: CanvasNode, anchors: Links, byId: Map<string, CanvasNode>) {
  const points = worldPath(node);
  const resolve = (link: EndpointAnchor | undefined, fallback: Point) => {
    const target = link && byId.get(link.nodeId);
    return target && !isPath(target) ? anchorPosition(target, link!.side) : fallback;
  };
  const start = resolve(anchors.start, points[0]);
  const end = resolve(anchors.end, points.at(-1)!);
  if (same(start, points[0]) && same(end, points.at(-1)!)) return node;
  return { ...node, ...pathPatch(node, routeEnds(points, start, end, node.type === 'pipe'), anchors) };
}

// One immutable transition for both the pointer preview and the undoable committed edit.
export function applyPatches(
  nodes: CanvasNode[],
  patches: Record<string, Partial<CanvasNode>>
): CanvasNode[] {
  const moved = new Set<string>();
  let changed = false;
  let hasConnections = false;
  const next = nodes.map((n) => {
    const patch = Object.hasOwn(patches, n.id) ? patches[n.id] : undefined;
    if (n.anchors || patch?.anchors) hasConnections = true;
    if (!patch || (n.locked && Object.keys(patch).some((k) => k !== 'locked' && k !== 'hidden'))) return n;
    if (Object.entries(patch).every(([k, v]) => n[k as keyof CanvasNode] === v)) return n;
    const updated = { ...n, ...patch };
    if (
      n.x !== updated.x ||
      n.y !== updated.y ||
      n.width !== updated.width ||
      n.height !== updated.height ||
      n.rotation !== updated.rotation
    )
      moved.add(n.id);
    changed = true;
    return updated;
  });
  if (!changed) return nodes;
  if (!hasConnections) return next;
  const byId = new Map(next.map((n) => [n.id, n]));
  return next.map((n, i) => {
    if (!n.anchors || !isPath(n) || n.locked) return n;
    const { start, end } = n.anchors;
    const targetMoved = (start && moved.has(start.nodeId)) || (end && moved.has(end.nodeId));
    const directEdit = Object.hasOwn(patches, n.id) && Object.hasOwn(patches[n.id], 'anchors');
    // Moving a path alone disconnects it. Moving the equipment keeps the links.
    if (moved.has(n.id) && !directEdit && !targetMoved) return { ...n, anchors: undefined };
    if (!targetMoved && !directEdit && !nodes[i].locked) return n;
    return follow(n, n.anchors, byId);
  });
}

// Pin end devices when a bend next to an attached endpoint is moved.
export function editBend(points: Point[], index: number, p: Point, anchors: Links): Point[] {
  const next = points.map((v) => ({ ...v }));
  const previous = next[index - 1],
    following = next[index + 1];
  const bend = points[index];
  if (horizontal(previous, bend)) previous.y = p.y;
  else previous.x = p.x;
  if (horizontal(following, bend)) following.y = p.y;
  else following.x = p.x;
  next[index] = p;
  if (index === 1 && anchors.start) next.unshift(points[0]);
  if (index === points.length - 2 && anchors.end) next.push(points.at(-1)!);
  return simplify(next);
}
