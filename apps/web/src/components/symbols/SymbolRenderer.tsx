import { Pump, Valve, Tank, Pipe } from './ProcessEquipment';
import { MachineGraphic } from './MachineGraphic';
import { isMachine, machineState, machines } from './machineCatalog';
import { pathOf } from '../workbench/geometry';
import {displayValue, writeIssue} from '../../tagNumbers';
import { dialogs } from '../common/dialogs';
import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Bell,
  CheckCircle2,
  ClipboardList,
  ExternalLink,
  Image as ImageIcon,
  Send,
  Shield,
} from 'lucide-react';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { useTagStore } from '../../stores/useTagStore';
import { RuntimeMode } from '../runtime/RuntimeCanvas';
import { DashboardWidget } from './DashboardWidget';
import { TrendSymbol } from './TrendSymbol';
import { pointIds, widgetTypes } from './dashboard';
import { pointIssue, usable } from '../runtime/display';
import { scadaApi, hasPermission, type WidgetSource } from '../../transport/api';
import type {
  AuditLogRecord,
  CanvasNode,
  NodeAnimationConfig,
  NodeStyleConfig,
  TagPoint,
  TagValue,
} from '../../types/scada';

// Preview values are scoped to this React subtree, never applied to the live store.
export const PreviewPoints = React.createContext<Record<string,TagPoint> | null>(null);
function usePoint(id?:string) {
  const preview = React.useContext(PreviewPoints);
  return useTagStore(s => id ? (preview ?? s.points)[id] : undefined);
}

export interface SymbolActionRequest {
  pulseMs?:number;
  panelEcho?:string;
  tagId: string;
  label: string;
  nextValue: TagValue;
  confirm: boolean;
}

interface SymbolRendererProps {
  source?: WidgetSource;
  accessibleScreens?: ReadonlySet<string>;
  node: CanvasNode;
  interactive: boolean;
  onAction?: (req: SymbolActionRequest) => void;
  onNavigate?: (screenId: string) => void;
  onOpenPopup?: (screenId: string) => void;
}

/** 将「样式」检视器的外观/文本配置转为可直接作用于节点容器的 CSS */
export function computeNodeStyleCss(style?: NodeStyleConfig): React.CSSProperties {
  if (!style) return {};
  const css: React.CSSProperties = {};
  if (style.backgroundColor && style.backgroundColor !== 'transparent') {
    css.backgroundColor = style.backgroundColor;
  }
  if (style.borderWidth && style.borderWidth > 0) {
    css.border = `${style.borderWidth}px ${style.borderStyle ?? 'solid'} ${
      style.borderColor ?? '#38bdf8'
    }`;
  }
  if (style.borderRadius && style.borderRadius > 0) {
    css.borderRadius = style.borderRadius;
    css.overflow = 'hidden';
  }
  if (style.shadowMode === 'outer') {
    css.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.55)';
  } else if (style.shadowMode === 'inner') {
    css.boxShadow = 'inset 0 0 16px rgba(56, 189, 248, 0.35)';
  }
  if (typeof style.opacity === 'number' && style.opacity < 100) {
    css.opacity = Math.max(0, Math.min(1, style.opacity / 100));
  }
  if (style.fontFamily) css.fontFamily = style.fontFamily;
  if (style.fontSize) css.fontSize = style.fontSize;
  if (style.fontBold) css.fontWeight = 'bold';
  if (style.fontItalic) css.fontStyle = 'italic';
  if (style.fontUnderline) css.textDecoration = 'underline';
  if (typeof style.letterSpacing === 'number' && style.letterSpacing !== 0) {
    css.letterSpacing = `${style.letterSpacing}px`;
  }
  if (typeof style.lineHeight === 'number' && style.lineHeight > 0) {
    css.lineHeight = `${style.lineHeight}px`;
  }
  if (style.textColor) css.color = style.textColor;
  if (style.textAlign) css.textAlign = style.textAlign;
  return css;
}

function evalAnimCondition(
  pt: TagPoint | undefined,
  op: NodeAnimationConfig['visibleOp'] | NodeAnimationConfig['blinkOp'],
  threshold?: number
): boolean {
  if (!op || op === 'always') return true;
  if (op === 'none') return false;
  const num = asNumber(pt, 0);
  if (op === 'eq1') return asBool(pt);
  if (op === 'eq0') return !asBool(pt);
  if (op === 'gt') return num > (threshold ?? 0);
  if (op === 'lt') return num < (threshold ?? 0);
  return false;
}

