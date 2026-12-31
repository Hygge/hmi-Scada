import type { WidgetSource } from '../../transport/api';
import { memo, useMemo } from 'react';
import type { CanvasNode, DeviceTemplate } from '../../types/scada';
import { NodeRuntimeAnimatedBox, SymbolRenderer, type SymbolActionRequest } from '../symbols/SymbolRenderer';
import { resolveNodes } from './templates';
import { hasPanel } from './panels';

interface Props {
  source?: WidgetSource;
  accessibleScreens?: ReadonlySet<string>;
  node: CanvasNode;
  master?: DeviceTemplate;
  onOpen?: () => void;
  onAction?: (request: SymbolActionRequest) => void;
  onNavigate?: (id: string) => void;
  onOpenPopup?: (id: string) => void;
  onEvent?: (child: CanvasNode) => void;
}

export const DeviceGraphic = memo(function DeviceGraphic({ node, master, onOpen, onEvent, ...actions }: Props) {
  const nodes = useMemo(() => master ? resolveNodes(node, master) : [], [node, master]);
  if (!master) return <div className="border border-rose-500 bg-rose-950 p-2 text-xs">设备模板失效 · {node.name}</div>;
  return <div className={onOpen ? 'relative h-full w-full cursor-pointer hover:ring-1 hover:ring-sky-400' : 'pointer-events-none relative h-full w-full'}
    title={onOpen ? node.name + ' · 打开设备面板' : undefined}
    onClick={e => { e.stopPropagation();
      if (node.events?.some(ev => ev.trigger === 'click' && ev.action !== 'none')) onEvent?.(node);
      else onOpen?.(); }}>
    <div className="absolute origin-top-left" style={{ width: master.width, height: master.height,
      transform: 'scale(' + node.width / master.width + ',' + node.height / master.height + ')' }}>
      {nodes.filter(n => !n.hidden).map(n => {
        const event = n.events?.some(e => e.trigger === 'click' && e.action !== 'none');
        const control = ['control_button','numeric_input','dropdown','nav_button','popup_button','alarm_table','permission_manager','log_manager'].includes(n.type);
        return <NodeRuntimeAnimatedBox key={n.id} node={n}>
          <div className={event ? 'h-full w-full [&>*]:pointer-events-none' : 'h-full w-full'} onClick={e => {
            if (event || control) e.stopPropagation();
            if (event) onEvent?.(n);
          }}>
            <SymbolRenderer node={n} interactive={!!onOpen && !event && !hasPanel(n)} {...actions} />
          </div>
        </NodeRuntimeAnimatedBox>;
      })}
    </div>
    {onOpen && <button aria-label={'设备面板 · ' + node.name} className="absolute -top-1 -right-1 rounded border border-sky-800 bg-slate-900 px-1 text-[10px] text-sky-300 hover:bg-sky-800"
      onClick={e => { e.stopPropagation(); onOpen(); }}>面板</button>}
  </div>;
});
