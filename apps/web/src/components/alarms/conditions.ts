import type { AlarmCondition, AlarmRule } from '../../types/scada';

export const conditions: Record<AlarmCondition,string> = {
  high_high:'高高限 HH ≥', high:'高限 H ≥', low:'低限 L ≤', low_low:'低低限 LL ≤',
  gt:'大于 >', gte:'大于等于 ≥', lt:'小于 <', lte:'小于等于 ≤',
  eq_bool:'开关量等于', bit:'位报警', comm_bad:'通信异常',
  rate_rise:'上升速率 ≥', rate_fall:'下降速率 ≥', rate_change:'绝对变化率 ≥',
};
export const limits: AlarmCondition[] = ['high_high','high','low','low_low'];
export const isRate = (c: AlarmCondition) => c.startsWith('rate_');
export const discrete = (c: AlarmCondition) => ['comm_bad','eq_bool','bit'].includes(c);
export function allowedConditions(type: string): AlarmCondition[] {
  const list: AlarmCondition[] = type==='bool' ? ['eq_bool'] :
    ['string','datetime','struct'].includes(type) ? [] :
    ['gt','gte','lt','lte', ...limits, 'rate_rise','rate_fall','rate_change'];
  if (type.includes('int')) list.push('bit');
  return [...list,'comm_bad'];
}
export function conditionText(rule: Pick<AlarmRule,'condition'|'thresholdTagId'|'threshold'|'bitIndex'>) {
  const c = rule.condition;
  if (c==='bit') return '位 ' + rule.bitIndex + ' = ' + rule.threshold;
  if (c==='comm_bad') return conditions[c];
  return conditions[c] + ' ' + (rule.thresholdTagId || (rule.threshold ?? '—')) + (isRate(c) ? ' /秒' : '');
}
