import type { CanvasNode, DeviceField, DeviceTemplate, TagDefinition } from '../../types/scada';
import { machines, machineTypes } from '../symbols/machineCatalog';

export const deviceToken = '${Device}';
export const labelToken = '${Label}';
export const roles = { monitor: '只读显示', switch: '开关控制', setpoint: '数值设定', command: '命令 · 写 true' };
export const prefixOf = (id: string) => id.includes('.') ? id.slice(0, id.lastIndexOf('.')) : '';

export interface DevicePanel {
  key: string;
  label: string;
  device: string;
  fields: (DeviceField & { tagId: string })[];
}

export function resolveId(props: CanvasNode['props'], pattern: string) {
  const overrides = props.overrides as Record<string, string> | undefined;
  const mapped = overrides && Object.hasOwn(overrides, pattern) ? overrides[pattern] : undefined;
  return typeof mapped === 'string' ? mapped : pattern.replaceAll(deviceToken, () => String(props.device ?? ''));
}

export function panelFor(node: CanvasNode, template: DeviceTemplate): DevicePanel {
  return { key: node.id, label: node.name, device: String(node.props.device),
    fields: template.fields.map(field => ({ ...field, tagId: resolveId(node.props, field.pattern) })) };
}

export function writesFor(nodes: CanvasNode[]) {
  const writes = new Set<string>();
  for (const n of nodes) {
    const command=n.props.panelControlTagId;
    if(n.props.panelMode==='split' && typeof n.props.panelStopTagId==='string') writes.add(n.props.panelStopTagId);
    if (typeof command==='string' && command) writes.add(command);
    else if (n.tagId && (n.props.clickable || ['control_button','numeric_input','dropdown'].includes(n.type))) writes.add(n.tagId);
    for (const e of n.events ?? []) if (e.action === 'write_tag' && e.tagId) writes.add(e.tagId);
  }
  return writes;
}

export function bindingError(tag: TagDefinition | undefined, role: DeviceField['role'], control = false) {
  if (!tag?.id) return '测点不存在';
  if ((role !== 'monitor' || control) && (!tag.writable || ['calculated', 'system'].includes(tag.scope))) return '测点只读';
  if (role === 'monitor') return '';
  if (role === 'setpoint') return ['bool', 'string', 'datetime', 'struct'].includes(tag.dataType) ? '需要数值' : '';
  return tag.dataType === 'bool' ? '' : '需要布尔值';
}

// 只替换明确的变量引用和显示文本，保留画面 ID、脚本、图片和事件常量。
export function mapNode(n: CanvasNode, tag: (id: string) => string, display: (s: string) => string): CanvasNode {
  const props = { ...n.props };
  for(const key of ['panelStopTagId','panelPermitTagId']) {
    const id=props[key];
    if(typeof id==='string' && id) props[key]=tag(id);
  }
  if (typeof props.faultTagId === 'string' && props.faultTagId) props.faultTagId = tag(props.faultTagId);
  if (typeof props.panelControlTagId === 'string' && props.panelControlTagId) props.panelControlTagId = tag(props.panelControlTagId);
  if (Array.isArray(props.tagIds)) props.tagIds = props.tagIds.map(id => tag(id));
  for (const key of ['label', 'text', 'title', 'onText', 'offText']) {
    const value = props[key];
    if (typeof value === 'string') props[key] = display(value);
  }
  const animation = n.animation && { ...n.animation };
  if (animation?.tagId) animation.tagId = tag(animation.tagId);
  if (animation?.blinkTagId) animation.blinkTagId = tag(animation.blinkTagId);
  if (animation?.visibleTagId) animation.visibleTagId = tag(animation.visibleTagId);
  return { ...n, name: display(n.name), props, animation, tagId: n.tagId && tag(n.tagId),
    events: n.events?.map(e => e.action === 'write_tag' && e.tagId ? { ...e, tagId: tag(e.tagId) } : e) };
}

export function nodeTags(nodes: CanvasNode[]) {
  const ids = new Set<string>();
  for (const node of nodes) mapNode(node, id => { ids.add(id); return id; }, s => s);
  return [...ids];
}

