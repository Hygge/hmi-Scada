import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const vite = await createServer({
  root: fileURLToPath(new URL('.', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
const load = (path) => vite.ssrLoadModule('/src/' + path);
const { useEditorStore: store, flushDrafts } = await load('stores/useEditorStore.ts');
const { scadaApi: api, connection } = await load('transport/api.ts');
const { dialogs } = await load('components/common/dialogs.ts');
const { nodeTags, mapNode } = await load('components/devices/templates.ts');
const { projection, resize, appendPoint, editPoint, pathGeometry, worldPath, hit } = await load(
  'components/workbench/geometry.ts'
);
const { PreviewPoints, NodeRuntimeAnimatedBox, SymbolRenderer } = await load(
  'components/symbols/SymbolRenderer.tsx'
);
const { useTagStore } = await load('stores/useTagStore.ts');
const { brushPatch, replacement } = await load('components/workbench/SelectionTools.tsx');
const {
  anchorPosition,
  snapTargets,
  closestPoint,
  applyPatches,
  offsetSegment,
  editBend,
  pathPatch,
  links,
  routeEnds,
} = await load('components/workbench/connections.ts');
const { ScreenConflictError } = await load('transport/api.ts');
const { invalidateDraft } = await load('stores/screenDrafts.ts');
const realUpdateScreen = api.updateScreen;
const data = new Map();
const memory = {
  get length() {
    return data.size;
  },
  key: (i) => [...data.keys()][i] ?? null,
  getItem: (k) => data.get(k),
  setItem: (k, v) => data.set(k, v),
  removeItem: (k) => data.delete(k),
};
const get = store.getState;
const node = (id, x = 10) => ({ id, x, y: 10, width: 100, height: 50, name: id, type: 'rect', props: {} });
const screen = (id) => ({
  id,
  name: id,
  projectId: 'p',
  folder: '主画面',
  schemaVersion: 1,
  background: '#000000',
  width: 900,
  height: 600,
  updatedAt: 'v1',
  content: { nodes: [node('a'), node('b', 150)] },
});
const reset = store.getInitialState();
beforeEach(async () => {
  store.setState(reset, true);
  data.clear();
  Object.defineProperty(globalThis, 'localStorage', { value: memory, configurable: true });
  connection.server = 'local';
  connection.user = { name: 'designer' };
  api.listScreens = async () => [screen('A'), screen('B')];
  api.updateScreen = async (s) => ({ ...s, updatedAt: 'v2' });
  dialogs.decide = async () => true;
  await get().loadProjectScreens('p');
  get().openScreen('A');
});
after(async () => {
  store.setState(reset, true);
  await vite.close();
});

test('theme survives adding, editing, undo, redo and saving',async()=>{
  const {switchTheme}=await load('components/symbols/boardTheme.ts');
  get().updateScreenMeta(switchTheme(get().activeScreen,'jade'));
  get().addNode({type:'metric',label:'水压',defaultWidth:180,defaultHeight:100,defaultProps:{accentColor:'#38bdf8'}},30,30);
  assert.equal(get().activeScreen.content.nodes.at(-1).props.accentColor,'#42e6c2');
  get().updateNode('a',{x:125},true);
  get().undo();
  assert.equal(get().activeScreen.content.theme,'jade');
  get().redo();
  await get().saveActiveScreen();
  assert.equal(get().screens.find(s=>s.id==='A').content.theme,'jade');
});

test('closing a background tab preserves metadata, exact selection and history', () => {
  get().openScreen('B');
  get().openScreen('A');
  get().updateScreenMeta({ width: 1000 });
  get().selectNode('b');
  get().closeScreenTab('B');
  assert.equal(get().dirty, true);
  assert.deepEqual(get().selectedNodeIds, ['b']);
  get().undo();
  assert.equal(get().activeScreen.width, 900);
  get().redo();
  assert.equal(get().activeScreen.width, 1000);
});
test('switch, create, delete and undo do not cross screens', async () => {
  get().updateNode('a', { x: 44 }, true);
  get().openScreen('B');
  assert.equal(get().hasUnsaved(), true);
  assert.equal(get().dirty, false);
  api.createScreen = async () => screen('C');
  api.deleteScreen = async () => {};
  await get().createScreen('p', 'C');
  get().updateScreenMeta({ name: 'edited' });
  await get().deleteScreen('C');
  assert.equal(get().activeScreen.id, 'B');
  assert.equal(get().undoStack.length, 0);
  get().openScreen('A');
  assert.equal(get().activeScreen.content.nodes[0].x, 44);
  get().undo();
  assert.equal(get().activeScreen.content.nodes[0].x, 10);
});
test('saving a parked tab keeps newer edits, focus and undo', async () => {
  get().updateScreenMeta({ width: 1000 });
  const saving = get().saveActiveScreen();
  get().updateScreenMeta({ width: 1100 });
  get().openScreen('B');
  await saving;
  assert.equal(get().activeScreen.id, 'B');
  assert.equal(get().screens[0].width, 1000);
  get().openScreen('A');
  assert.equal(get().activeScreen.width, 1100);
  assert.equal(get().dirty, true);
  assert.equal(get().activeScreen.updatedAt, 'v2');
  await get().saveActiveScreen();
  assert.equal(get().dirty, false);
  assert.equal(data.size, 0);
});
test('failed save preserves unsaved data and enables retry', async () => {
  get().updateScreenMeta({ width: 777 });
  api.updateScreen = async () => {
    throw new Error('offline');
  };
  await assert.rejects(get().saveActiveScreen(), /offline/);
  assert.equal(get().activeScreen.width, 777);
  assert.ok(get().dirty && !get().saving);
});
test('local drafts survive reload and stay separate by user and runtime', async () => {
  get().updateScreenMeta({ width: 777 });
  get().openScreen('B');
  get().updateScreenMeta({ width: 888 });
  assert.ok(flushDrafts());
  assert.equal(data.size, 2);
  await get().loadProjectScreens('p', true);
  assert.equal(get().activeScreen.width, 900);
  connection.user = { name: 'other' };
  await get().loadProjectScreens('p');
  assert.equal(get().hasUnsaved(), false);
  connection.user = { name: 'designer' };
  await get().loadProjectScreens('p');
  assert.equal(get().activeScreen.width, 888);
  get().openScreen('A');
  assert.equal(get().activeScreen.width, 777);
  get().closeScreenTab('B');
  assert.equal(data.size, 1);
});
test('quota failures are visible and the active draft remains editable', () => {
  get().updateScreenMeta({ width: 1111 });
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      setItem() {
        throw Error('quota');
      },
    },
    configurable: true,
  });
  assert.equal(flushDrafts(), false);
  assert.equal(get().backupError, true);
  assert.equal(get().activeScreen.width, 1111);
});
test('locked items survive edit, layer, cut, delete and replacement', () => {
  get().updateNode('a', { locked: true }, true);
  get().updateNodeProps('a', { value: 99 });
  get().moveLayer('a', 'b');
  get().deleteNode('a');
  get().replaceNodes(['a'], []);
  get().selectNodes(['a', 'b']);
  get().cutSelected();
  assert.deepEqual(
    get().clipboard.map((n) => n.id),
    ['b']
  );
  assert.deepEqual(get().activeScreen.content.nodes, [{ ...node('a'), locked: true }]);
  get().undo();
  assert.equal(get().activeScreen.content.nodes.length, 2);
});
test('history shares unmodified nodes and cross-screen paste is independent', () => {
  const original = get().activeScreen;
  get().updateNode('a', { x: 70 }, true);
  assert.equal(get().activeScreen.content.nodes[1], original.content.nodes[1]);
  get().selectNode('a');
  get().copySelected();
  get().openScreen('B');
  get().pasteClipboard();
  assert.equal(get().activeScreen.content.nodes.length, 3);
  get().undo();
  assert.equal(get().activeScreen.content.nodes.length, 2);
  get().openScreen('A');
  assert.equal(get().activeScreen.content.nodes[0].x, 70);
});
test('projection round trips under tilt and zoom', () => {
  for (const tilt of [true, false])
    for (const zoom of [0.2, 1, 2.5]) {
      const p = projection(1920, 1080, zoom, tilt);
      const [a, b, c, d, e, f] = p.transform.slice(7, -1).split(',').map(Number);
      const result = p.invert(a * 431 + c * 752 + e, b * 431 + d * 752 + f);
      assert.ok(Math.hypot(result.x - 431, result.y - 752) < 1e-7);
    }
});
test('resizing respects rotated anchors and group proportions', () => {
  const a = node('a'),
    b = node('b', 210);
  const patches = resize([a, b], 'se', { x: 300, y: 50 }, true, false);
  assert.deepEqual(patches.b, { x: 410, y: 10, width: 200, height: 100 });
  assert.deepEqual(resize([{ ...a, rotation: 90 }], 'e', { x: 0, y: 10 }, false, false).a, {
    x: 5,
    y: 15,
    width: 110,
    height: 50,
  });
});
test('orthogonal points retain bends, persist and only hit the stroke', () => {
  const points = appendPoint([{ x: 10, y: 10 }], { x: 210, y: 90 }, true);
  const next = editPoint(points, 1, { x: 160, y: 20 }, true);
  assert.deepEqual(next, [
    { x: 10, y: 20 },
    { x: 160, y: 20 },
    { x: 160, y: 90 },
  ]);
  const { pathPoints, ...box } = pathGeometry(next);
  const pipe = { ...node('pipe'), ...box, type: 'pipe', props: { pathPoints } };
  assert.deepEqual(worldPath(pipe), next);
  assert.equal(hit(pipe, { x: 44, y: 20 }), true);
  assert.equal(hit(pipe, { x: 44, y: 70 }), false);
});
test('tag mapping covers charts, faults, animations and write events only', () => {
  const n = {
    ...node('a'),
    tagId: 'a',
    props: { faultTagId: 'b', tagIds: ['c'], text: 'a' },
    animation: { tagId: 'd', blinkTagId: 'e', visibleTagId: 'f' },
    events: [{ action: 'write_tag', tagId: 'g', value: 'a' }],
  };
  const result = mapNode(
    n,
    (id) => id.toUpperCase(),
    (s) => s
  );
  assert.deepEqual(nodeTags([result]).sort(), [...'ABCDEFG']);
  assert.equal(result.props.text, 'a');
  assert.equal(result.events[0].value, 'a');
});
test('preview renders simulated animation and disabled controls without touching live points', () => {
  const live = { run: { value: 0, quality: 'good' } };
  useTagStore.setState({ points: live });
  const n = {
    ...node('a'),
    type: 'control_button',
    tagId: 'run',
    animation: { tagId: 'run', offsetX: 60, degrees: 180, fill: true },
  };
  const h = React.createElement;
  const html = renderToStaticMarkup(
    h(
      PreviewPoints.Provider,
      { value: { run: { value: 50, quality: 'good' } } },
      h(NodeRuntimeAnimatedBox, { node: n }, h(SymbolRenderer, { node: n, interactive: false }))
    )
  );
  assert.match(html, /disabled/);
  assert.match(html, /left:40px/);
  assert.match(html, /rotate\(90deg\)/);
  assert.match(html, /height:50%/);
  assert.equal(useTagStore.getState().points, live);
});

test('brush copies visual data without mutating target binding, events, or aspect lock', () => {
  const source = {
    ...node('a'),
    props: { fillColor: 'blue', faultTagId: 'other' },
    style: { opacity: 50 },
  };
  const target = {
    ...node('b'),
    props: { fillColor: 'red', faultTagId: 'own' },
    style: { lockAspect: true },
    tagId: 'main',
    events: [{ action: 'write_tag', tagId: 'myWrite' }],
  };
  const patched = { ...target, ...brushPatch(source, target) };
  assert.equal(patched.props.fillColor, 'blue');
  assert.equal(patched.style.opacity, 50);
  assert.equal(patched.style.lockAspect, true);
  assert.equal(patched.props.faultTagId, 'own');
  assert.equal(patched.tagId, 'main');
  assert.equal(patched.events[0].tagId, 'myWrite');
});
test('replacement skips locked items, protects writes and checks types', () => {
  const nodes = [
    { ...node('a'), events: [{ action: 'write_tag', tagId: 'run' }] },
    { ...node('b'), locked: true, tagId: 'run' },
  ];
  const defs = { run: { id: 'run', dataType: 'bool' } };
  const target = { id: 'next', writable: true, dataType: 'bool' };
  assert.throws(() => replacement(nodes, 'run', { ...target, writable: false }, defs), /只读/);
  assert.throws(() => replacement(nodes, 'run', { ...target, dataType: 'int' }, defs), /类型/);
  const patch = replacement(nodes, 'run', target, defs);
  assert.equal(patch.a.events[0].tagId, 'next');
  assert.ok(!patch.b);
});
test('save all stops at first failure, leaving only affected tabs dirty and focused tab intact', async () => {
  get().updateScreenMeta({ width: 701 });
  get().openScreen('B');
  get().updateScreenMeta({ width: 702 });
  api.updateScreen = async (s) => {
    if (s.id === 'B') throw Error('offline');
    return s;
  };
  await assert.rejects(get().saveAll(), /offline/);
  assert.equal(get().screens[0].width, 701);
  assert.equal(get().parked.get('A').dirty, false);
  assert.equal(get().activeScreen.id, 'B');
  assert.equal(get().dirty, true);
});
test('undo to baseline clears local backup and redo remains available', () => {
  get().updateScreenMeta({ width: 500 });
  flushDrafts();
  assert.equal(data.size, 1);
  get().undo();
  assert.equal(get().dirty, false);
  assert.equal(data.size, 0);
  get().redo();
  assert.equal(get().dirty, true);
  assert.equal(get().activeScreen.width, 500);
});
test('path drawing merges collinear segments and guards legacy zero dimensions', () => {
  const path = appendPoint(
    [
      { x: 0, y: 20 },
      { x: 10, y: 20 },
    ],
    { x: 40, y: 20 },
    true
  );
  assert.equal(path.length, 2);
  const { a } = resize([{ ...node('a'), height: 0 }], 'se', { x: 20, y: 5 }, false, false);
  assert.ok(Object.values(a).every(Number.isFinite));
});
test('editor and preview render a draft without mounting live control callbacks', async () => {
  const { EditorCanvas } = await load('components/workbench/EditorCanvas.tsx');
  const { DraftPreview } = await load('components/workbench/DraftPreview.tsx');
  const h = React.createElement;
  const canvas = renderToStaticMarkup(
    h(EditorCanvas, { screen: get().activeScreen, project: { settings: {} }, inspect() {}, device() {} })
  );
  assert.match(canvas, /画管道/);
  assert.match(canvas, /适应窗口/);
  const preview = renderToStaticMarkup(
    h(DraftPreview, { screen: get().activeScreen, masters: [], close() {} })
  );
  assert.match(preview, /草稿预览/);
  assert.match(preview, /inert/);
});

test('drag creates one history entry, undo removes the backup and redo preserves geometry', () => {
  const before = get().activeScreen.content.nodes;
  get().updateNode('a', { x: 32 });
  get().updateNode('a', { x: 54 });
  get().commitHistorySnapshot(before);
  assert.equal(get().undoStack.length, 1);
  flushDrafts();
  get().undo();
  assert.equal(get().dirty, false);
  assert.equal(data.size, 0);
  get().redo();
  assert.equal(get().activeScreen.content.nodes[0].x, 54);
});
test('multi-selection layer changes preserve order and undo in one step', () => {
  get().replaceNodes([], [node('c'), node('d')]);
  get().selectNodes(['a', 'c']);
  get().reorderSelected('top');
  assert.deepEqual(
    get().activeScreen.content.nodes.map((n) => n.id),
    ['b', 'd', 'a', 'c']
  );
  get().undo();
  assert.deepEqual(
    get().activeScreen.content.nodes.map((n) => n.id),
    ['a', 'b', 'c', 'd']
  );
});

const attachments = links({ nodeId: 'a', side: 'right' }, { nodeId: 'b', side: 'left' });
const linkedPipe = () => {
  const pipe = { ...node('p'), type: 'pipe', tagId: 'flow', props: { pipeColor: '#123456' } };
  return {
    ...pipe,
    ...pathPatch(
      pipe,
      [
        { x: 110, y: 35 },
        { x: 150, y: 35 },
      ],
      attachments
    ),
  };
};
const route = () => get().activeScreen.content.nodes.find((n) => n.id === 'p');
function nearPoint(a, b) {
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 1e-6, JSON.stringify({ a, b }));
}
function assertOrthogonal(points) {
  for (let i = 1; i < points.length; i++)
    assert.ok(
      Math.abs(points[i].x - points[i - 1].x) < 1e-6 || Math.abs(points[i].y - points[i - 1].y) < 1e-6,
      JSON.stringify(points)
    );
}
test('rotated equipment exposes its actual side centres and hidden objects are ignored', () => {
  const rotated = { ...node('a'), rotation: 90 };
  const targets = snapTargets([rotated, { ...node('b'), hidden: true }]);
  assert.equal(targets.length, 4);
  const at = closestPoint({ x: 61, y: 84 }, targets, 1, true);
  nearPoint(at, { x: 60, y: 85 });
  assert.deepEqual(at.anchor, { nodeId: 'a', side: 'right' });
  assert.equal(closestPoint(at, targets, 1, false).anchor, undefined);
  assert.equal(closestPoint({ x: 65, y: 85 }, targets, 3, true).anchor, undefined);
});
test('drag preview is isolated, commit moves the pipe and device as one undo step', () => {
  get().replaceNodes([], [linkedPipe()]);
  const original = get().activeScreen.content.nodes;
  const patches = { a: { y: 80, width: 120, rotation: 90 } };
  const preview = applyPatches(original, patches);
  assert.equal(original[0].y, 10);
  assert.equal(original[2].props.pathPoints.length, 2);
  assert.equal(get().activeScreen.content.nodes, original);
  get().updateNodesBatch(patches, true);
  assert.deepEqual(get().activeScreen.content.nodes, preview);
  const points = worldPath(route());
  assertOrthogonal(points);
  nearPoint(points[0], anchorPosition(preview[0], 'right'));
  nearPoint(points.at(-1), { x: 150, y: 35 });
  assert.equal(route().props.pipeColor, '#123456');
  assert.equal(route().tagId, 'flow');
  get().undo();
  assert.equal(get().activeScreen.content.nodes, original);
  get().redo();
  assert.deepEqual(get().activeScreen.content.nodes, preview);
});
test('moving a locked pipe target defers rerouting until unlock', () => {
  get().replaceNodes([], [{ ...linkedPipe(), locked: true }]);
  const frozen = route();
  get().updateNode('a', { y: 110 }, true);
  assert.equal(route(), frozen);
  get().updateNode('p', { locked: false }, true);
  nearPoint(worldPath(route())[0], { x: 110, y: 135 });
});
test('deleting a target leaves a free endpoint and undo restores the link', () => {
  get().replaceNodes([], [linkedPipe()]);
  get().deleteNode('a');
  assert.equal(route().anchors.start, undefined);
  assert.deepEqual(route().anchors.end, attachments.end);
  get().undo();
  assert.deepEqual(route().anchors, attachments);
  get().updateNode('p', { x: 50 }, true);
  assert.equal(route().anchors, undefined);
});
test('duplicate and paste remap internal anchors and never link to unrelated objects', () => {
  get().replaceNodes([], [linkedPipe()]);
  get().selectNodes(['a', 'p']);
  get().copySelected();
  get().selectNodes(['a', 'b', 'p']);
  get().duplicateSelected();
  const [a, b, p] = get().activeScreen.content.nodes.slice(-3);
  assert.equal(p.anchors.start.nodeId, a.id);
  assert.equal(p.anchors.end.nodeId, b.id);
  assert.notEqual(a.id, 'a');
  get().openScreen('B');
  get().pasteClipboard();
  const [newA, newPipe] = get().activeScreen.content.nodes.slice(-2);
  assert.equal(newPipe.anchors.start.nodeId, newA.id);
  assert.equal(newPipe.anchors.end, undefined);
  get().selectNodes([newPipe.id]);
  get().duplicateSelected();
  assert.equal(get().activeScreen.content.nodes.at(-1).anchors, undefined);
});
test('pipe segment and corner handles keep both connected ends fixed', () => {
  const start = { x: 10, y: 20 },
    end = { x: 130, y: 20 };
  const moved = offsetSegment([start, end], 0, { x: 36, y: 45 });
  assert.deepEqual(moved, [start, { x: 10, y: 45 }, { x: 130, y: 45 }, end]);
  for (let i = 0; i < moved.length - 1; i++) {
    const path = offsetSegment(moved, i, { x: 60, y: 70 });
    assertOrthogonal(path);
    nearPoint(path[0], start);
    nearPoint(path.at(-1), end);
  }
  const bend = editBend(moved, 1, { x: 50, y: 52 }, attachments);
  assertOrthogonal(bend);
  nearPoint(bend[0], start);
  nearPoint(bend.at(-1), end);
});
test('repeated device movement keeps orthogonal pipe paths aligned', () => {
  let points = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
  ];
  for (let i = 0; i < 300; i++) {
    const start = { x: (i % 5) * 1.7, y: i % 13 },
      end = { x: 100 + (i % 8), y: (i % 9) * 2.1 };
    points = routeEnds(points, start, end, true);
    assertOrthogonal(points);
    nearPoint(points[0], start);
    nearPoint(points.at(-1), end);
    assert.ok(points.length <= 4);
  }
});
test('stale draft keeps version; conflict recovery saves a distinct copy and refreshes original', async () => {
  get().replaceNodes([], [linkedPipe()]);
  flushDrafts();
  const latest = { ...screen('A'), updatedAt: 'v3', name: '其他窗口' };
  api.listScreens = async () => [latest];
  api.getScreen = async () => latest;
  await get().loadProjectScreens('p');
  assert.equal(get().activeScreen.updatedAt, 'v1');
  api.updateScreen = async (s) => {
    throw new ScreenConflictError(s.id, 'stale');
  };
  await assert.rejects(get().saveActiveScreen(), ScreenConflictError);
  assert.equal(get().dirty, true);
  assert.equal(data.size, 1);
  api.createScreen = async (payload) => ({ ...screen('C'), ...payload });
  await get().saveCopy('A', '我的草稿', true);
  assert.equal(get().activeScreen.id, 'C');
  assert.deepEqual(route().anchors, attachments);
  get().openScreen('A');
  assert.equal(get().activeScreen.name, '其他窗口');
  assert.equal(get().dirty, false);
  assert.equal(data.size, 0);
});
test('copy failure and edits during copy preserve the uncommitted draft', async () => {
  get().updateScreenMeta({ width: 1270 });
  api.getScreen = async () => ({ ...screen('A'), updatedAt: 'v3' });
  api.createScreen = async () => {
    throw Error('offline');
  };
  await assert.rejects(get().saveCopy('A', 'copy', true), /offline/);
  assert.ok(get().dirty && !get().saving);
  api.createScreen = async (payload) => ({ ...screen('C'), ...payload });
  const pending = get().saveCopy('A', 'copy', true);
  get().updateScreenMeta({ width: 900 });
  await pending;
  assert.equal(get().activeScreen.id, 'A');
  assert.equal(get().activeScreen.width, 900);
  assert.equal(get().screens.find((s) => s.id === 'C').width, 1270);
  assert.equal(get().dirty, true);
});
test('an invalid local draft cannot replace the loaded screen', async () => {
  get().updateScreenMeta({ width: 1550 });
  flushDrafts();
  const key = [...data.keys()][0];
  data.set(key, JSON.stringify({ ...screen('A'), content: { nodes: [node('a'), node('a')] } }));
  await get().loadProjectScreens('p');
  assert.equal(get().activeScreen, null);
  assert.equal(get().hasUnsaved(), false);
});