/** 运行态独立动画包装器：通过细粒度 Zustand 订阅执行变量驱动显隐与告警闪烁 */
export const NodeRuntimeAnimatedBox: React.FC<{
  node: CanvasNode;
  onClick?: () => void;
  children: React.ReactNode;
}> = React.memo(({ node, onClick, children }) => {
  const anim = node.animation;
  const mode = React.useContext(RuntimeMode);
  const visTagId = anim?.visibleTagId;
  const blinkTagId = anim?.blinkTagId;
  const input = usePoint(anim?.tagId);
  const visPt = usePoint(visTagId);
  const blinkPt = usePoint(blinkTagId);

  const visible =
    !visTagId || !anim?.visibleOp || anim.visibleOp === 'always'
      ? true
      : (!mode || (mode.online && usable(visPt))) && evalAnimCondition(visPt, anim.visibleOp, anim.visibleValue);

  if (!visible || node.hidden) return null;
  const min=anim?.min ?? 0, max=anim?.max ?? 100;
  const value=asNumber(input,NaN);
  const active=mode?.online !== false && usable(input) && Number.isFinite(value) && min!==max;
  const fraction=active ? Math.max(0,Math.min(1,(value-min)/(max-min))) : 0;
  const rotation=(node.rotation??0)+(anim?.degrees??0)*fraction;
  const scale=1+((anim?.scalePercent??100)/100-1)*fraction;

  const blinking =
    (!mode || (mode.online && usable(blinkPt))) &&
    Boolean(blinkTagId) &&
    Boolean(anim?.blinkOp) &&
    anim?.blinkOp !== 'none' &&
    evalAnimCondition(blinkPt, anim?.blinkOp, anim?.blinkValue);

  const customCss = computeNodeStyleCss(node.style);

  return (
    <div
      onClick={onClick}
      className={blinking ? 'animate-alarm' : undefined}
      style={{
        ...customCss,
        position: 'absolute',
        left: node.x+(anim?.offsetX??0)*fraction,
        top: node.y+(anim?.offsetY??0)*fraction,
        width: node.width,
        height: node.height,
        transform: 'rotate('+rotation+'deg) scale('+scale+')',
        // A routed pipe may span an entire panel. Only its stroke should intercept clicks.
        pointerEvents: Array.isArray(node.props.pathPoints) ? 'none' : undefined,
        transition: anim?.tagId ? 'left .15s, top .15s, transform .15s' : undefined,
      }}
    >
      {children}
      {fraction>0 && (anim?.fill || anim?.tint) && <div className="pointer-events-none absolute inset-x-0 bottom-0"
        style={{height:anim.fill ? fraction*100+'%' : '100%',borderRadius:'inherit',
          backgroundColor:anim.tint ?? '#38bdf8',opacity:anim.fill ? .65 : fraction*.68}}/>}
    </div>
  );
});

function asBool(pt?: TagPoint): boolean {
  if (!pt || pt.value === null) return false;
  if (typeof pt.value === 'boolean') return pt.value;
  if (typeof pt.value === 'number') return pt.value !== 0;
  return pt.value === 'true' || pt.value === '1';
}

