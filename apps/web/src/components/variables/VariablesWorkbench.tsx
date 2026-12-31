import { ProcessingDialog } from './ProcessingDialog';
import { parseProcessing } from './processing';
import { BitDialog, FormatDialog, MemberTree } from './ComplexTags';
import { canFormat, wordWidth, timeValue, parseFormat } from './valueFormats';
import { useEditorStore } from '../../stores/useEditorStore';
import {Advanced,PointTools,inspectDraft,matches,type Filter,type Panel} from './PointTools';
import { exportExcel,importExcel,issue as tagIssue } from './workbook';
import { incrementTrailingNumber, nextAddress, isSmart, remap } from './sequences';
import { isModbus, isPlc, isReadOnlyAddress } from '../../transport/protocols';
import { csvRows } from '../../transport/csv';
import { DialogSurface } from '../common/DialogHost';
import { dialogs } from '../common/dialogs';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box, Calculator,
  ChevronDown,
  ChevronRight,
  CopyPlus,
  Cpu,
  Download,
  Folder,
  Globe,
  HardDrive,
  Info,
  LayoutGrid,
  MoreHorizontal,
  Play,
  Plus,
  RotateCcw,
  Save,
  Search,
  Send,
  Settings,
  Share2,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { platform } from '../../platform/adapter';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { canWrite, scadaApi } from '../../transport/api';
import type {
  CustomDataType,
  DeviceConfig,
  Project,
  TagDataType,
  TagDefinition,
  UdtField,
} from '../../types/scada';
import { MemberTemplates } from './MemberTemplates';
import { useAlarmStore } from '../../stores/useAlarmStore';
import { StructureInstanceDialog } from './StructureInstanceDialog';
import { VariableSettings } from './VariableSettings';
import { displayValue, isNumeric, canScale, numericIssue, rawValue, writeIssue } from '../../tagNumbers';
import { VariableDialog } from './VariableDialog';
import { AcquisitionDialog, ModeOptions, SampleButton, qualityText } from './AcquisitionDialog';
import { DeviceDiagnostics } from './DeviceDiagnostics';
import { UaBrowser } from './UaBrowser';
import { ChannelConfigModal } from './ChannelConfigModal';

type ChannelSelection =
  | { kind: 'all' }
  | { kind: 'external_all' }
  | { kind: 'device'; deviceId: string }
  | { kind: 'device_group'; deviceId: string; groupName: string }
  | { kind: 'calculated' }
  | { kind: 'internal' }
  | { kind: 'system' }
  | { kind: 'shared' };

const DATA_TYPE_CHIPS: { type: TagDataType; label: string }[] = [
  { type: 'bool', label: '二进制' },
  { type: 'int', label: '整型' },
  { type: 'float', label: '浮点型' },
  { type: 'string', label: '字符串' },
  { type: 'datetime', label: '时间' },
  { type: 'struct', label: '数组/结构体' },
];

const DATA_TYPE_LABELS: Record<TagDataType, string> = {
  int16: 'Int16',
  uint16: 'Uint16',
  int32: 'Int32',
  uint32: 'Uint32',
  int64: 'Int64',
  uint64: 'Uint64',
  float32: 'Float32',
  float64: 'Float64',
  bool: '二进制变量',
  int: '整型',
  float: '浮点型',
  string: '字符串',
  datetime: '时间',
  struct: '数组/结构体',
};

const LiveDebugCells: React.FC<{
  tag: TagDefinition;
  isUnsaved: boolean;
}> = React.memo(({ tag, isUnsaved }) => {
  const pt = useTagStore((s) => s.points[tag.id]);
  const [receipt,setReceipt]=useState('');
  const textInput = ['string', 'datetime', 'int64', 'uint64'].includes(tag.dataType);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const time=tag.format?.timeUnit;
  const labels=Object.entries(tag.format?.labels??{});
  let wire:string|number=textInput?draft:Number(draft);
  let inputIssue='';
  if(draft){
    try{
      if(time)wire=timeValue(tag.format!,draft,tag.dataType);
      if(typeof wire==='number')inputIssue=writeIssue(tag,wire);
    }catch(e){inputIssue=String(e);}
  }
  const handleWrite = async (val: boolean | number | string) => {
    setBusy(true);
    setErr(null);
    try {
      setReceipt('');
      const response=await scadaApi.writeTag(tag.id,val);
      setReceipt(response.feedback?'已确认 · '+response.feedback.tagId+' = '+String(response.feedback.value)+' · '+response.elapsedMs+' ms':'请求已接受 · '+response.elapsedMs+' ms');
      setDraft('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <td className="border-l border-[#2d2d34] bg-[#161c24]/70 px-2.5 py-1.5 font-mono text-xs font-semibold text-sky-300">
        {pt
          ? typeof pt.value === 'boolean' && !labels.length
            ? pt.value
              ? 'TRUE'
              : 'FALSE'
            : `${displayValue(tag,pt.value,'--')}${tag.unit ? ` ${tag.unit}` : ''}`
          : '--'}
        {pt?.value!=null&&(time||labels.length>0)&&<div className="text-[10px] font-normal text-zinc-400">编码值 {String(pt.value)}</div>}
        {pt?.rawValue != null && <div className="text-[10px] font-normal text-zinc-400">原始 {String(pt.rawValue)}</div>}
      </td>
      <td className="bg-[#161c24]/70 px-2 py-1.5">
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-[10px] ${
            pt?.quality === 'good'
              ? 'bg-emerald-500/15 text-emerald-400'
              : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {qualityText(pt)}
        </span>
      </td>
      <td className="bg-[#161c24]/70 px-2 py-1.5">
        {isUnsaved ? (
          <span className="text-[10px] text-amber-400">请先保存</span>
        ) : tag.writable && canWrite(tag.id) && tag.scope !== 'system' ? (
          tag.dataType === 'bool' ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleWrite(true)}
                className="rounded bg-emerald-600/80 px-1.5 py-0.5 text-[10px] text-white hover:bg-emerald-500"
              >
                {tag.format?.labels?.['1']??'置1'}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleWrite(false)}
                className="rounded bg-zinc-700 px-1.5 py-0.5 text-[10px] text-zinc-100 hover:bg-zinc-600"
              >
                {tag.format?.labels?.['0']??'置0'}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1">
              {labels.length>0?<select className="h-7 max-w-40 rounded bg-zinc-900 px-1" aria-label={'选择状态 '+tag.id} value={draft} onChange={e=>setDraft(e.target.value)}>
                <option value="">选择状态</option>{labels.map(([key,label])=><option key={key} value={key}>{key} · {label}</option>)}</select>:<input
                type={time?'datetime-local':textInput ? 'text' : 'number'}
                title={time?(tag.format?.utc?'UTC 时间':'本地时间'):'写入值'}
                step={time==='s'?'1':time?'0.001':'any'}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={tag.numeric?.scale ? "工程值" : "写入值"}
                className={'h-6 rounded border border-[#3a3a45] bg-[#111114] px-1.5 font-mono text-[11px] text-zinc-100 '+(time?'w-52':'w-20')}
              />}
              {inputIssue ? <span className="text-amber-300">{inputIssue}</span> :
                (tag.numeric?.scale || tag.processing?.[0]?.kind==='curve') && draft && <span className="text-[10px] text-zinc-400">原始 {rawValue(tag,Number(draft))}</span>}
              <button
                type="button"
                disabled={busy || draft === '' || !!inputIssue}
                title={inputIssue || '写入工程值'}
                onClick={()=>void handleWrite(wire)}
                className="flex h-6 items-center rounded bg-blue-600 px-1.5 text-[10px] text-white hover:bg-blue-500 disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
              </button>
            </div>
          )
        ) : (
          <span className="text-[10px] text-zinc-600">只读</span>
        )}
        {tag.acquisitionMode==='manual'&&!isUnsaved&&<SampleButton id={tag.id}/>}
        {busy && <div className="text-xs text-sky-400">{tag.acquisition?.feedback?'等待反馈…':'写入中…'}</div>}
        {receipt && <div className="text-[11px] text-emerald-300">{receipt}</div>}
        {err ? <div className="mt-0.5 text-[10px] text-red-400">{err}</div> : null}
      </td>
    </>
  );
});

function DeviceSummary({ device, tags, running }: { device: DeviceConfig; tags: TagDefinition[]; running: boolean }) {
  const members = useMemo(() => tags.filter(t => t.scope === 'external' && t.deviceId === device.id), [device.id, tags]);
  const connected = useTagStore(s => s.wsStatus === 'connected');
  const counts = useTagStore(s => {
    let good = 0, bad = 0, uncertain = 0;
    for (const tag of members) {
      const q = s.points[tag.id]?.quality;
      if (q === 'good') good++;
      if (q === 'bad') bad++;
      if (q === 'uncertain') uncertain++;
    }
    return [good, bad, uncertain, members.length - good - bad - uncertain].join(',');
  });
  const [good, bad, uncertain, missing] = counts.split(',');
  return <div className="flex flex-wrap items-center gap-4 border-b border-zinc-800 bg-[#191c21] px-4 py-2 text-[11px] text-zinc-400">
    <b className="text-zinc-200">{device.name}</b><span>{device.driverType}</span>
    <span>已保存 {members.length} 点 · 开启归档 {members.filter(t => t.archive).length} 点</span>
    {!device.enabled ? '通道已禁用' : !running ? '工程已停止' : !connected ? '实时连接中断' : <>
      <span className="text-emerald-400">正常 {good}</span><span className="text-rose-400">异常 {bad}</span>
      <span className="text-amber-400">不确定 {uncertain}</span><span>未采样 {missing}</span>
    </>}
  </div>;
}

