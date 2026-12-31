import { isPlc, isReadOnlyAddress } from '../../transport/protocols';
import { useMemo, useState, type ReactNode } from 'react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { useTagStore } from '../../stores/useTagStore';
import type { TagDefinition, LinearScale } from '../../types/scada';
import { canScale, displayValue, engineeringValue, isNumeric, numericIssue, rawValue, writeIssue } from '../../tagNumbers';

const box = 'min-w-0 w-full rounded-md border border-zinc-700 bg-[#101217] px-2.5 py-2 text-xs text-zinc-100 focus:border-sky-500 focus:outline-none disabled:text-zinc-500';
const labels = { group:'变量组', unit:'工程单位', period:'采集间隔 (ms)', access:'读写访问', archive:'历史归档',
  deadband:'上报死区', decimals:'显示小数位', read:'读取范围', write:'写入范围', scale:'线性换算' };
type Key = keyof typeof labels;
const endpoints = { rawMin:'原始起点',rawMax:'原始终点',engMin:'工程起点',engMax:'工程终点' };
const scaleText = (s?: LinearScale) => s ? s.rawMin + ' … ' + s.rawMax + ' → ' + s.engMin + ' … ' + s.engMax : '不换算';
const range = (lo?: number | null, hi?: number | null) => (lo ?? '−∞') + ' … ' + (hi ?? '∞');
const number = (s: string) => s.trim() ? Number(s) : undefined;
const str = (v?: number | null) => v == null ? '' : String(v);
function initial(t: TagDefinition) {
  const n = t.numeric;
  const s = n?.scale;
  return {
    group:t.groupName, unit:t.unit, period:String(t.pollIntervalMs), access:t.writable, archive:t.archive,
    deadband:String(t.deadband), decimals:str(n?.decimals), readMin:str(n?.readMin), readMax:str(n?.readMax),
    writeMin:str(t.minValue), writeMax:str(t.maxValue), scale:!!s,
    rawMin:str(s?.rawMin ?? 0), rawMax:str(s?.rawMax ?? 10000), engMin:str(s?.engMin ?? 0), engMax:str(s?.engMax ?? 100),
  };
}
type Draft = ReturnType<typeof initial>;

function plan(t: TagDefinition, values: Draft, enabled: Set<Key>, protocol?: string) {
  const next = {...t};
  const changes: string[] = [], skipped: string[] = [];
  const n = {...t.numeric};
  let issue = '';
  function apply(k: Key, allowed: boolean, before: string, after: string, set: () => void) {
    if (!enabled.has(k)) return;
    if (!allowed) { skipped.push(labels[k]); return; }
    if (before === after) return;
    changes.push(labels[k] + '　' + (before || '空') + ' → ' + (after || '空'));
    set();
  }
  const ext = t.scope === 'external';
  const numeric = isNumeric(t);
  const readonly = t.scope === 'calculated' || (ext && isReadOnlyAddress(protocol,t.address));
  apply('group',true,t.groupName,values.group.trim(),()=>{next.groupName=values.group.trim();});
  apply('unit',true,t.unit,values.unit.trim(),()=>{next.unit=values.unit.trim();});
  apply('period',ext,String(t.pollIntervalMs),values.period,()=>{
    const ms=Number(values.period);
    if (!values.period || !Number.isInteger(ms) || ms>86400000 || (ms<10 && !(isPlc(protocol) && ms===0))) issue='采集间隔应为 10–86400000 ms，OPC UA、Modbus、FINS、MC 和 S7 可填 0 继承通道设置';
    next.pollIntervalMs=ms;
  });
  const access = (v: boolean) => v ? '读写' : '只读';
  apply('access',!readonly || !values.access,access(t.writable),access(values.access),()=>{next.writable=values.access;if(!next.writable && next.acquisition)next.acquisition={...next.acquisition,feedback:null,writeWhen:''};});
  const archive = (v: boolean) => v ? '开启' : '关闭';
  apply('archive',true,archive(t.archive),archive(values.archive),()=>{next.archive=values.archive;});
  apply('deadband',numeric,String(t.deadband),values.deadband,()=>{
    if (!values.deadband || !Number.isFinite(+values.deadband) || +values.deadband<0) issue='上报死区必须为非负数';
    next.deadband=Number(values.deadband);
  });
  apply('decimals',numeric,str(n.decimals) || '自动',values.decimals || '自动',()=>{n.decimals=number(values.decimals);});
  const r1=number(values.readMin), r2=number(values.readMax);
  const w1=number(values.writeMin), w2=number(values.writeMax);
  apply('read',numeric,range(n.readMin,n.readMax),range(r1,r2),()=>{n.readMin=r1;n.readMax=r2;});
  apply('write',numeric && t.scope !== 'calculated',range(t.minValue,t.maxValue),range(w1,w2),()=>{
    next.minValue=w1 ?? null;next.maxValue=w2 ?? null;
  });
  const scale = values.scale ? {rawMin:+values.rawMin,rawMax:+values.rawMax,engMin:+values.engMin,engMax:+values.engMax} : undefined;
  apply('scale',canScale(t) || !values.scale,scaleText(n.scale),scaleText(scale),()=>{n.scale=scale;});
  if (enabled.has('scale') && values.scale && canScale(t) &&
    [values.rawMin,values.rawMax,values.engMin,values.engMax].some(s=>!s.trim())) issue='请填写四个量程端点';
  next.numeric = Object.values(n).some(v=>v!=null) ? n : undefined;
  return { next, changes, skipped, issue:issue || numericIssue(next,protocol) };
}

