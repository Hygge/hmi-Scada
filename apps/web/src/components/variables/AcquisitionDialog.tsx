import { useEffect, useState } from 'react';
import { Activity, Clock3, Send } from 'lucide-react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { scadaApi } from '../../transport/api';
import { useTagStore } from '../../stores/useTagStore';
import { displayValue } from '../../tagNumbers';
import type { Acquisition, TagDefinition, TagPoint } from '../../types/scada';

const labels:Record<string,string>={
  good:'正常', stale:'已过期', communication:'通信失败', out_of_range:'读取越界', calculation:'计算异常',
  curve_range:'超出分段曲线',clamped:'异常限幅',held:'保持上次结果',replaced:'异常替代',rejected:'拒绝异常值',processing_overflow:'处理溢出',sample_gap:'采样间隔过长',
  conversion_error:'换算失败', uncertain:'不确定', decode_error:'解析失败', device_error:'设备拒绝读取',
};
const native=(protocol?:string)=>protocol==='opc_ua'||protocol==='mqtt';
export const modes:Record<string,string>={
  service:'通道默认', periodic:'周期上报', cov:'变化上报', subscription:'订阅采集',
  on_demand:'按需采集', conditional:'条件采集', manual:'手动采集'
};
const hints:Record<string,string>={
  service:'按通道采样，数值超过死区或质量变化时推送。',
  periodic:'每个采样周期推送一次，数值不变也会更新。归档仍按归档策略执行。',
  cov:'持续采样，数值超过上报死区或质量变化时推送。死区在量程设置中配置。',
  subscription:'由服务器推送数据变化。订阅健康检查与变量有效期分别判断。',
  on_demand:'画面或点表订阅时采集。报警、归档、计算、脚本及反馈依赖可使采集保持运行。',
  conditional:'仅在条件点质量正常且值为 TRUE 时采集。暂停后已采集的值仍受有效期限制。',
  manual:'在启动调试后点击「采一次」。不会周期读取此点，持续报警或控制反馈请使用其他模式。',
};
const field='mt-1 h-8 w-full min-w-0 rounded-md border border-zinc-700 bg-[#12141a] px-2.5 text-xs text-zinc-100 outline-none focus:border-sky-500 disabled:opacity-50';
const card='space-y-2.5 rounded-lg border border-zinc-700/80 bg-black/10 p-3.5';
const title='flex items-center gap-2 text-[13px] font-semibold text-zinc-100';
const small='text-[11px] leading-5 text-zinc-400';
const date=(ts?:string|null)=>ts?new Date(ts).toLocaleString('zh-CN',{hour12:false})+'.'+new Date(ts).getMilliseconds().toString().padStart(3,'0'):'—';
export function qualityText(pt?:TagPoint|null){
  return pt ? (labels[pt.details?.reason??''] ?? (pt.quality==='bad'?'异常':pt.quality==='uncertain'?'不确定':'正常')) : '待采集';
}

export function ModeOptions({protocol,mode}:{protocol?:string;mode:string}){
  const options=native(protocol)?['subscription','cov','service']:['service','periodic','cov','on_demand','conditional','manual'];
  if(!options.includes(mode))options.push(mode);
  return <>{options.map(v=><option className="bg-zinc-900" key={v} value={v}>{modes[v]??v}</option>)}</>;
}

export function SampleButton({id}:{id:string}){
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function sample(){
    setBusy(true);setMessage('');
    try{
      const point=await scadaApi.sampleOnce(id);
      useTagStore.getState().applyBatch([point]);
      setMessage(date(point.ts));
    }catch(e){setMessage(String(e));}finally{setBusy(false);}
  }
  return <div className="my-1"><button type="button" className="rounded bg-sky-500/15 px-2 py-1 text-sky-200 disabled:opacity-40" disabled={busy}
    onClick={()=>void sample()}>{busy?'读取中…':'采一次'}</button>{message&&<p className={small}>{message}</p>}</div>;
}

