import type { AlarmEvent, CanvasNode, TagDefinition, TagPoint } from '../../types/scada';
import {usable} from '../runtime/display';

export const operations = {
  sum: '合计', avg: '平均值', min: '最小值', max: '最大值', active: '开启数', quality: '有效率',
};
export type Operation = keyof typeof operations;
export const windows = [30, 60, 300, 900];
export const windowLabel = (seconds: number) => seconds < 60 ? seconds + ' 秒' : seconds / 60 + ' 分钟';
export const multiTypes = ['stat_card', 'ranking', 'status_grid'];
export const widgetTypes = [...multiTypes, 'metric', 'alarm_summary'];

export function pointIds(node: CanvasNode) {
  const ids = Array.isArray(node.props.tagIds) ? node.props.tagIds : [];
  return [...new Set([node.tagId, ...ids].filter((id): id is string => typeof id === 'string' && !!id))];
}

export function numericPoint(point?: TagPoint) {
  if (!usable(point)) return null;
  // 64-bit integer strings outside the safe range must not be silently rounded.
  if (typeof point.value === 'string' && /^-?\d+$/.test(point.value) && Number.isSafeInteger(Number(point.value)))
    return Number(point.value);
  return typeof point.value === 'number' && Number.isFinite(point.value) ? point.value : null;
}

export function aggregate(points: (TagPoint | undefined)[], operation: Operation) {
  const values: number[] = [];
  for (const point of points) {
    if (!usable(point)) continue;
    if (operation === 'quality') values.push(1);
    else if (operation === 'active') {
      if (typeof point.value === 'boolean') values.push(Number(point.value));
    } else {
      const value = numericPoint(point);
      if (value !== null) values.push(value);
    }
  }
  const valid = values.length;
  const sum = values.reduce((a,b) => a+b, 0);
  // An incomplete total can look like a real drop in production.
  const result = !points.length ? null : operation === 'quality' ? 100 * valid / points.length
    : valid !== points.length || !valid ? null
    : operation === 'min' ? Math.min(...values) : operation === 'max' ? Math.max(...values)
    : operation === 'avg' ? sum / valid : sum;
  return {valid, result: Number.isFinite(result) ? result : null};
}

export function units(ids: string[], definitions: Record<string,TagDefinition>) {
  return [...new Set(ids.map(id => definitions[id]?.unit?.trim() ?? ''))];
}

export function alarmCounts(alarms: AlarmEvent[]) {
  let active = 0, critical = 0, unacked = 0, recovered = 0;
  for (const a of alarms) {
    if (a.state === 'active_unacked' || a.state === 'active_acked') {
      active++;
      if (a.severity === 'critical') critical++;
    }
    if (a.state === 'cleared_unacked') recovered++;
    if (a.state === 'active_unacked' || a.state === 'cleared_unacked') unacked++;
  }
  return { active, critical, unacked, recovered };
}
