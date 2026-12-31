import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {Activity, AlertTriangle, ChartSpline, Gauge, X} from 'lucide-react';
import {displayValue,isNumeric,writeIssue} from '../../tagNumbers';
import {useAlarmStore} from '../../stores/useAlarmStore';
import {useTagStore} from '../../stores/useTagStore';
import {canWrite,scadaApi} from '../../transport/api';
import type {AlarmEvent,AuditLogRecord} from '../../types/scada';
import {History} from 'lucide-react';
import {controlEcho} from './panels';
import type {SymbolActionRequest} from '../symbols/SymbolRenderer';
import {pointIssue,usable} from '../runtime/display';
import {machines,isMachine} from '../symbols/machineCatalog';
import {actionNames,deviceAlarms,panelWriteIssue,type OperationPanel} from './panels';
import {PanelTrends} from './PanelTrends';

export {panelsFor} from './panels';

const button='rounded-md border border-slate-600 bg-slate-800 px-3 py-1.5 text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40';
const field='rounded-md border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100';
type Action=(request:SymbolActionRequest)=>void;
type Item=OperationPanel['fields'][number];

function LiveRow({item,panel,online,act,trend}:{
  item:Item;panel:OperationPanel;online:boolean;act:Action;trend:(id:string)=>void;
}) {
  const {tagId,role}=item;
  const point=useTagStore(s=>s.points[tagId]);
  const tag=useTagStore(s=>s.definitions[tagId]);
  const [draft,setDraft]=useState('');
  const issue=!online?'离线':!tag?'测点不存在':pointIssue(point);
  const enabled=!panel.readOnly && role!=='monitor' && canWrite(tagId);
  const problem=useTagStore(s=>enabled ? panelWriteIssue(panel,tagId,true,s.points,s.definitions) : '');
  const stopProblem=useTagStore(s=>enabled && role==='switch' ? panelWriteIssue(panel,tagId,false,s.points,s.definitions) : '');
  const pair=tagId===panel.commandId ? actionNames(panel.kind) : ['开启','关闭'];
  const panelEcho=controlEcho(panel,tagId);
  const pulse=panelEcho && panel.pulseMs ? actionNames(panel.kind)[tagId===panel.stopId?1:0] : '';
  const write=(nextValue:boolean|number,action:string)=>act({tagId,nextValue,confirm:true,panelEcho,pulseMs:pulse?panel.pulseMs:undefined,label:panel.label+' · '+item.label+' · '+action});
  const num=Number(draft);
  const invalid=role==='setpoint' && tag && draft.trim() ? writeIssue(tag,num) : '';
  const status=panel.statusId===tagId;
  const fault=panel.faultId===tagId;
  const value=!usable(point)||issue?'—':typeof point.value==='boolean' && !tag?.format?.labels?.[String(Number(point.value))]
    ? (fault ? point.value?'故障':'正常' : point.value?'ON':'OFF') : displayValue(tag,point.value);
  const feedback=role==='switch' && problem!=='命令点已是目标值' ? problem : '';
  return <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-700/60 px-3 py-3 last:border-0">
    <div className="min-w-36 flex-1 break-all">
      <div className="font-medium text-slate-100">{item.label}
        {(status||fault||role==='switch') && <span className="ml-2 text-xs text-sky-300">
          {fault?'故障':status?'反馈':''}{role==='switch'?(status?' / 命令':'命令'):''}
        </span>}
      </div>
      <div className="mt-1 font-mono text-xs text-slate-400">{tagId}</div>
    </div>
    <div className="min-w-32 max-w-full break-all">
      <div className={'font-mono text-lg font-semibold '+(fault && point?.value===true?'text-rose-300':'text-slate-100')}>
        {value} <small className="text-slate-400">{tag?.unit}</small>
      </div>
      <div className={'text-xs '+(issue?'text-amber-300':'text-emerald-300')}>
        {issue || '质量良好'} <span className="text-slate-400" title={point && new Date(point.ts).toLocaleString()}>{point && new Date(point.ts).toLocaleTimeString()}</span>
      </div>
    </div>
    <div className="flex w-48 flex-wrap items-center justify-end gap-1.5 text-xs">
      {!enabled ? <span className="text-slate-400">{role==='monitor'?'只读':'无操作权限'}</span>
        : role==='switch' ? <>
          <button className={button+' enabled:border-emerald-700 enabled:text-emerald-300'} disabled={!!issue || !!problem}
            title={issue || problem} onClick={()=>write(true,pair[0])}>{pair[0]}</button>
          <button className={button+' enabled:border-rose-700 enabled:text-rose-300'} disabled={!!issue || !!stopProblem}
            title={issue || stopProblem} onClick={()=>write(false,pair[1])}>{pair[1]}</button>
          {feedback && <div className="w-full text-right text-amber-300">{feedback}</div>}
        </> : role==='command'
          ? <><button className={button+(pulse?(tagId===panel.stopId?' text-rose-300':' text-emerald-300'):'')} disabled={!!issue||!!problem}
            onClick={()=>write(true,pulse||'执行命令')}>{pulse?pulse+' · '+panel.pulseMs+' ms':'执行 · 写 true'}</button>
            {problem && <span className="w-full text-right text-amber-300">{problem}</span>}</>
          : <>
            <input className={field+' w-28'} aria-label={item.label+'设定值'} type="number" step="any" value={draft}
              placeholder={(tag?.minValue ?? '−∞')+' ~ '+(tag?.maxValue ?? '∞')} onChange={e=>setDraft(e.target.value)}/>
            <button className={button} disabled={!!issue||!tag||!draft.trim()||!!invalid} onClick={()=>write(num,'设定')}>设定</button>
            {invalid && <span className="text-amber-300">{invalid}</span>}
          </>}
    </div>
    <button aria-label={'查看趋势 '+tagId} title="查看历史趋势" className="rounded p-2 text-sky-300 hover:bg-sky-950 disabled:opacity-25"
      disabled={!tag || !(isNumeric(tag)||tag.dataType==='bool')} onClick={()=>trend(tagId)}><ChartSpline size={18}/></button>
  </div>;
}

