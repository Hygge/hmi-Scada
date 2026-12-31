import { dialogs } from '../common/dialogs';
import React, { useMemo, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Monitor,
  Plus,
  Printer,
  QrCode,
  Send,
  Trash2,
  Usb,
  X,
} from 'lucide-react';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { scadaApi } from '../../transport/api';
import type { PeripheralDevice, Project } from '../../types/scada';

const PERIPHERAL_META: Record<
  PeripheralDevice['kind'],
  { label: string; icon: React.FC<{ className?: string }>; defaultEndpoint: string; sampleHint: string }
> = {
  scanner: {
    label: '工业扫码枪',
    icon: QrCode,
    defaultEndpoint: 'COM3 / 9600-8-N-1',
    sampleHint: 'SN-20261213-0088',
  },
  camera: {
    label: '海康/大华工业摄像头',
    icon: Camera,
    defaultEndpoint: 'rtsp://192.168.1.64:554/stream1',
    sampleHint: 'CAM_OK_PASS',
  },
  printer: {
    label: '热敏/条码标签打印机',
    icon: Printer,
    defaultEndpoint: '192.168.1.90:9100',
    sampleHint: 'PRINT_JOB_OK',
  },
  led_card: {
    label: '车间 LED 看板控制卡',
    icon: Monitor,
    defaultEndpoint: '192.168.1.120:5005',
    sampleHint: 'LED_UPDATED',
  },
};

const DEFAULT_PERIPHERALS: PeripheralDevice[] = [
  {
    id: 'per_scanner_01',
    name: '工位1_工业条码枪',
    kind: 'scanner',
    endpoint: 'COM3 / 9600-8-N-1',
    boundTagId: 'MEM.AUTO_MODE',
    enabled: true,
    note: '扫描工单条码后自动写入绑定变量',
  },
  {
    id: 'per_cam_01',
    name: '泵房全景工业摄像头',
    kind: 'camera',
    endpoint: 'rtsp://192.168.1.64:554/h264',
    enabled: true,
    note: '支持运行态视频流抓拍联动',
  },
  {
    id: 'per_printer_01',
    name: '出库合格证条码打印机',
    kind: 'printer',
    endpoint: '192.168.1.90:9100',
    enabled: false,
    note: 'ZPL 指令打印批次标签',
  },
];

/**
 * 「外设」工作区（对齐 CMS 外设管理：扫码枪 / 摄像头 / 打印机 / LED 看板）
 * 支持绑定 SCADA 变量与模拟触发直写后端实时库
 */
