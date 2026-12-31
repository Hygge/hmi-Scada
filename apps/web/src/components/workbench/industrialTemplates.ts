import type {CanvasNode, Screen, TagDefinition} from '../../types/scada';
import {isNumeric} from '../../tagNumbers';
import {pathGeometry} from './geometry';
import {switchTheme, type Theme} from '../symbols/boardTheme';
import {machines,machineTypes} from '../symbols/machineCatalog';

const slots = {
  'PIPE.PRESSURE':['出水压力','MPa'], 'PIPE.FLOW':['供水流量','m³/h'],
  'TANK01.LEVEL':['清水池液位','%'], 'TANK01.TEMP':['水温','°C'],
  'PUMP01.RUN':['主泵运行','bool'], 'PUMP02.RUN':['备泵运行','bool'],
  'VALVE01.OPEN':['进水阀开启','bool'], 'VALVE02.OPEN':['出水阀开启','bool'],
  'PUMP01.FREQ':['主泵频率','Hz'], 'PUMP01.CURRENT':['主泵电流','A'], 'PUMP02.CURRENT':['备泵电流','A'],
  'FEED01.KW':['一号回路功率','kW'], 'FEED02.KW':['二号回路功率','kW'], 'FEED03.KW':['三号回路功率','kW'],
  'FEED04.KW':['四号回路功率','kW'],
  ...Object.fromEntries<[string,'bool']>(machineTypes.map(type=>[machines[type].signal,[machines[type].label,'bool']])) as
    Record<typeof machines[keyof typeof machines]['signal'],[string,'bool']>,
} as const;
type Slot = keyof typeof slots;
const pumps:Slot[] = ['PUMP01.RUN','PUMP02.RUN'];
const devices:Slot[] = [...pumps,'VALVE01.OPEN','VALVE02.OPEN'];
const currents:Slot[] = ['PUMP01.CURRENT','PUMP02.CURRENT'];
const power:Slot[] = ['FEED01.KW','FEED02.KW','FEED03.KW','FEED04.KW'];
const water:Slot[] = ['PIPE.PRESSURE','PIPE.FLOW','TANK01.LEVEL','TANK01.TEMP'];
export const templates = [
  {id:'station', name:'供水泵站工艺总览', description:'双泵管路、阀门状态、液位与供水趋势', slots:[...water,...devices]},
  {id:'equipment', name:'设备运行统计看板', description:'运行数量、电流负载、状态矩阵和测点有效率', slots:[...devices,...currents,'PUMP01.FREQ']},
  {id:'power', name:'配电负荷监测', description:'四路有功功率合计、排行与各回路趋势', slots:power},
  {id:'alarms', name:'报警值班看板', description:'全工程报警统计及待处理明细，无需绑定测点', slots:[]},
  {id:'workshop', name:'车间设备总览', description:'动力、生产和配电设备状态，测点有效率与工程报警', slots:machineTypes.map(type=>machines[type].signal)},
] satisfies {id:string; name:string; description:string; slots:Slot[]}[];
export type IndustrialTemplate = typeof templates[number];
export type Mapping = Partial<Record<Slot,string>>;

export function slotInfo(slot:Slot) {
  const [name,unit] = slots[slot];
  return {name,unit, accepts:(t:TagDefinition)=>unit === 'bool' ? t.dataType === 'bool'
    : isNumeric(t) && (!t.unit || t.unit.trim() === unit)};
}

export function suggestedMapping(template:IndustrialTemplate, tags:TagDefinition[]): Mapping {
  return Object.fromEntries(template.slots.flatMap(key => {
    const tag = tags.find(t=>t.id===key);
    return tag && slotInfo(key).accepts(tag) && (tag.dataType === 'bool' || tag.unit?.trim()) ? [[key,key]] : [];
  }));
}

const blue = '#38bdf8', green = '#2dd4bf', violet = '#a78bfa', gold = '#fbbf24';
const colors = [blue,green,violet,gold];
const col = (i:number) => 32 + 388*i;
type Box = [number,number,number,number];