test('saving one editor never removes a different window backup', async () => {
  get().updateScreenMeta({ name: '我的修改' });
  flushDrafts();
  const first = [...data.keys()][0];
  const other = first.split('#')[0] + '#other';
  data.set(other, JSON.stringify({ at: 123, screen: { ...screen('A'), name: '另一个窗口' } }));
  await get().saveActiveScreen();
  assert.equal(data.size, 1);
  assert.ok(data.has(other));
  await get().loadProjectScreens('p');
  assert.equal(get().activeScreen.name, '另一个窗口');
  data.set(other, JSON.stringify({ at: 456, screen: { ...screen('A'), name: '继续编辑' } }));
  get().closeScreenTab('A');
  assert.ok(data.has(other));
});
test('multiple snapshots offer a choice and legacy drafts are recoverable', async () => {
  get().updateScreenMeta({ name: '今日草稿' });
  flushDrafts();
  const first = [...data.keys()][0];
  const legacy = first.split('#')[0];
  data.set(legacy, JSON.stringify({ ...screen('A'), name: '旧草稿' }));
  const form = dialogs.form;
  try {
    dialogs.form = async (_, fields) => {
      assert.equal(fields[0].options.length, 2);
      return { version: '1' };
    };
    await get().loadProjectScreens('p');
    assert.equal(get().activeScreen.name, '旧草稿');
    get().updateScreenMeta({ name: '修订' });
    flushDrafts();
    assert.ok(!data.has(legacy));
    assert.ok(data.has(first));
    assert.equal(data.size, 2);
    await get().saveActiveScreen();
    assert.equal(data.size, 1);
    assert.ok(data.has(first));
  } finally {
    dialogs.form = form;
  }
});
test('a still open tab backs up again if another window consumes its snapshot', () => {
  get().updateScreenMeta({ name: '未保存' });
  flushDrafts();
  const key = [...data.keys()][0];
  data.delete(key);
  assert.ok(invalidateDraft(key));
  flushDrafts();
  assert.equal(JSON.parse(data.get(key)).screen.name, '未保存');
});