export const PeripheralsWorkbench: React.FC<{ project: Project }> = ({ project }) => {
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);
  const tagList = useTagStore((s) => s.definitionList);
  const points = useTagStore((s) => s.points);

  const devices: PeripheralDevice[] = useMemo(() => {
    const saved = project.settings.peripherals;
    return Array.isArray(saved) && saved.length > 0 ? saved : DEFAULT_PERIPHERALS;
  }, [project.settings.peripherals]);

  const [selectedId, setSelectedId] = useState<string>(devices[0]?.id ?? '');
  const [showAddModal, setShowAddModal] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftKind, setDraftKind] = useState<PeripheralDevice['kind']>('scanner');
  const [draftEndpoint, setDraftEndpoint] = useState(PERIPHERAL_META.scanner.defaultEndpoint);
  const [draftTagId, setDraftTagId] = useState('');
  const [simPayload, setSimPayload] = useState('1');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === selectedId) ?? devices[0] ?? null,
    [devices, selectedId]
  );

  const persistDevices = async (next: PeripheralDevice[]) => {
    await updateActiveProject({
      settings: {
        ...project.settings,
        peripherals: next,
      },
    });
  };

  const handleCreate = async () => {
    if (!draftName.trim()) return;
    const item: PeripheralDevice = {
      id: `per_${Date.now().toString(36)}`,
      name: draftName.trim(),
      kind: draftKind,
      endpoint: draftEndpoint.trim() || PERIPHERAL_META[draftKind].defaultEndpoint,
      boundTagId: draftTagId || undefined,
      enabled: true,
      note: '',
    };
    await persistDevices([...devices, item]);
    setSelectedId(item.id);
    setDraftName('');
    setShowAddModal(false);
    setStatusMsg(`已新增外设「${item.name}」`);
  };

  const handleUpdate = async (id: string, patch: Partial<PeripheralDevice>) => {
    await persistDevices(devices.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  };

  const handleDelete = async (id: string) => {
    const next = devices.filter((d) => d.id !== id);
    await persistDevices(next);
    if (selectedId === id) setSelectedId(next[0]?.id ?? '');
    setStatusMsg('已删除外设');
  };

  const handleSimulateTrigger = async () => {
    if (!activeDevice) return;
    if (!activeDevice.boundTagId) {
      setStatusMsg('请先为该外设绑定输出变量 (Tag ID)');
      return;
    }
    const raw = simPayload.trim();
    const parsed =
      raw === 'true'
        ? true
        : raw === 'false'
          ? false
          : Number.isFinite(Number(raw)) && raw !== ''
            ? Number(raw)
            : raw;
    try {
      await scadaApi.writeTag(activeDevice.boundTagId, parsed, `peripheral:${activeDevice.name}`);
      setStatusMsg(
        `模拟触发成功：外设「${activeDevice.name}」→ ${activeDevice.boundTagId} = ${String(parsed)}`
      );
    } catch (err) {
      setStatusMsg(`写入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-[#141418] text-xs text-zinc-200">
      {/* 左侧外设列表 */}
      <aside className="flex w-[260px] shrink-0 flex-col border-r border-[#2a2a32] bg-[#1a1a20]">
        <div className="flex items-center justify-between border-b border-[#2a2a32] bg-[#212128] px-3 py-2.5">
          <span className="flex items-center gap-1.5 font-medium text-zinc-100">
            <Usb className="h-3.5 w-3.5 text-blue-400" /> 工业外设 ({devices.length})
          </span>
          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-1 rounded bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-500"
          >
            <Plus className="h-3 w-3" /> 添加外设
          </button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {devices.map((dev) => {
            const Icon = PERIPHERAL_META[dev.kind].icon;
            const active = activeDevice?.id === dev.id;
            return (
              <div
                key={dev.id}
                onClick={() => setSelectedId(dev.id)}
                className={`group flex cursor-pointer items-center justify-between rounded border px-2.5 py-2 transition ${
                  active
                    ? 'border-blue-500/60 bg-blue-600/15 text-white'
                    : 'border-transparent bg-[#15151a] text-zinc-300 hover:border-[#32323d] hover:bg-[#22222b]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Icon className="h-4 w-4 shrink-0 text-sky-400" />
                  <div className="min-w-0">
                    <div className="truncate font-medium">{dev.name}</div>
                    <div className="truncate font-mono text-[10px] text-zinc-500">
                      {PERIPHERAL_META[dev.kind].label}
                    </div>
                  </div>
                </div>
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    dev.enabled ? 'bg-emerald-400' : 'bg-zinc-600'
                  }`}
                />
              </div>
            );
          })}
        </div>
      </aside>

      {/* 右侧外设详情与调试台 */}
      <main className="flex flex-1 flex-col overflow-y-auto p-6">
        {statusMsg ? (
          <div className="mb-4 flex items-center justify-between rounded border border-emerald-500/30 bg-emerald-950/30 px-3 py-2 text-emerald-300">
            <span className="flex items-center gap-1.5">
              <CheckCircle2 className="h-3.5 w-3.5" /> {statusMsg}
            </span>
            <button type="button" onClick={() => setStatusMsg(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        {!activeDevice ? (
          <div className="flex flex-1 items-center justify-center text-zinc-500">
            点击左上角「添加外设」接入工业扫码枪、摄像头、标签打印机或 LED 看板
          </div>
        ) : (
          <div className="mx-auto w-full max-w-3xl space-y-5">
            <div className="flex items-center justify-between border-b border-[#2a2a32] pb-4">
              <div>
                <h2 className="text-base font-semibold text-white">{activeDevice.name}</h2>
                <p className="mt-0.5 text-zinc-400">
                  {PERIPHERAL_META[activeDevice.kind].label} · ID: {activeDevice.id}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void handleUpdate(activeDevice.id, { enabled: !activeDevice.enabled })
                  }
                  className={`rounded px-3 py-1.5 text-xs font-medium ${
                    activeDevice.enabled
                      ? 'bg-emerald-600/20 text-emerald-300 ring-1 ring-emerald-500/40'
                      : 'bg-zinc-800 text-zinc-400'
                  }`}
                >
                  {activeDevice.enabled ? '已启用' : '已禁用'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (await dialogs.remove(`删除外设「${activeDevice.name}」？`)) {
                      void handleDelete(activeDevice.id);
                    }
                  }}
                  className="rounded border border-red-900/60 bg-red-950/30 px-2.5 py-1.5 text-red-400 hover:bg-red-900/40"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 rounded-lg border border-[#2b2b34] bg-[#1a1a21] p-4">
              <label className="block">
                <span className="text-zinc-400">外设名称</span>
                <input
                  value={activeDevice.name}
                  onChange={(e) => void handleUpdate(activeDevice.id, { name: e.target.value })}
                  className="mt-1 h-8 w-full rounded border border-[#343440] bg-[#121217] px-2.5 text-zinc-100"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">设备类型</span>
                <select
                  value={activeDevice.kind}
                  onChange={(e) =>
                    void handleUpdate(activeDevice.id, {
                      kind: e.target.value as PeripheralDevice['kind'],
                    })
                  }
                  className="mt-1 h-8 w-full rounded border border-[#343440] bg-[#121217] px-2 text-zinc-100"
                >
                  {(Object.keys(PERIPHERAL_META) as PeripheralDevice['kind'][]).map((k) => (
                    <option key={k} value={k}>
                      {PERIPHERAL_META[k].label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-zinc-400">连接端点（串口 / TCP / RTSP）</span>
                <input
                  value={activeDevice.endpoint}
                  onChange={(e) =>
                    void handleUpdate(activeDevice.id, { endpoint: e.target.value })
                  }
                  className="mt-1 h-8 w-full rounded border border-[#343440] bg-[#121217] px-2.5 font-mono text-zinc-100"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">绑定输出变量 (Tag ID)</span>
                <select
                  value={activeDevice.boundTagId ?? ''}
                  onChange={(e) =>
                    void handleUpdate(activeDevice.id, {
                      boundTagId: e.target.value || undefined,
                    })
                  }
                  className="mt-1 h-8 w-full rounded border border-[#343440] bg-[#121217] px-2 font-mono text-sky-300"
                >
                  <option value="">-- 不绑定变量 --</option>
                  {tagList.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id} ({t.name})
                    </option>
                  ))}
                </select>
              </label>
              <label className="col-span-2 block">
                <span className="text-zinc-400">备注说明</span>
                <input
                  value={activeDevice.note ?? ''}
                  onChange={(e) => void handleUpdate(activeDevice.id, { note: e.target.value })}
                  placeholder="填写安装工位、协议格式或联动逻辑..."
                  className="mt-1 h-8 w-full rounded border border-[#343440] bg-[#121217] px-2.5 text-zinc-100"
                />
              </label>
            </div>

            {/* 在线联调 / 模拟触发区 */}
            <div className="rounded-lg border border-[#2b2b34] bg-[#1a1a21] p-4">
              <div className="mb-3 flex items-center justify-between">
                <span className="font-medium text-zinc-100">在线联调 · 模拟外设数据触发</span>
                {activeDevice.boundTagId ? (
                  <span className="font-mono text-[11px] text-emerald-400">
                    当前变量值:{' '}
                    {String(points[activeDevice.boundTagId]?.value ?? '--')}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <input
                  value={simPayload}
                  onChange={(e) => setSimPayload(e.target.value)}
                  placeholder={`输入测试写入值（如 ${PERIPHERAL_META[activeDevice.kind].sampleHint} 或 true / 1）`}
                  className="h-8 flex-1 rounded border border-[#343440] bg-[#121217] px-3 font-mono text-zinc-100 focus:border-blue-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleSimulateTrigger()}
                  className="flex h-8 items-center gap-1.5 rounded bg-blue-600 px-4 font-medium text-white hover:bg-blue-500"
                >
                  <Send className="h-3.5 w-3.5" /> 模拟触发写入
                </button>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* 新增外设弹窗 */}
      {showAddModal ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-lg border border-[#343642] bg-[#1e2028] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2b2d38] bg-[#242731] px-4 py-2.5 text-sm font-medium text-zinc-100">
              <span>新增工业外设</span>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="text-zinc-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <label className="block">
                <span className="text-zinc-400">外设名称</span>
                <input
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  placeholder="如：打包工位2号扫码枪"
                  className="mt-1 h-8 w-full rounded border border-[#383b4a] bg-[#14161c] px-2.5 text-zinc-100"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">外设类型</span>
                <select
                  value={draftKind}
                  onChange={(e) => {
                    const k = e.target.value as PeripheralDevice['kind'];
                    setDraftKind(k);
                    setDraftEndpoint(PERIPHERAL_META[k].defaultEndpoint);
                  }}
                  className="mt-1 h-8 w-full rounded border border-[#383b4a] bg-[#14161c] px-2 text-zinc-100"
                >
                  {(Object.keys(PERIPHERAL_META) as PeripheralDevice['kind'][]).map((k) => (
                    <option key={k} value={k}>
                      {PERIPHERAL_META[k].label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-zinc-400">连接端点</span>
                <input
                  value={draftEndpoint}
                  onChange={(e) => setDraftEndpoint(e.target.value)}
                  className="mt-1 h-8 w-full rounded border border-[#383b4a] bg-[#14161c] px-2.5 font-mono text-zinc-100"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">绑定输出变量（可选）</span>
                <select
                  value={draftTagId}
                  onChange={(e) => setDraftTagId(e.target.value)}
                  className="mt-1 h-8 w-full rounded border border-[#383b4a] bg-[#14161c] px-2 font-mono text-sky-300"
                >
                  <option value="">-- 暂不绑定 --</option>
                  {tagList.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id} ({t.name})
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="h-8 rounded border border-[#3b3f4f] bg-[#2a2d38] px-4 text-zinc-300"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreate()}
                  className="h-8 rounded bg-blue-600 px-4 font-medium text-white hover:bg-blue-500"
                >
                  确定添加
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