export function buildLayout(template:IndustrialTemplate, mapping:Mapping, title:string, theme:Theme='ocean'): Pick<Screen,'width'|'height'|'background'|'content'> {
  const nodes:CanvasNode[] = [];
  const add = (type:CanvasNode['type'], name:string, [x,y,width,height]:Box, props:CanvasNode['props'], slot?:Slot) => {
    nodes.push({id:template.id+'-'+nodes.length, type,name,x,y,width,height,props,
      ...(slot && mapping[slot] ? {tagId:mapping[slot]} : {})});
  };
  const list = (keys:Slot[]) => keys.every(k=>mapping[k]) ? keys.map(k=>mapping[k]!) : [];
  const stat = (i:number,label:string,aggregate:string,keys:Slot[],unit='') =>
    add('stat_card',label,[col(i),90,372,146],{label,aggregate,tagIds:list(keys),unit,decimals:1,accentColor:colors[i]});
  const metric = (i:number,k:Slot,max:number,decimals=1) =>
    add('metric',slots[k][0],[col(i),90,372,146],{label:slots[k][0],min:0,max,decimals,unit:slots[k][1],accentColor:colors[i]},k);
  const trend = (box:Box,k:Slot,color:string) =>
    add('trend',slots[k][0],box,{label:slots[k][0]+'趋势',unit:slots[k][1],lineColor:color,windowSecs:60,decimals:k==='PIPE.PRESSURE'?2:1},k);
  const grid = (box:Box) => add('status_grid','设备状态',box,{label:'设备状态',tagIds:list(devices),onText:'开',offText:'关',accentColor:'#34d399'});
  const ranking = (box:Box,keys:Slot[],label:string) => add('ranking',label,box,{label,tagIds:list(keys),decimals:1,unit:slots[keys[0]][1],accentColor:blue});
  const alarms = (box:Box) => add('alarm_summary','工程报警',box,{label:'工程报警',accentColor:gold});
  const text = (box:Box,content:string,size:number,color='#e2e8f0',align='left') =>
    add('text',content,box,{text:content,fontSize:size,fontWeight:'600',color,align});
  add('rect','标题色条',[32,29,6,32],{fillColor:blue,strokeWidth:0,radius:3});
  text([50,13,1090,62],title,32);
  const headings:Record<string,string> = {station:'供水系统 / 工艺监测', equipment:'设备管理 / 运行统计', power:'配电系统 / 实时负荷', alarms:'运行管理 / 报警中心', workshop:'生产车间 / 设备监测'};
  text([1150,20,418,48],headings[template.id],18,'#83b5d6','right');
  if (template.id === 'workshop') {
    machineTypes.forEach((type,i)=>{
      const spec=machines[type];
      const x=col(i%4), y=90+Math.floor(i/4)*316;
      add(type,spec.label,[x,y,372,298],{label:spec.label,accentColor:blue,showPanel:true},spec.signal);
    });
    add('stat_card','状态信号有效率',[32,722,372,150],{label:'状态信号有效率',aggregate:'quality',tagIds:list(template.slots),decimals:1,accentColor:green});
    alarms([420,722,1148,150]);
  } else if (template.id === 'station') {
    metric(0,water[0],1.6,2); metric(1,water[1],250); metric(2,water[2],100); metric(3,water[3],50);
    add('rect','工艺底板',[32,254,934,324],{fillColor:'#0c182a',strokeColor:'#263c55',strokeWidth:1,radius:12});
    text([52,262,260,40],'供水工艺',19);
    const pipe = (slot:Slot, coords:number[][]) => {
      const {x,y,width,height,pathPoints} = pathGeometry(coords.map(([x,y])=>({x,y})));
      add('pipe',slots[slot][0]+'管道',[x,y,width,height],{pathPoints,strokeWidth:15,pipeColor:'#344963',fluidColor:slot===devices[2]?blue:green},slot);
    };
    pipe(devices[2],[[60,410],[202,410]]);
    const suction = pathGeometry([{x:324,y:410},{x:404,y:410}]);
    add('pipe','吸水总管',[suction.x,suction.y,suction.width,suction.height],{pathPoints:suction.pathPoints,strokeWidth:15,pipeColor:'#344963'});
    for (const [i,k] of pumps.entries()) {
      const y = 340+i*136;
      pipe(k,[[404,410],[404,y],[674,y],[674,410]]);
    }
    pipe(devices[3],[[674,410],[932,410]]);
    add('tank','清水池',[192,300,144,250],{label:'清水池',unit:'%',min:0,max:100,warnHigh:85,warnLow:20,liquidColor:blue},water[2]);
    add('valve','进水阀',[76,370,85,80],{label:'进水阀',clickable:false},devices[2]);
    add('valve','出水阀',[770,370,85,80],{label:'出水阀',clickable:false},devices[3]);
    pumps.forEach((k,i)=>add('pump',slots[k][0],[480,296+i*136,112,110],{label:i===0?'主泵':'备泵',clickable:false},k));
    grid([984,254,584,158]); alarms([984,430,584,148]);
    trend([32,596,760,276],water[0],blue); trend([808,596,760,276],water[1],green);
  } else if (template.id === 'equipment') {
    stat(0,'运行泵组','active',pumps); stat(1,'泵组平均电流','avg',currents,'A');
    metric(2,'PUMP01.FREQ',60); stat(3,'测点有效率','quality',template.slots);
    grid([32,254,760,218]); ranking([808,254,760,218],currents,'电机电流排行');
    trend([32,490,760,382],currents[0],blue); trend([808,490,760,382],currents[1],green);
  } else if (template.id === 'power') {
    stat(0,'总有功功率','sum',power,'kW'); stat(1,'平均负荷','avg',power,'kW');
    stat(2,'最大负荷','max',power,'kW'); stat(3,'最小负荷','min',power,'kW');
    ranking([32,254,480,376],power,'回路负荷排行'); alarms([32,648,480,224]);
    power.forEach((k,i)=>trend([530+(i%2)*528,254+Math.floor(i/2)*318,510,300],k,colors[i]));
  } else {
    alarms([32,90,1536,196]);
    add('alarm_table','当班报警',[32,304,1536,568],{label:'活动与恢复待确认报警',maxRows:14});
  }
  return {width:1600,height:900,...switchTheme({content:{nodes}},theme)};
}
