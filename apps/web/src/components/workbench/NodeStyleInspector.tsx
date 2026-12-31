import React, { useState } from 'react';
import { DashboardInspector } from './DashboardInspector';
import { multiTypes } from '../symbols/dashboard';
import { isMachine, machines } from '../symbols/machineCatalog';
import { PanelInspector } from './PanelInspector';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ChevronDown,
  ChevronRight,
  Link2,
  Lock,
  RotateCw,
  Sparkles,
  Square,
  Trash2,
  Unlock,
} from 'lucide-react';
import type {
  CanvasNode,
  NodeAnimationConfig,
  NodeStyleConfig,
  Screen,
  TagDefinition,
} from '../../types/scada';

interface NodeStyleInspectorProps {
  node: CanvasNode;
  screens: Screen[];
  tagList: TagDefinition[];
  onUpdateNode: (patch: Partial<CanvasNode>) => void;
  onUpdateProps: (propsPatch: Record<string, unknown>) => void;
  onDelete: () => void;
}

/**
 * 专业「样式」属性检视器（严格对照参考图：几何 X/Y/W/H/旋转/等比/锁 + 外观 + 文本 + 动态动画 + 绑定）
 */
export const NodeStyleInspector: React.FC<NodeStyleInspectorProps> = ({
  node,
  screens,
  tagList,
  onUpdateNode,
  onUpdateProps,
  onDelete,
}) => {
  const st: NodeStyleConfig = node.style ?? {};
  const anim: NodeAnimationConfig = node.animation ?? {};

  const [openAppearance, setOpenAppearance] = useState(true);
  const [openText, setOpenText] = useState(true);
  const [openAnim, setOpenAnim] = useState(false);
  const [openBind, setOpenBind] = useState(true);

  const patchStyle = (p: Partial<NodeStyleConfig>) => {
    onUpdateNode({ style: { ...st, ...p } });
  };

  const patchAnim = (p: Partial<NodeAnimationConfig>) => {
    onUpdateNode({ animation: { ...anim, ...p } });
  };

  const handleSizeChange = (dim: 'width' | 'height', nextVal: number) => {
    const val = Math.max(8, nextVal || 10);
    if (st.lockAspect && node.width > 0 && node.height > 0) {
      const ratio = node.width / node.height;
      if (dim === 'width') {
        onUpdateNode({ width: val, height: Math.max(8, Math.round(val / ratio)) });
      } else {
        onUpdateNode({ height: val, width: Math.max(8, Math.round(val * ratio)) });
      }
      return;
    }
    onUpdateNode({ [dim]: val });
  };

  const binding = tagList.find(t=>t.id===node.tagId);
  const machine = isMachine(node.type) ? machines[node.type] : null;
  const faultId = String(node.props.faultTagId ?? '');
  const isBgTransparent = !st.backgroundColor || st.backgroundColor === 'transparent';

  return (
    <div className="flex-1 overflow-y-auto text-xs text-zinc-200 select-none">
      {/* 顶部对象名与删除 */}
      <div className="flex items-center justify-between gap-2 border-b border-[#2a2a32] px-3 py-2">
        <input
          value={node.name}
          onChange={(e) => onUpdateNode({ name: e.target.value })}
          className="h-6 flex-1 rounded border border-[#2f2f38] bg-[#141418] px-2 text-xs text-zinc-100 focus:border-blue-500 focus:outline-none"
        />
        <button
          type="button"
          onClick={onDelete}
          title="删除对象"
          className="rounded p-1 text-zinc-500 hover:bg-red-950/60 hover:text-red-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 1. 位置尺寸几何区（对照参考图：X/Y/旋转、W/等比/H/锁定） */}
      <div className="space-y-2 border-b border-[#2a2a32] px-3 py-2.5">
        <div className="grid grid-cols-3 gap-1.5">
          <label className="flex items-center gap-1">
            <span className="w-3 text-[11px] text-zinc-500">X</span>
            <input
              type="number"
              value={node.x}
              onChange={(e) => onUpdateNode({ x: Number(e.target.value) || 0 })}
              className="h-6 w-full rounded border border-[#2f2f38] bg-[#141418] px-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
          <label className="flex items-center gap-1">
            <span className="w-3 text-[11px] text-zinc-500">Y</span>
            <input
              type="number"
              value={node.y}
              onChange={(e) => onUpdateNode({ y: Number(e.target.value) || 0 })}
              className="h-6 w-full rounded border border-[#2f2f38] bg-[#141418] px-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
          <label className="flex items-center gap-1" title="旋转角度">
            <RotateCw className="h-3 w-3 shrink-0 text-zinc-500" />
            <input
              type="number"
              value={node.rotation ?? 0}
              onChange={(e) => onUpdateNode({ rotation: Number(e.target.value) || 0 })}
              className="h-6 w-full rounded border border-[#2f2f38] bg-[#141418] px-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
        </div>

        <div className="flex items-center gap-1.5">
          <label className="flex flex-1 items-center gap-1">
            <span className="w-3 text-[11px] text-zinc-500">W</span>
            <input
              type="number"
              value={node.width}
              onChange={(e) => handleSizeChange('width', Number(e.target.value))}
              className="h-6 w-full rounded border border-[#2f2f38] bg-[#141418] px-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
          <button
            type="button"
            onClick={() => patchStyle({ lockAspect: !st.lockAspect })}
            title="锁定宽高比"
            className={`rounded p-1 ${
              st.lockAspect
                ? 'bg-blue-600/25 text-blue-400'
                : 'text-zinc-500 hover:bg-[#2a2a33] hover:text-zinc-200'
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
          </button>
          <label className="flex flex-1 items-center gap-1">
            <span className="w-3 text-[11px] text-zinc-500">H</span>
            <input
              type="number"
              value={node.height}
              onChange={(e) => handleSizeChange('height', Number(e.target.value))}
              className="h-6 w-full rounded border border-[#2f2f38] bg-[#141418] px-1.5 font-mono text-[11px] text-zinc-100"
            />
          </label>
          <button
            type="button"
            onClick={() => onUpdateNode({ locked: !node.locked })}
            title={node.locked ? '解锁对象' : '锁定对象'}
            className={`rounded p-1 ${
              node.locked
                ? 'bg-amber-500/20 text-amber-400'
                : 'text-zinc-500 hover:bg-[#2a2a33] hover:text-zinc-200'
            }`}
          >
            {node.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* 2. 外观折叠区（背景 / 边框 / 阴影 / 圆角 / 不透明度） */}
      <div className="border-b border-[#2a2a32]">
        <button
          type="button"
          onClick={() => setOpenAppearance((v) => !v)}
          className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242b]"
        >
          <span>外观</span>
          {openAppearance ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
        </button>

        {openAppearance ? (
          <div className="space-y-2.5 px-3 pb-3 text-[11px]">
            {/* 背景 + 边框 */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-zinc-400">背景</span>
                <label
                  title="选择背景色"
                  className="relative h-5 w-5 cursor-pointer overflow-hidden rounded border border-[#3a3a45]"
                  style={{
                    backgroundImage: isBgTransparent
                      ? 'conic-gradient(#52525b 90deg, #a1a1aa 90deg 180deg, #52525b 180deg 270deg, #a1a1aa 270deg)'
                      : undefined,
                    backgroundSize: '8px 8px',
                    backgroundColor: isBgTransparent ? undefined : st.backgroundColor,
                  }}
                >
                  <input
                    type="color"
                    value={isBgTransparent ? '#1e293b' : st.backgroundColor}
                    onChange={(e) => patchStyle({ backgroundColor: e.target.value })}
                    className="absolute inset-0 cursor-pointer opacity-0"
                  />
                </label>
                {!isBgTransparent ? (
                  <button
                    type="button"
                    onClick={() => patchStyle({ backgroundColor: 'transparent' })}
                    title="设为透明"
                    className="text-[10px] text-zinc-500 hover:text-zinc-200"
                  >
                    ×
                  </button>
                ) : null}
              </div>

              <div className="flex items-center gap-1">
                <span className="text-zinc-400">边框</span>
                <select
                  value={st.borderStyle ?? 'solid'}
                  onChange={(e) =>
                    patchStyle({
                      borderStyle: e.target.value as NodeStyleConfig['borderStyle'],
                    })
                  }
                  className="h-6 rounded border border-[#32323c] bg-[#141418] px-1 text-[11px] text-zinc-200"
                >
                  <option value="solid">直线</option>
                  <option value="dashed">虚线</option>
                  <option value="dotted">点线</option>
                </select>
                <input
                  type="number"
                  min={0}
                  max={20}
                  value={st.borderWidth ?? 0}
                  onChange={(e) =>
                    patchStyle({ borderWidth: Math.max(0, Number(e.target.value) || 0) })
                  }
                  className="h-6 w-10 rounded border border-[#32323c] bg-[#141418] px-1 font-mono text-zinc-100"
                />
                <input
                  type="color"
                  value={st.borderColor ?? '#38bdf8'}
                  onChange={(e) => patchStyle({ borderColor: e.target.value })}
                  className="h-5 w-5 cursor-pointer rounded border border-[#3a3a45] bg-transparent"
                />
              </div>
            </div>

            {/* 阴影 + 圆角 */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-zinc-400">阴影</span>
                <button
                  type="button"
                  onClick={() =>
                    patchStyle({
                      shadowMode: st.shadowMode === 'outer' ? 'none' : 'outer',
                    })
                  }
                  title="外阴影"
                  className={`rounded border p-1 ${
                    st.shadowMode === 'outer'
                      ? 'border-blue-500 bg-blue-600/20 text-blue-300'
                      : 'border-[#34343d] text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Square className="h-3 w-3 drop-shadow" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    patchStyle({
                      shadowMode: st.shadowMode === 'inner' ? 'none' : 'inner',
                    })
                  }
                  title="内阴影"
                  className={`rounded border p-1 ${
                    st.shadowMode === 'inner'
                      ? 'border-blue-500 bg-blue-600/20 text-blue-300'
                      : 'border-[#34343d] text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Square className="h-3 w-3 opacity-60" />
                </button>
              </div>
              <label className="flex items-center gap-1.5">
                <span className="text-zinc-400">圆角</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={st.borderRadius ?? 0}
                  onChange={(e) =>
                    patchStyle({ borderRadius: Math.max(0, Number(e.target.value) || 0) })
                  }
                  className="h-6 w-14 rounded border border-[#32323c] bg-[#141418] px-1.5 font-mono text-zinc-100"
                />
              </label>
            </div>

            {/* 不透明度滑块 */}
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-zinc-400">不透明度</span>
              <input
                type="range"
                min={0}
                max={100}
                value={st.opacity ?? 100}
                onChange={(e) => patchStyle({ opacity: Number(e.target.value) })}
                className="h-1 flex-1 cursor-pointer accent-blue-500"
              />
              <span className="w-9 text-right font-mono text-zinc-300">
                {st.opacity ?? 100}%
              </span>
            </div>
          </div>
        ) : null}
      </div>

      {/* 3. 文本折叠区（字号 / 字色 / 对齐 / B I U / 字体 / 字距 / 行高） */}
      <div className="border-b border-[#2a2a32]">
        <button
          type="button"
          onClick={() => setOpenText((v) => !v)}
          className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242b]"
        >
          <span>文本</span>
          {openText ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
        </button>

        {openText ? (
          <div className="space-y-2 px-3 pb-3 text-[11px]">
            <div className="flex items-center gap-1 rounded border border-[#2f2f38] bg-[#141418] p-1">
              <select
                value={st.fontSize ?? Number(node.props.fontSize ?? 16)}
                onChange={(e) => {
                  const sz = Number(e.target.value);
                  patchStyle({ fontSize: sz });
                  if (node.type === 'text') onUpdateProps({ fontSize: sz });
                }}
                className="h-6 w-12 rounded bg-transparent font-mono text-zinc-200 focus:outline-none"
              >
                {[12, 14, 16, 18, 20, 24, 28, 32, 40].map((s) => (
                  <option key={s} value={s} className="bg-[#1b1b20]">
                    {s}
                  </option>
                ))}
              </select>
              <input
                type="color"
                value={st.textColor ?? String(node.props.color ?? '#e4e4e7')}
                onChange={(e) => {
                  patchStyle({ textColor: e.target.value });
                  if (node.type === 'text') onUpdateProps({ color: e.target.value });
                }}
                className="h-5 w-5 cursor-pointer rounded border border-[#3a3a45] bg-transparent"
              />
              <div className="flex items-center">
                {(
                  [
                    ['left', AlignLeft],
                    ['center', AlignCenter],
                    ['right', AlignRight],
                  ] as const
                ).map(([al, Icon]) => (
                  <button
                    key={al}
                    type="button"
                    onClick={() => {
                      patchStyle({ textAlign: al });
                      if (node.type === 'text') onUpdateProps({ align: al });
                    }}
                    className={`rounded p-1 ${
                      (st.textAlign ?? 'left') === al
                        ? 'bg-blue-600/25 text-blue-300'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => {
                  const next = !st.fontBold;
                  patchStyle({ fontBold: next });
                  if (node.type === 'text')
                    onUpdateProps({ fontWeight: next ? 'bold' : 'normal' });
                }}
                className={`rounded px-1.5 py-0.5 font-bold ${
                  st.fontBold ? 'bg-blue-600/25 text-blue-300' : 'text-zinc-400 hover:text-white'
                }`}
              >
                B
              </button>
              <button
                type="button"
                onClick={() => patchStyle({ fontItalic: !st.fontItalic })}
                className={`rounded px-1.5 py-0.5 italic ${
                  st.fontItalic ? 'bg-blue-600/25 text-blue-300' : 'text-zinc-400 hover:text-white'
                }`}
              >
                I
              </button>
              <button
                type="button"
                onClick={() => patchStyle({ fontUnderline: !st.fontUnderline })}
                className={`rounded px-1.5 py-0.5 underline ${
                  st.fontUnderline
                    ? 'bg-blue-600/25 text-blue-300'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                U
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <select
                value={st.fontFamily ?? 'system-ui'}
                onChange={(e) => patchStyle({ fontFamily: e.target.value })}
                className="h-6 flex-1 rounded border border-[#2f2f38] bg-[#141418] px-1.5 text-zinc-200"
              >
                <option value="system-ui">system-ui</option>
                <option value="Microsoft YaHei">微软雅黑</option>
                <option value="monospace">Monospace</option>
                <option value="sans-serif">Sans-Serif</option>
              </select>
              <label className="flex items-center gap-1">
                <span className="text-zinc-500">字距</span>
                <input
                  type="number"
                  value={st.letterSpacing ?? 0}
                  onChange={(e) =>
                    patchStyle({ letterSpacing: Number(e.target.value) || 0 })
                  }
                  className="h-6 w-10 rounded border border-[#2f2f38] bg-[#141418] px-1 font-mono text-zinc-100"
                />
              </label>
              <label className="flex items-center gap-1">
                <span className="text-zinc-500">行高</span>
                <input
                  type="number"
                  value={st.lineHeight ?? 20}
                  onChange={(e) =>
                    patchStyle({ lineHeight: Number(e.target.value) || 20 })
                  }
                  className="h-6 w-10 rounded border border-[#2f2f38] bg-[#141418] px-1 font-mono text-zinc-100"
                />
              </label>
            </div>
          </div>
        ) : null}
      </div>

      {/* 4. 动态动画折叠区（变量驱动显隐 & 告警闪烁） */}
      <div className="border-b border-[#2a2a32]">
        <button
          type="button"
          onClick={() => setOpenAnim((v) => !v)}
          className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242b]"
        >
          <span className="flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 text-amber-400" /> 动态动画
          </span>
          {openAnim ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
        </button>

        {openAnim ? (
          <div className="space-y-2.5 px-3 pb-3 text-[11px]">
            <div className="space-y-2 rounded border border-zinc-700 bg-zinc-900 p-2">
              <span>数值驱动 · 位移、旋转、缩放和填充</span>
              <select className="w-full rounded bg-zinc-800 p-1" value={anim.tagId??''}
                onChange={e=>patchAnim({tagId:e.target.value||undefined})}>
                <option value="">关闭数值驱动</option>
                {tagList.map(t=><option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}
              </select>
              {anim.tagId && <>
                <div className="grid grid-cols-2 gap-1.5">
                  {([['min','起始值',0],['max','结束值',100],['offsetX','水平 px',0],['offsetY','垂直 px',0],
                    ['degrees','转角 °',0],['scalePercent','缩放 %',100]] as const).map(([key,label,initial])=>
                      <label key={key}>{label}<input type="number" className="w-full rounded bg-zinc-800 p-1"
                        value={anim[key]??initial} onChange={e=>patchAnim({[key]:key==='scalePercent' ? Math.max(1,+e.target.value) : +e.target.value})}/></label>)}
                </div>
                {(anim.min??0)===(anim.max??100) && <div className="text-amber-400">起止值相同时停用效果</div>}
                <div className="flex items-center justify-between">
                  <label><input type="checkbox" checked={!!anim.fill} onChange={e=>patchAnim({fill:e.target.checked})}/> 填充</label>
                  <label><input type="checkbox" checked={!!anim.tint} onChange={e=>patchAnim({tint:e.target.checked?'#38bdf8':undefined})}/> 叠色</label>
                  {anim.tint && <input type="color" className="h-5 w-8" value={anim.tint} onChange={e=>patchAnim({tint:e.target.value})}/>}
                </div>
                <p className="text-zinc-400">起始值保持原样，结束值达到上方设置。布尔量用 0 到 1。</p>
              </>}
            </div>
            <div className="rounded border border-[#2d2d36] bg-[#15151a] p-2 space-y-1.5">
              <div className="text-zinc-400">可见性条件（满足时显示）</div>
              <select
                value={anim.visibleTagId ?? ''}
                onChange={(e) =>
                  patchAnim({
                    visibleTagId: e.target.value || undefined,
                    visibleOp: e.target.value ? (anim.visibleOp === 'always' ? 'eq1' : anim.visibleOp ?? 'eq1') : 'always',
                  })
                }
                className="h-6 w-full rounded border border-[#32323c] bg-[#1c1c22] px-1.5 font-mono text-blue-300"
              >
                <option value="">始终可见</option>
                {tagList.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id}
                  </option>
                ))}
              </select>
              {anim.visibleTagId ? (
                <div className="flex gap-1">
                  <select
                    value={anim.visibleOp ?? 'eq1'}
                    onChange={(e) =>
                      patchAnim({
                        visibleOp: e.target.value as NodeAnimationConfig['visibleOp'],
                      })
                    }
                    className="h-6 flex-1 rounded border border-[#32323c] bg-[#1c1c22] px-1 text-zinc-200"
                  >
                    <option value="eq1">== 1 (TRUE)</option>
                    <option value="eq0">== 0 (FALSE)</option>
                    <option value="gt">&gt; 阈值</option>
                    <option value="lt">&lt; 阈值</option>
                  </select>
                  {anim.visibleOp === 'gt' || anim.visibleOp === 'lt' ? (
                    <input
                      type="number"
                      value={anim.visibleValue ?? 0}
                      onChange={(e) =>
                        patchAnim({ visibleValue: Number(e.target.value) })
                      }
                      className="h-6 w-14 rounded border border-[#32323c] bg-[#1c1c22] px-1 font-mono text-zinc-100"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="rounded border border-[#2d2d36] bg-[#15151a] p-2 space-y-1.5">
              <div className="text-zinc-400">告警闪烁条件</div>
              <select
                value={anim.blinkTagId ?? ''}
                onChange={(e) =>
                  patchAnim({
                    blinkTagId: e.target.value || undefined,
                    blinkOp: e.target.value ? (anim.blinkOp === 'none' ? 'eq1' : anim.blinkOp ?? 'eq1') : 'none',
                  })
                }
                className="h-6 w-full rounded border border-[#32323c] bg-[#1c1c22] px-1.5 font-mono text-amber-300"
              >
                <option value="">不闪烁</option>
                {tagList.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id}
                  </option>
                ))}
              </select>
              {anim.blinkTagId ? (
                <div className="flex gap-1">
                  <select
                    value={anim.blinkOp ?? 'eq1'}
                    onChange={(e) =>
                      patchAnim({
                        blinkOp: e.target.value as NodeAnimationConfig['blinkOp'],
                      })
                    }
                    className="h-6 flex-1 rounded border border-[#32323c] bg-[#1c1c22] px-1 text-zinc-200"
                  >
                    <option value="eq1">== 1 (TRUE)</option>
                    <option value="gt">&gt; 阈值</option>
                    <option value="lt">&lt; 阈值</option>
                  </select>
                  {anim.blinkOp === 'gt' || anim.blinkOp === 'lt' ? (
                    <input
                      type="number"
                      value={anim.blinkValue ?? 0}
                      onChange={(e) =>
                        patchAnim({ blinkValue: Number(e.target.value) })
                      }
                      className="h-6 w-14 rounded border border-[#32323c] bg-[#1c1c22] px-1 font-mono text-zinc-100"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* 5. 数据绑定与专属属性 */}
      <div>
        <button
          type="button"
          onClick={() => setOpenBind((v) => !v)}
          className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-[#24242b]"
        >
          <span>绑定与专有属性</span>
          {openBind ? (
            <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
          )}
        </button>

        {openBind ? (
          <div className="space-y-2.5 px-3 pb-4 text-[11px]">
            {node.type === 'component' && <p className="text-zinc-400">点击上方「实例参数」修改测点映射。</p>}
            <DashboardInspector key={node.id} node={node} tags={tagList} patch={onUpdateProps}/>
            {!multiTypes.includes(node.type) && node.type !== 'alarm_summary' && node.type !== 'component' &&
            node.type !== 'nav_button' &&
            node.type !== 'popup_button' &&
            node.type !== 'alarm_table' &&
            node.type !== 'permission_manager' &&
            node.type !== 'log_manager' &&
            node.type !== 'image' &&
            node.type !== 'text' ? (
              <label className="block">
                <span className="text-zinc-400">{machine?'状态信号':'绑定变量 (Tag ID)'}</span>
                <span className={binding ? 'ml-1 text-emerald-400':'ml-1 text-amber-400'}>
                  {binding ? binding.dataType + (binding.writable ? ' · 可写' : ' · 只读') : node.tagId ? '缺失 · '+node.tagId : '未绑定'}
                </span>
                <select
                  value={node.tagId ?? ''}
                  onChange={(e) =>
                    onUpdateNode({ tagId: e.target.value || undefined })
                  }
                  className="mt-1 h-7 w-full rounded border border-[#32323a] bg-[#141417] px-2 font-mono text-blue-400"
                >
                  <option value="">-- 未绑定 --</option>
                  {tagList.filter(t=>!machine || t.dataType==='bool').map((t) => (
                    <option key={t.id} value={t.id} disabled={!!machine && t.id===faultId}>
                      {t.id} ({t.name})
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            {machine && <>
              <p className="text-zinc-400">状态反馈 · 真为{machine.on}，假为{machine.off}</p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={node.props.showPanel===true} onChange={e=>onUpdateProps({showPanel:e.target.checked})}/>
                显示看板底板和测点编号
              </label>
              <label className="block">故障信号
                <select value={faultId} onChange={e=>onUpdateProps({faultTagId:e.target.value || undefined})}
                  className="mt-1 block h-7 w-full rounded border border-[#32323a] bg-[#141417] text-amber-300">
                  <option value="">不绑定故障</option>
                  {faultId && !tagList.some(t=>t.id===faultId && t.dataType==='bool') &&
                    <option value={faultId}>无效 · {faultId}</option>}
                  {tagList.filter(t=>t.dataType==='bool').map(t=>
                    <option key={t.id} value={t.id} disabled={t.id===node.tagId || t.id===node.props.panelControlTagId}>{t.id} ({t.name})</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label>运行色<input type="color" className="mt-1 block h-7 w-full"
                  value={String(node.props.accentColor??'#38bdf8')} onChange={e=>onUpdateProps({accentColor:e.target.value})}/></label>
                {machine.motion!=='none' && <label>动画速度
                  <select className="mt-1 block h-7 w-full rounded bg-zinc-800" value={String(node.props.motion??'normal')}
                    onChange={e=>onUpdateProps({motion:e.target.value})}>
                    <option value="still">静态</option><option value="slow">慢速</option>
                    <option value="normal">标准</option><option value="fast">快速</option>
                  </select>
                </label>}
              </div>
              {machine.motion!=='none' && <label className="flex items-center gap-2">
                <input type="checkbox" checked={node.props.reverse===true} onChange={e=>onUpdateProps({reverse:e.target.checked})}/>
                反向动画
              </label>}
            </>}

            {(machine || ['pump','valve','tank'].includes(node.type)) &&
              <PanelInspector node={node} tags={tagList} patch={onUpdateProps}/>}

            {(node.type === 'nav_button' || node.type === 'popup_button') ? (
              <label className="block">
                <span className="text-zinc-400">
                  {node.type === 'popup_button' ? '弹窗目标页面' : '跳转目标页面'}
                </span>
                <select
                  value={String(node.props.targetScreenId ?? '')}
                  onChange={(e) => onUpdateProps({ targetScreenId: e.target.value })}
                  className="mt-1 h-7 w-full rounded border border-[#32323a] bg-[#141417] px-2 text-blue-400"
                >
                  <option value="">-- 选择页面 --</option>
                  {screens.map((sc) => (
                    <option key={sc.id} value={sc.id}>
                      {sc.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            {'label' in node.props ? (
              <label className="block">
                <span className="text-zinc-400">显示标题</span>
                <input
                  value={String(node.props.label ?? '')}
                  onChange={(e) => onUpdateProps({ label: e.target.value })}
                  className="mt-1 h-7 w-full rounded border border-[#32323a] bg-[#141417] px-2 text-zinc-100"
                />
              </label>
            ) : null}

            {node.type === 'text' ? (
              <label className="block">
                <span className="text-zinc-400">文本内容</span>
                <input
                  value={String(node.props.text ?? '')}
                  onChange={(e) => onUpdateProps({ text: e.target.value })}
                  className="mt-1 h-7 w-full rounded border border-[#32323a] bg-[#141417] px-2 text-zinc-100"
                />
              </label>
            ) : null}

            {node.type === 'pipe' ? (
              <div className="grid grid-cols-2 gap-2">
                {Array.isArray(node.props.pathPoints) ? <label>管径
                  <input type="number" min={2} max={64} className="block w-full rounded bg-zinc-800 p-1" value={Number(node.props.strokeWidth??14)}
                    onChange={e=>onUpdateProps({strokeWidth:Math.max(2,Math.min(64,+e.target.value))})}/></label>
                 : <label className="block">
                  <span className="text-zinc-400">方向</span>
                  <select
                    value={String(node.props.orientation ?? 'horizontal')}
                    onChange={(e) => {
                      onUpdateNode({props:{...node.props,orientation:e.target.value},width:node.height,height:node.width});
                    }}
                    className="mt-1 h-7 w-full rounded border border-[#32323a] bg-[#141417] px-1.5 text-zinc-100"
                  >
                    <option value="horizontal">水平</option>
                    <option value="vertical">垂直</option>
                  </select>
                </label>}
                <label>流向<select className="block w-full rounded bg-zinc-800 p-1" value={String(node.props.flowDirection??'forward')}
                  onChange={e=>onUpdateProps({flowDirection:e.target.value})}><option value="forward">正向</option><option value="reverse">反向</option></select></label>
                <label>流动效果<select className="block w-full rounded bg-zinc-800 p-1" value={String(node.props.flowStyle??'pulse')}
                  onChange={e=>onUpdateProps({flowStyle:e.target.value})}><option value="pulse">流动光带</option><option value="steady">静态流向</option></select></label>
                <label>动画速度
                  <select className="block w-full rounded bg-zinc-800 p-1" disabled={node.props.flowStyle==='steady'} value={Number(node.props.flowSpeed??48)}
                    onChange={e=>onUpdateProps({flowSpeed:Number(e.target.value)})}>
                    <option value="24">慢速</option><option value="48">标准</option><option value="96">快速</option>
                  </select>
                </label>
                <label>管壁颜色
                  <input type="color" className="mt-1 h-7 w-full rounded border border-[#32323a] bg-transparent"
                    value={String(node.props.pipeColor??'#475569')} onChange={e=>onUpdateProps({pipeColor:e.target.value})}/>
                </label>
                <label className="block">
                  <span className="text-zinc-400">流体颜色</span>
                  <input
                    type="color"
                    value={String(node.props.fluidColor ?? '#38bdf8')}
                    onChange={(e) => onUpdateProps({ fluidColor: e.target.value })}
                    className="mt-1 h-7 w-full rounded border border-[#32323a] bg-transparent"
                  />
                </label>
              </div>
            ) : null}

            {node.type==='tank' && <label className="block">液体颜色
              <input type="color" className="mt-1 h-7 w-full rounded border border-[#32323a] bg-transparent"
                value={String(node.props.liquidColor??'#0ea5e9')} onChange={e=>onUpdateProps({liquidColor:e.target.value})}/>
            </label>}
            {('unit' in node.props || 'warnHigh' in node.props || 'min' in node.props) ? (
              <div className="grid grid-cols-2 gap-2">
                {'unit' in node.props ? (
                  <label className="block">
                    <span className="text-zinc-400">单位</span>
                    <input
                      value={String(node.props.unit ?? '')}
                      onChange={(e) => onUpdateProps({ unit: e.target.value })}
                      className="mt-1 h-6 w-full rounded border border-[#32323a] bg-[#141417] px-1.5 font-mono text-zinc-100"
                    />
                  </label>
                ) : null}
                {'warnHigh' in node.props ? (
                  <label className="block">
                    <span className="text-zinc-400">高限变色</span>
                    <input
                      type="number"
                      step="0.1"
                      value={Number(node.props.warnHigh ?? 0)}
                      onChange={(e) =>
                        onUpdateProps({ warnHigh: Number(e.target.value) })
                      }
                      className="mt-1 h-6 w-full rounded border border-[#32323a] bg-[#141417] px-1.5 font-mono text-amber-300"
                    />
                  </label>
                ) : null}
                {'min' in node.props ? (
                  <label className="block">
                    <span className="text-zinc-400">量程下限</span>
                    <input
                      type="number"
                      value={Number(node.props.min ?? 0)}
                      onChange={(e) => onUpdateProps({ min: Number(e.target.value) })}
                      className="mt-1 h-6 w-full rounded border border-[#32323a] bg-[#141417] px-1.5 font-mono text-zinc-100"
                    />
                  </label>
                ) : null}
                {'max' in node.props ? (
                  <label className="block">
                    <span className="text-zinc-400">量程上限</span>
                    <input
                      type="number"
                      value={Number(node.props.max ?? 100)}
                      onChange={(e) => onUpdateProps({ max: Number(e.target.value) })}
                      className="mt-1 h-6 w-full rounded border border-[#32323a] bg-[#141417] px-1.5 font-mono text-zinc-100"
                    />
                  </label>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
};
