import { isModbus, s7IntegerWidth } from '../../transport/protocols';
import type { TagDefinition as Tag, TagValue, TagFormat } from '../../types/scada';

export const defaults: TagFormat = { encoding: 'utf8', timeUnit: '', utc: false, labels: {} };
export function parseFormat(raw: string): TagFormat | undefined {
  if (!raw) return;
  const f = JSON.parse(raw);
  const isRecord = (x: unknown) => x != null && typeof x === 'object' && !Array.isArray(x);
  if (
    !isRecord(f) ||
    (f.labels !== undefined && (!isRecord(f.labels) || Object.values(f.labels).some((s) => typeof s !== 'string'))) ||
    (f.encoding !== undefined && !['utf8', 'ascii', 'gbk'].includes(f.encoding)) ||
    (f.utc !== undefined && typeof f.utc !== 'boolean') ||
    (f.timeUnit !== undefined && !['', 's', 'ms', 'iso'].includes(f.timeUnit))
  ) {
    throw Error('枚举时间与编码需要有效的 JSON 对象，状态文本必须为字符串');
  }
  return { ...defaults, ...f };
}
export const canFormat = (t: Tag) =>
  t.scope !== 'system' && (['bool', 'string', 'datetime'].includes(t.dataType) || t.dataType.includes('int'));
export function wordWidth(t: Tag, driver?: string) {
  if (t.processing?.length || t.numeric?.scale || !t.dataType.includes('int')) return 0;
  if (driver === 'siemens_s7' && ['int', 'uint16'].includes(t.dataType)) {
    const width = s7IntegerWidth(t.address);
    if (width) return width;
  }
  return t.dataType === 'int' ? (isModbus(driver) ? 16 : 32) : Number(t.dataType.slice(-2));
}
export function parseLabels(s: string, t: Tag, driver?: string) {
  const labels: Record<string, string> = {};
  const width = t.dataType === 'bool' ? 1 : wordWidth(t, driver);
  if (!width) throw Error('请先关闭量程换算');
  const signed = t.dataType.startsWith('int') && !(t.dataType === 'int' && (isModbus(driver) || width === 8));
  const bound = 1n << BigInt(width - (signed ? 1 : 0));
  for (const line of s.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const split = line.indexOf('='),
      key = line.slice(0, split).trim(),
      label = line.slice(split + 1).trim();
    if (split < 1 || !/^-?(0|[1-9]\d*)$/.test(key) || key === '-0' || !label || label.length > 128)
      throw Error('按 数字=状态文本 填写，每行一项，文本最多 128 字');
    if (BigInt(key) < (signed ? -bound : 0n) || BigInt(key) >= bound) throw Error('状态码超出范围 · ' + key);
    if (Object.hasOwn(labels, key)) throw Error('状态码重复 · ' + key);
    labels[key] = label;
  }
  if (Object.keys(labels).length > 256) throw Error('状态码最多 256 个');
  return labels;
}
export function formatted(f: TagFormat | undefined, value: NonNullable<TagValue>) {
  if (!f) return;
  const key = typeof value === 'boolean' ? String(Number(value)) : String(value);
  if (f.labels && Object.hasOwn(f.labels, key)) return f.labels[key];
  if (!f.timeUnit) return;
  const ms = f.timeUnit === 'iso' ? Date.parse(key) : Number(key) * (f.timeUnit === 's' ? 1000 : 1);
  const d = new Date(ms);
  if (!Number.isFinite(d.valueOf())) return '无效时间 · ' + key;
  const display = new Date(ms - (f.utc ? 0 : d.getTimezoneOffset() * 60000));
  if (!Number.isFinite(display.valueOf())) return '无效时间 · ' + key;
  const text = display.toISOString().replace('T', ' ');
  return text.slice(0, f.timeUnit === 's' ? -5 : -1) + (f.utc ? ' UTC' : '');
}
export function timeValue(f: TagFormat, input: string, type: string): string | number {
  const ms = Date.parse(input + (f.utc ? 'Z' : ''));
  if (!Number.isFinite(ms)) throw Error('请输入有效日期时间');
  if (f.timeUnit === 'iso') return new Date(ms).toISOString();
  const num = f.timeUnit === 's' ? Math.floor(ms / 1000) : ms;
  return type.endsWith('64') ? String(num) : num;
}
export function bitPoint(src: Tag, base: string, index: number, label: string): Tag {
  const id = base + '[' + index + ']';
  return {
    id,
    projectId: src.projectId,
    scope: 'calculated',
    deviceId: 'calculated',
    name: label.trim() || id,
    groupName: src.groupName,
    dataType: 'bool',
    description: src.id + ' · 位 ' + index,
    unit: '',
    writable: false,
    archive: false,
    deadband: 0,
    address: '',
    pollIntervalMs: 0,
    acquisitionMode: 'service',
    byteOrder: 'device',
    minValue: null,
    maxValue: null,
    expression: 'bit([' + src.id + '], ' + index + ')',
  };
}
export interface Branch {
  name: string;
  path: string;
  children: Map<string, Branch>;
  tag?: Tag;
}
export function branches(rows: Tag[]) {
  const root: Branch = { name: '', path: '', children: new Map() };
  const compare = new Intl.Collator('zh-CN', { numeric: true });
  for (const t of [...rows].sort((a, b) => compare.compare(a.id, b.id))) {
    let cur = root;
    for (const part of t.id.split(/\.|(?=\[\d+\])/).filter(Boolean)) {
      const path = cur.path + (cur.path && !part.startsWith('[') ? '.' : '') + part;
      if (!cur.children.has(part)) cur.children.set(part, { name: part, path, children: new Map() });
      cur = cur.children.get(part)!;
    }
    cur.tag = t;
  }
  return root;
}
