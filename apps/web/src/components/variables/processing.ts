import type { ProcessingStep as Step, TagDefinition as Tag } from '../../types/scada';
export const names: Record<Step['kind'], string> = {
  curve: '分段线性换算',
  mean: '移动平均',
  median: '中值滤波',
  ema: '指数平滑',
  debounce: '防抖处理',
  guard: '异常值处理',
  integrate: '流量累计',
  pulse: '脉冲计数',
};
export const defaults: Record<Step['kind'], Step> = {
  curve: {
    kind: 'curve',
    points: [
      [0, 0],
      [50, 40],
      [100, 100],
    ],
  },
  mean: { kind: 'mean', window: 5 },
  median: { kind: 'median', window: 3 },
  ema: { kind: 'ema', alpha: 0.3 },
  debounce: { kind: 'debounce', threshold: 0.5, samples: 2, stableMs: 0 },
  guard: { kind: 'guard', low: 0, high: 100, jump: null, action: 'bad', replacement: null },
  integrate: { kind: 'integrate', seconds: 3600, gapMs: 10000, initial: 0 },
  pulse: { kind: 'pulse', threshold: 0.5, edge: 'rising', increment: 1, gapMs: 10000, initial: 0 },
};
export function parseProcessing(text?: string): Step[] | undefined {
  if (!text) return;
  const steps = JSON.parse(text);
  if (!Array.isArray(steps) || steps.length > 12) throw Error('处理链应为最多 12 个步骤的 JSON 数组');
  for (const s of steps) {
    if (typeof s?.kind !== 'string' || !Object.hasOwn(names, s.kind)) throw Error('未知处理步骤');
    if (s.kind === 'pulse' && !['rising', 'falling', 'both'].includes(s.edge)) throw Error('无效计数边沿');
    if (s.kind === 'guard' && !['bad', 'hold', 'clamp', 'replace'].includes(s.action)) throw Error('无效异常策略');
    for (const [key, v] of Object.entries(defaults[s.kind as Step['kind']])) {
      const val = s[key];
      if (key === 'points') {
        if (
          !Array.isArray(val) ||
          val.length < 2 ||
          val.length > 64 ||
          val.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))
        )
          throw Error('分段曲线应包含 2–64 个坐标对');
      } else if (
        v === null
          ? val != null && !Number.isFinite(val)
          : typeof v === 'number'
            ? !Number.isFinite(val)
            : typeof val !== typeof v
      )
        throw Error('处理步骤参数无效 · ' + key);
    }
  }
  return steps.length ? steps : undefined;
}
export const isTotal = (s: Step) => s.kind === 'pulse' || s.kind === 'integrate';
export function derived(t: Tag, id: string, unit: string, steps: Step[], retain: boolean): Tag {
  return {
    id,
    name: t.name + ' · ' + (steps.length ? names[steps[steps.length - 1].kind] : '处理结果'),
    description: '来源 ' + t.id,
    projectId: t.projectId,
    groupName: t.groupName,
    scope: 'calculated',
    deviceId: 'calculated',
    address: '',
    dataType: 'float64',
    unit,
    expression: '[' + t.id + ']',
    processing: steps,
    retain: retain && steps.some(isTotal),
    writable: false,
    archive: false,
    acquisitionMode: 'service',
    byteOrder: 'device',
    minValue: null,
    maxValue: null,
    pollIntervalMs: 0,
    deadband: 0,
  };
}
export function inputs(text: string) {
  const items = text
    .trim()
    .split(/[，,\s]+/)
    .map((x) => (x === '?' ? null : x ? Number(x) : NaN));
  if (items.length > 256 || items.some((x) => x != null && !Number.isFinite(x)))
    throw Error('请填写 1–256 个数字，通信失败用 ? 表示');
  return items;
}
