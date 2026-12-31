import { connection } from './api';
import { platform } from '../platform/adapter';
import type { AlarmEvent, TagPoint } from '../types/scada';

export type WsStatus = 'connecting' | 'connected' | 'disconnected' | 'timeout' | 'syncing';

interface WsServerPacket {
  op: 'ready' | 'project_deleted' | 'snapshot' | 'batch' | 'alarm_update' | 'refresh' | 'pong' | 'error';
  points?: TagPoint[];
  event?: AlarmEvent;
  message?: string;
}

/**
 * 实时测点 WebSocket 客户端
 * - 断线自动指数退避重连
 * - 自动维护当前订阅点表集合，重连后立即重新订阅并拉取快照
 */
export class ScadaWsClient {
  private socket: WebSocket | null = null;
  private subscribedTags = new Set<string>();
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private retryCount = 0;
  private closedManually = false;

  private readonly onPoints: (points: TagPoint[]) => void;
  private readonly onStatus: (status: WsStatus) => void;
  private readonly onAlarm?: (event: AlarmEvent) => void;

  constructor(
    onPoints: (points: TagPoint[]) => void,
    onStatus: (status: WsStatus) => void,
    onAlarm: (event: AlarmEvent) => void,
    private readonly projectId: string,
    private readonly refresh: () => Promise<void>,
  ) {
    this.onPoints = onPoints;
    this.onStatus = onStatus;
    this.onAlarm = onAlarm;
  }

  connect() {
    this.closedManually = false;
    this.clearTimers();
    this.onStatus('connecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(platform.getWsUrl());
    } catch {
      this.retry('disconnected');
      return;
    }
    this.socket = ws;
    let lastMessage = Date.now();
    let ready = false;
    let refreshQueued = false;
    let syncStarted: number | null = null;
    const sync = async () => {
      // Collapse bursts of metadata updates into one trailing sync. Keep the
      // original timeout while a request is stalled, even if refreshes continue.
      if (syncStarted !== null) {
        refreshQueued = true;
        return;
      }
      syncStarted = Date.now();
      try {
        await this.refresh();
        if (this.socket !== ws) return;
        syncStarted = null;
        if (refreshQueued) {
          refreshQueued = false;
          void sync();
        } else {
          this.retryCount = 0;
          this.onStatus('connected');
        }
      } catch {
        if (this.socket === ws) this.retry('disconnected');
      }
    };

    // A quiet process still answers ping. A stuck handshake or a stalled refresh
    // must not leave an old snapshot looking live, even if close never arrives.
    this.pingTimer = window.setInterval(() => {
      if (this.socket !== ws) return;
      const now = Date.now();
      if (now - lastMessage >= 15000 || (syncStarted !== null && now - syncStarted >= 20000)) {
        this.retry('timeout');
      } else if (ready) {
        this.send({ op: 'ping' });
      }
    }, 5000);

    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.send({ op: 'auth', projectId: this.projectId, token: connection.credential() });
      if (this.subscribedTags.size > 0) {
        this.send({ op: 'subscribe', tagIds: Array.from(this.subscribedTags) });
      }
    };

    ws.onmessage = (evt) => {
      if (this.socket !== ws) return;
      try {
        const packet = JSON.parse(String(evt.data)) as WsServerPacket;
        if (packet.op !== 'ready' && !ready) return;
        if (!['ready','pong','batch','snapshot','alarm_update','refresh','project_deleted'].includes(packet.op)) return;
        lastMessage = Date.now();
        if (packet.op === 'ready') {
          ready = true;
          this.onStatus('syncing');
          void sync();
        }
        if (packet.op === 'project_deleted') {
          this.disconnect();
          window.location.reload();
          return;
        }
        if (packet.op === 'refresh') void sync();
        if ((packet.op === 'snapshot' || packet.op === 'batch') && packet.points) {
          this.onPoints(packet.points);
        } else if (packet.op === 'alarm_update' && packet.event && this.onAlarm) {
          this.onAlarm(packet.event);
        }
      } catch {
        // ignore malformed packets
      }
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) return;
      if (event.code === 4003) {
        this.disconnect();
        this.onStatus('disconnected');
        window.dispatchEvent(new Event('scada:unauthorized'));
        return;
      }
      this.retry('disconnected');
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private retry(status: 'timeout' | 'disconnected') {
    this.clearTimers();
    const old = this.socket;
    this.socket = null;
    old?.close();
    this.onStatus(status);
    if (this.closedManually) return;
    const delay = Math.min(1000 * 2 ** this.retryCount++, 10000);
    this.reconnectTimer = window.setTimeout(() => this.connect(), delay);
  }

  setSubscriptions(nextTagIds: string[]) {
    const nextSet = new Set(nextTagIds.filter(Boolean));
    const toAdd: string[] = [];
    const toRemove: string[] = [];

    for (const id of nextSet) {
      if (!this.subscribedTags.has(id)) toAdd.push(id);
    }
    for (const id of this.subscribedTags) {
      if (!nextSet.has(id)) toRemove.push(id);
    }

    this.subscribedTags = nextSet;

    if (toRemove.length > 0) {
      this.send({ op: 'unsubscribe', tagIds: toRemove });
    }
    if (toAdd.length > 0) {
      this.send({ op: 'subscribe', tagIds: toAdd });
    }
    return toAdd;
  }

  disconnect() {
    this.closedManually = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
  }

  private send(payload: unknown) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(payload));
    }
  }

  private clearTimers() {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}