function asNumber(pt?: TagPoint, fallback = 0): number {
  if (!pt || pt.value === null) return fallback;
  if (typeof pt.value === 'number') return pt.value;
  if (typeof pt.value === 'boolean') return pt.value ? 1 : 0;
  const parsed = Number(pt.value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const QualityBadge: React.FC<{ quality?: string }> = ({ quality }) => {
  if (!quality || quality === 'good') return null;
  return (
    <span
      title={`通信质量异常: ${quality}`}
      className="absolute -top-1.5 -right-1.5 z-10 rounded bg-amber-500 px-1 text-[10px] font-bold text-slate-950 shadow"
    >
      ?
    </span>
  );
};

const AlarmTableSymbol: React.FC<{ node: CanvasNode; interactive: boolean; source?: WidgetSource }> =
  React.memo(({ node, interactive, source }) => {
    const mode = React.useContext(RuntimeMode);
    const activeAlarms = useAlarmStore((s) => s.activeAlarms);
    const acknowledge = useAlarmStore((s) => s.acknowledge);
    const label = String(node.props.label ?? node.name);
    const maxRows = Number(node.props.maxRows ?? 8);
    const rows = activeAlarms.slice(0, maxRows);

    return (
      <div className="flex h-full w-full flex-col overflow-hidden rounded-xl border board-panel shadow-lg">
        <div className="flex items-center justify-between border-b border-white/10 bg-black/10 px-3 py-2 text-xs">
          <span className="flex items-center gap-1.5 font-semibold text-slate-200">
            <Bell className="h-3.5 w-3.5 text-amber-400" /> {mode?.display ? label.replace(/（支持直接确认）$/, '') : label}
          </span>
          <span className="rounded-full bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
            {mode?.online === false ? '上次记录 ' + activeAlarms.length : '活动 ' + activeAlarms.filter(a => !a.clearedAt).length + ' / 共 ' + activeAlarms.length}
          </span>
        </div>
        <div className="flex-1 overflow-auto">
          {rows.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-1.5 text-xs text-emerald-400/80">
              {mode?.online === false ? <span className="text-amber-300">报警状态未知</span> :
                <><CheckCircle2 className="h-4 w-4" /> 当前无活动报警</>}
            </div>
          ) : (
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/60 text-[10px] text-slate-400">
                  <th className="px-2.5 py-1.5">发生时间</th>
                  <th className="px-2.5 py-1.5">级别</th>
                  <th className="px-2.5 py-1.5">测点</th>
                  <th className="px-2.5 py-1.5">报警内容</th>
                  <th className="px-2.5 py-1.5">状态</th>
                  {!mode?.display && <th className="px-2.5 py-1.5 text-right">操作</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((a) => {
                  const unacked =
                    a.state === 'active_unacked' || a.state === 'cleared_unacked';
                  return (
                    <tr
                      key={a.id}
                      className="border-b border-slate-800/60 hover:bg-slate-800/40"
                    >
                      <td className="px-2.5 py-1.5 tabular-nums">{new Date(a.triggeredAt).toLocaleString('zh-CN', {hour12: false})}</td>
                      <td className="px-2.5 py-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                            a.severity === 'critical'
                              ? 'bg-red-500/20 text-red-400'
                              : a.severity === 'warning'
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-sky-500/20 text-sky-300'
                          }`}
                        >
                          {{ critical: '严重', warning: '警告', info: '提示' }[a.severity]}
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px] text-sky-300">
                        {a.tagId}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-200">{a.message}</td>
                      <td className="px-2.5 py-1.5 font-mono text-[10px] text-slate-400">
                        {{ active_unacked: '活动未确认', active_acked: '活动已确认', cleared_unacked: '恢复未确认', cleared_acked: '恢复已确认' }[a.state]}
                      </td>
                      {!mode?.display && <td className="px-2.5 py-1.5 text-right">
                        {unacked && interactive && mode?.online !== false && !mode?.display && hasPermission('acknowledge') ? (
                          <button
                            type="button"
                            onClick={() => void acknowledge(a.id,undefined,source).catch((e) => void dialogs.notice(String(e)))}
                            className="rounded bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-amber-500"
                          >
                            确认
                          </button>
                        ) : (
                          <span className="text-[10px] text-slate-500">
                            {unacked ? '未确认' : '已确认'}
                          </span>
                        )}
                      </td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  });

/** 运行态内置「权限管理」控件（对照参考图 9） */
const PermissionManagerSymbol: React.FC<{ interactive: boolean }> = React.memo(
  ({ interactive }) => {
    const [tab, setTab] = useState<'users' | 'roles'>('users');
    const [query, setQuery] = useState('');
    const users = [
      { name: 'SuperAdmin', username: 'SuperAdmin', role: '超级管理员', dept: '系统内置' },
      { name: '张三', username: 'zhangsan', role: '工艺操作员', dept: '水务运维部' },
      { name: '李四', username: 'lisi', role: '值班工程师', dept: '自动化部' },
    ].filter(
      (u) => !query || u.name.includes(query) || u.username.toLowerCase().includes(query.toLowerCase())
    );
    const roles = [
      { name: '超级管理员', perms: '全工程读写 · 设备反控 · 权限管理', count: 1 },
      { name: '工艺操作员', perms: '画面监控 · 设备启停反控 · 报警确认', count: 2 },
      { name: '只读巡检员', perms: '仅查看实时画面与历史曲线', count: 4 },
    ];

    return (
      <div className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-[#323642] bg-[#1a1d24] text-xs text-zinc-200 shadow-lg">
        <div className="flex items-center justify-between border-b border-[#2c303b] bg-[#222631] px-3 py-2">
          <div className="flex items-center gap-1.5">
            <Shield className="h-3.5 w-3.5 text-blue-400" />
            <button
              type="button"
              disabled={!interactive}
              onClick={() => setTab('users')}
              className={`rounded px-2.5 py-0.5 text-[11px] font-medium ${
                tab === 'users' ? 'bg-blue-600 text-white' : 'text-zinc-400 hover:text-zinc-100'
              }`}
            >
              用户管理
            </button>
            <button
              type="button"
              disabled={!interactive}
              onClick={() => setTab('roles')}
              className={`rounded px-2.5 py-0.5 text-[11px] font-medium ${
                tab === 'roles' ? 'bg-blue-600 text-white' : 'text-zinc-400 hover:text-zinc-100'
              }`}
            >
              角色管理
            </button>
          </div>
          <input
            disabled={!interactive}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="请输入关键词"
            className="h-6 w-36 rounded border border-[#343846] bg-[#14161c] px-2 text-[11px] text-zinc-200 placeholder-zinc-500"
          />
        </div>
        <div className="flex-1 overflow-auto">
          {tab === 'users' ? (
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="bg-[#232733] text-zinc-400">
                <tr className="border-b border-[#2e3240]">
                  <th className="px-3 py-2">姓名</th>
                  <th className="px-3 py-2">用户名</th>
                  <th className="px-3 py-2">所属角色</th>
                  <th className="px-3 py-2">所属部门</th>
                  <th className="px-3 py-2 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.username} className="border-b border-[#262a35]">
                    <td className="px-3 py-2 text-zinc-100">{u.name}</td>
                    <td className="px-3 py-2 font-mono text-blue-300">{u.username}</td>
                    <td className="px-3 py-2 text-zinc-300">{u.role}</td>
                    <td className="px-3 py-2 text-zinc-400">{u.dept}</td>
                    <td className="px-3 py-2 text-right">
                      <span className="rounded bg-[#2b303e] px-2 py-0.5 text-[10px] text-zinc-300">
                        密码重置
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="bg-[#232733] text-zinc-400">
                <tr className="border-b border-[#2e3240]">
                  <th className="px-3 py-2">角色名称</th>
                  <th className="px-3 py-2">权限范围</th>
                  <th className="px-3 py-2 text-right">成员数</th>
                </tr>
              </thead>
              <tbody>
                {roles.map((r) => (
                  <tr key={r.name} className="border-b border-[#262a35]">
                    <td className="px-3 py-2 font-medium text-zinc-100">{r.name}</td>
                    <td className="px-3 py-2 text-zinc-400">{r.perms}</td>
                    <td className="px-3 py-2 text-right font-mono text-blue-300">{r.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }
);

/** 运行态内置「日志管理」控件（对照参考图 10，实时拉取后端审计日志） */
const LogManagerSymbol: React.FC<{ interactive: boolean }> = React.memo(({ interactive }) => {
  const [tab, setTab] = useState<'login' | 'ops' | 'module'>('ops');
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);

  useEffect(() => {
    let alive = true;
    void scadaApi
      .listAudits(50)
      .then((list) => {
        if (alive) setLogs(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [tab]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-[#323642] bg-[#1a1d24] text-xs text-zinc-200 shadow-lg">
      <div className="flex items-center justify-between border-b border-[#2c303b] bg-[#222631] px-3 py-2">
        <div className="flex items-center gap-1.5">
          <ClipboardList className="h-3.5 w-3.5 text-blue-400" />
          {(
            [
              ['ops', '操作日志'],
              ['login', '登录日志'],
              ['module', '模块日志'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              disabled={!interactive}
              onClick={() => setTab(id)}
              className={`rounded px-2.5 py-0.5 text-[11px] font-medium ${
                tab === id ? 'bg-blue-600 text-white' : 'text-zinc-400 hover:text-zinc-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="font-mono text-[10px] text-zinc-500">共 {logs.length} 条</span>
      </div>
      <div className="flex-1 overflow-auto">
        <table className="w-full border-collapse text-left text-[11px]">
          <thead className="bg-[#232733] text-zinc-400">
            <tr className="border-b border-[#2e3240]">
              <th className="px-3 py-2">操作时间</th>
              <th className="px-3 py-2">操作者</th>
              <th className="px-3 py-2">操作描述</th>
              <th className="px-3 py-2">目标对象</th>
            </tr>
          </thead>
          <tbody>
            {logs.length === 0 ? (
              <tr>
                <td colSpan={4} className="py-10 text-center text-zinc-500">
                  暂无操作日志（反控写值或确认报警后自动记录）
                </td>
              </tr>
            ) : (
              logs.map((l) => (
                <tr key={l.id} className="border-b border-[#262a35]">
                  <td className="px-3 py-1.5 font-mono text-zinc-400">
                    {new Date(l.ts).toLocaleString()}
                  </td>
                  <td className="px-3 py-1.5 text-zinc-200">{l.operator}</td>
                  <td className="px-3 py-1.5 font-mono text-blue-300">{l.action}</td>
                  <td className="px-3 py-1.5 font-mono text-zinc-300">{l.target}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
});

/** 数值输入控件（支持运行态实时下发设定值） */
const NumericInputSymbol: React.FC<{
  node: CanvasNode;
  interactive: boolean;
  onAction?: (req: SymbolActionRequest) => void;
}> = React.memo(({ node, interactive, onAction }) => {
  const tagId = node.tagId;
  const point = usePoint(tagId);
  const definition = useTagStore((s) => tagId ? s.definitions[tagId] : undefined);
  const [draft, setDraft] = useState('');
  const label = String(node.props.label ?? node.name);
  const unit = String(node.props.unit ?? '');

  const problem = definition && draft !== '' ? writeIssue(definition,Number(draft)) : '';
  const submit = () => {
    if (problem || !interactive || !tagId || !onAction || draft === '') return;
    const num = Number(draft);
    if (!Number.isFinite(num)) return;
    onAction({ tagId, label, nextValue: num, confirm: false });
    setDraft('');
  };

  return (
    <div className="flex h-full w-full items-center justify-between gap-2 rounded-lg border border-[#343846] bg-[#191c24] px-3 text-xs select-none">
      <div className="min-w-0">
        <div className="truncate text-[10px] text-zinc-400">{label}</div>
        <div className="font-mono text-sm font-bold text-sky-300">
          {point ? displayValue(definition,point.value,'--') : '--'} {unit}
        </div>
      </div>
      <div className="flex items-center gap-1">
        <input
          type="number"
          disabled={!interactive || !tagId}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
          }}
          placeholder="设定"
          className="h-7 w-16 rounded border border-[#3b4052] bg-[#111319] px-1.5 font-mono text-xs text-white focus:border-blue-500 focus:outline-none disabled:opacity-50"
        />
        <button
          type="button"
          title={problem || '写入工程值'}
          disabled={!interactive || !tagId || !!problem || draft === ''}
          onClick={submit}
          className="flex h-7 items-center rounded bg-blue-600 px-2 text-white hover:bg-blue-500 disabled:opacity-40"
        >
          <Send className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
});

/** 柱状对比图控件（支持绑定多测点实时对比） */
const BarChartSymbol: React.FC<{ node: CanvasNode }> = React.memo(({ node }) => {
  const mode = React.useContext(RuntimeMode);
  const preview = React.useContext(PreviewPoints);
  const points = useTagStore((s) => preview ?? s.points);
  const defs = useTagStore(s=>s.definitions);
  const label = String(node.props.label ?? node.name);
  const tagIds = pointIds(node);
  const palette = ['#38bdf8', '#10b981', '#f59e0b', '#a78bfa', '#f43f5e'];

  const items = tagIds.map((id, i) => ({
    id,
    short: id.includes('.') ? id.split('.').slice(-1)[0] : id,
    val: mode && (!mode.online || !usable(points[id])) ? null : Math.max(0, asNumber(points[id], 0)),
    color: palette[i % palette.length],
  }));
  const maxVal = Math.max(10, ...items.map((it) => (it.val ?? 0) * 1.15));

  return (
    <div className="flex h-full w-full flex-col rounded-lg border border-slate-700/80 bg-slate-900/90 p-3 shadow-inner select-none">
      <div className="mb-2 flex items-center justify-between text-xs">
        <span className="flex items-center gap-1.5 font-medium text-slate-200">
          <BarChart3 className="h-3.5 w-3.5 text-sky-400" /> {label}
        </span>
        <span className="font-mono text-[10px] text-slate-500">{items.length} 测点</span>
      </div>
      <div className="flex flex-1 items-end justify-around gap-2.5 px-1 pb-1">
        {!items.length && <span className="self-center text-xs text-slate-400">未绑定测点</span>}
        {items.map((it) => {
          const pct = it.val === null ? 0 : Math.min(100, Math.max(6, (it.val / maxVal) * 100));
          return (
            <div key={it.id} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
              <span className="font-mono text-[10px] text-slate-300">{it.val?.toFixed(defs[it.id]?.numeric?.decimals ?? 1) ?? '未知'}</span>
              <div className="flex w-full flex-1 items-end justify-center">
                <div
                  className="w-full max-w-[36px] rounded-t transition-all duration-300"
                  style={{
                    height: `${pct}%`,
                    background: `linear-gradient(180deg, ${it.color} 0%, ${it.color}55 100%)`,
                  }}
                />
              </div>
              <span className="w-full truncate text-center font-mono text-[9px] text-slate-400">
                {it.short}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

export const SymbolRenderer: React.FC<SymbolRendererProps> = React.memo(
  ({ node, interactive, onAction, onNavigate, onOpenPopup, source, accessibleScreens }) => {
    const tagId = node.tagId;
    const faultTagId =
      typeof node.props.faultTagId === 'string' ? node.props.faultTagId : undefined;

    const mode = React.useContext(RuntimeMode);
    const raw = usePoint(tagId);
    const point = mode && (!mode.online || !usable(raw)) ? undefined : raw;
    const definition = useTagStore((s) => tagId ? s.definitions[tagId] : undefined);
    const faultPoint = usePoint(faultTagId);
    const preview = React.useContext(PreviewPoints);
    if (widgetTypes.includes(node.type)) return <DashboardWidget node={node} preview={preview}/>;

    if (isMachine(node.type)) {
      const type = node.type;
      const online = mode?.online !== false;
      const {state,text} = machineState(type,online,!!tagId,raw,!!faultTagId,faultPoint);
      const position = online && usable(raw) && typeof raw.value==='boolean' ? raw.value : undefined;
      const spec = machines[type];
      const motion = node.props.motion;
      const speed = spec.motion==='none' || motion==='still' ? 0 : motion==='slow' ? 2.8 : motion==='fast' ? .8 : 1.5;
      const label = String(node.props.label ?? node.name);
      const color = {on:'#6ee7b7',off:'#cbd5e1',fault:'#ff8090',unknown:'#fcd34d'}[state];
      const card = node.props.showPanel===true;
      return <div className={'flex h-full w-full flex-col items-center gap-1 overflow-hidden select-none '+(card?'board-panel rounded-xl border p-[1em]':'')}
        style={{fontSize:Math.min(18,Math.max(9,node.width/22))}}
        data-machine={type} data-state={state} title={label+' · '+text}>
        {card && <div className="mb-1 flex w-full justify-between gap-2 font-medium text-slate-400">
          <span className="shrink-0">{spec.group}</span>
          <span className="truncate font-mono">{tagId || '未绑定'}</span>
        </div>}
        <div className="min-h-0 w-full flex-1">
          <MachineGraphic type={type} state={state} position={position} speed={speed}
            reverse={node.props.reverse===true} accent={String(node.props.accentColor??'#38bdf8')}/>
        </div>
        <div className="flex max-w-full items-center gap-[.45em] rounded-md border border-white/10 bg-slate-950/85 px-[.6em] py-[.2em] font-semibold whitespace-nowrap"
          style={{fontSize:Math.min(21,Math.max(9,Math.min(node.width/10,node.height/8)))}}>
          <span className="truncate text-slate-100">{label}</span>
          <span className="size-[.52em] shrink-0 rounded-full" style={{backgroundColor:color}}/>
          <span className="shrink-0" style={{color}}>{text}</span>
        </div>
      </div>;
    }

    if (mode?.display && ['nav_button', 'popup_button', 'permission_manager', 'log_manager'].includes(node.type)) return null;
    const control = ['control_button', 'numeric_input', 'dropdown'].includes(node.type);
    const needsPoint = control || ['indicator', 'pump', 'valve', 'trend', 'value_card', 'tank', 'gauge'].includes(node.type);
    const faultUnknown = node.type === 'pump' && !!faultTagId && !usable(faultPoint);
    if (mode && needsPoint && (!point || faultUnknown || (mode.display && control))) {
      const issue = !mode.online ? '数据中断' : !tagId ? '未绑定' : !point ? pointIssue(raw) : faultUnknown ? '故障信号未知' : '';
      const fault = node.type === 'pump' && mode.online && usable(faultPoint) && asBool(faultPoint);
      const value = typeof point?.value === 'boolean' && !definition?.format?.labels?.[String(Number(point.value))]
        ? (point.value ? '已开启' : '已关闭') : displayValue(definition, point?.value);
      return <div className="flex h-full w-full flex-col justify-center overflow-hidden rounded-lg border border-slate-700 bg-slate-900/95 px-2">
        <span className="truncate text-[11px] text-slate-300">{String(node.props.label ?? node.name)}</span>
        <strong className={(node.width < 92 ? 'text-[11px] ' : '') + (fault ? 'text-red-400' : issue ? 'text-amber-300' : 'text-sky-300')}>
          {fault ? '故障' : issue || value + ' ' + String(node.props.unit ?? '')}
        </strong>
      </div>;
    }

    if (node.type === 'trend') {
      return <TrendSymbol key={tagId} node={node} point={point} preview={!!preview} interactive={interactive}/>;
    }

    if (node.type === 'bar_chart') {
      return <BarChartSymbol node={node} />;
    }

    if (node.type === 'image') {
      const src = String(node.props.src ?? '');
      const fit = String(node.props.fit ?? 'contain') as 'contain' | 'cover' | 'fill';
      return (
        <div className="flex h-full w-full items-center justify-center overflow-hidden select-none">
          {src ? (
            <img
              src={src}
              alt={node.name}
              draggable={false}
              style={{ objectFit: fit }}
              className="pointer-events-none h-full w-full"
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1 rounded border border-dashed border-zinc-700 bg-zinc-900/70 text-[11px] text-zinc-500">
              <ImageIcon className="h-5 w-5" />
              <span>图片占位</span>
            </div>
          )}
        </div>
      );
    }

    if (node.type === 'popup_button') {
      const label = String(node.props.label ?? node.name);
      const target = String(node.props.targetScreenId ?? '');
      const targetScreenId = accessibleScreens && !accessibleScreens.has(target) ? '' : target;
      const bgColor = String(node.props.bgColor ?? '#0f766e');
      return (
        <button
          type="button"
          disabled={!interactive || !targetScreenId}
          onClick={(e) => {
            e.stopPropagation();
            if (interactive && targetScreenId && onOpenPopup) {
              onOpenPopup(targetScreenId);
            }
          }}
          style={{ backgroundColor: bgColor }}
          className={`flex h-full w-full items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-semibold text-white shadow transition select-none ${
            interactive && targetScreenId
              ? 'cursor-pointer hover:brightness-110 active:scale-[0.98]'
              : 'cursor-default opacity-90'
          }`}
        >
          <ExternalLink className="h-3.5 w-3.5" />
          <span>{label}</span>
        </button>
      );
    }

    if (node.type === 'dropdown') {
      const label = String(node.props.label ?? node.name);
      const options = Array.isArray(node.props.options)
        ? (node.props.options as { label: string; value: number | string | boolean }[])
        : [
            { label: '停止 (0)', value: 0 },
            { label: '运行 (1)', value: 1 },
          ];
      const currentVal =
        point?.value === true
          ? '1'
          : point?.value === false
            ? '0'
            : point?.value !== undefined && point?.value !== null
              ? displayValue(definition,point.value)
              : '';
      return (
        <div className="flex h-full w-full items-center justify-between gap-2 rounded-lg border border-[#343846] bg-[#191c24] px-2.5 text-xs select-none">
          <span className="truncate text-[11px] text-zinc-400">{label}</span>
          <select
            disabled={!interactive || !tagId}
            value={currentVal}
            onChange={(e) => {
              if (!interactive || !tagId || !onAction) return;
              const raw = e.target.value;
              const num = Number(raw);
              const nextVal: TagValue = Number.isFinite(num) && raw !== '' ? num : raw;
              onAction({ tagId, label, nextValue: nextVal, confirm: false });
            }}
            className="h-7 rounded border border-[#3b4052] bg-[#111319] px-2 text-xs text-sky-300 focus:border-blue-500 focus:outline-none disabled:opacity-60"
          >
            {options.map((opt) => (
              <option key={String(opt.value)} value={String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      );
    }

    if (node.type === 'alarm_table') {
      return <AlarmTableSymbol node={node} interactive={interactive} source={source} />;
    }

    if (node.type === 'permission_manager') {
      return <PermissionManagerSymbol interactive={interactive} />;
    }

    if (node.type === 'log_manager') {
      return <LogManagerSymbol interactive={interactive} />;
    }

    if (node.type === 'numeric_input') {
      return (
        <NumericInputSymbol
          node={node}
          interactive={interactive}
          onAction={onAction}
        />
      );
    }

    if (node.type === 'rect') {
      return (
        <div
          className="h-full w-full"
          style={{
            backgroundColor: String(node.props.fillColor ?? '#1a1d26'),
            border: `${Number(node.props.strokeWidth ?? 1)}px solid ${String(
              node.props.strokeColor ?? '#334155'
            )}`,
            borderRadius: Number(node.props.radius ?? 6),
          }}
        />
      );
    }

    if (node.type === 'circle') {
      return (
        <div
          className="h-full w-full rounded-full"
          style={{
            backgroundColor: String(node.props.fillColor ?? '#1e293b'),
            border: `${Number(node.props.strokeWidth ?? 2)}px solid ${String(
              node.props.strokeColor ?? '#38bdf8'
            )}`,
          }}
        />
      );
    }

    if (node.type === 'pipe') {
      const unknown = !!tagId && !usable(point);
      return <Pipe node={node} active={usable(point) && asBool(point)} unknown={unknown}/>;
    }

    if (node.type === 'line' && Array.isArray(node.props.pathPoints)) {
      const points=pathOf(node).map(p=>p.x+','+p.y).join(' ');
      return <svg width="100%" height="100%" fill="none" strokeLinejoin="round" strokeLinecap="round" overflow="visible">
        <polyline pointerEvents="stroke" points={points} stroke={String(node.props.strokeColor ?? '#94a3b8')} strokeWidth={Number(node.props.strokeWidth ?? 3)}/>
      </svg>;
    }

    if (node.type === 'line') {
      return (
        <div className="flex h-full w-full items-center">
          <div
            className="w-full"
            style={{
              height: Number(node.props.strokeWidth ?? 3),
              backgroundColor: String(node.props.strokeColor ?? '#64748b'),
            }}
          />
        </div>
      );
    }

    if (node.type === 'nav_button') {
      const label = String(node.props.label ?? node.name);
      const target = String(node.props.targetScreenId ?? '');
      const targetScreenId = accessibleScreens && !accessibleScreens.has(target) ? '' : target;
      const bgColor = String(node.props.bgColor ?? '#0284c7');
      return (
        <button
          type="button"
          disabled={!interactive || !targetScreenId}
          onClick={() => {
            if (interactive && targetScreenId && onNavigate) {
              onNavigate(targetScreenId);
            }
          }}
          style={{ backgroundColor: bgColor }}
          className={`flex h-full w-full items-center justify-center rounded-lg px-3 text-xs font-semibold text-white shadow transition select-none ${
            interactive && targetScreenId
              ? 'cursor-pointer hover:brightness-110 active:scale-[0.98]'
              : 'cursor-default opacity-90'
          }`}
        >
          {label}
        </button>
      );
    }

    if (node.type === 'text') {
      const fontSize = Number(node.props.fontSize ?? 18);
      const color = String(node.props.color ?? '#e2e8f0');
      const align = String(node.props.align ?? 'left') as 'left' | 'center' | 'right';
      const weight = String(node.props.fontWeight ?? 'bold');
      return (
        <div
          className="flex h-full w-full items-center overflow-hidden px-1 select-none"
          style={{
            fontSize,
            color,
            fontWeight: weight,
            justifyContent:
              align === 'center'
                ? 'center'
                : align === 'right'
                  ? 'flex-end'
                  : 'flex-start',
          }}
        >
          {String(node.props.text ?? node.name)}
        </div>
      );
    }

    if (node.type === 'pump' || node.type === 'valve') {
      const pump = node.type === 'pump';
      const active = usable(point) && asBool(point);
      const fault = pump && asBool(faultPoint);
      const label = String(node.props.label ?? node.name);
      const clickable = interactive && Boolean(node.props.clickable) && Boolean(tagId);
      const status = fault ? '故障' : pump ? (active ? '运行' : '停止') : (active ? '开' : '关');
      return (
        <div
          onClick={() => {
            if (clickable && tagId && onAction) onAction({tagId,label,nextValue:!active,confirm:true});
          }}
          className={'relative flex h-full w-full flex-col items-center select-none '+(clickable?'cursor-pointer hover:brightness-110':'')}
        >
          <QualityBadge quality={point?.quality} />
          {pump ? <Pump running={active} fault={fault}/> : <Valve open={active}/>}
          <span title={label+' '+status} style={{fontSize:Math.min(20,Math.max(9,Math.min(node.width*.131,node.height*.155)))}}
            className={'max-w-full truncate rounded bg-slate-950/90 px-1 font-semibold '+(fault?'animate-alarm text-red-400':active?'text-emerald-300':pump?'text-slate-300':'text-amber-300')}>
            {label}{pump?' ':'·'}{status}
          </span>
        </div>
      );
    }

    if (node.type === 'tank') {
      const min = Number(node.props.min ?? 0);
      const max = Number(node.props.max ?? 100);
      const unit = String(node.props.unit ?? '%');
      const label = String(node.props.label ?? node.name);
      const warnHigh = Number(node.props.warnHigh ?? 85);
      const warnLow = Number(node.props.warnLow ?? 20);
      const rawVal = asNumber(point, 0);
      const pct = Math.max(0, Math.min(100, ((rawVal - min) / (max - min || 1)) * 100));
      const isAlert = rawVal >= warnHigh || rawVal <= warnLow;
      const liquidColor = isAlert
        ? '#f59e0b'
        : String(node.props.liquidColor ?? '#0ea5e9');

      return (
        <div className="relative h-full w-full">
          <QualityBadge quality={point?.quality} />
          <Tank level={point ? pct : 0} label={label} min={min} max={max} color={liquidColor} alert={!!point && isAlert}
            reading={point ? rawVal.toFixed(definition?.numeric?.decimals ?? 1)+' '+unit : '--'}/>
        </div>
      );
    }

    if (node.type === 'gauge') {
      const min = Number(node.props.min ?? 0);
      const max = Number(node.props.max ?? 100);
      const warnHigh = Number(node.props.warnHigh ?? max * 0.85);
      const decimals = Number(definition?.numeric?.decimals ?? node.props.decimals ?? 2);
      const unit = String(node.props.unit ?? '');
      const label = String(node.props.label ?? node.name);

      const val = asNumber(point, min);
      const ratio = Math.max(0, Math.min(1, (val - min) / (max - min || 1)));
      const radius = 44;
      const circumference = Math.PI * radius; // 半圆弧长
      const dashOffset = circumference * (1 - ratio);
      const strokeColor = val >= warnHigh ? '#ef4444' : '#38bdf8';

      return (
        <div className="relative flex h-full w-full flex-col items-center justify-between rounded-xl border board-panel p-2.5 shadow select-none">
          <QualityBadge quality={point?.quality} />
          <div className="text-xs font-medium text-slate-300">{label}</div>
          <svg viewBox="0 0 120 72" className="w-full max-w-[160px]">
            <path
              d="M 16 60 A 44 44 0 0 1 104 60"
              fill="none"
              stroke="#1e293b"
              strokeWidth="10"
              strokeLinecap="round"
            />
            <path
              d="M 16 60 A 44 44 0 0 1 104 60"
              fill="none"
              stroke={strokeColor}
              strokeWidth="10"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              className="transition-all duration-300"
            />
            <text
              x="60"
              y="54"
              textAnchor="middle"
              className="fill-white font-mono text-[16px] font-bold"
            >
              {point ? val.toFixed(decimals) : '--'}
            </text>
            <text
              x="60"
              y="68"
              textAnchor="middle"
              className="fill-slate-400 text-[9px]"
            >
              {unit}
            </text>
          </svg>
          <div className="flex w-full justify-between px-2 font-mono text-[10px] text-slate-500">
            <span>{min}</span>
            <span>{max}</span>
          </div>
        </div>
      );
    }

    if (node.type === 'value_card') {
      const label = String(node.props.label ?? node.name);
      const unit = String(node.props.unit ?? '');
      const decimals = Number(definition?.numeric?.decimals ?? node.props.decimals ?? 1);
      const accent = String(node.props.accentColor ?? '#38bdf8');
      const warnHigh =
        typeof node.props.warnHigh === 'number' ? node.props.warnHigh : null;
      const val = asNumber(point, 0);
      const isHigh = warnHigh !== null && point !== undefined && val >= warnHigh;

      return (
        <div
          className={`relative flex h-full w-full flex-col justify-between rounded-lg border px-3 py-2 shadow select-none ${
            isHigh
              ? 'border-red-500/80 bg-red-950/40'
              : 'board-panel'
          }`}
          style={{ borderLeftWidth: 4, borderLeftColor: isHigh ? '#ef4444' : accent }}
        >
          <QualityBadge quality={point?.quality} />
          <span className="truncate text-xs text-slate-400">{label}</span>
          <div className="flex items-baseline gap-1.5">
            <span className="font-mono text-2xl font-bold text-white">
              {point ? val.toFixed(decimals) : '--'}
            </span>
            <span className="text-xs text-slate-400">{unit}</span>
          </div>
        </div>
      );
    }

    if (node.type === 'indicator') {
      const active = asBool(point);
      const label = String(node.props.label ?? node.name);
      const onColor = String(node.props.onColor ?? '#ef4444');
      const offColor = String(node.props.offColor ?? '#22c55e');
      const onText = String(node.props.onText ?? '告警');
      const offText = String(node.props.offText ?? '正常');
      const color = active ? onColor : offColor;

      return (
        <div
          className={`relative flex h-full w-full items-center gap-3 rounded-lg border border-slate-700/80 bg-slate-900/90 px-3 select-none ${
            active ? 'animate-alarm border-red-500/70' : ''
          }`}
        >
          <QualityBadge quality={point?.quality} />
          <span
            className="h-4 w-4 shrink-0 rounded-full"
            style={{
              backgroundColor: color,
              boxShadow: `0 0 10px ${color}`,
            }}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[11px] text-slate-400">{label}</div>
            <div className="text-xs font-bold" style={{ color }}>
              {active ? onText : offText}
            </div>
          </div>
        </div>
      );
    }

    if (node.type === 'control_button') {
      const active = asBool(point);
      const label = String(node.props.label ?? node.name);
      const onLabel = String(node.props.onLabel ?? '停止');
      const offLabel = String(node.props.offLabel ?? '启动');
      const confirm = node.props.confirm !== false;

      return (
        <button
          type="button"
          disabled={!interactive || !tagId}
          onClick={() => {
            if (interactive && tagId && onAction) {
              onAction({
                tagId,
                label,
                nextValue: !active,
                confirm,
              });
            }
          }}
          className={`relative flex h-full w-full items-center justify-between rounded-lg border px-3.5 text-left transition select-none ${
            active
              ? 'border-emerald-500/70 bg-emerald-950/50 text-emerald-100 hover:bg-emerald-900/60'
              : 'border-slate-600/80 bg-slate-800/80 text-slate-200 hover:bg-slate-700/80'
          } ${interactive && tagId ? 'cursor-pointer active:scale-[0.98]' : 'cursor-default'}`}
        >
          <QualityBadge quality={point?.quality} />
          <div className="min-w-0">
            <div className="truncate text-[11px] text-slate-400">{label}</div>
            <div className="truncate text-sm font-semibold">
              {active ? onLabel : offLabel}
            </div>
          </div>
          <span
            className={`h-3 w-3 shrink-0 rounded-full ${
              active ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-slate-500'
            }`}
          />
        </button>
      );
    }

    return null;
  }
);