function Alarms({events,online,trend}:{events:AlarmEvent[];online:boolean;trend:(id:string)=>void}) {
  return <div className="space-y-2">
    <p className="text-xs text-slate-400">{online?'当前报警及工程最近记录':'连接中断 · 上次同步的报警'} · {events.length} 条</p>
    {!events.length && <div className="py-10 text-center text-slate-400">{online?'暂无关联报警记录':'等待重新同步'}</div>}
    {events.map(a=><article key={a.id} className="rounded-lg border border-slate-700 bg-slate-950/40 p-3">
      <div className="flex flex-wrap justify-between gap-2">
        <strong className={a.clearedAt?'text-slate-300':a.severity==='critical'?'text-rose-300':'text-amber-300'}>
          {{critical:'一级',warning:'二级',info:'三级'}[a.severity]} · {a.ruleName}
        </strong>
        <span>{a.clearedAt?'已恢复':'报警中'} · {a.ackedAt?'已确认':'未确认'}</span>
      </div>
      <p className="my-2 break-all text-slate-200">{a.message} · 触发值 {a.triggerValue}</p>
      <div className="flex flex-wrap gap-3 text-xs text-slate-400">
        <button className="text-sky-300 hover:underline" title="查看历史趋势" onClick={()=>trend(a.tagId)}>{a.tagId}</button>
        <span>触发 {new Date(a.triggeredAt).toLocaleString()}</span>
        {a.clearedAt && <span>恢复 {new Date(a.clearedAt).toLocaleString()}</span>}
        {a.ackedAt && <span>{a.ackedBy} 确认于 {new Date(a.ackedAt).toLocaleString()}</span>}
      </div>
    </article>)}
  </div>;
}

function Feedback({panel,online}:{panel:OperationPanel;online:boolean}) {
  const permit=useTagStore(s=>panel.permitId?s.points[panel.permitId]:undefined);
  const status=useTagStore(s=>panel.statusId?s.points[panel.statusId]:undefined);
  const fault=useTagStore(s=>panel.faultId?s.points[panel.faultId]:undefined);
  const definition=useTagStore(s=>panel.statusId?s.definitions[panel.statusId]:undefined);
  const spec=panel.kind && isMachine(panel.kind)?machines[panel.kind]:null;
  const label=!online?'离线':!panel.statusId?'未指定':!usable(status)?pointIssue(status)
    : panel.kind==='tank'?displayValue(definition,status.value)+' '+(definition?.unit||'')
    : typeof status.value!=='boolean'?'反馈类型异常':status.value?(spec?.on ?? (panel.kind==='valve'?'已开':'运行')):(spec?.off ?? (panel.kind==='valve'?'已关':'停止'));
  const known=online && usable(fault) && typeof fault.value==='boolean';
  return <>
    <span className="text-slate-400">状态反馈 <b className="ml-1 text-slate-100">{label}</b></span>
    {panel.permitId && <span>启动联锁 · {!online||!usable(permit)?'未知':permit.value===true?'许可':'闭锁'}</span>}
    {!!panel.feedbackMs && <span>反馈时限 {panel.feedbackMs} ms</span>}
    {panel.faultId && <span className="text-slate-400">故障信号 <b className={'ml-1 '+(!known?'text-amber-300':fault.value?'text-rose-300':'text-emerald-300')}>
      {!known?'未知':fault.value?'故障':'正常'}</b></span>}
  </>;
}