test('the API submits the original timestamp and distinguishes version conflicts from other failures', async () => {
  const fetch = globalThis.fetch;
  const previousWindow = globalThis.window;
  const oldConnection = { ...connection };
  globalThis.window = {
    __SCADA_SERVER_URL__: 'https://example.test',
    location: { href: 'https://example.test/' },
  };
  connection.projectId = 'p';
  connection.authenticate('test');
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(JSON.parse(init.body).expectedUpdatedAt, 'v1');
      assert.equal(new URL(url).searchParams.get('projectId'), 'p');
      return Response.json({ code: 'screen_version_conflict', error: 'conflict' }, { status: 409 });
    };
    await assert.rejects(
      realUpdateScreen(screen('A')),
      (e) => e instanceof ScreenConflictError && e.screenId === 'A'
    );
    globalThis.fetch = async () => Response.json({ error: 'other' }, { status: 409 });
    await assert.rejects(
      realUpdateScreen(screen('A')),
      (e) => !(e instanceof ScreenConflictError) && e.message === 'other'
    );
  } finally {
    globalThis.fetch = fetch;
    if (!previousWindow) delete globalThis.window;
    else globalThis.window = previousWindow;
    Object.assign(connection, oldConnection);
  }
});
test('undo and redo never silently rebase a stale recovered edit', async () => {
  get().updateScreenMeta({ name: 'old draft' });
  flushDrafts();
  api.listScreens = async () => [{ ...screen('A'), updatedAt: 'v3' }];
  await get().loadProjectScreens('p');
  get().undo();
  assert.equal(get().activeScreen.updatedAt, 'v3');
  get().redo();
  assert.equal(get().activeScreen.updatedAt, 'v1');
});
test('undo after a successful save uses that save as its base', async () => {
  get().updateScreenMeta({ width: 1500 });
  await get().saveActiveScreen();
  get().undo();
  assert.equal(get().activeScreen.updatedAt, 'v2');
  assert.equal(get().activeScreen.width, 900);
  get().redo();
  assert.equal(get().dirty, false);
});
test('restricted projects do not recover draft content', async () => {
  get().updateScreenMeta({ name: 'private draft' });
  flushDrafts();
  connection.user.restrictedProjects = ['p'];
  await get().loadProjectScreens('p');
  get().openScreen('A');
  assert.equal(get().activeScreen.name, 'A');
  assert.equal(get().dirty, false);
});