export const VariablesWorkbench: React.FC<{ project: Project }> = ({ project }) => {
  const devices = useTagStore((s) => s.devices);
  const serverTags = useTagStore((s) => s.definitionList);
  const loadMetadata = useTagStore((s) => s.loadMetadata);
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);

  // 本地可编辑副本，支持批量行内修改后统一「保存」或「重置」
  const [dialog, setDialog] = useState<{ tag: TagDefinition; references: boolean } | null>(null);
  const [rows, setRows] = useState<TagDefinition[]>(serverTags);
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set());
  const [settings,setSettings] = useState<{ tags:TagDefinition[];batch:boolean;preset?:'period' }>();
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());

  // 左侧面板：变量通道树 + 自定义数据类型
  const [leftOpen, setLeftOpen] = useState(true);
  const [channelQuery, setChannelQuery] = useState('');
  const [udtQuery, setUdtQuery] = useState('');
  const [selection, setSelection] = useState<ChannelSelection>({ kind: 'all' });
  const [browsing,setBrowsing]=useState(false);
  const selectedDevice = selection.kind === 'device' || selection.kind === 'device_group'
    ? devices.find(d => d.id === selection.deviceId) : undefined;
  const deviceMap = useMemo(() => new Map(devices.map(d => [d.id, d])), [devices]);
  const [externalExpanded, setExternalExpanded] = useState(true);
  const [internalExpanded, setInternalExpanded] = useState(true);
  const [expandedDevices, setExpandedDevices] = useState<Record<string, boolean>>({
    sim_station_01: true,
    modbus_plc_01: true,
  });
  const extraGroupsByDevice=useMemo(()=>project.settings.variableGroups??{},[project.settings.variableGroups]);
  const [acquiring,setAcquiring]=useState<TagDefinition>();
  const [menuDevice, setMenuDevice] = useState<{ dev: DeviceConfig; x: number; y: number } | null>(
    null
  );
  const [editingDevice, setEditingDevice] = useState<DeviceConfig | null>(null);
  const [importTargetDeviceId, setImportTargetDeviceId] = useState<string | null>(null);

  // 操作栏筛选状态
  const [typeFilter, setTypeFilter] = useState<TagDataType | null>(null);
  const [accessFilter, setAccessFilter] = useState<'all' | 'rw' | 'ro' | 'archive'>('all');
  const [periodFilter, setPeriodFilter] = useState<string>('all');
  const [processTag,setProcessTag]=useState<TagDefinition>();
  const [formatTag,setFormatTag]=useState<TagDefinition>();
  const [splitTag,setSplitTag]=useState<TagDefinition>();
  const [treeOpen,setTreeOpen]=useState(false);
  const [advanced,setAdvanced]=useState<Filter>({});
  const [showFilter,setShowFilter]=useState(false);
  const [only,setOnly]=useState<Set<string>>();
  const [panel,setPanel]=useState<Panel>();
  const excelInput=useRef<HTMLInputElement>(null);
  const qualityPoints=useTagStore(s=>advanced.quality?s.points:undefined);
  const [keyword, setKeyword] = useState('');

  // 调试模式、保存状态、弹窗
  const [debugMode, setDebugMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [showAddChannel, setShowAddChannel] = useState(false);

  // 自定义数据类型 (UDT) 弹窗
  const [instance, setInstance] = useState<{ type: CustomDataType; sync: boolean } | null>(null);
  const [member, setMember] = useState<number | null>(null);
  const [editingUdt, setEditingUdt] = useState<CustomDataType | null>(null);
  const csvInputRef = useRef<HTMLInputElement | null>(null);

  const udts: CustomDataType[] = useMemo(
    () => (Array.isArray(project.settings.udts) ? project.settings.udts : []),
    [project.settings.udts]
  );

  // 仅当无未保存修改时同步服务端最新变量列表
  useEffect(() => {
    if (dirtyIds.size === 0 && deletedIds.size === 0) {
      setRows(serverTags);
    }
  }, [deletedIds.size, dirtyIds.size, serverTags]);

  const notify = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2400);
  };

  const hasUnsaved = dirtyIds.size > 0 || deletedIds.size > 0;

  // 通道树过滤
  const filteredDevices = useMemo(() => {
    const q = channelQuery.trim().toLowerCase();
    return q
      ? devices.filter(
          (d) =>
            d.name.toLowerCase().includes(q) ||
            d.driverType.toLowerCase().includes(q) ||
            d.id.toLowerCase().includes(q)
        )
      : devices;
  }, [channelQuery, devices]);

  const filteredUdts = useMemo(() => {
    const q = udtQuery.trim().toLowerCase();
    return q ? udts.filter((u) => u.name.toLowerCase().includes(q)) : udts;
  }, [udtQuery, udts]);

  // 关闭设备上下文菜单（点击任意空白处或按 ESC）
  useEffect(() => {
    if (!menuDevice) return;
    const close = () => setMenuDevice(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menuDevice]);

  // 计算每台设备下的变量组列表（汇总实际测点变量组 + 用户手动新建的空变量组）
  const deviceGroupsMap = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const dev of devices) {
      const set = new Set<string>(Array.isArray(extraGroupsByDevice[dev.id])?extraGroupsByDevice[dev.id]:[]);
      for (const r of rows) {
        if (r.deviceId === dev.id && r.groupName && r.groupName !== '-') {
          set.add(r.groupName);
        }
      }
      map.set(dev.id, Array.from(set));
    }
    return map;
  }, [devices, extraGroupsByDevice, rows]);

  // 表格筛选后的最终列表
  const visibleRows = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return rows.filter((r) => {
      if (only&&!only.has(r.id)||!matches(r,advanced,dirtyIds.has(r.id),qualityPoints?.[r.id]?.quality))return false;
      if (selection.kind === 'external_all' && r.scope !== 'external') return false;
      if ((selection.kind === 'device' || selection.kind === 'device_group') && r.scope !== 'external') return false;
      if (selection.kind === 'device' && r.deviceId !== selection.deviceId) return false;
      if (
        selection.kind === 'device_group' &&
        (r.deviceId !== selection.deviceId || r.groupName !== selection.groupName)
      ) {
        return false;
      }
      if (selection.kind === 'internal' && r.scope !== 'internal' && r.scope !== 'system') {
        return false;
      }
      if (selection.kind === 'calculated' && r.scope !== 'calculated') return false;
      if (selection.kind === 'system' && r.scope !== 'system') return false;
      if (selection.kind === 'shared' && r.scope !== 'shared') return false;

      if (typeFilter === 'int' && !/^(u?int)(16|32|64)?$/.test(r.dataType)) return false;
      if (typeFilter === 'float' && !r.dataType.startsWith('float')) return false;
      if (typeFilter === 'struct' && r.dataType !== 'struct' && !r.udtName && !/\[\d+\]/.test(r.id)) return false;
      if (typeFilter && !['int', 'float', 'struct'].includes(typeFilter) && r.dataType !== typeFilter) return false;
      if (accessFilter === 'rw' && !r.writable) return false;
      if (accessFilter === 'ro' && r.writable) return false;
      if (accessFilter === 'archive' && !r.archive) return false;
      if (periodFilter !== 'all' && String(r.pollIntervalMs) !== periodFilter) {
        return false;
      }
      if (kw) {
        const hit =
          r.id.toLowerCase().includes(kw) || r.udtName?.toLowerCase().includes(kw) ||
          r.name.toLowerCase().includes(kw) || r.description?.toLowerCase().includes(kw) ||
          r.deviceId.toLowerCase().includes(kw) ||
          r.groupName.toLowerCase().includes(kw) ||
          r.address.toLowerCase().includes(kw) || r.expression?.toLowerCase().includes(kw);
        if (!hit) return false;
      }
      return true;
    });
  }, [accessFilter, keyword, periodFilter, rows, selection, typeFilter,advanced,only,dirtyIds,qualityPoints]);

  const updateRowField = <K extends keyof TagDefinition>(
    rowId: string,
    field: K,
    value: TagDefinition[K]
  ) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.id !== rowId) return r;
        const next = { ...r, [field]: value };
        if (field === 'dataType' && value !== r.dataType) {
          next.format=undefined;
          if (next.processing?.length) {next.processing=undefined;next.retain=false;}
          next.initialValue = undefined;
          if (value === 'struct') next.retain = false;
          if (!isNumeric(next)) {
            next.numeric=undefined; next.minValue=null;next.maxValue=null;
          } else if (!canScale(next) && next.numeric?.scale) {
            next.numeric={ ...next.numeric, scale:undefined };
          }
        }
        if (field === 'address' && isReadOnlyAddress(deviceMap.get(r.deviceId)?.driverType, next.address)) {
          next.writable = false;
        }
        if(next.acquisition && !next.writable) next.acquisition={...next.acquisition,feedback:null,writeWhen:''};
        if(field==='acquisitionMode' && next.acquisition && value!=='conditional')next.acquisition={...next.acquisition,conditionTagId:''};
        return next;
      })
    );
    setDirtyIds((prev) => new Set(prev).add(rowId));
  };

  const renameRowId = (oldId: string, nextId: string) => {
    const clean = nextId.trim();
    if (!clean || clean === oldId) return;
    if (rows.some((r) => r.id === clean)) {
      notify(`变量名「${clean}」已存在`);
      return;
    }
    if(deletedIds.has(clean)){notify('该 ID 已在草稿删除，请先保存');return;}
    if(serverTags.some(t=>t.id===oldId)){
      if(hasUnsaved||useEditorStore.getState().hasUnsaved()||useEditorStore.getState().saving){void dialogs.notice('请先保存点表和画面编辑，再联动改名');return;}
      if(rows.find(t=>t.id===oldId)?.udtName){notify('结构体成员 ID 由模板定义');return;}
      setPanel({kind:'rename',ids:[oldId],next:clean});return;
    }
    const ids=new Map([[oldId,clean]]);
    const changed=rows.map(r=>({...remap(r,ids),name:r.id===oldId&&r.name===oldId?clean:r.name}));
    setRows(changed);
    setDirtyIds(prev=>new Set([...prev,...changed.filter((r,i)=>JSON.stringify(r)!==JSON.stringify(rows[i])).map(t=>t.id)]));
    setCheckedIds((prev) => new Set([...prev].map((id) => id === oldId ? clean : id)));
    setDirtyIds((prev) => {
      const next = new Set(prev);
      next.delete(oldId);
      next.add(clean);
      return next;
    });
  };

  const selected=visibleRows.filter(t=>checkedIds.has(t.id)&&t.scope!=='system');
  function beginBuild(copy:boolean){
    if(copy&&!selected.length){notify('请勾选要复制的外部变量');return;}
    if(selected.some(t=>t.scope!=='external'||t.udtName)||!copy&&selected.length>1){notify(copy?'请选择普通外部变量，结构体请使用实例化':'可不勾选，或只勾选一个外部变量作为模板');return;}
    setPanel({kind:copy?'copy':'generate',sources:selected,device:selected[0]?deviceMap.get(selected[0].deviceId):selectedDevice,group:selection.kind==='device_group'?selection.groupName:undefined});
  }
  function stage(items:TagDefinition[]){
    const byId=new Map(rows.map(t=>[t.id,t]));
    for(const t of items)byId.set(t.id,t);
    setRows([...byId.values()]);
    setDirtyIds(new Set([...dirtyIds,...items.map(t=>t.id)]));
    setCheckedIds(new Set(items.map(t=>t.id)));
    handleClearFilters();
    const dev=items[0]?.deviceId;
    setSelection(items.every(t=>t.scope==='external'&&t.deviceId===dev)?{kind:'device',deviceId:dev}:{kind:'all'});
    setPanel(undefined);
    notify('已应用 '+items.length+' 项变更，请核对并保存点表');
  }
  async function commitImpact(revision:string){
    if(panel?.kind==='delete'){
      if(panel.device)await removeDevice(panel.device);
      else removeRows(panel.ids);
      setPanel(undefined);
    }else if(panel?.kind==='rename'&&panel.next){
      const editor=useEditorStore.getState();
      await scadaApi.renameTag(panel.ids[0],panel.next,revision);
      setPanel(undefined);setCheckedIds(new Set([panel.next]));handleClearFilters();
      try{
        await Promise.all([loadMetadata(),useAlarmStore.getState().loadAlarms(),useProjectStore.getState().loadProjects(),editor.loadProjectScreens(project.id)]);
        if(editor.activeScreen)useEditorStore.getState().openScreen(editor.activeScreen.id);
        notify('已完成联动改名并备份工程');
      }catch{await dialogs.notice('改名已提交，请重新打开工程以刷新所有引用');}
    }
  }
  async function groupAction(remove:boolean){
    if(selection.kind!=='device_group')return;
    if(hasUnsaved){notify('请先保存或重置点表');return;}
    const {deviceId,groupName}=selection;
    const members=rows.filter(t=>t.scope==='external'&&t.deviceId===deviceId&&t.groupName===groupName).map(t=>t.id);
    const next=remove?'':(await dialogs.input('修改变量组名称',groupName))?.trim();
    if(next==null||next===groupName||!remove&&!next)return;
    if(!await dialogs.decide((remove?'解散「'+groupName+'」，成员移入未分组，保留变量和引用':'将「'+groupName+'」改为「'+next+'」')+'，立即更新 '+members.length+' 个变量？'))return;
    try{
      await scadaApi.changeGroup(deviceId,groupName,next,members);
      setSelection(remove?{kind:'device',deviceId}:{kind:'device_group',deviceId,groupName:next});
      await Promise.all([loadMetadata(),useProjectStore.getState().loadProjects()]);
      notify('变量组已更新');
    }catch(e){await dialogs.notice(String(e),'变量组更新失败');}
  }

  // 新增一行变量（继承当前左侧选中的通道与作用域）
  const handleAddRow = () => {
    if (typeFilter === 'struct') { notify('请在左侧结构体列表点击「实例化」'); return; }
    if (selection.kind === 'calculated' && typeFilter && !['int','float','bool'].includes(typeFilter)) setTypeFilter(null);
    if (selection.kind === 'calculated' && accessFilter === 'rw') setAccessFilter('all');
    const existing = new Set(rows.map((r) => r.id));
    let idx = rows.length + 1;
    let newId = `Tag${idx}`;
    while (existing.has(newId)) {
      idx += 1;
      newId = `Tag${idx}`;
    }

    let scope: TagDefinition['scope'] = 'external';
    let deviceId = devices[0]?.id ?? 'sim_station_01';
    let groupName = '-';
    let address = `400001.${idx % 16}`;

    if (selection.kind === 'device') {
      deviceId = selection.deviceId;
      scope = 'external';
    } else if (selection.kind === 'device_group') {
      deviceId = selection.deviceId;
      groupName = selection.groupName;
      scope = 'external';
    } else if (selection.kind === 'calculated') {
      scope = 'calculated';
      deviceId = 'calculated';
      address = '';
    } else if (selection.kind === 'internal' || selection.kind === 'system') {
      scope = 'internal';
      deviceId = 'internal';
      address = `M${idx}.0`;
    } else if (selection.kind === 'shared') {
      scope = 'shared';
      deviceId = 'shared';
      address = `GLOBAL.V${idx}`;
    }

    const device = devices.find(d => d.id === deviceId);
    const modbus = scope === 'external' && device && isModbus(device.driverType);
    const s7 = scope === 'external' && device?.driverType === 'siemens_s7';
    const mc = scope === 'external' && device?.driverType === 'mitsubishi_mc';
    const fins = scope === 'external' && device?.driverType === 'omron_fins';
    const ua = scope==='external' && device?.driverType==='opc_ua';
    if(ua) address='ns=2;s='+newId;
    else if (fins) {
      address = !typeFilter || typeFilter==='bool' ? 'CIO0.00' : typeFilter==='string' ? 'DM0/8' : 'DM0';
    } else if (mc) {
      address = !typeFilter || typeFilter==='bool' ? 'M0' : typeFilter==='string' ? 'D0/8' : 'D0';
    } else if (s7) {
      const smart = isSmart(device.config);
      address = (smart ? 'V' : 'DB1.DB') + (
        !typeFilter || typeFilter === 'bool' ? (smart ? '0.0' : 'X0.0') : typeFilter === 'string' ? 'S0/20' :
        typeFilter.endsWith('64') ? 'L0' : typeFilter.endsWith('16') ? 'W0' : 'D0');
    } else if (modbus) {
      const base = Number(device.config.baseAddr ?? 0);
      address = (typeFilter ?? 'bool') === 'bool' ? 'coil:' + base : 'hr:' + base + (typeFilter === 'string' ? '/8' : '');
    }

    const row: TagDefinition = {
      id: newId,
      projectId: project.id,
      deviceId,
      name: newId,
      scope,
      groupName,
      dataType: ua && typeFilter && ['int','float','struct','datetime'].includes(typeFilter) ? 'bool' : scope === 'calculated' ? (typeFilter === 'bool' || typeFilter === 'int' ? typeFilter : 'float') : typeFilter ?? 'bool',
      expression: scope === 'calculated' ? '' : undefined,
      udtName: null,
      unit: '',
      address,
      writable: !ua && !fins && !mc && !s7 && scope !== 'calculated',
      pollIntervalMs: 100,
      acquisitionMode: 'service',
      byteOrder: modbus || mc || fins ? 'device' : 'ABCD',
      minValue: null,
      maxValue: null,
      deadband: 0,
      archive: false,
      description: '',
    };

    setRows((prev) => [...prev, row]);
    setDirtyIds((prev) => new Set(prev).add(row.id));
    setCheckedIds(new Set([row.id]));
  };

  // 批量复制选中行并智能递增变量名与地址
  const handleDuplicateSelected = () => {
    if(selected.some(t=>t.udtName)){notify('结构体成员请通过实例化复制');return;}
    const targets = selected;
    if (targets.length === 0) {
      notify('请先勾选要复制的变量行');
      return;
    }
    const existing = new Set(rows.map((r) => r.id));
    const copies: TagDefinition[] = [];
    for (const src of targets) {
      let step = 1;
      let nextId = incrementTrailingNumber(src.id, step);
      while (existing.has(nextId)) {
        step += 1;
        nextId = incrementTrailingNumber(src.id, step);
      }
      existing.add(nextId);
      const dev = deviceMap.get(src.deviceId);
      copies.push({
        ...src,
        id: nextId,
        name: `${src.name} 副本`,
        address: nextAddress(src,step,dev),
      });
    }
    const ids=new Map(targets.map((t,i)=>[t.id,copies[i].id]));
    setPanel({kind:'duplicate',items:copies.map((t,i)=>({...remap(targets[i],ids),address:t.address,name:t.name}))});
  };
  const handleDeleteSelected = () => {
    if(!selected.length){notify('请勾选当前列表中可删除的变量');return;}
    if(useEditorStore.getState().hasUnsaved()||useEditorStore.getState().saving){void dialogs.notice('请先保存画面，以便检查全部引用');return;}
    setPanel({kind:'delete',ids:selected.map(t=>t.id)});
  };
  const removeRows=(toRemove:string[])=>{
    const removeSet = new Set(toRemove);
    const saved=new Set(serverTags.map(t=>t.id));
    setRows((prev) => prev.filter((r) => !removeSet.has(r.id)));
    setDeletedIds((prev) => {
      const next = new Set(prev);
      for (const id of toRemove) {
        if (saved.has(id)) next.add(id);
      }
      return next;
    });
    setDirtyIds((prev) => {
      const next = new Set(prev);
      for (const id of toRemove) next.delete(id);
      return next;
    });
    setCheckedIds(new Set());
  };

  const openBatch = (preset?: 'period') => {
    const tags = visibleRows.filter(t => t.scope !== 'system' && (!checkedIds.size || checkedIds.has(t.id)) && (!preset || t.scope==='external'));
    if (!tags.length) { notify('当前列表没有选中的可编辑变量'); return; }
    setSettings({ tags, batch:true, preset });
  };

  // 保存全部待提交修改到 Rust 后端
  const handleSaveAll = async () => {
    for (const t of rows) {
      if (!dirtyIds.has(t.id)) continue;
      const issue = tagIssue(t,deviceMap);
      if (issue) { await dialogs.notice(t.id + ' · ' + issue,'变量校验失败'); return; }
    }
    let check;
    try{check=await inspectDraft(rows,dirtyIds,deletedIds);}
    catch(e){await dialogs.notice(String(e),'检查点表失败');return;}
    if(check.problem){await dialogs.notice(check.problem,'变量校验失败');return;}
    const hits=check.conflicts.filter(h=>dirtyIds.has(h.id)||dirtyIds.has(h.other));
    const addressWarning=hits.length?'\n发现 '+hits.length+' 处地址冲突，确认允许共用？\n'+hits.slice(0,12).map(h=>h.id+' ↔ '+h.other+' · '+h.reason+(h.writable?' · 涉及写入':'')).join('\n'):'';
    const losesRetained = serverTags.filter(t => t.retain && (deletedIds.has(t.id) ||
      (dirtyIds.has(t.id) && !rows.some(r => r.id === t.id && r.retain && r.dataType === t.dataType && r.scope === t.scope && (!t.processing?.length || (JSON.stringify(r.processing)===JSON.stringify(t.processing) && r.expression===t.expression && r.address===t.address && r.deviceId===t.deviceId && r.byteOrder===t.byteOrder && JSON.stringify(r.numeric?.scale)===JSON.stringify(t.numeric?.scale)))))));
    const warning = losesRetained.length ? '\n以下变量的保持值将被清除：' + losesRetained.map(t => t.id).join('、') : '';
    if ((deletedIds.size || dirtyIds.size) && !await dialogs.decide('确认提交点表变更？\n' + project.name + ' · 保存 ' + dirtyIds.size + ' 项 · 删除 ' + deletedIds.size + ' 项\n' + [...deletedIds,...dirtyIds].slice(0,20).join('、') + warning +addressWarning)) return;
    setSaving(true);
    try {
      const changedRows = rows.filter((r) => dirtyIds.has(r.id));
      const removed = [...deletedIds].filter((id) => !dirtyIds.has(id));
      await scadaApi.saveTagsBatch(changedRows, removed, check.revision);
      setDirtyIds(new Set());
      setDeletedIds(new Set());
      await loadMetadata();
      notify(`已保存 ${changedRows.length} 项修改，删除 ${deletedIds.size} 项`);
    } catch (err) {
      void dialogs.notice('点表保存失败\n' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSaving(false);
    }
  };

  // 重置放弃本地未保存更改
  const handleReset = () => {
    setRows(serverTags);
    setDirtyIds(new Set());
    setDeletedIds(new Set());
    setCheckedIds(new Set());
    notify('已重置为服务端最新点表');
  };

  // 清除筛选条件
  const handleClearFilters = () => {
    setAdvanced({});setOnly(undefined);
    setTypeFilter(null);
    setAccessFilter('all');
    setPeriodFilter('all');
    setKeyword('');
  };

  // 导出 CSV 点表
  const handleExportCsv = () => {
    const header =
      'id,name,description,groupName,scope,deviceId,dataType,address,writable,pollIntervalMs,acquisitionMode,byteOrder,unit,archive,expression,initialValue,retain,minValue,maxValue,deadband,udtName,decimals,readMin,readMax,rawMin,rawMax,engMin,engMax,acquisition,format,processing';
    const lines = visibleRows.map((r) =>
      [
        r.id,
        r.name,
        r.description,
        r.groupName,
        r.scope,
        r.deviceId,
        r.dataType,
        r.address,
        r.writable,
        r.pollIntervalMs,
        r.acquisitionMode,
        r.byteOrder,
        r.unit,
        r.archive, r.expression, JSON.stringify(r.initialValue), r.retain, r.minValue, r.maxValue, r.deadband, r.udtName,
        r.numeric?.decimals,r.numeric?.readMin,r.numeric?.readMax,r.numeric?.scale?.rawMin,r.numeric?.scale?.rawMax,r.numeric?.scale?.engMin,r.numeric?.scale?.engMax, JSON.stringify(r.acquisition), JSON.stringify(r.format),JSON.stringify(r.processing),
      ]
        .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
        .join(',')
    );
    const blob = new Blob([[header, ...lines].join('\n')], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.name}-tags.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // 导入 CSV 点表
  const handleImportCsvFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const lines = csvRows(await file.text());
      if (lines.length < 2) return;
      let imported: TagDefinition[] = [];
      const existing = new Map(rows.map(t => [t.id, t]));
      const hasNumericColumns = lines[0].length > 21;
      if (hasNumericColumns && lines[0].slice(21,28).join(',') !== 'decimals,readMin,readMax,rawMin,rawMax,engMin,engMax') {
        throw new Error('量程列不完整或顺序不正确，请按导出的 CSV 模板填写');
      }
      const hasAcquisition=lines[0][28]==='acquisition';
      const ids = new Set<string>();
      for (const cols of lines.slice(1)) {
        if (!cols[0]) continue;
        if (ids.has(cols[0])) throw new Error('变量 ID 重复：' + cols[0]);
        ids.add(cols[0]);
        if ([9, 17, 18, 19,21,22,23,24,25,26,27].some((i) => cols[i] && !Number.isFinite(Number(cols[i])))) {
          throw new Error(cols[0] + ' 的采集间隔、上下限、死区、精度或量程无效');
        }
        const num = (i:number) => cols[i]?.trim() ? Number(cols[i]) : undefined;
        const endpoints = [24,25,26,27].map(num);
        if (endpoints.some(v=>v!=null) && endpoints.some(v=>v==null)) throw new Error(cols[0]+' 的换算端点不完整');
        const numeric = cols.slice(21,28).some(v=>v.trim()) ? {
          decimals:num(21),readMin:num(22),readMax:num(23),
          scale:endpoints[0]==null ? undefined : {rawMin:endpoints[0],rawMax:endpoints[1]!,engMin:endpoints[2]!,engMax:endpoints[3]!},
        } : undefined;
        const item: TagDefinition = {
          processing:lines[0][30]==='processing'?parseProcessing(cols[30]):existing.get(cols[0])?.processing,
          format:lines[0][29]==='format'?parseFormat(cols[29]):existing.get(cols[0])?.format,
          acquisition:hasAcquisition?(cols[28]?JSON.parse(cols[28]):undefined):existing.get(cols[0])?.acquisition,
          numeric: hasNumericColumns ? numeric : existing.get(cols[0])?.numeric,
          id: cols[0],
          projectId: project.id,
          name: cols[1] || cols[0],
          description: cols[2] || '',
          groupName: cols[3] || '-',
          scope: (cols[4] as TagDefinition['scope']) || 'external',
          deviceId: cols[4] && cols[4] !== 'external'
            ? cols[5] || cols[4]
            : importTargetDeviceId || cols[5] || devices[0]?.id || 'sim_station_01',
          dataType: (cols[6] as TagDataType) || 'float',
          udtName: cols[20] || null,
          address: cols[7] || '',
          writable: cols[8] === 'true',
          pollIntervalMs: cols[9] ? Number(cols[9]) : 500,
          acquisitionMode: cols[10] || 'service',
          byteOrder: cols[11] || 'ABCD',
          unit: cols[12] || '',
          archive: cols[13] !== 'false',
          expression: cols[14] || undefined,
          initialValue: cols[15] ? JSON.parse(cols[15]) : undefined,
          retain: cols[16] === 'true',
          minValue: cols[17] ? Number(cols[17]) : null,
          maxValue: cols[18] ? Number(cols[18]) : null,
          deadband: Number(cols[19] || 0),
        };
        const issue = numericIssue(item,deviceMap.get(item.deviceId)?.driverType);
        if (issue) throw new Error(item.id + ' · ' + issue);
        if(item.scope!=='system' && existing.get(item.id)?.scope!=='system')imported.push(item);
      }
      if (imported.length > 0) {
        const collisions=imported.filter(t=>existing.has(t.id));
        if(collisions.length){
          const summary='新增 '+(imported.length-collisions.length)+' 项，重复 '+collisions.length+' 项。覆盖会替换草稿中的同 ID 变量。\n'+collisions.slice(0,12).map(t=>t.id+'　'+existing.get(t.id)?.address+' → '+t.address).join('\n');
          const choice=await dialogs.form('点表导入 · 重复 ID',[{key:'conflict',label:'已有变量',initial:'skip',options:[{value:'skip',label:'跳过重复变量'},{value:'overwrite',label:'覆盖已有变量'}]}],'应用到草稿',summary);
          if(!choice)return;
          if(choice.conflict==='skip')imported=imported.filter(t=>!existing.has(t.id));
          if(!imported.length){notify('没有可新增的变量');return;}
        }
        setRows((prev) => {
          const map = new Map(prev.map((r) => [r.id, r]));
          for (const item of imported) map.set(item.id, item);
          return Array.from(map.values());
        });
        setDirtyIds((prev) => {
          const next = new Set(prev);
          for (const item of imported) next.add(item.id);
          return next;
        });
        notify(`已导入 ${imported.length} 条变量，请点击「保存」提交`);
      }
    } catch (err) {
      notify('导入失败：' + String(err));
    } finally {
      setImportTargetDeviceId(null);
      e.target.value = '';
    }
  };

  // 设备「...」右键/下拉菜单 8 项操作
  const handleDeviceAddGroup = async (dev: DeviceConfig) => {
    const grp = await dialogs.input(`在「${dev.name}」下添加变量组`, '温度组');
    if (!grp?.trim()) return;
    const clean = grp.trim();
    if(clean==='-'||deviceGroupsMap.get(dev.id)?.includes(clean)){notify('组名无效或已存在');return;}
    const groups=extraGroupsByDevice[dev.id];
    const variableGroups={...extraGroupsByDevice,[dev.id]:Array.from(new Set([...(Array.isArray(groups)?groups:[]),clean]))};
    try {await updateActiveProject({settings:{...project.settings,variableGroups}});}
    catch(e){await dialogs.notice(String(e),'创建变量组失败');return;}
    setExpandedDevices((prev) => ({ ...prev, [dev.id]: true }));
    setSelection({ kind: 'device_group', deviceId: dev.id, groupName: clean });
    notify(`已在「${dev.name}」下创建变量组「${clean}」`);
  };

  const handleDeviceDuplicate = async (dev: DeviceConfig) => {
    if (hasUnsaved) { notify('请先保存或重置点表修改'); return; }
    const stamp = Date.now().toString(36).slice(-4);
    const copyDev: DeviceConfig = {
      ...dev,
      id: `${dev.id}_copy_${stamp}`,
      name: `${dev.name} 副本`,
      enabled: false,
    };
    await scadaApi.saveDevice(copyDev);
    const devTags = rows.filter((r) => r.scope==='external' && r.deviceId === dev.id);
    if (devTags.length > 0) {
      const mapping=new Map(devTags.map(t=>[t.id,t.id+'_'+stamp]));
      const clonedTags = devTags.map((t) => ({
        ...remap(t,mapping),
        id: `${t.id}_${stamp}`,
        deviceId: copyDev.id,
      }));
      await scadaApi.saveTagsBatch(clonedTags);
    }
    await loadMetadata();
    setExpandedDevices((prev) => ({ ...prev, [copyDev.id]: true }));
    setSelection({ kind: 'device', deviceId: copyDev.id });
    notify(`已复制设备「${copyDev.name}」及 ${devTags.length} 个关联变量`);
  };

  const handleDeviceDelete = async (dev: DeviceConfig) => {
    if (hasUnsaved) { notify('请先保存或重置点表修改'); return; }
    if(useEditorStore.getState().hasUnsaved()||useEditorStore.getState().saving){void dialogs.notice('请先保存画面');return;}
    setPanel({kind:'delete',device:dev,ids:rows.filter(t=>t.scope==='external'&&t.deviceId===dev.id).map(t=>t.id)});
  };
  const removeDevice = async(dev:DeviceConfig)=>{
    await scadaApi.deleteDevice(dev.id);
    if (
      (selection.kind === 'device' || selection.kind === 'device_group') &&
      selection.deviceId === dev.id
    ) {
      setSelection({ kind: 'all' });
    }
    setDirtyIds(new Set());
    setDeletedIds(new Set());
    await loadMetadata();
    notify(`已删除设备「${dev.name}」`);
  };

  const handleDeviceToggleEnabled = async (dev: DeviceConfig, enabled: boolean) => {
    try {
      await scadaApi.saveDevice({ ...dev, enabled });
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
      return;
    }
    await loadMetadata();
    notify(`设备「${dev.name}」已${enabled ? '启用' : '禁用'}`);
  };

  const handleDeviceExport = (dev: DeviceConfig) => {
    const devTags = rows.filter((r) => r.deviceId === dev.id);
    platform.exportJsonFile(`${dev.name}.device.json`, {
      device: dev,
      tags: devTags,
    });
    notify(`已导出设备「${dev.name}」配置及 ${devTags.length} 条变量`);
  };

  const handleSubmitChannelModal = async (dev: DeviceConfig) => {
    const isEdit = Boolean(editingDevice);
    await scadaApi.saveDevice(dev);
    // Keep the modal open until a new row can use the saved channel.
    try {
      await loadMetadata();
    } catch {
      notify('通道已保存，设备列表刷新失败，请重新打开工程后再新增变量');
      return;
    } finally {
      setShowAddChannel(false);
      setEditingDevice(null);
    }
    if (!useTagStore.getState().devices.some(d => d.id === dev.id)) {
      notify('通道已保存，设备列表正在刷新，请在左侧确认选中通道后再新增变量');
      return;
    }
    setExpandedDevices((prev) => ({ ...prev, [dev.id]: true }));
    setSelection({ kind: 'device', deviceId: dev.id });
    notify(isEdit ? `设备「${dev.name}」配置已更新` : `已新增外部设备通道「${dev.name}」`);
  };

  // 保存自定义数据类型 (UDT)
  const handleSaveUdt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUdt || !editingUdt.name.trim()) return;
    const next = [
      ...udts.filter((u) => u.id !== editingUdt.id),
      { ...editingUdt, name: editingUdt.name.trim() },
    ];
    try { await updateActiveProject({ settings: { ...project.settings, udts: next } }); }
    catch (e) { await dialogs.notice(String(e), '结构体保存失败'); return; }
    setEditingUdt(null);
    notify(`自定义数据类型「${editingUdt.name}」已保存`);
  };

  const handleDeleteUdt = async (udtId: string) => {
    const type = udts.find(t => t.id === udtId);
    if (!type) return;
    const used = rows.filter(t => t.udtName === type.name);
    if (used.length) { await dialogs.notice('请先解除引用，例如 ' + used[0].id, '仍有 ' + used.length + ' 个成员引用此类型'); return; }
    if (!await dialogs.remove('删除结构体类型「' + type.name + '」？')) return;
    const next = udts.filter((u) => u.id !== udtId);
    try { await updateActiveProject({ settings: { ...project.settings, udts: next } }); }
    catch (e) { await dialogs.notice(String(e), '删除失败'); }
  };

  const allChecked =
    visibleRows.length > 0 && visibleRows.every((r) => checkedIds.has(r.id));

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden bg-[#141417] text-[#e4e4e7]">
      {processTag && <ProcessingDialog tag={processTag} rows={rows} close={()=>setProcessTag(undefined)}
        apply={t=>{if(t.id===processTag.id){setRows(prev=>prev.map(r=>r.id===t.id?t:r));setDirtyIds(prev=>new Set(prev).add(t.id));}else stage([t]);setProcessTag(undefined);}}/>}
      {treeOpen&&<MemberTree rows={visibleRows} dirty={dirtyIds} close={()=>setTreeOpen(false)} Debug={LiveDebugCells}/>}
      {formatTag&&<FormatDialog tag={formatTag} driver={deviceMap.get(formatTag.deviceId)?.driverType} close={()=>setFormatTag(undefined)} apply={t=>{updateRowField(t.id,'format',t.format);setFormatTag(undefined);}}/>}
      {splitTag&&<BitDialog tag={splitTag} driver={deviceMap.get(splitTag.deviceId)?.driverType} close={()=>setSplitTag(undefined)} preview={items=>{setSplitTag(undefined);setPanel({kind:'bits',items});}}/>}
      {panel&&<PointTools panel={panel} rows={rows} devices={deviceMap} projectId={project.id} dirty={dirtyIds} deleted={deletedIds} close={()=>setPanel(undefined)} stage={stage} commit={commitImpact}
        show={ids=>{handleClearFilters();setOnly(new Set(ids));setSelection({kind:'all'});setPanel(undefined);}}/>}
      {showFilter&&<Advanced rows={rows} devices={deviceMap} value={advanced} apply={f=>{setAdvanced(f);setShowFilter(false);}} close={()=>setShowFilter(false)}/>}
      {instance && <StructureInstanceDialog type={instance.type} sync={instance.sync} tags={serverTags} links={project.settings.structureLinks} devices={devices} selected={selectedDevice}
        close={() => setInstance(null)} created={(spec, count) => {
          setInstance(null);
          setCheckedIds(new Set());
          handleClearFilters();
          setKeyword(spec.name + '.');
          if (spec.deviceId) {
            setExpandedDevices(prev => ({ ...prev, [spec.deviceId!]: true }));
            setSelection({ kind: 'device_group', deviceId: spec.deviceId, groupName: spec.name });
          } else setSelection({ kind: 'internal' });
          void Promise.all([loadMetadata(), useProjectStore.getState().loadProjects(), useAlarmStore.getState().loadAlarms()])
            .catch(() => dialogs.notice('实例已保存，请刷新工程以获取最新配置。'));
          notify(instance.sync ? '已同步 ' + count + ' 项差异' : '已生成 ' + count + ' 个成员变量');
        }} />}
      {acquiring && <AcquisitionDialog tag={acquiring} rows={rows} protocol={deviceMap.get(acquiring.deviceId)?.driverType} close={()=>setAcquiring(undefined)}
        apply={next=>{setRows(prev=>prev.map(t=>t.id===next.id?next:t));setDirtyIds(prev=>new Set(prev).add(next.id));setAcquiring(undefined);}}/>}
      {settings && <VariableSettings {...settings} deviceMap={deviceMap} close={()=>setSettings(undefined)} apply={items=>{
        const updated = new Map(items.map(t=>[t.id,t]));
        setRows(prev=>prev.map(t=>updated.get(t.id) ?? t));
        setDirtyIds(prev=>new Set([...prev,...updated.keys()]));
        setSettings(undefined);
        notify('已应用 ' + items.length + ' 项修改，请保存点表');
      }}/>}
      {dialog && <VariableDialog tag={dialog.tag} references={dialog.references} rows={rows} changed={dirtyIds}
        removed={deletedIds} close={() => setDialog(null)} apply={(tag) => {
          setRows((prev) => prev.map((r) => r.id === tag.id ? tag : r));
          setDirtyIds((prev) => new Set(prev).add(tag.id));
        }} />}
      {/* 左侧双区面板：变量管理（变量通道） + 自定义数据类型（UDT） */}
      {leftOpen ? (
        <aside className="flex w-[232px] shrink-0 flex-col border-r border-[#2a2a30] bg-[#1b1b1f] select-none">
          {/* 上半区：变量管理（通道树） */}
          <div className="flex min-h-0 flex-1 flex-col border-b border-[#2c2c33]">
            <div className="flex items-center justify-between bg-[#222227] px-2.5 py-2 text-xs font-medium text-zinc-200">
              <span className="flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-zinc-400" /> 变量管理
              </span>
              <button
                type="button"
                onClick={() => setLeftOpen(false)}
                title="收起面板"
                className="rounded p-0.5 text-zinc-500 hover:bg-[#313139] hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5 border-b border-[#27272d] px-2 py-1.5">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                <input
                  value={channelQuery}
                  onChange={(e) => setChannelQuery(e.target.value)}
                  placeholder="搜索"
                  className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => setShowAddChannel(true)}
                title="新建外部变量通道"
                className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:bg-[#303038] hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5 text-xs">
              {/* 全部变量入口 */}
              <div
                onClick={() => setSelection({ kind: 'all' })}
                className={`flex cursor-pointer items-center justify-between rounded px-2 py-1.5 ${
                  selection.kind === 'all'
                    ? 'bg-[#3b2f1e] text-amber-300'
                    : 'text-zinc-300 hover:bg-[#26262d]'
                }`}
              >
                <span>全部变量</span>
                <span className="font-mono text-[10px] opacity-60">{rows.length}</span>
              </div>

              {/* 外部变量节点 */}
              <div>
                <div
                  onClick={() => {
                    setExternalExpanded((v) => !v);
                    setSelection({ kind: 'external_all' });
                  }}
                  className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1.5 ${
                    selection.kind === 'external_all'
                      ? 'bg-[#3b2f1e] text-amber-300'
                      : 'text-zinc-300 hover:bg-[#26262d]'
                  }`}
                >
                  <span className="flex items-center gap-1">
                    {externalExpanded ? (
                      <ChevronDown className="h-3 w-3 text-zinc-500" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-zinc-500" />
                    )}
                    <Share2 className="h-3.5 w-3.5 text-zinc-400" />
                    <span>外部变量</span>
                  </span>
                  <span className="font-mono text-[10px] opacity-60">
                    {rows.filter((r) => r.scope === 'external').length}
                  </span>
                </div>

                {externalExpanded ? (
                  <div className="mt-0.5 space-y-0.5">
                    {filteredDevices.map((dev) => {
                      const isDevActive =
                        selection.kind === 'device' && selection.deviceId === dev.id;
                      const devExpanded = Boolean(expandedDevices[dev.id]);
                      const groups = deviceGroupsMap.get(dev.id) ?? [];
                      return (
                        <div key={dev.id}>
                          <div
                            onClick={() => setSelection({ kind: 'device', deviceId: dev.id })}
                            className={`group flex cursor-pointer items-center justify-between rounded py-1.5 pr-1.5 pl-4 text-[11px] ${
                              isDevActive
                                ? 'bg-[#3b2f1e] font-medium text-amber-300'
                                : 'text-zinc-300 hover:bg-[#26262d]'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1 truncate">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedDevices((prev) => ({
                                    ...prev,
                                    [dev.id]: !prev[dev.id],
                                  }));
                                }}
                                className="rounded p-0.5 text-zinc-500 hover:text-zinc-200"
                              >
                                {devExpanded ? (
                                  <ChevronDown className="h-3 w-3" />
                                ) : (
                                  <ChevronRight className="h-3 w-3" />
                                )}
                              </button>
                              <span
                                className={`rounded px-1 font-mono text-[9px] ${
                                  dev.enabled
                                    ? 'bg-[#2b2b33] text-amber-300/90'
                                    : 'bg-zinc-800 text-zinc-500'
                                }`}
                              >
                                {isModbus(dev?.driverType)
                                  ? 'MB'
                                  : dev.driverType === 'opc_ua' ? 'UA' : dev.driverType === 'omron_fins' ? 'FINS' : dev.driverType === 'mitsubishi_mc' ? 'MC' : dev.driverType === 'siemens_s7' ? 'S7' : dev.driverType === 'mqtt'
                                    ? 'MQ'
                                    : 'SIM'}
                              </span>
                              <span
                                className={`truncate ${
                                  dev.enabled ? '' : 'line-through opacity-55'
                                }`}
                              >
                                {dev.name}
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                setMenuDevice({
                                  dev,
                                  x: rect.right + 4,
                                  y: rect.bottom + 2,
                                });
                              }}
                              title="设备操作菜单"
                              className={`ml-1 rounded p-0.5 transition ${
                                isDevActive || menuDevice?.dev.id === dev.id
                                  ? 'text-amber-300 hover:bg-[#4e3d26]'
                                  : 'text-zinc-500 opacity-0 group-hover:opacity-100 hover:bg-[#32323a] hover:text-zinc-100'
                              }`}
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          </div>

                          {/* 设备下属变量组文件夹树（对照参考图：温度组 / 频率组） */}
                          {devExpanded && groups.length > 0 ? (
                            <div className="mt-0.5 space-y-0.5">
                              {groups.map((grp) => {
                                const isGrpActive =
                                  selection.kind === 'device_group' &&
                                  selection.deviceId === dev.id &&
                                  selection.groupName === grp;
                                const cnt = rows.filter(
                                  (r) => r.deviceId === dev.id && r.groupName === grp
                                ).length;
                                return (
                                  <div
                                    key={grp}
                                    onClick={() =>
                                      setSelection({
                                        kind: 'device_group',
                                        deviceId: dev.id,
                                        groupName: grp,
                                      })
                                    }
                                    className={`flex cursor-pointer items-center justify-between rounded py-1 pr-2 pl-10 text-[11px] ${
                                      isGrpActive
                                        ? 'bg-blue-600/25 font-medium text-blue-300'
                                        : 'text-zinc-400 hover:bg-[#26262d] hover:text-zinc-200'
                                    }`}
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                                      <Folder className="h-3 w-3 shrink-0 text-zinc-500" />
                                      <span className="truncate">{grp}</span>
                                    </span>
                                    <span className="font-mono text-[10px] opacity-60">
                                      {cnt}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              {/* 内部变量 + 系统变量 */}
              <div>
                <div
                  onClick={() => {
                    setInternalExpanded((v) => !v);
                    setSelection({ kind: 'internal' });
                  }}
                  className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1.5 ${
                    selection.kind === 'internal'
                      ? 'bg-[#3b2f1e] text-amber-300'
                      : 'text-zinc-300 hover:bg-[#26262d]'
                  }`}
                >
                  <span className="flex items-center gap-1">
                    {internalExpanded ? (
                      <ChevronDown className="h-3 w-3 text-zinc-500" />
                    ) : (
                      <ChevronRight className="h-3 w-3 text-zinc-500" />
                    )}
                    <HardDrive className="h-3.5 w-3.5 text-zinc-400" />
                    <span>内部变量</span>
                  </span>
                  <span className="font-mono text-[10px] opacity-60">
                    {rows.filter((r) => r.scope === 'internal' || r.scope === 'system').length}
                  </span>
                </div>
                {internalExpanded ? (
                  <div
                    onClick={() => setSelection({ kind: 'system' })}
                    className={`mt-0.5 flex cursor-pointer items-center justify-between rounded py-1.5 pr-2 pl-6 text-[11px] ${
                      selection.kind === 'system'
                        ? 'bg-[#3b2f1e] font-medium text-amber-300'
                        : 'text-zinc-400 hover:bg-[#26262d] hover:text-zinc-200'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Settings className="h-3 w-3" /> 系统变量
                    </span>
                    <span className="font-mono text-[10px] opacity-60">
                      {rows.filter((r) => r.scope === 'system').length}
                    </span>
                  </div>
                ) : null}
              </div>

              <button type="button" onClick={() => { setSelection({ kind: 'calculated' }); handleClearFilters(); }}
                className={'flex w-full items-center justify-between rounded py-1.5 pr-1.5 pl-5 ' +
                  (selection.kind === 'calculated' ? 'bg-[#3b2f1e] text-amber-300' : 'text-zinc-300 hover:bg-[#26262d]')}>
                <span className="flex items-center gap-1.5"><Calculator size={14} />计算变量</span>
                <span className="font-mono text-[10px] opacity-60">{rows.filter((r) => r.scope === 'calculated').length}</span>
              </button>
              {/* 共享变量 */}
              <div
                onClick={() => setSelection({ kind: 'shared' })}
                className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1.5 pl-5 ${
                  selection.kind === 'shared'
                    ? 'bg-[#3b2f1e] text-amber-300'
                    : 'text-zinc-300 hover:bg-[#26262d]'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Globe className="h-3.5 w-3.5 text-zinc-400" /> 共享变量
                </span>
                <span className="font-mono text-[10px] opacity-60">
                  {rows.filter((r) => r.scope === 'shared').length}
                </span>
              </div>
            </div>
          </div>

          {/* 下半区：自定义数据类型 (UDT) */}
          <div className="flex h-[40%] shrink-0 flex-col">
            <div className="flex items-center justify-between bg-[#222227] px-2.5 py-2 text-xs font-medium text-zinc-200">
              <span className="flex items-center gap-1.5">
                <Box className="h-3.5 w-3.5 text-zinc-400" /> 自定义数据类型
              </span>
            </div>
            <div className="flex items-center gap-1.5 border-b border-[#27272d] px-2 py-1.5">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                <input
                  value={udtQuery}
                  onChange={(e) => setUdtQuery(e.target.value)}
                  placeholder="搜索"
                  className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() =>
                  setEditingUdt({
                    id: `udt-${Date.now().toString(36)}`,
                    name: 'PumpStruct',
                    description: '标准水泵结构体类型',
                    fields: [
                      { name: 'Run', dataType: 'bool', offset: '.0', description: '运行状态' },
                      { name: 'Freq', dataType: 'float', offset: '+2', description: '频率 Hz' },
                    ],
                  })
                }
                title="新建自定义数据类型 (UDT)"
                className="flex h-6 w-6 items-center justify-center rounded border border-[#323239] bg-[#24242a] text-zinc-300 hover:bg-[#303038] hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-1.5 text-[11px]">
              {filteredUdts.length === 0 ? (
                <div className="py-10 text-center text-zinc-500">暂无数据</div>
              ) : (
                filteredUdts.map((u) => (
                  <div
                    key={u.id}
                    onClick={() => setEditingUdt(u)}
                    className="group mb-0.5 flex cursor-pointer items-center justify-between rounded px-2 py-1.5 text-zinc-300 hover:bg-[#26262d]"
                  >
                    <span className="truncate font-mono">
                      {u.name}{' '}
                      <span className="text-[10px] text-zinc-500">
                        ({u.fields.length})
                      </span>
                    </span>
                    <button type="button" className="ml-auto shrink-0 rounded border border-blue-900 bg-blue-950/40 px-1.5 py-0.5 text-blue-300 hover:bg-blue-900" onClick={e => {
                      e.stopPropagation();
                      if (hasUnsaved) { notify('请先保存或重置点表修改'); return; }
                      setInstance({ type: u, sync: false });
                    }}>实例化</button>
                    <button type="button" title="同步已有实例" className="ml-1 shrink-0 rounded border border-zinc-700 px-1.5 py-0.5 text-zinc-300 hover:border-blue-500" onClick={e => {
                      e.stopPropagation();
                      if (hasUnsaved) { notify('请先保存或重置点表修改'); return; }
                      if (!serverTags.some(t => t.udtName === u.name && t.id.indexOf('.') > 0)) {
                        void dialogs.notice('此类型还没有可同步的实例。请先点击「实例化」。'); return;
                      }
                      setInstance({ type: u, sync: true });
                    }}>同步</button>
                    <button
                      type="button" title="删除结构体"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteUdt(u.id);
                      }}
                      className="hidden rounded p-0.5 text-zinc-500 group-hover:block hover:text-red-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      ) : (
        <div className="flex w-7 shrink-0 flex-col items-center border-r border-[#2a2a30] bg-[#1b1b1f] pt-2">
          <button
            type="button"
            onClick={() => setLeftOpen(true)}
            title="展开变量管理面板"
            className="rounded p-1 text-zinc-400 hover:bg-[#2c2c34] hover:text-white"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 右侧主区：顶部操作栏 + 变量列表 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 操作栏（严格对照参考图：左侧筛选 chips + 下拉 + 搜索 + 清除；右侧增删改导 + 保存/重置/启动调试） */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2b2b31] bg-[#1d1d22] px-3 py-2 text-xs">
          {/* 左侧筛选区 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">筛选:</span>
            <div className="flex overflow-hidden rounded border border-[#33333b] bg-[#151518]">
              {DATA_TYPE_CHIPS.map((c) => {
                const active = typeFilter === c.type;
                return (
                  <button
                    key={c.type}
                    type="button"
                    onClick={() => setTypeFilter(active ? null : c.type)}
                    className={`border-r border-[#2c2c33] px-2 py-1 text-[11px] transition last:border-r-0 ${
                      active
                        ? 'bg-blue-600 font-medium text-white'
                        : 'text-zinc-300 hover:bg-[#25252c]'
                    }`}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>

            <select
              value={accessFilter}
              onChange={(e) =>
                setAccessFilter(e.target.value as 'all' | 'rw' | 'ro' | 'archive')
              }
              className="h-7 rounded border border-[#33333b] bg-[#151518] px-2 text-[11px] text-zinc-200 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">所有变量</option>
              <option value="rw">读写变量</option>
              <option value="ro">只读变量</option>
              <option value="archive">历史归档</option>
            </select>

            <select
              value={periodFilter}
              onChange={(e) => setPeriodFilter(e.target.value)}
              className="h-7 rounded border border-[#33333b] bg-[#151518] px-2 text-[11px] text-zinc-200 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">所有采集周期</option>
              {Array.from(new Set([100, 500, 1000, 5000, ...rows.map(r => r.pollIntervalMs)])).sort((a, b) => a - b).map(ms =>
                <option key={ms} value={ms}>{ms === 0 ? '随通道' : ms + ' ms'}</option>
              )}
            </select>

            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="请输入关键词"
              className="h-7 w-36 rounded border border-[#33333b] bg-[#151518] px-2 text-[11px] text-zinc-200 placeholder-zinc-500 focus:border-blue-500 focus:outline-none"
            />

            <button
              type="button"
              onClick={handleClearFilters}
              className="h-7 rounded bg-blue-600 px-2.5 text-[11px] font-medium text-white hover:bg-blue-500"
            >
              清除
            </button>
          </div>

          {/* 右侧工具与调试操作区 */}
          <div className="flex items-center gap-1">
            {selectedDevice?.driverType==='opc_ua' && <button type="button" className="whitespace-nowrap rounded bg-blue-500/15 px-2 py-1 text-xs text-blue-200 hover:bg-blue-500/25" onClick={()=>setBrowsing(true)}>浏览节点</button>}
            <button
              type="button"
              onClick={handleAddRow}
              title="新增变量"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <Plus className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleDuplicateSelected}
              title="批量复制选中变量（自动递增编号与地址）"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <CopyPlus className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={handleDeleteSelected}
              title="删除勾选变量"
              className="rounded p-1.5 text-zinc-300 hover:bg-red-950/60 hover:text-red-400"
            >
              <Trash2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => openBatch()}
              title="批量编辑变量"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <span className="flex items-center gap-1 whitespace-nowrap text-xs"><LayoutGrid className="h-4 w-4" />批量编辑</span>
            </button>
            <button
              type="button"
              onClick={() => csvInputRef.current?.click()}
              title="导入 CSV 点表"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <Upload className="h-4 w-4" />
            </button>
            <input
              ref={csvInputRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => void handleImportCsvFile(e)}
            />
            <button
              type="button"
              onClick={handleExportCsv}
              title="导出当前变量表为 CSV"
              className="rounded p-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white"
            >
              <Download className="h-4 w-4" />
            </button>

            <span className="mx-1 h-4 w-px bg-[#303038]" />

            <button
              type="button"
              disabled={!hasUnsaved || saving}
              onClick={() => void handleSaveAll()}
              className="flex h-7 items-center gap-1 rounded bg-blue-600 px-3 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-45"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? '保存中' : hasUnsaved ? `保存(${dirtyIds.size + deletedIds.size})` : '保存'}
            </button>
            <button
              type="button"
              disabled={!hasUnsaved}
              onClick={handleReset}
              className="flex h-7 items-center gap-1 rounded bg-[#2c5282] px-2.5 text-[11px] font-medium text-blue-100 hover:bg-blue-600 disabled:opacity-40"
            >
              <RotateCcw className="h-3 w-3" /> 重置
            </button>
            <button
              type="button"
              onClick={() => setDebugMode((v) => !v)}
              className={`flex h-7 items-center gap-1 rounded px-3 text-[11px] font-medium text-white transition ${
                debugMode
                  ? 'bg-emerald-600 hover:bg-emerald-500'
                  : 'bg-blue-600 hover:bg-blue-500'
              }`}
            >
              {debugMode ? (
                <>
                  <Square className="h-3 w-3 fill-current" /> 停止调试
                </>
              ) : (
                <>
                  <Play className="h-3 w-3 fill-current" /> 启动调试
                </>
              )}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-1 gap-y-1 border-b border-[#303038] bg-[#191b21] px-3 py-1.5 text-xs text-zinc-300 [&>button]:rounded [&>button]:px-2.5 [&>button]:py-1.5 [&>button:hover]:bg-zinc-700">
          <button className="bg-blue-500/10 text-blue-300" onClick={()=>beginBuild(false)}>批量创建</button>
          <button className="text-sky-300" onClick={()=>setTreeOpen(true)}>变量树</button>
          <button onClick={()=>{const t=selected[0];if(selected.length!==1||!wordWidth(t,deviceMap.get(t.deviceId)?.driverType)){notify('请勾选一个未换算的整数变量');return;}setSplitTag(t);}}>位域拆分</button>
          <button onClick={()=>beginBuild(true)}>跨设备复制</button>
          <button title="修改变量 ID 并更新引用" onClick={async()=>{
            if(selected.length!==1){notify('请在当前列表勾选一个可编辑变量');return;}
            const id=selected[0].id;
            const next=await dialogs.input('重命名变量 ID',id);
            if(next)renameRowId(id,next);
          }}>重命名</button>
          <button onClick={()=>setPanel({kind:'scan',ids:[]})}>地址检测</button>
          <span className="mx-1 h-4 w-px bg-zinc-700"/>
          <button onClick={()=>excelInput.current?.click()}>导入 Excel</button>
          <button onClick={()=>void exportExcel(visibleRows,project.name).catch(e=>dialogs.notice(String(e),'导出失败'))}>导出 Excel</button>
          <input type="file" ref={excelInput} className="hidden" accept=".xlsx" onChange={async e=>{
            const file=e.target.files?.[0];e.target.value='';if(!file)return;
            try{setPanel({kind:'excel',items:await importExcel(file,rows,project.id)});}
            catch(err){await dialogs.notice(String(err),'读取 Excel 失败');}
          }}/>
          <button className={Object.values(advanced).some(Boolean)?'bg-sky-900/60 text-sky-200':''} onClick={()=>setShowFilter(true)}>高级筛选{Object.values(advanced).filter(Boolean).length||''}</button>
          {only&&<button className="text-amber-300" onClick={()=>setOnly(undefined)}>仅冲突点 ×</button>}
          {selection.kind==='device_group'&&<><button onClick={()=>groupAction(false)}>组改名</button><button onClick={()=>groupAction(true)}>解散组</button></>}
          <span className="ml-auto pr-1 text-[11px] text-zinc-400">显示 {visibleRows.length} / {rows.length} · 当前已选 {selected.length}</span>
        </div>
        {selectedDevice && <DeviceSummary device={selectedDevice} tags={serverTags} running={project.status === 'running'} />}
        {selectedDevice && (
          <DeviceDiagnostics key={project.id + selectedDevice.id} id={selectedDevice.id} projectId={project.id} editable />
        )}

        {/* 状态反馈条 */}
        {toast ? (
          <div className="border-b border-blue-500/30 bg-blue-950/40 px-4 py-1 text-[11px] text-blue-300">
            {toast}
          </div>
        ) : null}

        {selection.kind === 'calculated' && (
          <div className="border-b border-zinc-800 bg-blue-950/20 px-4 py-2 text-[11px] text-blue-200">
            点击「+」新增计算变量，在公式列选择输入、设置量程并试算依赖关系。保存后按依赖顺序自动更新，可在「启动调试」中查看结果。
          </div>
        )}
        {/* 变量列表主表格（支持行内直接编辑与在线实时调试列） */}
        <div className="flex-1 overflow-auto bg-[#141417]">
          <table className="w-full min-w-[1160px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-[#232328] text-[11px] font-medium text-zinc-400">
              <tr className="border-b border-[#303038]">
                <th className="w-9 px-2.5 py-2.5 text-center">
                  <input
                    type="checkbox"
                    checked={allChecked}
                    onChange={(e) =>
                      setCheckedIds(
                        e.target.checked
                          ? new Set(visibleRows.map((r) => r.id))
                          : new Set()
                      )
                    }
                    className="accent-blue-600"
                  />
                </th>
                <th className="w-12 px-2 py-2.5">序号</th>
                <th className="min-w-44 px-2 py-2.5">变量 ID</th>
                <th className="min-w-24 px-2">设置 / 引用</th>
                <th className="min-w-32 px-2 py-2.5">变量名称</th>
                <th className="min-w-40 px-2 py-2.5">变量描述</th>
                <th className="w-28 px-2 py-2.5">变量组</th>
                <th className="w-36 px-2 py-2.5">数据类型</th>
                <th className="min-w-40 px-2 py-2.5">地址 / 初值 / 公式</th>
                <th className="w-24 px-2 py-2.5">读写访问</th>
                <th className="w-28 px-2 py-2.5">
                  <div className="flex items-center gap-1">
                    <span>采集间隔(ms)</span>
                    <button
                      type="button"
                      onClick={() => openBatch('period')}
                      title="批量设置采集间隔"
                      className="rounded p-0.5 text-zinc-500 hover:bg-[#32323a] hover:text-zinc-200"
                    >
                      <Settings className="h-3 w-3" />
                    </button>
                  </div>
                </th>
                <th className="w-28 px-2 py-2.5">
                  <span className="inline-flex items-center gap-1" title="点击采集按钮配置有效期、条件与反馈">
                    采集模式 <Info className="h-3 w-3 text-zinc-500" />
                  </span>
                </th>
                <th className="w-24 px-2 py-2.5">字节序</th>
                <th className="w-20 px-2 py-2.5">单位</th>
                <th className="w-14 px-2 py-2.5 text-center">归档</th>
                {debugMode ? (
                  <>
                    <th className="w-32 border-l border-[#303038] bg-[#1a222d] px-2.5 py-2.5 text-sky-300">
                      实时值
                    </th>
                    <th className="w-20 bg-[#1a222d] px-2 py-2.5 text-sky-300">
                      质量位
                    </th>
                    <th className="w-32 bg-[#1a222d] px-2 py-2.5 text-sky-300">
                      调试写入
                    </th>
                  </>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={debugMode ? 18 : 15}
                    className="py-20 text-center text-xs text-zinc-500"
                  >
                    当前通道或筛选条件下暂无变量，点击上方「+」新建变量
                  </td>
                </tr>
              ) : (
                visibleRows.map((row, idx) => {
                  const isDirty = dirtyIds.has(row.id);
                  const isSystem = row.scope === 'system';
                  const calc = row.scope === 'calculated';
                  const local = row.scope === 'internal' || row.scope === 'shared';
                  const protocol = row.scope==='external' ? deviceMap.get(row.deviceId)?.driverType : undefined;
                  const mc = protocol==='mitsubishi_mc';
                  const ua = protocol==='opc_ua';
                  const fins = protocol==='omron_fins';
                  const s7 = protocol==='siemens_s7';
                  const modbus = isModbus(protocol);
                  const plc = isPlc(protocol);
                  return (
                    <tr
                      key={row.id}
                      className={`border-b border-[#25252b] transition hover:bg-[#1e1e24] ${
                        isDirty ? 'border-l-2 border-l-amber-400 bg-[#221f19]/40' : ''
                      }`}
                    >
                      <td className="px-2.5 py-1.5 text-center">
                        <input
                          type="checkbox"
                          checked={checkedIds.has(row.id)}
                          onChange={(e) => {
                            const next = new Set(checkedIds);
                            if (e.target.checked) next.add(row.id);
                            else next.delete(row.id);
                            setCheckedIds(next);
                          }}
                          className="accent-blue-600"
                        />
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px] text-zinc-500">
                        {idx + 1}
                      </td>
                      <td className="px-2 py-1">
                        <input
                          disabled={isSystem}
                          title={row.udtName?'结构体成员由模板管理':'修改 ID 并检查全工程引用'}
                          readOnly={!!row.udtName}
                          defaultValue={row.id}
                          onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();if(e.key==='Escape'){e.currentTarget.value=row.id;e.currentTarget.blur();}}}
                          onBlur={(e) => {
                            const value = e.target.value.trim();
                            e.target.value = row.id;
                            renameRowId(row.id, value);
                          }}
                          className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs text-zinc-100 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#121215] focus:outline-none disabled:opacity-70"
                        />
                      </td>
                      <td className="whitespace-nowrap px-2">
                        {!isSystem && (isNumeric(row) || row.numeric) && <button type="button" title={'量程与精度 · ' + row.id}
                          className={'mr-2 rounded border px-1.5 py-0.5 text-[11px] hover:border-sky-500 ' + (row.numeric?.scale ? 'border-sky-900 bg-sky-950/50 text-sky-300' : 'border-zinc-700 text-zinc-300')}
                          onClick={()=>setSettings({tags:[row],batch:false})}>{row.numeric?.scale ? '换算' : '量程'}</button>}
                        {row.scope==='external'&&<button type="button" title={'采集与写入反馈 · '+row.id} className="mr-2 rounded border border-sky-900/70 px-1.5 py-0.5 text-[11px] text-sky-300 hover:bg-sky-500/10"
                          onClick={()=>setAcquiring(row)}>{row.acquisition?.feedback?'反馈':'采集'}</button>}
                        {!isSystem && (row.dataType==='bool'||isNumeric(row)) && <button title={'数据处理链 · '+row.id} className={'mr-2 rounded border px-1.5 py-0.5 text-[11px] hover:border-sky-500 '+(row.processing?.length?'border-teal-700 bg-teal-950 text-teal-300':'border-zinc-700 text-zinc-300')} onClick={()=>setProcessTag(row)}>处理{row.processing?.length?' · '+row.processing.length:''}</button>}
                        {canFormat(row)&&<button type="button" title={'枚举、编码与时间格式 · '+row.id} className="mr-2 rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] hover:border-sky-500" onClick={()=>setFormatTag(row)}>{row.format?.timeUnit?'时间':Object.keys(row.format?.labels??{}).length?'枚举':row.format?.encoding?.toUpperCase()??'格式'}</button>}
                        <button type="button" title={'查看交叉引用 · ' + row.id} className="whitespace-nowrap text-sky-400 hover:underline"
                          onClick={() => setDialog({ tag: row, references: true })}>引用</button>
                      </td>
                      <td className="px-2 py-1">
                        <input
                          disabled={isSystem}
                          value={row.name}
                          onChange={(e) => updateRowField(row.id, 'name', e.target.value)}
                          placeholder="变量名称"
                          className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-xs hover:border-zinc-700 focus:border-blue-500"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input disabled={isSystem} value={row.description??''} onChange={e=>updateRowField(row.id,'description',e.target.value)}
                          placeholder="变量描述"
                          className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-xs text-zinc-300 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#121215] focus:outline-none disabled:opacity-70"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <input
                          disabled={isSystem}
                          value={row.groupName}
                          onChange={(e) =>
                            updateRowField(row.id, 'groupName', e.target.value)
                          }
                          className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-xs text-zinc-400 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#121215] focus:outline-none"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <div className="flex items-center gap-1">
                          <select
                            disabled={isSystem}
                            value={row.dataType}
                            onChange={(e) =>
                              updateRowField(
                                row.id,
                                'dataType',
                                e.target.value as TagDataType
                              )
                            }
                            className="w-full rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-zinc-200 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#18181d] focus:outline-none"
                          >
                            {Object.entries(DATA_TYPE_LABELS).filter(([k]) =>
                              k === row.dataType || (calc ? !['string', 'datetime', 'struct'].includes(k) :
                                local ? k !== 'struct' : ua ? !['int','float','datetime','struct'].includes(k) : plc ? !['datetime', 'struct'].includes(k) : !/\d/.test(k))
                            ).map(([k, lbl]) => (
                              <option key={k} value={k} className="bg-[#1b1b20]">
                                {modbus && k === 'int' ? '整型 (Uint16)' : (mc || fins) && k === 'int' ? '整型 (Int32)' : s7 && k === 'int' ? '整型 (B/W/D)' : plc && k === 'float' ? '浮点 (Float32)' : lbl}
                              </option>
                            ))}
                          </select>
                          {row.dataType === 'struct' && udts.length > 0 ? (
                            <select
                              value={row.udtName ?? ''}
                              onChange={(e) =>
                                updateRowField(row.id, 'udtName', e.target.value || null)
                              }
                              className="w-24 rounded border border-blue-500/40 bg-[#18181d] px-1 py-0.5 font-mono text-[10px] text-blue-300"
                            >
                              <option value="">选择UDT</option>
                              {udts.map((u) => (
                                <option key={u.id} value={u.name}>
                                  {u.name}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-2 py-1">
                        {calc || local ? (
                          <button type="button" onClick={() => setDialog({tag: row, references:false})}
                            title={calc ? row.expression || '编辑计算公式' : '设置启动初值与断电保持'}
                            className="flex w-full max-w-52 items-center gap-1.5 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-left text-[11px] hover:border-blue-500">
                            <span className="truncate text-blue-300">{calc ? row.expression || '编辑公式' : '初值 · ' + (row.initialValue == null ? '未设置' : JSON.stringify(row.initialValue))}</span>
                            {local && row.retain && <span className="shrink-0 text-emerald-300">保持</span>}
                          </button>
                        ) : <input
                          disabled={isSystem}
                          title={ua ? 'NodeId · ns=2;s=Temperature 或 ns=1;i=1001' : fins ? 'CIO100.03 / DM100 / WR0.0 / HR10 / AR20 (只读) / EM0:100 / DM120/8，位号 0–15' : mc ? '位 M0 / X10 (只读) / Y10，字 D100 / W1A，字内位 D100.3 (只读)，文本 D120/8，小端' : s7 ? 'DB1.DBX0.0 / DB1.DBW2 / DB1.DBD4 / DB1.DBS8/20 / M0.0 / I0.0 (只读) / Q0.0，SMART 支持 V 区' : modbus ? '默认站 hr:10，指定站 2@hr:10 · coil:0 / di:0 / ir:20 / hr:10.3 / hr:30/8' : undefined}
                          value={row.address}
                          onChange={(e) =>
                            updateRowField(row.id, 'address', e.target.value)
                          }
                          className="w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs text-zinc-300 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#121215] focus:outline-none"
                        />}
                      </td>
                      <td className="px-2 py-1">
                        <select
                          disabled={isSystem || calc || (isReadOnlyAddress(protocol,row.address) && !row.writable)}
                          value={row.writable ? 'rw' : 'ro'}
                          onChange={(e) =>
                            updateRowField(row.id, 'writable', e.target.value === 'rw')
                          }
                          className="rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-zinc-300 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#18181d]"
                        >
                          <option value="rw" className="bg-[#1b1b20]">
                            读写
                          </option>
                          <option value="ro" className="bg-[#1b1b20]">
                            只读
                          </option>
                        </select>
                      </td>
                      {calc || local ? <td colSpan={3} className="px-3 text-xs text-zinc-500">
                        {calc ? '输入变化时自动计算 · 只读' : <label className="flex items-center gap-2">
                          {row.scope === 'shared' ? '共享变量' : '内部变量'}
                          <input aria-label="变量地址" className="w-32 rounded border border-zinc-700 bg-transparent px-2 py-1 text-zinc-300"
                            value={row.address} onChange={(e) => updateRowField(row.id, 'address', e.target.value)} />
                        </label>}
                      </td> : <>
                      <td className="px-2 py-1">
                        <input
                          type="number"
                          min={plc ? 0 : 50}
                          step={1}
                          title={plc ? '10–86400000 毫秒，0 表示使用设备默认周期' : undefined}
                          disabled={isSystem}
                          value={row.pollIntervalMs}
                          onChange={(e) =>
                            updateRowField(
                              row.id,
                              'pollIntervalMs',
                              plc ? Number(e.target.value) : Math.max(50, Number(e.target.value) || 500)
                            )
                          }
                          className="w-20 rounded border border-transparent bg-transparent px-1.5 py-0.5 font-mono text-xs text-zinc-300 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#121215] focus:outline-none"
                        />
                      </td>
                      <td className="px-2 py-1">
                        <select
                          disabled={isSystem}
                          value={row.acquisitionMode}
                          onChange={(e) =>
                            e.target.value==='conditional'?setAcquiring({...row,acquisitionMode:'conditional'}):updateRowField(row.id,'acquisitionMode',e.target.value)
                          }
                          className="rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-zinc-300 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#18181d]"
                        >
                          <ModeOptions protocol={protocol} mode={row.acquisitionMode}/>
                        </select>
                      </td>
                      <td className="px-2 py-1">
                        <select
                          disabled={isSystem || ua || mc || s7 || (fins && ['bool','string','int16','uint16'].includes(row.dataType)) || (modbus && row.dataType === 'bool')}
                          value={row.byteOrder}
                          onChange={(e) =>
                            updateRowField(row.id, 'byteOrder', e.target.value)
                          }
                          className="rounded border border-transparent bg-transparent px-1 py-0.5 font-mono text-xs text-zinc-400 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#18181d]"
                        >
                          {Array.from(new Set([...(plc ? ['device'] : []), 'ABCD', 'CDAB', ...(fins ? [] : ['BADC','DCBA']), row.byteOrder])).map((bo) => (
                            <option key={bo} value={bo} className="bg-[#1b1b20]">
                              {ua?'自动':mc ? '小端' : bo === 'device' ? '随通道' : fins && bo==='ABCD' ? '高字在前' : fins && bo==='CDAB' ? '低字在前' : bo}
                            </option>
                          ))}
                        </select>
                      </td>
                      </>}
                      <td className="px-2 py-1">
                        <input
                          disabled={isSystem}
                          value={row.unit}
                          onChange={(e) => updateRowField(row.id, 'unit', e.target.value)}
                          className="w-16 rounded border border-transparent bg-transparent px-1 py-0.5 text-xs text-zinc-400 hover:border-[#34343d] focus:border-blue-500 focus:bg-[#121215] focus:outline-none"
                        />
                      </td>
                      <td className="px-2 py-1 text-center">
                        <input
                          type="checkbox"
                          disabled={isSystem}
                          checked={row.archive}
                          onChange={(e) =>
                            updateRowField(row.id, 'archive', e.target.checked)
                          }
                          className="accent-blue-600"
                        />
                      </td>
                      {debugMode ? (
                        <LiveDebugCells tag={row} isUnsaved={isDirty} />
                      ) : null}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 设备「...」8 项上下文悬浮菜单（严格对照参考图） */}
      {menuDevice ? (
        <div
          style={{
            left: Math.min(menuDevice.x, window.innerWidth - 160),
            top: Math.min(menuDevice.y, window.innerHeight - 300),
          }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-36 rounded-md border border-[#3a3a42] bg-[#26262c] py-1.5 text-xs text-zinc-200 shadow-2xl"
        >
          <button
            type="button"
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              handleDeviceAddGroup(d);
            }}
            className="block w-full px-3.5 py-1.5 text-left hover:bg-[#35353f]"
          >
            添加变量组
          </button>
          <button
            type="button"
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              void handleDeviceDuplicate(d);
            }}
            className="block w-full px-3.5 py-1.5 text-left hover:bg-[#35353f]"
          >
            创建副本
          </button>
          <button
            type="button"
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              setEditingDevice({ ...d, config: { ...d.config } });
            }}
            className="block w-full px-3.5 py-1.5 text-left hover:bg-[#35353f]"
          >
            编辑
          </button>
          <button
            type="button"
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              void handleDeviceDelete(d);
            }}
            className="block w-full px-3.5 py-1.5 text-left text-red-400 hover:bg-red-950/50"
          >
            删除
          </button>
          <div className="my-1 h-px bg-[#34343d]" />
          <button
            type="button"
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              setImportTargetDeviceId(d.id);
              csvInputRef.current?.click();
            }}
            className="block w-full px-3.5 py-1.5 text-left hover:bg-[#35353f]"
          >
            导入
          </button>
          <button
            type="button"
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              handleDeviceExport(d);
            }}
            className="block w-full px-3.5 py-1.5 text-left hover:bg-[#35353f]"
          >
            导出
          </button>
          <div className="my-1 h-px bg-[#34343d]" />
          <button
            type="button"
            disabled={menuDevice.dev.enabled}
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              void handleDeviceToggleEnabled(d, true);
            }}
            className="block w-full px-3.5 py-1.5 text-left text-emerald-400 hover:bg-[#35353f] disabled:opacity-40"
          >
            启用
          </button>
          <button
            type="button"
            disabled={!menuDevice.dev.enabled}
            onClick={() => {
              const d = menuDevice.dev;
              setMenuDevice(null);
              void handleDeviceToggleEnabled(d, false);
            }}
            className="block w-full px-3.5 py-1.5 text-left text-zinc-400 hover:bg-[#35353f] disabled:opacity-40"
          >
            禁用
          </button>
        </div>
      ) : null}

      {/* 专业「新增 / 编辑外部设备通道」弹窗（对照参考图 1 & 2） */}
      {browsing && selectedDevice?.driverType==='opc_ua' && <UaBrowser device={selectedDevice} projectId={project.id} rows={rows}
        group={selection.kind==='device_group'?selection.groupName:''} close={()=>setBrowsing(false)}
        add={items=>{
          setRows(prev=>[...prev,...items]);
          const ids=items.map(t=>t.id);
          setDirtyIds(prev=>new Set([...prev,...ids]));
          setCheckedIds(new Set(ids));handleClearFilters();
          setSelection({kind:'device',deviceId:selectedDevice.id});setBrowsing(false);
        }}/>}
      {showAddChannel || editingDevice ? (
        <ChannelConfigModal
          projectId={project.id}
          initialDevice={editingDevice}
          onClose={() => {
            setShowAddChannel(false);
            setEditingDevice(null);
          }}
          onSubmit={handleSubmitChannelModal}
        />
      ) : null}

      {/* 弹窗 2：自定义数据类型 (UDT) 编辑器 */}
      {editingUdt && member !== null && <MemberTemplates field={editingUdt.fields[member]} close={() => setMember(null)}
        save={field => {
          setEditingUdt({ ...editingUdt, fields: editingUdt.fields.map((item,i) => i === member ? field : item) });
          setMember(null);
        }} />}
      {editingUdt ? (
        <DialogSurface title="自定义数据类型 (UDT 结构体)" wide="full" cancel={() => setEditingUdt(null)}>
          <form onSubmit={handleSaveUdt} className="p-5 text-xs">
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-zinc-400">类型名称 *</span>
                <input required
                  value={editingUdt.name}
                  onChange={(e) =>
                    setEditingUdt({ ...editingUdt, name: e.target.value })
                  }
                  className="mt-1 w-full rounded border border-[#36363f] bg-[#141417] px-2.5 py-1.5 font-mono text-zinc-100"
                />
              </label>
              <label className="block">
                <span className="text-zinc-400">描述</span>
                <input
                  value={editingUdt.description}
                  onChange={(e) =>
                    setEditingUdt({ ...editingUdt, description: e.target.value })
                  }
                  className="mt-1 w-full rounded border border-[#36363f] bg-[#141417] px-2.5 py-1.5 text-zinc-100"
                />
              </label>
            </div>

            <div className="mt-4">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-medium text-zinc-300">
                  成员字段 ({editingUdt.fields.length})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setEditingUdt({
                      ...editingUdt,
                      fields: [
                        ...editingUdt.fields,
                        {
                          name: `Field${editingUdt.fields.length + 1}`,
                          dataType: 'float',
                          offset: `+${editingUdt.fields.length * 2}`,
                          description: '',
                        },
                      ],
                    })
                  }
                  className="flex items-center gap-1 rounded bg-[#2a2a32] px-2 py-1 text-[11px] text-blue-300 hover:bg-[#33333d]"
                >
                  <Plus className="h-3 w-3" /> 添加字段
                </button>
              </div>
              <p className="mb-2 text-zinc-400">S7 偏移以字节计，MC 和 FINS 以字计，Modbus 以寄存器计。布尔量如 +0.1，数值如 +2，文本如 +4/8。数组长度留空为单点，步长按上述单位计。子类型偏移从父成员起点累加。</p>
              <div className="grid min-w-[940px] grid-cols-[1fr_130px_80px_64px_64px_60px_55px_1fr_120px_28px] gap-2 px-2 py-2 text-zinc-400">
                <span>字段名</span><span>数据类型</span><span>偏移</span><span>数组长度</span><span>步长</span><span>单位</span><span>归档</span><span>说明</span><span>成员模板</span>
              </div>
              <div className="max-h-72 space-y-1.5 overflow-y-auto rounded border border-[#2c2c34] bg-[#141417] p-2">
                {editingUdt.fields.map((f, idx) => (
                  <div key={idx} className="grid min-w-[940px] grid-cols-[1fr_130px_80px_64px_64px_60px_55px_1fr_120px_28px] items-center gap-2 [&_input]:min-w-0">
                    <input
                      value={f.name}
                      onChange={(e) => {
                        const fields = [...editingUdt.fields];
                        fields[idx] = { ...f, name: e.target.value };
                        setEditingUdt({ ...editingUdt, fields });
                      }}
                      placeholder="字段名"
                      className="rounded border border-[#32323a] bg-[#1c1c21] px-2 py-1 font-mono text-zinc-100"
                    />
                    <select
                      aria-label={'成员类型 '+(idx+1)}
                      value={f.dataType==='struct'?'type:'+f.typeId:f.dataType}
                      onChange={(e) => {
                        const fields = [...editingUdt.fields];
                        const nested=e.target.value.startsWith('type:');
                        fields[idx]={...f,dataType:nested?'struct':e.target.value as UdtField['dataType'],typeId:nested?e.target.value.slice(5):undefined,
                          ...(nested?{unit:'',archive:false,alarmTemplates:[],archiveTemplate:undefined}:{})};
                        setEditingUdt({ ...editingUdt, fields });
                      }}
                      className="rounded border border-[#32323a] bg-[#1c1c21] px-1.5 py-1 text-zinc-200"
                    >
                      {Object.entries(DATA_TYPE_LABELS).filter(([k]) => k !== 'struct').map(([k,v]) => <option key={k} value={k}>{v}</option>)}
                      {udts.filter(t=>t.id!==editingUdt.id).map(t=><option key={t.id} value={'type:'+t.id}>结构体 · {t.name}</option>)}
                    </select>
                    <input
                      value={f.offset}
                      onChange={(e) => {
                        const fields = [...editingUdt.fields];
                        fields[idx] = { ...f, offset: e.target.value };
                        setEditingUdt({ ...editingUdt, fields });
                      }}
                      placeholder="偏移"
                      className="rounded border border-[#32323a] bg-[#1c1c21] px-2 py-1 font-mono text-zinc-300"
                    />
                    {(['arrayLen','stride'] as const).map(key=><input key={key} aria-label={(key==='arrayLen'?'数组长度 ':'元素步长 ')+(idx+1)} type="number" min={1} max={key==='arrayLen'?2048:4294967295}
                      className="rounded border border-zinc-700 bg-zinc-900 px-1 py-1 disabled:opacity-40" value={f[key]??''} disabled={key==='stride'&&!f.arrayLen} placeholder={key==='arrayLen'?'单点':'—'}
                      onChange={e=>{const val=e.target.value===''?undefined:Number(e.target.value);
                      const patch=key==='arrayLen'?{arrayLen:val,stride:val?f.stride??4:undefined}:{stride:val};
                      setEditingUdt({...editingUdt,fields:editingUdt.fields.map((x,i)=>idx===i?{...x,...patch}:x)});}}/>)}
                    <input disabled={f.dataType==='struct'} placeholder="单位" value={f.unit ?? ''} className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
                      onChange={e => setEditingUdt({ ...editingUdt, fields: editingUdt.fields.map((item,i) => i === idx ? { ...item, unit: e.target.value } : item) })} />
                    <label className="flex items-center gap-1"><input type="checkbox" disabled={f.dataType==='struct'} checked={f.archive ?? false}
                      onChange={e => setEditingUdt({ ...editingUdt, fields: editingUdt.fields.map((item,i) => i === idx ? { ...item, archive: e.target.checked } : item) })} />归档</label>
                    <input
                      value={f.description}
                      onChange={(e) => {
                        const fields = [...editingUdt.fields];
                        fields[idx] = { ...f, description: e.target.value };
                        setEditingUdt({ ...editingUdt, fields });
                      }}
                      placeholder="说明"
                      className="rounded border border-[#32323a] bg-[#1c1c21] px-2 py-1 text-zinc-300"
                    />
                    <button type="button" disabled={f.dataType==='struct'} title="编辑成员模板" onClick={() => setMember(idx)}
                      className="rounded border border-blue-900 bg-blue-950/30 text-xs text-blue-300 hover:bg-blue-900">
                      {f.dataType==='struct'?'继承子类型':<>报警 {f.alarmTemplates?.length ?? 0} · {!f.archive ? '不归档' : !f.archiveTemplate ? '默认归档' : f.archiveTemplate.triggerMode === 'cycle' ? '周期归档' : '变化归档'}</>}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setEditingUdt({
                          ...editingUdt,
                          fields: editingUdt.fields.filter((_, i) => i !== idx),
                        })
                      }
                      className="flex justify-center text-zinc-500 hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingUdt(null)}
                className="rounded border border-[#36363f] bg-[#26262d] px-4 py-1.5 text-zinc-300"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded bg-blue-600 px-4 py-1.5 font-medium text-white hover:bg-blue-500"
              >
                保存数据类型
              </button>
            </div>
          </form>
        </DialogSurface>
      ) : null}
    </div>
  );
};
