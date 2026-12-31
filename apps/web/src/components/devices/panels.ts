import type {AlarmEvent,CanvasNode,DeviceTemplate,TagDefinition,TagPoint,TagValue} from '../../types/scada';
import {usable} from '../runtime/display';
import {writeIssue} from '../../tagNumbers';
import {isMachine} from '../symbols/machineCatalog';
import {bindingError,panelFor,prefixOf,resolveNodes,type DevicePanel} from './templates';

export interface OperationPanel extends DevicePanel {
  readOnly:boolean;
  kind?:CanvasNode['type'];
  statusId?:string;
  faultId?:string;
  commandId?:string;
  mode?:string;
  stopId?:string;
  permitId?:string;
  pulseMs?:number;
  feedbackMs?:number;
}

function controls(n:CanvasNode) {
  const p=n.props;
  if(!p.panelControlTagId) return {};
  const mode=String(p.panelMode??'hold');
  return {mode,stopId:stringId(p.panelStopTagId),permitId:stringId(p.panelPermitTagId),
    pulseMs:mode==='hold'?0:Number(p.panelPulseMs),feedbackMs:Number(p.panelFeedbackMs??0)};
}

export function controlEcho(p:OperationPanel,id:string) {
  if(!p.mode || !p.commandId || (id!==p.commandId && id!==p.stopId)) return undefined;
  return JSON.stringify([p.mode,p.commandId,p.stopId||'',p.statusId||'',p.permitId||'',p.faultId||'',p.pulseMs,p.feedbackMs]);
}

export const hasPanel=(node:CanvasNode)=>isMachine(node.type)||['pump','valve','tank','component'].includes(node.type);
const stringId=(value:unknown)=>typeof value==='string' && value ? value : undefined;

export function panelsFor(nodes: CanvasNode[], masters: DeviceTemplate[], tags: TagDefinition[]) {
  const result:OperationPanel[]=[];
  const byId=new Map(tags.map(t=>[t.id,t]));
  const byDevice=new Map<string,string[]>();
  for(const tag of tags) {
    const prefix=prefixOf(tag.id);
    if(!prefix) continue;
    if(!byDevice.has(prefix)) byDevice.set(prefix,[]);
    byDevice.get(prefix)!.push(tag.id);
  }
  for (const n of nodes) {
    if(n.hidden || n.runtimeReadOnly || !hasPanel(n)) continue;
    const readOnly=!!n.runtimeReadOnly;
    if(n.type==='component') {
      const master=masters.find(t=>t.id===n.props.templateId);
      if(!master) continue;
      const panel=panelFor(n,master);
      const children=resolveNodes(n,master).filter(child=>!child.hidden && hasPanel(child));
      const primary=children.length===1 ? children[0] : undefined;
      const statusId=primary?.tagId;
      const command=stringId(primary?.props.panelControlTagId) ?? statusId;
      const config=primary?controls(primary):{};
      const commandId=panel.fields.find(f=>f.role===(config.pulseMs?'command':'switch') && f.tagId===command)?.tagId;
      result.push({...panel,...config,readOnly,kind:primary?.type,statusId,commandId,faultId:stringId(primary?.props.faultTagId)});
      continue;
    }
    const statusId=n.tagId;
    const device=prefixOf(statusId??'');
    const faultId=stringId(n.props.faultTagId);
    const legacy=(n.type==='pump'||n.type==='valve') && n.props.clickable===true;
    const commandId=n.type==='tank'?undefined:stringId(n.props.panelControlTagId) ?? (legacy?statusId:undefined);
    const config=controls(n);
    const ids=new Set([statusId,faultId,commandId,config.stopId,config.permitId,
      ...(Array.isArray(n.props.tagIds)?n.props.tagIds.map(stringId):[]),
      ...(n.props.includePrefix===false ? [] : byDevice.get(device)??[])]);
    const fields:DevicePanel['fields']=[];
    for(const id of ids) {
      if(!id) continue;
      fields.push({pattern:id,tagId:id,label:byId.get(id)?.name || id,
        role:commandId===id?(config.mode && config.mode!=='hold'?'command':'switch'):config.stopId===id?'command':'monitor'});
    }
    result.push({key:n.id,device:device||statusId||n.id,label:String(n.props.label||n.name),fields,
      ...config,statusId,commandId,faultId,kind:n.type,readOnly});
  }
  return result;
}