function Conversion({ tag }: {tag:TagDefinition}) {
  const point = useTagStore(s => s.points[tag.id]);
  const [reverse,setReverse] = useState(false);
  const [test,setTest] = useState('');
  const s=tag.numeric?.scale;
  const v=number(test);
  const raw = v == null ? undefined : reverse ? rawValue(tag,v) : v;
  const eng = raw != null && s ? engineeringValue(s,raw) : raw;
  const issue = v == null ? '' : reverse ? writeIssue(tag,v) :
    eng != null && ((tag.numeric?.readMin!=null && eng<tag.numeric.readMin) || (tag.numeric?.readMax!=null && eng>tag.numeric.readMax) ||
      (s && (v<Math.min(s.rawMin,s.rawMax) || v>Math.max(s.rawMin,s.rawMax)))) ? '越界 · 质量不确定' : '';
  return <div className="rounded-lg border border-sky-900/70 bg-sky-950/20 p-3 text-zinc-300">
    <div className="mb-2 flex flex-wrap items-center gap-3">
      <b className="text-sky-300">换算试算</b>
      <span>运行中　原始 {String(point?.rawValue ?? point?.value ?? '—')}　工程 {String(point?.value ?? '—')}</span>
      <span className="ml-auto text-zinc-500">仅试算，不写入设备</span>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <select className={box + ' max-w-44'} aria-label="换算方向" value={reverse?'write':'read'} onChange={e=>{setReverse(e.target.value==='write');setTest('');}}>
        <option value="read">原始值 → 工程值</option><option value="write">工程值 → 原始值</option>
      </select>
      <input aria-label="试算值" type="number" step="any" className={box+' max-w-36'} placeholder={reverse?'输入工程值':'输入原始值'} value={test} onChange={e=>setTest(e.target.value)}/>
      {v!=null && <span className="font-mono text-sky-200">原始 {raw}　工程 {displayValue(tag,eng)} {tag.unit}</span>}
      {issue && <span className="text-amber-300">{issue}</span>}
    </div>
  </div>;
}

type Props = {
  tags: TagDefinition[];
  batch: boolean;
  deviceMap: ReadonlyMap<string,{driverType:string}>;
  preset?: 'period' | 'group';
  close: () => void;
  apply: (next: TagDefinition[]) => void;
};

