import { parseProcessing } from './processing';
import { parseFormat } from './valueFormats';
import type { TagDefinition } from '../../types/scada';
import { numericIssue } from '../../tagNumbers';
import type { DeviceConfig } from '../../types/scada';

export const kinds = [
  'bool',
  'int16',
  'uint16',
  'int32',
  'uint32',
  'int64',
  'uint64',
  'float32',
  'float64',
  'int',
  'float',
  'string',
  'datetime',
  'struct',
];
const columns = {
  id: '变量 ID',
  name: '变量名称',
  description: '描述',
  groupName: '变量组',
  scope: '作用域',
  deviceId: '设备 ID',
  dataType: '数据类型',
  address: '地址',
  writable: '可写',
  pollIntervalMs: '周期(ms)',
  acquisitionMode: '采集模式',
  byteOrder: '字节序',
  unit: '单位',
  archive: '归档',
  expression: '表达式',
  initialValue: '初值(JSON)',
  retain: '保持',
  minValue: '写入下限',
  maxValue: '写入上限',
  deadband: '死区',
  udtName: '结构体模板',
  decimals: '显示精度',
  readMin: '读取下限',
  readMax: '读取上限',
  rawMin: '原始起点',
  rawMax: '原始终点',
  engMin: '工程起点',
  engMax: '工程终点',
  acquisition: '采集与反馈(JSON)',
  format: '枚举时间与编码(JSON)',
  processing: '数据处理链(JSON)',
};
type Key = keyof typeof columns;
const keys = Object.keys(columns) as Key[];
// PostgreSQL, SQLite and browser drafts can serialize the same object in different key orders.
function stableJson(value: unknown) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((k) => [k, item[k]]))
      : item,
  );
}
function encode(t: TagDefinition): Record<Key, string> {
  const flat = {
    ...t,
    ...t.numeric,
    ...t.numeric?.scale,
    retain: !!t.retain,
    initialValue: JSON.stringify(t.initialValue),
    acquisition: t.acquisition ? stableJson(t.acquisition) : '',
    format: t.format ? stableJson(t.format) : '',
    processing: t.processing?.length ? stableJson(t.processing) : '',
  };
  return Object.fromEntries(keys.map((k) => [k, String(flat[k] ?? '')])) as Record<Key, string>;
}
export function changes(old: TagDefinition, t: TagDefinition) {
  const a = encode(old),
    b = encode(t);
  return keys.filter((k) => a[k] !== b[k]).map((k) => columns[k] + '  ' + (a[k] || '空') + ' → ' + (b[k] || '空'));
}
export async function exportExcel(tags: TagDefinition[], name: string) {
  const { Workbook } = await import('exceljs');
  const book = new Workbook();
  const sheet = book.addWorksheet('变量点表', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  sheet.columns = keys.map((k) => ({
    header: columns[k],
    key: k,
    width: k === 'acquisition' ? 52 : ['name', 'id', 'address', 'description', 'expression'].includes(k) ? 26 : 17,
    style: { numFmt: '@' },
  }));
  sheet.getRow(1).eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF174376' } };
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  });
  sheet.getRow(1).height = 26;
  for (const t of tags) sheet.addRow(encode(t));
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, tags.length + 1), column: keys.length },
  };
  const help = book.addWorksheet('填写说明');
  help.getColumn(1).width = 110;
  for (const text of [
    '按变量 ID 匹配。修改 ID 会新增变量，需要联动改名请在 Studio 中操作。',
    '保留第一行标题。可删除不想更新的列，空白单元格代表清空或使用默认值。',
    '新建外部变量至少填写变量 ID、设备 ID、数据类型和地址。布尔值填写 true 或 false。',
    '作用域可选 external、internal、shared、calculated。系统点仅供查阅。',
    '数据类型可选 ' + kinds.join('、'),
    '初值按 JSON 填写，字符串和大整数使用双引号。按文本填写地址，避免 Excel 丢失前导零。',
    '仅从变量点表导入。请使用值，公式须先粘贴为值。单次读取最多 10000 行，大点表请分批提交。',
  ])
    help.addRow([text]);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([await book.xlsx.writeBuffer()], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  );
  link.download = name + '-变量点表.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