function Operations({panel}:{panel:OperationPanel}) {
  const [logs,setLogs]=useState<AuditLogRecord[]>();
  const [error,setError]=useState('');
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');
    setLogs(undefined);
    const query=new URLSearchParams({deviceId:panel.key,action:'device_operation',limit:'100'});
    scadaApi.auditPage(false,query,controller.signal).then(rows=>{
      if(!controller.signal.aborted) setLogs(rows);
    }).catch(e=>{if(!controller.signal.aborted) setError(String(e));});
    return ()=>controller.abort();
  },[panel.key,refresh]);
  return <section>
    <div className="mb-3 flex items-center justify-between text-slate-400">本画面设备 · 最近 100 条启停记录
      <button className={button} onClick={()=>setRefresh(r=>r+1)}>刷新</button>
    </div>
    {error || (!logs?'正在读取…':!logs.length?'暂无设备启停记录':logs.map(row=>
      <article key={row.id} className="space-y-1 border-b border-slate-700 py-3">
        <div className="flex flex-wrap gap-3">
          <time>{new Date(row.ts).toLocaleString()}</time><strong>{row.operator}</strong>
          <span>{row.target} · {actionNames(panel.kind)[row.payload.start?0:1]}
            {Number(row.payload.pulseMs)>0 && ' · 脉冲 '+String(row.payload.pulseMs)+' ms'}</span>
          <span className="ml-auto text-slate-400">{String(row.payload.elapsedMs)} ms</span>
        </div>
        <p className={row.success?'text-emerald-300':'text-rose-300'}>{row.message}</p>
      </article>))}
  </section>;
}

export function Faceplate({panels,panel,select,close,online,act,receipt}:{
  panels:OperationPanel[];panel:OperationPanel;select:(key:string)=>void;close:()=>void;
  online:boolean;act:Action;receipt:string;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  const [tab,setTab]=useState('实时与控制');
  const [initial,setInitial]=useState<string>();
  const active=useAlarmStore(s=>s.activeAlarms);
  const recent=useAlarmStore(s=>s.recentAlarms);
  const events=useMemo(()=>deviceAlarms(panel,active,recent),[panel,active,recent]);
  const count=events.filter(a=>!a.clearedAt).length;
  const pending=events.filter(a=>!a.ackedAt).length;
  const trend=(id:string)=>{setInitial(id);setTab('历史趋势');};
  const writable=!panel.readOnly && panel.fields.some(f=>f.role!=='monitor' && canWrite(f.tagId));
  return <dialog ref={ref} aria-label="设备面板" onCancel={e=>{e.preventDefault();close();}}
    className="m-auto max-h-[90dvh] w-[850px] max-w-[95vw] rounded-2xl border border-slate-600 bg-[#101c2d] p-0 text-sm text-slate-100 shadow-2xl backdrop:bg-black/60">
    <header className="flex flex-wrap items-center gap-3 border-b border-slate-700 bg-slate-900 px-5 py-4">
      <Gauge size={22} className="text-sky-300"/>
      <h2 className="text-base font-bold">设备面板</h2>
      <select aria-label="切换设备" className={field+' min-w-0 flex-1'} value={panel.key} onChange={e=>select(e.target.value)}>
        {panels.map(p=><option key={p.key} value={p.key}>{p.label} · {p.device}</option>)}
      </select>
      <span className={'text-xs '+(online?'text-emerald-300':'text-amber-300')}>{online?writable?'实时在线':'实时在线 · 只读':'离线 · 禁止操作'}</span>
      <button aria-label="关闭面板" className="rounded p-1 hover:bg-slate-700" onClick={close}><X size={19}/></button>
    </header>
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 bg-slate-950/35 px-5 py-3">
      <Feedback panel={panel} online={online}/>
      <button className={'ml-auto '+(!online || count || pending?'text-amber-300':'text-slate-300')} onClick={()=>setTab('故障报警')}>
        {online?'':'上次记录 · '}活动报警 {count}　待确认 {pending}
      </button>
    </div>
    <nav className="flex flex-wrap border-b border-slate-700 px-3">
      {([['实时与控制',Activity],['故障报警',AlertTriangle],['历史趋势',ChartSpline],['操作记录',History]] as const).map(([name,Icon])=>
        <button key={name} aria-pressed={tab===name} onClick={()=>setTab(name)}
          className="flex items-center gap-1.5 border-b-2 border-transparent px-3 py-3 text-slate-400 aria-pressed:border-sky-400 aria-pressed:text-sky-300">
          <Icon size={16}/>{name}
        </button>)}
    </nav>
    <div className="max-h-[60dvh] min-h-56 overflow-auto p-4">
      {receipt && <p role={receipt.includes('操作异常')?'alert':'status'} className={'mb-3 rounded-md p-2 '+(receipt.includes('操作异常')?'bg-rose-950 text-rose-200':'bg-sky-950 text-sky-200')}>{receipt}</p>}
      {!panel.fields.length ? <p>尚未配置设备测点，请在 Studio 绑定状态或面板参数。</p>
        : tab==='历史趋势'?<PanelTrends panel={panel} initial={initial}/>
        : tab==='操作记录'?<Operations panel={panel}/>
        : tab==='故障报警'?<Alarms events={events} online={online} trend={trend}/>
        : <div className="rounded-xl border border-slate-700 bg-slate-950/30">
          {panel.fields.map(f=><LiveRow key={f.pattern} item={f} panel={panel} online={online} act={act} trend={trend}/>)}
        </div>}
    </div>
  </dialog>;
}
