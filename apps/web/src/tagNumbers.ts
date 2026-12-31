import { formatted } from './components/variables/valueFormats';
import { s7IntegerWidth, isModbus, isPlc } from './transport/protocols';
import type { LinearScale, TagDefinition, TagValue } from './types/scada';

export const isNumeric = (t: TagDefinition) => /^(u?int|float)(16|32|64)?$/.test(t.dataType);
export const canScale = (t: TagDefinition) => t.scope === 'external' && isNumeric(t) && !['int64', 'uint64'].includes(t.dataType);
export function displayValue(tag: TagDefinition | undefined, value: TagValue | undefined, fallback = '—') {
  if (value == null) return fallback;
  const text=formatted(tag?.format,value);
  if(text!=null)return text;
  const d = tag?.numeric?.decimals;
  return typeof value === 'number' && d != null && Number.isInteger(d) && d >= 0 && d <= 12
    ? value.toFixed(d) : String(value);
}

const outside = (v: number, a: number, b: number) => v < Math.min(a,b) || v > Math.max(a,b);
export function engineeringValue(s: LinearScale, raw: number) {
  if (raw === s.rawMin) return s.engMin;
  if (raw === s.rawMax) return s.engMax;
  return s.engMin + (raw - s.rawMin) / (s.rawMax - s.rawMin) * (s.engMax - s.engMin);
}
function writeScale(t:TagDefinition,v:number):LinearScale|undefined {
  const first=t.processing?.[0];
  if(first?.kind!=='curve'||t.processing?.length!==1)return t.numeric?.scale;
  const pts=first.points;
  for(let i=1;i<pts.length;i++) {
    const [rawMin,engMin]=pts[i-1], [rawMax,engMax]=pts[i];
    if(!outside(v,engMin,engMax))return {rawMin,engMin,rawMax,engMax};
  }
}
export function rawValue(tag: TagDefinition, value: number) {
  const s = writeScale(tag,value);
  if (!s) return value;
  const result = value === s.engMin ? s.rawMin : value === s.engMax ? s.rawMax :
    s.rawMin + (value - s.engMin) / (s.engMax - s.engMin) * (s.rawMax - s.rawMin);
  return tag.dataType.includes('int') ? Math.sign(result) * Math.round(Math.abs(result)) : result;
}
export function writeIssue(t: TagDefinition, v: number): string {
  const s = writeScale(t,v);
  if(!s && t.processing?.[0]?.kind==='curve')return '超出分段曲线范围';
  const valid = (x: number) => Number.isFinite(x) && (t.minValue == null || x >= t.minValue)
    && (t.maxValue == null || x <= t.maxValue) && (!s || !outside(x,s.engMin,s.engMax));
  if (!valid(v)) return '超出允许写入范围';
  if (!s && t.dataType.includes('int') && !Number.isSafeInteger(v)) return '请输入整数';
  if (s && t.dataType.includes('int') && !valid(engineeringValue(s, rawValue(t,v)))) return '按设备刻度取整后超出写入范围';
  return '';
}

export function numericIssue(t: TagDefinition, protocol?: string): string {
  const modbus=isModbus(protocol), s7=protocol==="siemens_s7";
  const n = t.numeric;
  if (t.minValue != null && t.maxValue != null && t.minValue > t.maxValue) return '写入下限大于上限';
  if (!n) return '';
  if (!isNumeric(t)) return '仅数值变量支持量程和精度';
  if (n.decimals != null && (!Number.isInteger(n.decimals) || n.decimals < 0 || n.decimals > 12)) return '小数位应为 0–12 的整数';
  if (n.readMin != null && n.readMax != null && n.readMin > n.readMax) return '读取下限大于上限';
  const s = n.scale;
  if (!s) return '';
  if (!canScale(t)) return '此变量不支持线性换算';
  const span = s.rawMax - s.rawMin, eng = s.engMax - s.engMin;
  if (!span || !eng || ![span,eng,eng/span,span/eng].every(Number.isFinite)) return '量程起点和终点必须有效且不同';
  const limits: Record<string,number[]> = { int16:[-32768,32767], uint16:[0,65535], int32:[-2147483648,2147483647], uint32:[0,4294967295] };
  const width = s7 ? s7IntegerWidth(t.address) : undefined;
  const bounds = width === 8 ? [0,255] : limits[t.dataType === 'int' ? modbus ? 'uint16' : width === 16 ? 'int16' : 'int32' : t.dataType];
  if (bounds && [s.rawMin,s.rawMax].some(v => !Number.isInteger(v) || outside(v,bounds[0],bounds[1]))) {
    return '原始端点应为 ' + bounds.join(' 到 ') + ' 的整数';
  }
  if ((t.dataType === 'float32' || (isPlc(protocol) && t.dataType === 'float')) &&
      (![s.rawMin,s.rawMax].every(v => Number.isFinite(Math.fround(v))) || Math.fround(s.rawMin) === Math.fround(s.rawMax))) return '原始量程超出 Float32 精度';
  if (t.writable && ((t.minValue != null && t.minValue > Math.max(s.engMin,s.engMax)) ||
    (t.maxValue != null && t.maxValue < Math.min(s.engMin,s.engMax)))) return '写入范围与工程量程没有交集';
  return '';
}