function decode(f: Record<Key, string>, projectId: string): TagDefinition {
  const num = (k: Key) => {
    if (!f[k].trim()) return undefined;
    const n = Number(f[k]);
    if (!Number.isFinite(n)) throw Error(columns[k] + ' 需要数值');
    return n;
  };
  const bool = (k: Key) => {
    const s = f[k].trim().toLowerCase();
    if (['1', 'true', '是'].includes(s)) return true;
    if (['0', 'false', '否', ''].includes(s)) return false;
    throw Error(columns[k] + ' 需要 true 或 false');
  };
  const initialValue = f.initialValue ? JSON.parse(f.initialValue) : undefined;
  if (
    initialValue != null &&
    (!['string', 'boolean', 'number'].includes(typeof initialValue) ||
      (typeof initialValue === 'number' && Number.isInteger(initialValue) && !Number.isSafeInteger(initialValue)))
  )
    throw Error('初值应为标量，大整数请使用双引号');
  const acquisition = f.acquisition ? JSON.parse(f.acquisition) : undefined;
  if (acquisition != null && (typeof acquisition !== 'object' || Array.isArray(acquisition)))
    throw Error('采集与反馈需要 JSON 对象');
  const ends = [num('rawMin'), num('rawMax'), num('engMin'), num('engMax')];
  if (ends.some((n) => n != null) && ends.includes(undefined)) throw Error('请填写完整的量程端点');
  const [rawMin, rawMax, engMin, engMax] = ends as number[];
  const opt = {
    decimals: num('decimals'),
    readMin: num('readMin'),
    readMax: num('readMax'),
    scale: rawMin != null ? { rawMin, rawMax, engMin, engMax } : undefined,
  };
  const scope = f.scope.trim() || 'external',
    id = f.id.trim();
  return {
    id,
    name: f.name.trim() || id,
    scope,
    projectId,
    deviceId: f.deviceId.trim() || (scope === 'external' ? '' : scope),
    groupName: f.groupName.trim(),
    description: f.description,
    dataType: f.dataType.trim() as TagDefinition['dataType'],
    address: f.address.trim(),
    writable: bool('writable'),
    pollIntervalMs: num('pollIntervalMs') ?? 1000,
    acquisitionMode: f.acquisitionMode.trim() || 'service',
    byteOrder: f.byteOrder.trim() || 'device',
    unit: f.unit,
    archive: bool('archive'),
    expression: f.expression || undefined,
    initialValue,
    retain: bool('retain'),
    minValue: num('minValue') ?? null,
    maxValue: num('maxValue') ?? null,
    deadband: num('deadband') ?? 0,
    udtName: f.udtName || null,
    numeric: Object.values(opt).some((v) => v != null) ? opt : undefined,
    acquisition,
    format: parseFormat(f.format),
    processing: parseProcessing(f.processing),
  };
}
export function issue(t: TagDefinition, devices: Map<string, DeviceConfig>) {
  if (!t.id || t.id.includes('/') || ['__proto__', 'constructor', 'prototype', '.', '..'].includes(t.id))
    return '变量 ID 无效';
  if (!t.name.trim()) return '变量名称为空';
  if (!kinds.includes(t.dataType) || !['external', 'internal', 'shared', 'calculated', 'system'].includes(t.scope))
    return '数据类型或作用域无效';
  if (t.scope === 'external' && (!devices.has(t.deviceId) || !t.address.trim())) return '设备不存在或地址为空';
  if (t.scope === 'calculated' && (!t.expression?.trim() || t.writable)) return '计算变量需要表达式且只能只读';
  if (!Number.isInteger(t.pollIntervalMs) || t.pollIntervalMs < 0 || t.pollIntervalMs > 86400000 || t.deadband < 0)
    return '周期或死区无效';
  return numericIssue(t, devices.get(t.deviceId)?.driverType);
}
export async function importExcel(file: File, rows: TagDefinition[], projectId: string) {
  if (file.size > 12 * 1024 * 1024) throw Error('工作簿超过 12 MB，请拆分后重新导入');
  const { Workbook } = await import('exceljs');
  const book = new Workbook();
  await book.xlsx.load(await file.arrayBuffer());
  const sheet = book.getWorksheet('变量点表') ?? book.worksheets[0];
  if (!sheet || sheet.rowCount < 2 || sheet.rowCount > 10001) throw Error('请选择包含 1–10000 行数据的点表');
  const idx = new Map<Key, number>();
  sheet.getRow(1).eachCell((cell, n) => {
    const header = cell.text.trim();
    const key = keys.find((k) => k === header || columns[k] === header);
    if (!key || idx.has(key)) throw Error('未知或重复列 ' + header);
    idx.set(key, n);
  });
  if (!idx.has('id')) throw Error('缺少变量 ID 列');
  const current = new Map(rows.map((t) => [t.id, t]));
  const list: TagDefinition[] = [];
  sheet.eachRow((row, n) => {
    if (n === 1) return;
    try {
      const values: Partial<Record<Key, string>> = {};
      for (const [k, i] of idx) {
        const cell = row.getCell(i);
        if (cell.value != null && typeof cell.value === 'object') {
          if (!('richText' in cell.value)) throw Error(columns[k] + ' 请使用文本或数值，公式须先粘贴为值');
        }
        values[k] = cell.text;
      }
      if (!Object.values(values).some((s) => s.trim())) return;
      const old = current.get(values.id!.trim());
      const data = old ? encode(old) : (Object.fromEntries(keys.map((k) => [k, ''])) as Record<Key, string>);
      list.push(decode({ ...data, ...values }, projectId));
    } catch (e) {
      throw Error('第 ' + n + ' 行 · ' + String(e));
    }
  });
  if (!list.length) throw Error('没有可导入的变量');
  return list;
}
