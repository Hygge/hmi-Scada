import type {TagPoint} from '../../types/scada';
import {pointIssue, usable} from '../runtime/display';

export const machines = {
  fan: {label:'风机', group:'动力设备', size:[148,164], signal:'FAN01.RUN', on:'运行', off:'停止', motion:'rotate'},
  motor: {label:'电机', group:'动力设备', size:[188,142], signal:'MOTOR01.RUN', on:'运行', off:'停止', motion:'rotate'},
  compressor: {label:'空压机', group:'动力设备', size:[188,156], signal:'COMP01.RUN', on:'运行', off:'停止', motion:'rotate'},
  conveyor: {label:'输送带', group:'生产设备', size:[248,128], signal:'BELT01.RUN', on:'输送', off:'停止', motion:'belt'},
  mixer: {label:'搅拌罐', group:'生产设备', size:[146,202], signal:'MIX01.RUN', on:'搅拌', off:'停止', motion:'rotate'},
  heat_exchanger: {label:'换热器', group:'生产设备', size:[208,152], signal:'HX01.RUN', on:'运行', off:'停止', motion:'exchange'},
  transformer: {label:'变压器', group:'配电设备', size:[184,178], signal:'TR01.ENERGIZED', on:'带电', off:'未带电', motion:'none'},
  breaker: {label:'断路器', group:'配电设备', size:[138,180], signal:'CB01.CLOSED', on:'合闸', off:'分闸', motion:'none'},
} as const;

export type MachineType = keyof typeof machines;
export const machineTypes = Object.keys(machines) as MachineType[];
export const isMachine = (type:string): type is MachineType => Object.hasOwn(machines,type);

export function machineState(type:MachineType, online:boolean, bound:boolean, point:TagPoint|undefined,
  hasFault:boolean, fault:TagPoint|undefined) {
  const spec=machines[type];
  if (!online) return {state:'unknown', text:'数据中断'} as const;
  if (hasFault && usable(fault) && fault.value===true) return {state:'fault',text:'故障'} as const;
  if (!bound) return {state:'unknown', text:'未绑定'} as const;
  if (!usable(point)) return {state:'unknown',text:pointIssue(point)} as const;
  if (typeof point.value!=='boolean') return {state:'unknown',text:'需开关量'} as const;
  if (hasFault && (!usable(fault) || typeof fault.value!=='boolean'))
    return {state:'unknown',text:'故障信号未知'} as const;
  return point.value ? {state:'on',text:spec.on} as const : {state:'off',text:spec.off} as const;
}
