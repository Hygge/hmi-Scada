import {X} from 'lucide-react';
import {bindingError, prefixOf} from '../devices/templates';
import type {CanvasNode,TagDefinition} from '../../types/scada';

const field='mt-1 h-7 w-full rounded border border-zinc-700 bg-zinc-900 px-1 text-sky-300';

export function PanelInspector({node,tags,patch}:{
  node:CanvasNode;tags:TagDefinition[];patch:(props:Record<string,unknown>)=>void;
}) {
  const {props,tagId,type}=node;
  const fault=String(props.faultTagId || '');
  const legacy=(type==='pump'||type==='valve') && props.clickable===true;
  const command=String(props.panelControlTagId || (legacy ? tagId || '' : ''));
  const ids:string[]=Array.isArray(props.tagIds)?props.tagIds.filter(id=>typeof id==='string'):[];
  const switches=tags.filter(t=>!bindingError(t,'switch') && t.id!==fault);
  const device=prefixOf(tagId??'');
  const mode=String(props.panelMode??'hold');
  const stop=String(props.panelStopTagId??'');
  const permit=String(props.panelPermitTagId??'');
  return <div className="space-y-2 rounded-lg border border-slate-700 bg-slate-950/40 p-2">
    <strong className="text-sky-200">设备操作面板</strong>
    {(type==='pump'||type==='valve') && <label className="block">故障信号
      <select className={field} value={fault} onChange={e=>patch({faultTagId:e.target.value||undefined})}>
        <option value="">不绑定故障</option>
        {tags.filter(t=>t.dataType==='bool').map(t=><option key={t.id} value={t.id}
          disabled={t.id===tagId || t.id===command}>{t.id} · {t.name}</option>)}
      </select>
    </label>}
    {type!=='tank' && <>
      <label className="block">启停命令点
        <select className={field} aria-label="启停命令点" value={command} onChange={e=>patch({panelControlTagId:e.target.value||undefined,clickable:false,
          ...(!e.target.value?{panelMode:undefined,panelStopTagId:undefined,panelPermitTagId:undefined,panelPulseMs:undefined,panelFeedbackMs:undefined}:{})})}>
          <option value="">仅监视</option>
          {command && !switches.some(t=>t.id===command) && <option value={command}>无效 · {command}</option>}
          {switches.map(t=><option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}
        </select>
      </label>
      {command && <>
        <label className="block">控制方式
          <select className={field} value={mode} onChange={e=>patch({panelControlTagId:command,clickable:false,panelMode:e.target.value,
            panelPulseMs:e.target.value==='hold'?undefined:props.panelPulseMs??500,panelStopTagId:e.target.value==='split'?stop:undefined})}>
            <option value="hold">保持 · TRUE 启动 / FALSE 停止</option>
            <option value="pulse">单点脉冲 · 仅启动</option>
            <option value="split">独立启停 · 双点脉冲</option>
          </select>
        </label>
        {mode==='split' && <label className="block">停止命令点
          <select className={field} value={stop} onChange={e=>patch({panelStopTagId:e.target.value})}>
            <option value="">请选择独立停止点</option>
            {switches.map(t=><option key={t.id} disabled={[tagId,command,permit].includes(t.id)} value={t.id}>{t.id} · {t.name}</option>)}
          </select>
        </label>}
        {mode!=='hold' && <label className="block">脉冲宽度 · 100–5000 ms
          <input className={field} type="number" min={100} max={5000} value={Number(props.panelPulseMs??500)} onChange={e=>patch({panelPulseMs:Number(e.target.value)})}/>
        </label>}
        <label className="block">启动许可 · TRUE 放行
          <select className={field} value={permit} onChange={e=>patch({panelControlTagId:command,panelPermitTagId:e.target.value||undefined})}>
            <option value="">无附加联锁</option>
            {tags.filter(t=>t.dataType==='bool').map(t=><option key={t.id} disabled={[command,stop,fault].includes(t.id)} value={t.id}>{t.id} · {t.name}</option>)}
          </select>
        </label>
        <label className="block">反馈超时 · 100–30000 ms，0 关闭
          <input className={field} type="number" min={0} max={30000} value={Number(props.panelFeedbackMs??0)}
            onChange={e=>patch({panelControlTagId:command,panelFeedbackMs:Number(e.target.value)})}/>
        </label>
        <p className="leading-5 text-amber-300">
          {command===tagId && '命令与反馈共用同一测点。'}
          {mode!=='hold' && '首个命令点用于启动。专用脉冲点由服务端写 TRUE 后复位，请在 PLC 侧设置复位保护。'}
          {(mode!=='hold'||!!props.panelFeedbackMs) && '需独立状态反馈。'}
        </p>
      </>}
    </>}
    <label className="flex items-center gap-1"><input type="checkbox" checked={props.includePrefix!==false}
      onChange={e=>patch({includePrefix:e.target.checked})}/>显示同前缀参数 {device}</label>
    {ids.map(id=><div key={id} className="flex items-center justify-between gap-1">
      <span className="truncate">{id}</span>
      <button type="button" aria-label={'移除参数 '+id} onClick={()=>patch({tagIds:ids.filter(v=>v!==id)})}><X size={14}/></button>
    </div>)}
    <select aria-label="添加面板参数" className={field} value="" onChange={e=>{
      if(e.target.value) patch({tagIds:[...ids,e.target.value]});
    }}>
      <option value="">添加只读参数…</option>
      {tags.filter(t=>![tagId,fault,command,...ids].includes(t.id)).map(t=>
        <option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}
    </select>
  </div>;
}
