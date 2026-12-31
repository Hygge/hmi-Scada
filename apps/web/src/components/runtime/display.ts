import type { AlarmEvent, Screen, TagPoint } from '../../types/scada';

export const intervals = [5, 10, 15, 30, 60, 120, 300];

export function displaySettings(search: string) {
  const params = new URLSearchParams(search);
  const seconds = params.get('display') === '1' ? Number(params.get('interval')) : 0;
  return {
    display: params.get('display') === '1',
    seconds: intervals.includes(seconds) ? seconds : 0,
  };
}

export function fitCanvas(screen: Pick<Screen, 'width' | 'height'>, width: number, height: number) {
  if (screen.width <= 0 || screen.height <= 0 || width <= 0 || height <= 0) return 1;
  return Math.min(width / screen.width, height / screen.height);
}

export function rotationPause(online: boolean, count: number, alarms: AlarmEvent[]) {
  if (count < 2) return '画面不足';
  if (!online) return '实时数据不可用';
  if (alarms.some(a => a.severity === 'critical' && a.state === 'active_unacked')) return '严重报警';
  return '';
}

export function usable(point?: TagPoint): point is TagPoint & {value: NonNullable<TagPoint['value']>} {
  return point?.quality === 'good' && point.value != null;
}

export function pointIssue(point?: TagPoint) {
  if (!point) return '未采样';
  if (point.details?.reason === 'stale') return '数据过期';
  if (point.quality === 'bad') return '质量异常';
  if (point.quality === 'uncertain') return '质量不确定';
  return point.value == null ? '无有效值' : '';
}