export function actionNames(kind?:CanvasNode['type']) {
  if(kind==='valve') return ['开阀','关阀'];
  if(kind==='breaker') return ['合闸','分闸'];
  if(kind==='transformer') return ['送电','断电'];
  return ['启动','停止'];
}

// Also run this check at confirmation time. Feedback may have changed under the dialog.
export function panelWriteIssue(panel:OperationPanel, id:string, value:TagValue, points:Record<string,TagPoint>,
  definitions:Record<string,TagDefinition>) {
  if(panel.readOnly) return '设备仅允许查看';
  const item=panel.fields.find(f=>f.tagId===id && f.role!=='monitor');
  if(!item || id===panel.faultId) return '未配置此控制点';
  const error=bindingError(definitions[id],item.role);
  if(error) return error;
  if(!usable(points[id])) return '命令点数据不可用';
  if(item.role==='command' && value!==true) return '命令值无效';
  if(item.role==='switch' && (typeof value!=='boolean' || typeof points[id].value!=='boolean')) return '开关量类型不符';
  if(item.role==='setpoint') return typeof value==='number' ? writeIssue(definitions[id],value) : '设定值无效';
  if(id===panel.commandId || id===panel.stopId) {
    const {mode,stopId,commandId,permitId,statusId,pulseMs,feedbackMs}=panel;
    if(mode && (!commandId || !['hold','pulse','split'].includes(mode) || (mode==='split')!==!!stopId ||
      commandId===stopId || [commandId,stopId].some(key=>key && (key===permitId || key===panel.faultId ||
        ((mode!=='hold'||feedbackMs) && key===statusId))))) return '请检查命令、反馈及联锁绑定';
    if(feedbackMs!==undefined && feedbackMs!==0 && (!Number.isInteger(feedbackMs)||feedbackMs<100||feedbackMs>30000)) return '反馈超时范围 100–30000 ms';
    if((feedbackMs || pulseMs) && definitions[id]?.acquisition?.feedback) return '与变量回读配置冲突';
    if(mode && mode!=='hold') {
      if(!pulseMs || !Number.isInteger(pulseMs) || pulseMs<100 || pulseMs>5000 || item.role!=='command') return '请检查脉冲设置';
      if(definitions[id].retain || definitions[id].acquisition?.writeWhen) return '脉冲点不能保持或设置变量写入条件';
      if([commandId,stopId].some(key=>key && (!usable(points[key]) || points[key].value!==false))) return '脉冲未复位或质量异常';
    }
    const status=panel.statusId ? points[panel.statusId] : undefined;
    if(!usable(status) || typeof status.value!=='boolean') return '状态反馈不可用';
    if(value && id!==stopId && permitId && (!usable(points[permitId]) || points[permitId].value!==true)) return '启动联锁未满足或信号异常';
    if(value && id!==stopId && panel.faultId) {
      const fault=points[panel.faultId];
      if(!usable(fault) || typeof fault.value!=='boolean') return '故障信号未知';
      if(fault.value) return '故障未解除';
    }
  }
  return item.role==='switch' && points[id].value===value ? '命令点已是目标值' : '';
}

export function deviceAlarms(panel:OperationPanel, active:AlarmEvent[], recent:AlarmEvent[]) {
  const ids=new Set(panel.fields.map(f=>f.tagId));
  const events=new Map<string,AlarmEvent>();
  for(const a of [...recent,...active]) if(ids.has(a.tagId)) events.set(a.id,a);
  return [...events.values()].sort((a,b)=>Number(!!a.clearedAt)-Number(!!b.clearedAt)
    || Date.parse(b.triggeredAt)-Date.parse(a.triggeredAt));
}
