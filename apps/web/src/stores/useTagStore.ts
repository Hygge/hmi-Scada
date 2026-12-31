import { create } from 'zustand';
import { connection, scadaApi, type WidgetSource } from '../transport/api';
import type { WsStatus } from '../transport/wsClient';
import type { DeviceConfig, HealthStatus, TagDefinition, TagPoint, TagValue } from '../types/scada';

export interface TrendSample {
  ts: number;
  val: number;
}

const MAX_TREND_SAMPLES = 90;

interface TagState {
  extraSubscriptions: string[];
  wsStatus: WsStatus;
  health: HealthStatus | null;
  devices: DeviceConfig[];
  definitions: Record<string, TagDefinition>;
  definitionList: TagDefinition[];
  /** 每个测点独立键存储，组件按 tagId 精准 selector 订阅，杜绝高频刷新引起整屏重渲染 */
  points: Record<string, TagPoint>;
  /** 每个测点近期采样环形缓存，供实时趋势曲线组件直接渲染 */
  trends: Record<string, TrendSample[]>;
  lastWriteError: string | null;

  setWsStatus: (status: WsStatus) => void;
  setHealth: (health: HealthStatus) => void;
  loadMetadata: () => Promise<void>;
  applyBatch: (incoming: TagPoint[]) => void;
  writeTag: (tagId: string, value: TagValue, confirmed?: boolean, source?: WidgetSource) => Promise<void>;
  clearWriteError: () => void;
}

let loadVersion = 0;
export const useTagStore = create<TagState>((set, get) => ({
  extraSubscriptions: [],
  wsStatus: 'disconnected',
  health: null,
  devices: [],
  definitions: {},
  definitionList: [],
  points: {},
  trends: {},
  lastWriteError: null,

  setWsStatus: (wsStatus) => set({ wsStatus }),
  setHealth: (health) => set({ health }),

  loadMetadata: async () => {
    const version = ++loadVersion;
    const id = connection.projectId;
    const before = get().points;
    const [health, devices, tagsWithSnap] = await Promise.all([
      scadaApi.health(),
      scadaApi.listDevices(),
      scadaApi.listTags(),
    ]);
    if (version !== loadVersion || id !== connection.projectId) return;

    const definitions: Record<string, TagDefinition> = {};
    const points: Record<string, TagPoint> = {};
    const trends: Record<string, TrendSample[]> = {};

    const live = get().points;
    for (const item of tagsWithSnap) {
      const { current: snapshot, ...def } = item;
      const point = live[def.id];
      const current = point && point !== before[def.id] && (!snapshot || Date.parse(point.ts) >= Date.parse(snapshot.ts))
        ? point : snapshot;
      definitions[def.id] = def;
      if (current) {
        points[def.id] = current;
        const ts = Date.parse(current.ts);
        if (current.quality === 'good' && typeof current.value === 'number' && Number.isFinite(current.value) && Number.isFinite(ts)) {
          trends[def.id] = [{ ts, val: current.value }];
        }
      }
    }

    set({
      health,
      devices,
      definitions,
      definitionList: Object.values(definitions),
      points,
      trends,
    });
  },

  applyBatch: (incoming) => {
    if (incoming.length === 0) return;
    set((state) => {
      const nextPoints = { ...state.points };
      const nextTrends = { ...state.trends };

      for (const pt of incoming) {
        const previous = nextPoints[pt.tagId];
        const ts = Date.parse(pt.ts);
        if (previous && Date.parse(previous.ts) > ts) continue;
        nextPoints[pt.tagId] = pt;
        if (pt.quality !== 'good' || typeof pt.value !== 'number' || !Number.isFinite(pt.value) || !Number.isFinite(ts)) {
          delete nextTrends[pt.tagId];
        } else {
          const prev = nextTrends[pt.tagId] ?? [];
          const sample: TrendSample = {
            ts,
            val: pt.value,
          };
          const last = prev.at(-1);
          if (last?.ts === ts && last.val === sample.val) continue;
          const retained = last?.ts === ts ? prev.slice(0,-1) :
            prev.length >= MAX_TREND_SAMPLES ? prev.slice(1) : prev;
          nextTrends[pt.tagId] = [...retained, sample];
        }
      }

      return { points: nextPoints, trends: nextTrends };
    });
  },

  writeTag: async (tagId, value, confirmed, source) => {
    try {
      set({ lastWriteError: null });
      await scadaApi.writeTag(tagId, value, undefined, confirmed, source);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ lastWriteError: msg });
      throw err;
    }
  },

  clearWriteError: () => set({ lastWriteError: null }),
}));
