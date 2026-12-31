import { boardStyle } from '../symbols/boardTheme';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DeviceGraphic } from '../devices/DeviceGraphic';
import { deviceSubscriptions } from '../devices/templates';
import { NodeRuntimeAnimatedBox, PreviewPoints, SymbolRenderer } from '../symbols/SymbolRenderer';
import { useTagStore } from '../../stores/useTagStore';
import type { DeviceTemplate, Screen, TagPoint } from '../../types/scada';

export function DraftPreview({
  screen,
  masters,
  close,
}: {
  screen: Screen;
  masters: DeviceTemplate[];
  close: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const ids = useMemo(() => deviceSubscriptions(screen.content.nodes, masters), [screen, masters]);
  const definitions = useTagStore((s) => s.definitions);
  const [points, setPoints] = useState<Record<string, TagPoint>>(() => {
    const live = useTagStore.getState().points;
    return Object.fromEntries(
      ids.map((id) => [
        id,
        live[id] ?? {
          tagId: id,
          value: definitions[id]?.dataType === 'bool' ? false : 0,
          ts: new Date().toISOString(),
          quality: 'good',
        },
      ])
    );
  });
  useEffect(() => {
    const dialog = modal.current!;
    const box = viewport.current!;
    dialog.showModal();
    const observer = new ResizeObserver(() =>
      setScale(Math.min(box.clientWidth / screen.width, box.clientHeight / screen.height))
    );
    observer.observe(box);
    return () => {
      observer.disconnect();
      dialog.close();
    };
  }, [screen]);
  return (
    <dialog
      ref={modal}
      onCancel={close}
      className="m-auto h-[94vh] w-[96vw] overflow-hidden rounded-lg border border-slate-700 bg-slate-950 text-slate-200 backdrop:bg-black/70"
    >
      <div className="flex h-full flex-col text-xs">
        <header className="flex items-center gap-4 border-b border-slate-700 px-4 py-3">
          <strong>{screen.name} · 草稿预览</strong>
          <span className="text-amber-300">模拟值仅在此窗口生效，禁用控制和事件</span>
          <button className="ml-auto rounded bg-sky-700 px-3 py-1.5" onClick={close}>
            返回设计器 · Esc
          </button>
        </header>
        <div className="flex min-h-0 flex-1">
          <div ref={viewport} className="relative min-w-0 flex-1 overflow-hidden">
            <div
              inert
              className="absolute top-1/2 left-1/2 overflow-hidden"
              style={{
                ...boardStyle(screen.content.theme),
                width: screen.width,
                height: screen.height,
                background: screen.background,
                transform: 'translate(-50%,-50%) scale(' + scale + ')',
              }}
            >
              <PreviewPoints.Provider value={points}>
                {screen.content.nodes
                  .filter((n) => !n.hidden)
                  .map((node) => (
                    <NodeRuntimeAnimatedBox key={node.id} node={node}>
                      {node.type === 'component' ? (
                        <DeviceGraphic
                          node={node}
                          master={masters.find((t) => t.id === node.props.templateId)}
                        />
                      ) : (
                        <SymbolRenderer node={node} interactive={false} />
                      )}
                    </NodeRuntimeAnimatedBox>
                  ))}
              </PreviewPoints.Provider>
            </div>
          </div>
          <aside className="w-56 shrink-0 space-y-3 overflow-auto border-l border-slate-700 bg-slate-900 p-3">
            <strong>变量模拟 · 初值取当前快照</strong>
            {!ids.length && <p>当前画面没有变量绑定</p>}
            {ids.map((id) => (
              <label className="block break-all" key={id}>
                {id}
                <input
                  className="mt-1 block w-full rounded border border-slate-600 bg-slate-950 p-1.5"
                  defaultValue={String(points[id]?.value ?? '')}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const value =
                      definitions[id]?.dataType === 'string'
                        ? raw
                        : raw === 'true' || raw === 'false'
                          ? raw === 'true'
                          : raw.trim() && Number.isFinite(Number(raw))
                            ? Number(raw)
                            : raw;
                    setPoints((prev) => ({ ...prev, [id]: { ...prev[id], value, quality: 'good' } }));
                  }}
                />
              </label>
            ))}
          </aside>
        </div>
      </div>
    </dialog>
  );
}