function Current({tag,protocol}:{tag:TagDefinition;protocol?:string}){
  const [point,setPoint]=useState<TagPoint|null>(useTagStore.getState().points[tag.id]??null);
  const [error,fail]=useState('');
  useEffect(()=>{
    let timer:number;
    const controller=new AbortController();
    async function refresh(){
      try{const p=await scadaApi.tagSnapshot(tag.id,controller.signal);if(!controller.signal.aborted){setPoint(p);fail('');}}
      catch(e){if(!controller.signal.aborted)fail(String(e));}
      if(!controller.signal.aborted)timer=window.setTimeout(refresh,1000);
    }
    void refresh();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[tag.id]);
  const details=point?.details;
  const cells=[['设备源时间',date(details?.sourceTs)],['服务端接收',date(details?.receivedAt)],['最近正常',date(details?.lastGoodAt)],
    ['最近值变化',date(details?.changedAt)],['状态更新时间',date(point?.ts)],['连续失败',String(details?.failures??0)]];
  return <section className={card}>
    <h3 className={title}><Activity size={15} className="text-emerald-400"/>服务端实时状态
      <span className="ml-auto text-xs font-normal text-zinc-400">{protocol==='simulator'?'模拟设备':protocol}</span>
    </h3>
    <div className="flex items-center gap-2 rounded-md bg-black/20 p-3">
      <b className="min-w-0 flex-1 break-all font-mono text-lg text-zinc-100">{displayValue(tag,point?.value)} {tag.unit}</b>
      <span className={point?.quality==='good'?'text-emerald-300':point?.quality==='bad'?'text-rose-300':'text-amber-300'}>{qualityText(point)}</span>
    </div>
    {point?.rawValue!=null && <div>原始值　{String(point.rawValue)}</div>}
    {details?.reason&&!labels[details.reason] && <div className="break-all text-amber-300">{details.reason}</div>}
    {point?.quality==='bad' && point.value!=null && <div className="text-amber-300">保留值仅供参考，当前质量异常。</div>}
    <dl className="divide-y divide-zinc-800">{cells.map(([key,value])=><div key={key} className="flex flex-wrap justify-between gap-1 py-2"><dt className="text-zinc-400">{key}</dt><dd className="font-mono">{value}</dd></div>)}</dl>
    <p className={small}>时间按本机时区显示。设备未提供源时间时显示 —。此处每秒查询原始快照，不受推送死区影响。</p>
    {error&&<p className="text-rose-300">{error}</p>}
  </section>;
}

interface Props{
  tag:TagDefinition;rows:TagDefinition[];protocol?:string;close:()=>void;apply:(next:TagDefinition)=>void;
}
export function AcquisitionDialog({tag,rows,protocol,close,apply}:Props){
  const a=tag.acquisition;
  const [mode,choose]=useState(tag.acquisitionMode);
  const [ttl,validity]=useState(a?.validityMs??0);
  const [keep,setKeep]=useState(a?.keepLast??false);
  const [gate,setGate]=useState(a?.conditionTagId??'');
  const [when,setWhen]=useState(a?.writeWhen??'');
  const [enabled,setEnabled]=useState(!!a?.feedback);
  const [feedback,setFeedback]=useState(a?.feedback?.tagId??'');
  const [timeout,wait]=useState(a?.feedback?.timeoutMs??3000);
  const [tolerance,setTolerance]=useState(a?.feedback?.tolerance??0);
  const [error,fail]=useState('');
  const continuous=(t:TagDefinition)=>!['manual','conditional'].includes(t.acquisitionMode);
  const gates=rows.filter(t=>t.id!==tag.id && t.dataType==='bool'&&continuous(t));
  const targets=rows.filter(t=>t.id!==tag.id && t.scope==='external'&&t.dataType===tag.dataType&&continuous(t));
  const numeric=!!tag.numeric?.scale||tag.processing?.[0]?.kind==="curve"||tag.dataType.startsWith('float');
  const option=(t:TagDefinition)=><option key={t.id} value={t.id}>{t.id} · {t.name}</option>;
  const min=protocol==='opc_ua'?6000:100;

  function save(){
    if(ttl>0 && ttl<min){fail('此通道启用有效期时至少需要 '+min+' ms');return;}
    if(mode==='conditional'&&!gates.some(t=>t.id===gate)){fail('请选择采集条件');return;}
    if(tag.writable && enabled && (feedback?!targets.some(t=>t.id===feedback):['manual','conditional'].includes(mode))){
      fail('请选择持续更新的同类型反馈点');return;
    }
    const acquisition:Acquisition={validityMs:ttl,keepLast:keep,conditionTagId:mode==='conditional'?gate:'',writeWhen:tag.writable?when:'',
      feedback:tag.writable&&enabled?{tagId:feedback,timeoutMs:timeout,tolerance:numeric?tolerance:0}:null};
    apply({...tag,acquisitionMode:mode,acquisition});
  }
  return <DialogSurface wide="full" title={'采集与写入反馈 · '+tag.id} cancel={close}>
    <form className="flex max-h-[calc(90dvh-60px)] flex-col text-xs text-zinc-300" onSubmit={e=>{e.preventDefault();save();}}>
      <div className="grid min-h-0 gap-4 overflow-y-auto p-5 md:grid-cols-[1.4fr_1fr]">
        <div className="space-y-3">
          <section className={card}>
            <h3 className={title}><Clock3 size={15} className="text-sky-400"/>采集策略</h3>
            <div className="grid grid-cols-2 gap-3">
              <label>采集模式<select className={field} value={mode} onChange={e=>choose(e.target.value)}><ModeOptions protocol={protocol} mode={mode}/></select></label>
              <label>数据有效期 (ms)<input className={field} type="number" required min={0} max={86400000} value={ttl} onChange={e=>validity(Number(e.target.value))}/></label>
            </div>
            {mode==='conditional'&&<label className="block">采集条件<select required className={field} value={gate} onChange={e=>setGate(e.target.value)}><option value="">请选择布尔变量</option>{gates.map(option)}</select></label>}
            <p className={small}>{hints[mode]}</p>
            <label className="flex items-center gap-2"><input type="checkbox" checked={keep} onChange={e=>setKeep(e.target.checked)}/>故障或过期时保留最后正常值，质量标为异常</label>
            <p className={small}>有效期填 0 关闭检测。启用后最小 {min} ms，建议大于正常采集间隔和通信延迟。{protocol==='opc_ua'?'静默节点会定期补读确认。':''}</p>
            {ttl>0&&ttl<=tag.pollIntervalMs&&<p className="text-amber-300">有效期不大于采集间隔，可能频繁过期。</p>}
          </section>
          <section className={card}>
            <h3 className={title}><Send size={15} className="text-blue-400"/>写入反馈</h3>
            {!tag.writable?<p className={small}>只读变量无需写入反馈。</p>:<>
              <label className="block">写入条件<select className={field} value={when} onChange={e=>setWhen(e.target.value)}><option value="">不附加条件</option>{gates.map(option)}</select></label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>写入后等待新样本确认</label>
              {enabled&&<>
                <label className="block">反馈变量<select className={field} value={feedback} onChange={e=>setFeedback(e.target.value)}><option value="">当前变量</option>{targets.map(option)}</select></label>
                <div className="grid grid-cols-2 gap-3">
                  <label>反馈超时 (ms)<input className={field} required type="number" min={100} max={30000} value={timeout} onChange={e=>wait(Number(e.target.value))}/></label>
                  <label>允许误差（工程值）<input className={field} required disabled={!numeric} type="number" min={0} step="any" value={numeric?tolerance:0} onChange={e=>setTolerance(Number(e.target.value))}/></label>
                </div>
              </>}
              <p className={small}>写入条件须为正常质量的 TRUE。反馈以写入目标值为准，超时不会自动重发。配方使用其自身的回读配置。</p>
            </>}
          </section>
        </div>
        <Current tag={tag} protocol={protocol}/>
      </div>
      <footer className="flex items-center justify-end gap-3 border-t border-zinc-700 px-5 py-3">
        <span className="mr-auto text-rose-300" role="alert">{error}</span>
        <button className={dialogCancel} type="button" onClick={close}>取消</button><button type="submit" className={dialogPrimary}>应用到点表</button>
      </footer>
    </form>
  </DialogSurface>
}