export function resolveNodes(instance: CanvasNode, master: DeviceTemplate) {
  const display = (s: string) => s.replaceAll(deviceToken, () => String(instance.props.device)).replaceAll(labelToken, () => instance.name);
  return master.nodes.filter(n => n.type !== 'component').map(n => mapNode(n, id => resolveId(instance.props, id), display));
}

export function fromSelection(nodes: CanvasNode[], prefix: string): DeviceTemplate {
  const x = Math.min(...nodes.map(n => n.x));
  const y = Math.min(...nodes.map(n => n.y));
  const tag = (id: string) => prefix && (id === prefix || id.startsWith(prefix + '.')) ? deviceToken + id.slice(prefix.length) : id;
  const display = (s: string) => prefix && s === prefix ? labelToken : tag(s);
  const children = nodes.map(n => ({ ...mapNode(n, tag, display), x: n.x - x, y: n.y - y, groupId: undefined }));
  return {
    id: 'device-' + Date.now().toString(36), version: 1, name: '自定义设备',
    width: Math.max(1, ...children.map(n => n.x + n.width)),
    height: Math.max(1, ...children.map(n => n.y + n.height)),
    nodes: children,
    fields: nodeTags(children).map(pattern => ({ pattern, label: pattern.split('.').pop() || pattern,
      role: children.some(child=>child.props.panelStopTagId===pattern ||
        (child.props.panelControlTagId===pattern && ['pulse','split'].includes(String(child.props.panelMode)))) ? 'command'
        : children.some(child=>child.props.panelControlTagId===pattern) ? 'switch' : 'monitor' })),
  };
}

function preset(type: 'valve' | 'pump', full = false): DeviceTemplate {
  const valve = type === 'valve';
  const status = valve ? '${Device}.OPEN' : '${Device}.RUN';
  const fields: DeviceField[] = [{ pattern: status, label: valve ? '阀门开关' : '运行状态', role: 'switch' }];
  const nodes: CanvasNode[] = [{ type, id: type, name: labelToken, x: 0, y: 0, width: 126, height: 130,
    tagId: status, props: { label: labelToken, faultTagId: full ? '${Device}.FAULT' : undefined } }];
  if (!valve) {
    fields.push({ pattern: '${Device}.CURRENT', label: '电流', role: 'monitor' });
    nodes.push({ type: 'value_card', id: 'current', name: '电流', x: 130, y: full ? 0 : 33, width: 118, height: 63,
      tagId: '${Device}.CURRENT', props: { unit: 'A', decimals: 2 } });
  }
  if (full) {
    fields.push({ pattern: '${Device}.FREQ', label: '频率', role: 'setpoint' },
      { pattern: '${Device}.FAULT', label: '故障', role: 'monitor' });
    nodes.push({ type: 'value_card', id: 'freq', name: '频率', x: 130, y: 67, width: 118, height: 63,
      tagId: '${Device}.FREQ', props: { unit: 'Hz', accentColor: '#34d399' } });
  }
  return { id: 'standard-' + (full ? 'vfd' : type), name: valve ? '开关阀' : full ? '变频泵' : '标准泵',
    width: valve ? 126 : 248, height: 130, version: 1, fields, nodes };
}

export const presets = [preset('pump'), preset('pump', true), preset('valve'),
  ...machineTypes.map((type): DeviceTemplate=>{
    const {label,signal,size:[width,height]}=machines[type];
    const pattern=deviceToken+signal.slice(signal.indexOf('.'));
    return {id:'standard-'+type, name:label, width,height,version:1,
      fields:[{pattern,label:label+'状态',role:'monitor'}],
      nodes:[{type,id:type,name:labelToken,x:0,y:0,width,height,tagId:pattern,props:{label:labelToken}}]};
  }),
];

export function deviceSubscriptions(nodes: CanvasNode[], templates: DeviceTemplate[]) {
  const ids = new Set(nodeTags(nodes));
  for (const n of nodes) {
    if (n.type !== 'component') continue;
    const master = templates.find(t => t.id === n.props.templateId);
    if (master) for (const field of master.fields) ids.add(resolveId(n.props, field.pattern));
  }
  return [...ids];
}