export function VariableSettings({tags,batch,deviceMap,preset,close,apply}:Props) {
  const first=tags[0];
  const [values,setValues]=useState(()=>initial(first));
  const [enabled,setEnabled]=useState<Set<Key>>(()=>new Set<Key>(batch ? preset ? [preset] : [] :
    ['unit','decimals','deadband','read','write','scale']));
  const rows=useMemo(()=>tags.map(t=>plan(t,values,enabled,deviceMap.get(t.deviceId)?.driverType)),[tags,values,enabled,deviceMap]);
  const changed=rows.filter(r=>r.changes.length);
  const error=rows.find(r=>r.issue);
  const showScale=tags.some(canScale) || tags.some(t=>t.numeric?.scale);
  const showNumeric=tags.some(isNumeric);
  const section=(key:Key,children:ReactNode,wide=false) => <section className={'min-w-0 space-y-2 rounded-lg border border-zinc-700/70 bg-zinc-900/50 p-3 '+(wide?'col-span-full':'')}>
    <label className="flex items-center gap-2 font-medium text-zinc-200">
      {batch && <input type="checkbox" checked={enabled.has(key)} onChange={e=>{
        const next=new Set(enabled);
        if(e.target.checked) next.add(key); else next.delete(key);
        setEnabled(next);
      }}/>}
      {labels[key]}
    </label>
    <fieldset disabled={!enabled.has(key)} className="flex min-w-0 flex-wrap items-center gap-2 disabled:opacity-50">{children}</fieldset>
  </section>;
  const input=(key:keyof Draft,title:string,type='number',placeholder='不限')=>
    <input type={type} step="any" aria-label={title} className={box} placeholder={placeholder} value={String(values[key])} onChange={e=>setValues({...values,[key]:e.target.value})}/>;
  const select=(key:'access'|'archive'|'scale',yes:string,no:string)=>
    <select className={box} aria-label={labels[key]} value={values[key]?'on':'off'} onChange={e=>setValues({...values,[key]:e.target.value==='on'})}>
      <option value="off">{no}</option><option value="on">{yes}</option>
    </select>;
  return <DialogSurface wide="full" title={batch?'批量编辑变量 · '+tags.length+' 项':'变量量程与精度 · '+first.id+' ('+first.dataType+')'} cancel={close}>
    <div className="space-y-3 p-5 text-xs text-zinc-300">
      {batch && <p className="text-zinc-400">只应用勾选的属性。初始值取自首行，空白上下限表示取消限制。系统变量已排除，不兼容的属性会跳过。</p>}
      <div className="grid max-h-[59vh] gap-4 overflow-auto pr-1 lg:grid-cols-[1.45fr_1fr]">
        <div className="grid content-start grid-cols-2 gap-2 sm:grid-cols-3">
          {section('unit',input('unit','工程单位','text','例如 MPa'))}
          {showNumeric && section('decimals',input('decimals','显示小数位','number','自动 · 0–12'))}
          {showNumeric && section('deadband',input('deadband','上报死区','number','0'))}
          {batch && section('group',input('group','变量组','text','无分组'))}
          {batch && section('archive',select('archive','开启','关闭'))}
          {batch && section('access',select('access','读写','只读'))}
          {batch && tags.some(t=>t.scope==='external') && section('period',input('period','采集间隔','number','毫秒'))}
          {showScale && section('scale',<>
            {select('scale','启用线性换算','不换算')}
            {values.scale && <div className="grid w-full grid-cols-2 gap-2 sm:grid-cols-4">
              {(Object.keys(endpoints) as (keyof LinearScale)[]).map(key=><label key={key} className="space-y-1 text-zinc-400">
                <span>{endpoints[key]}</span>{input(key,endpoints[key],'number','必填')}
              </label>)}
            </div>}
            <small className="text-[11px] leading-4 text-zinc-400">支持反向量程。读取超出原始量程时保留换算值并标为不确定。整型写入取最近刻度。</small>
          </>,true)}
          {showNumeric && <div className="col-span-full grid gap-2 sm:grid-cols-2">
            {section('read',<><div className="grid w-full grid-cols-2 gap-2">{input('readMin','读取下限','number','下限')}{input('readMax','读取上限','number','上限')}</div>
              <span className="text-[11px] text-zinc-400">越界保留读数，质量标为不确定。</span></>)}
            {tags.some(t=>t.scope!=='calculated') && section('write',<><div className="grid w-full grid-cols-2 gap-2">{input('writeMin','写入下限','number','下限')}{input('writeMax','写入上限','number','上限')}</div>
              <span className="text-[11px] text-zinc-400">越界拒绝写入，换算后还受量程限制。</span></>)}
          </div>}
          {showNumeric && <p className="col-span-full leading-5 text-zinc-400">上下限和死区按工程单位填写。小数位仅影响显示。越界样本不触发数值报警，请为报警阈值预留有效读取范围。</p>}
        </div>
        <div className="min-w-0 space-y-3">
          {!batch && canScale(first) && !error && <Conversion tag={rows[0].next}/>}
          <div className="rounded-lg border border-zinc-700 bg-zinc-950/60">
            <header className="flex items-center justify-between border-b border-zinc-800 px-3 py-2.5">
              <b>变更预览</b><span className="text-blue-300">修改 {changed.length} / {tags.length} 项</span>
            </header>
            <div className="max-h-72 divide-y divide-zinc-800 overflow-auto">
              {!changed.length && !rows.some(r=>r.skipped.length) && <p className="p-5 text-center text-zinc-500">暂无变更</p>}
              {rows.map(r=>(r.changes.length || batch && r.skipped.length) ? <div key={r.next.id} className="space-y-1 break-words p-3 leading-5">
                <b className="font-mono text-blue-300">{r.next.id}</b>
                {r.changes.map(c=><div key={c}>{c}</div>)}
                {!!r.skipped.length && <p className="text-amber-300">跳过 {r.skipped.join('、')}</p>}
                {r.issue && <p className="text-red-300">{r.issue}</p>}
              </div> : null)}
            </div>
          </div>
        </div>
      </div>
      {error && <p role="alert" className="text-red-300">{error.next.id} · {error.issue}</p>}
      <footer className="flex items-center justify-end gap-3 border-t border-zinc-700 pt-4">
        <span className="mr-auto text-zinc-400">应用后请保存点表。历史值、报警阈值和配方不会自动换算。</span>
        <button type="button" className={dialogCancel} onClick={close}>取消</button>
        <button type="button" className={dialogPrimary} disabled={!!error || !changed.length} onClick={()=>apply(changed.map(r=>r.next))}>
          {batch?'应用到 '+changed.length+' 个变量':'应用到点表'}
        </button>
      </footer>
    </div>
  </DialogSurface>;
}
