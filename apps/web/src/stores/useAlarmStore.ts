import { create } from 'zustand';
import { connection, scadaApi, type WidgetSource } from '../transport/api';
import type { AlarmEvent, AlarmRule } from '../types/scada';

interface AlarmStoreState {
  rules: AlarmRule[];
  activeAlarms: AlarmEvent[];
  recentAlarms: AlarmEvent[];
  unackedCount: number;

  loadAlarms: () => Promise<void>;
  applyAlarmUpdate: (event: AlarmEvent) => void;
  acknowledge: (eventId: string, note?: string, source?: WidgetSource) => Promise<void>;
}

function countUnacked(list: AlarmEvent[]): number {
  let n = 0;
  for (const a of list) {
    if (a.state === 'active_unacked' || a.state === 'cleared_unacked') {
      n += 1;
    }
  }
  return n;
}

const rank = { critical: 0, warning: 1, info: 2 };
function priority(a: AlarmEvent, b: AlarmEvent) {
  return Number(!!a.ackedAt) - Number(!!b.ackedAt) || rank[a.severity] - rank[b.severity]
    || Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt);
}

let loadVersion = 0;
export const useAlarmStore = create<AlarmStoreState>((set, get) => ({
  rules: [],
  activeAlarms: [],
  recentAlarms: [],
  unackedCount: 0,

  loadAlarms: async () => {
    const version = ++loadVersion;
    const id = connection.projectId;
    const before = new Set(get().recentAlarms);
    const [rules, activeAlarms, recentAlarms] = await Promise.all([
      scadaApi.listAlarmRules(),
      scadaApi.listActiveAlarms(),
      scadaApi.listRecentAlarms(),
    ]);
    if (version !== loadVersion || id !== connection.projectId) return;
    const duringLoad = get().recentAlarms.filter(event => !before.has(event));
    set({
      rules,
      activeAlarms,
      recentAlarms,
      unackedCount: countUnacked(activeAlarms),
    });
    for (const event of duringLoad.reverse()) get().applyAlarmUpdate(event);
  },

  applyAlarmUpdate: (event) => {
    set((state) => {
      const previous = state.recentAlarms.find((item) => item.id === event.id);
      if ((previous?.ackedAt && !event.ackedAt) || (previous?.clearedAt && !event.clearedAt)) return state;
      const nextActive = state.activeAlarms.filter((a) => a.id !== event.id);
      if (event.state !== 'cleared_acked') {
        nextActive.push(event);
        nextActive.sort(priority);
      }
      const nextRecent = [
        event,
        ...state.recentAlarms.filter((a) => a.id !== event.id),
      ].slice(0, 100);

      return {
        activeAlarms: nextActive,
        recentAlarms: nextRecent,
        unackedCount: countUnacked(nextActive),
      };
    });
  },

  acknowledge: async (eventId, note, source) => {
    const id = connection.projectId;
    const updated = await scadaApi.ackAlarm(eventId, note, source);
    if (id === connection.projectId) get().applyAlarmUpdate(updated);
  },
}));
