import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const vite = await createServer({
  root:fileURLToPath(new URL('.',import.meta.url)), configFile:false,
  server:{middlewareMode:true, ws:false, hmr:false, watch:null},
  optimizeDeps:{noDiscovery:true}, esbuild:{jsx:'automatic'},
});
after(()=>vite.close());
const load = path=>vite.ssrLoadModule('/src/'+path);
const {aggregate, alarmCounts, numericPoint, pointIds, widgetTypes} = await load('components/symbols/dashboard.ts');
const {mergeSeries, plotSeries} = await load('components/symbols/timeSeries.ts');
const {buildLayout, templates, suggestedMapping, slotInfo} = await load('components/workbench/industrialTemplates.ts');
const {deviceSubscriptions, mapNode, writesFor} = await load('components/devices/templates.ts');
const {SYMBOL_PALETTE} = await load('stores/useEditorStore.ts');
const {PreviewPoints,SymbolRenderer} = await load('components/symbols/SymbolRenderer.tsx');
const {RuntimeMode} = await load('components/runtime/RuntimeCanvas.tsx');
const p = (value,quality='good')=>({value,quality});

const {LiveSeries}=await load('components/symbols/timeSeries.ts');
const {switchTheme,palette}=await load('components/symbols/boardTheme.ts');
const {machineTypes,machines}=await load('components/symbols/machineCatalog.ts');
const {presets,resolveNodes}=await load('components/devices/templates.ts');
const {panelsFor}=await load('components/devices/DevicePanel.tsx');
const {panelWriteIssue,deviceAlarms}=await load('components/devices/panels.ts');
const {fromSelection}=await load('components/devices/templates.ts');

const fan={id:'F',type:'fan',tagId:'F.RUN',x:0,y:0,width:180,height:150,name:'送风机',
  props:{panelControlTagId:'F.CMD',faultTagId:'F.FAULT',tagIds:['ROOM.TEMP']}};
const tags=['F.CMD','F.RUN','F.FAULT','F.CURRENT','ROOM.TEMP','F2.CURRENT'].map(id=>
  ({id,name:id,dataType:'bool',writable:id==='F.CMD'}));
const defs=Object.fromEntries(tags.map(t=>[t.id,t]));

test('each device has its own panel and only explicit commands are writable',()=>{
  assert.equal(panelsFor([{...fan,runtimeReadOnly:true}],[],tags).length,0);
  const [a,b]=panelsFor([fan,{...fan,id:'other',props:{includePrefix:false}},{...fan,id:'hidden',hidden:true}],[],tags);
  assert.equal(a.key,'F');
  assert.equal(b.key,'other');
  assert.deepEqual(a.fields.filter(f=>f.role==='switch').map(f=>f.tagId),['F.CMD']);
  assert.deepEqual(a.fields.map(f=>f.tagId),['F.RUN','F.FAULT','F.CMD','ROOM.TEMP','F.CURRENT']);
  assert.deepEqual(b.fields.map(f=>f.tagId),['F.RUN']);
  assert.deepEqual([...writesFor([fan])],['F.CMD']);
  assert.ok(deviceSubscriptions([fan],[]).includes('F.CMD'));
  assert.equal(mapNode(fan,id=>'copy.'+id,s=>s).props.panelControlTagId,'copy.F.CMD');
});

test('panel confirmation rechecks command, primary feedback and fault quality',()=>{
  const [panel]=panelsFor([fan],[],tags);
  const points={'F.CMD':p(false),'F.RUN':p(false),'F.FAULT':p(false)};
  const check=(value=true)=>panelWriteIssue(panel,'F.CMD',value,points,defs);
  assert.equal(check(),'');
  assert.ok(panelWriteIssue(panel,'F.RUN',true,points,defs));
  assert.ok(panelWriteIssue({...panel,readOnly:true},'F.CMD',true,points,defs));
  points['F.FAULT']=p(false,'bad');
  assert.match(check(),/未知/);
  points['F.FAULT']=p(true);
  assert.match(check(),/未解除/);
  points['F.CMD']=p(true);
  assert.equal(check(false),'');
  points['F.RUN']=p(true,'uncertain');
  assert.ok(check(false));
  points['F.CMD']=p(false,'bad');
  assert.ok(check());
});

test('split pulses use different points, recheck permits and require reset',()=>{
  const n={...fan,props:{...fan.props,panelMode:'split',panelStopTagId:'F.STOP',panelPermitTagId:'F.OK',panelPulseMs:300,panelFeedbackMs:1500}};
  const all=[...tags,{...tags[0],id:'F.STOP'},{...tags[1],id:'F.OK'}];
  const [panel]=panelsFor([n],[],all);
  const points=Object.fromEntries(all.map(t=>[t.id,p(false)]));
  const check=(id,value=true)=>panelWriteIssue(panel,id,value,points,Object.fromEntries(all.map(t=>[t.id,t])));
  assert.deepEqual([...writesFor([n])].sort(),['F.CMD','F.STOP']);
  assert.match(check('F.CMD'),/联锁/);
  assert.equal(check('F.STOP'),'');
  points['F.OK']=p(true);
  assert.equal(check('F.CMD'),'');
  assert.ok(check('F.STOP',false));
  points['F.FAULT']=p(true);
  assert.equal(check('F.STOP'),'');
  points['F.CMD']=p(true);
  assert.match(check('F.STOP'),/复位/);
  const master=fromSelection([n],'F');
  const [copy]=panelsFor([{id:'c',type:'component',props:{templateId:master.id,device:'G'}}],[master],all);
  assert.equal(copy.stopId,'G.STOP');
  assert.equal(copy.permitId,'G.OK');
});

test('panel template commands resolve per instance and retain the switch role',()=>{
  const master=fromSelection([fan],'F');
  const [panel]=panelsFor([{id:'N',name:'二号',type:'component',props:{templateId:master.id,device:'B'}}],[master],tags);
  assert.equal(panel.statusId,'B.RUN');
  assert.equal(panel.faultId,'B.FAULT');
  assert.equal(panel.commandId,'B.CMD');
  assert.equal(panel.fields.find(f=>f.tagId==='B.CMD').role,'switch');
});

test('alarm rows respect device membership and prioritize live events over stale copies',()=>{
  const [panel]=panelsFor([fan],[],tags);
  const active={id:'live',tagId:'F.FAULT'};
  const events=deviceAlarms(panel,[active,{id:'unrelated',tagId:'F2.CURRENT'}],
    [{...active,clearedAt:'earlier'},{id:'recovered',tagId:'ROOM.TEMP',clearedAt:'now'}]);
  assert.deepEqual(events.map(e=>e.id),['live','recovered']);
  assert.equal(events[0],active);
});

function machine(type,point,fault,online=true,extra={}) {
  const node={type,id:'item',width:180,height:150,tagId:'status',props:{label:machines[type].label,...extra}};
  if (fault) node.props.faultTagId='fault';
  return renderToStaticMarkup(React.createElement(RuntimeMode.Provider,{value:{display:true,online}},
    React.createElement(PreviewPoints.Provider,{value:{status:point,fault}},
      React.createElement(SymbolRenderer,{node,interactive:false}))));
}

test('eight industrial symbols and device presets share read-only status bindings',()=>{
  assert.equal(machineTypes.length,8);
  for (const type of machineTypes) {
    const item=SYMBOL_PALETTE.find(n=>n.type===type);
    assert.equal(item.drawer,'industrial');
    assert.equal(item.subGroup,machines[type].group);
    const master=presets.find(t=>t.id==='standard-'+type);
    const nodes=resolveNodes({props:{device:'Workshop.D2'},name:'二号'},master);
    assert.equal(nodes[0].type,type);
    assert.equal(nodes[0].tagId,'Workshop.D2.'+machines[type].signal.split('.')[1]);
    nodes[0].props.faultTagId='Workshop.D2.FAULT';
    assert.deepEqual(new Set(deviceSubscriptions(nodes,[])),new Set([nodes[0].tagId,'Workshop.D2.FAULT']));
    assert.equal(writesFor(nodes).size,0);
    const [panel]=panelsFor(nodes,[],[{id:nodes[0].tagId,dataType:'bool',writable:true}]);
    assert.equal(panel.fields[0].role,'monitor');
    assert.equal(mapNode(nodes[0],id=>'copy.'+id,s=>s).props.faultTagId,'copy.Workshop.D2.FAULT');
  }
});

test('machines animate only on valid running feedback and honour static mode',()=>{
  for(const type of machineTypes) {
    const motion=/machine-(spin|belt)/;
    const running=machine(type,p(true),p(false));
    assert.match(running,/data-state="on"/);
    assert.ok(running.includes(machines[type].on));
    assert.equal(motion.test(running),machines[type].motion!=='none');
    assert.doesNotMatch(running,/<button|<input/);
    assert.doesNotMatch(machine(type,p(true),p(false),true,{motion:'still'}),motion);
    const stopped=machine(type,p(false));
    assert.ok(stopped.includes(machines[type].off));
    assert.doesNotMatch(stopped,motion);
    assert.match(machine(type,p(true),p(true)),/data-state="fault"/);
    assert.doesNotMatch(machine(type,p(true),p(true)),motion);
    for(const invalid of [machine(type,p(1)),machine(type,undefined),machine(type,p(true,'bad')),
      machine(type,p(true),p(false,'uncertain')),machine(type,p(true),p(true),false)]) {
      assert.match(invalid,/data-state="unknown"/);
      assert.doesNotMatch(invalid,motion);
    }
  }
});

test('breaker cannot show open feedback on disconnect or invalid position',()=>{
  assert.match(machine('breaker',p(false)),/分闸/);
  assert.match(machine('breaker',p(true)),/合闸/);
  for (const html of [machine('breaker',p(false),undefined,false),machine('breaker',p(false,'bad'))]) {
    assert.doesNotMatch(html,/分闸|合闸/);
    assert.match(html,/>\?<\/text>/);
  }
});

test('workshop template maps boolean states and persists card style per machine',()=>{
  const template=templates.find(t=>t.id==='workshop');
  const tags=machineTypes.map(t=>({id:machines[t].signal,dataType:'bool'}));
  const mapping=suggestedMapping(template,tags);
  assert.equal(Object.keys(mapping).length,8);
  const layout=buildLayout(template,mapping,'new','jade');
  for(const type of machineTypes){
    const device=layout.content.nodes.find(n=>n.type===type);
    assert.equal(device.props.showPanel,true);
    assert.equal(device.tagId,machines[type].signal);
    assert.equal(device.props.accentColor,palette('jade').accents[0]);
  }
  assert.deepEqual(suggestedMapping(template,tags.map(t=>({...t,dataType:'float'}))),{});
});

test('theme changes respect custom colours, states and point mappings',()=>{
  const template=templates[0];
  const layout=buildLayout(template,{ 'PIPE.PRESSURE':'A' },'总览','jade');
  const custom=layout.content.nodes.find(n=>n.type==='trend');
  custom.props.lineColor='#abcd12';
  const result=switchTheme(layout,'graphite');
  assert.equal(result.background,palette('graphite').background);
  assert.equal(result.content.theme,'graphite');
  assert.equal(result.content.nodes.find(n=>n.type==='metric').props.accentColor,palette('graphite').accents[0]);
  assert.equal(result.content.nodes.find(n=>n.type==='status_grid').props.accentColor,'#34d399');
  assert.equal(result.content.nodes.find(n=>n.type==='trend').props.lineColor,'#abcd12');
  assert.equal(result.content.nodes.find(n=>n.type==='trend').tagId,'A');
  assert.equal(layout.content.theme,'jade');
  assert.equal(palette('constructor'),palette());
});

test('overlapping live snapshots remain bounded through 24 hours of synthetic samples',()=>{
  const series=new LiveSeries();
  const day=86400000;
  for(let ts=0;ts<day;ts+=1000) {
    const batch=Array.from({length:11},(_,i)=>({ts:ts+i*100,val:i}));
    series.append(batch);
    if (ts%3600000===0) assert.ok(series.snapshot(ts+1000,900).length<=8192);
  }
  series.append([{ts:day,val:45}]);
  const recent=series.snapshot(day,900);
  assert.equal(recent.length,8192);
  assert.equal(recent.at(-1).val,45);
  assert.equal(series.snapshot(day,30).length,301);
  assert.equal(series.snapshot(day+901000,900).length,0);
});

test('routed and straight pipes distinguish flow, stop, steady direction and lost quality',()=>{
  const render=(props,point)=>renderToStaticMarkup(React.createElement(RuntimeMode.Provider,{value:{display:true,online:true}},
    React.createElement(PreviewPoints.Provider,{value:{a:point}},
      React.createElement(SymbolRenderer,{node:{type:'pipe',width:200,height:20,tagId:'a',props},interactive:false}))));
  for (const pathPoints of [undefined,[{x:0,y:.5},{x:1,y:.5}]]) {
    assert.match(render({pathPoints},p(true)),/animate-pipe-forward/);
    assert.match(render({pathPoints,flowDirection:'reverse'},p(true)),/animate-pipe-reverse/);
    assert.match(render({pathPoints},p(false)),/data-flow="idle"/);
    assert.match(render({pathPoints},p(true,'bad')),/data-flow="unknown"/);
    assert.doesNotMatch(render({pathPoints},p(true,'bad')),/animate-pipe/);
    const steady=render({pathPoints,flowStyle:'steady'},p(true));
    assert.doesNotMatch(steady,/animate-pipe/);
    assert.match(steady,/data-flow="active"/);
  }
});

test('pump interlock signal overrides the rotating impeller',()=>{
  const html=renderToStaticMarkup(React.createElement(RuntimeMode.Provider,{value:{display:true,online:true}},
    React.createElement(PreviewPoints.Provider,{value:{run:p(true),fault:p(true)}},
      React.createElement(SymbolRenderer,{node:{type:'pump',width:120,height:105,tagId:'run',props:{faultTagId:'fault'}},interactive:false}))));
  assert.match(html,/故障/);
  assert.doesNotMatch(html,/animate-impeller/);
});

test('aggregate ignores no missing measurements and counts actual zeroes',()=>{
  const rows = [p(11),p(0),p(-2)];
  for(const [op,value] of Object.entries({sum:9,avg:3,max:11,min:-2})) {
    assert.deepEqual(aggregate(rows,op),{result:value,valid:3});
    assert.equal(aggregate([...rows,undefined],op).result,null);
    assert.equal(aggregate([p(1),p(4,'bad')],op).result,null);
  }
  assert.equal(aggregate([], 'quality').result,null);
  assert.equal(aggregate([p(false),p(true),p(0,'uncertain'),p(null)],'quality').result,50);
  assert.equal(aggregate([p(true),p(false)],'active').result,1);
  assert.equal(aggregate([p(true),p(1)],'active').result,null);
  assert.equal(numericPoint(p('9007199254740993')),null);
  assert.equal(numericPoint(p('150')),150);
});

test('same point is counted once, including a duplicate in the primary binding',()=>{
  assert.deepEqual(pointIds({tagId:'x',props:{tagIds:['x','',null,'y','x']}}),['x','y']);
});

test('acknowledgement and physical recovery have independent counts',()=>{
  const alarms = ['active_acked','active_unacked','cleared_unacked','cleared_acked'].map(state=>({state,severity:'critical'}));
  assert.deepEqual(alarmCounts(alarms),{active:2,critical:2,unacked:2,recovered:1});
});

test('time positions match actual sampling times and gaps are not bridged',()=>{
  const input=[[-200,9],[0,0],[1000,1],[4000,3],[6000,null],[7000,5],[25000,6],[31000,8]].map(([ts,val])=>({ts,val}));
  const plot=plotSeries(input,30000,30,10000);
  assert.deepEqual(plot.lines.map(g=>g.length),[3,1,1]);
  assert.equal(plot.lines[0][2].x,4000/30);
  assert.equal(plot.low,0);
  assert.equal(plot.high,6);
  assert.equal(plotSeries(input,120000,30,10000),null);
  const stable=plotSeries([{ts:1,val:0}],1000,30,10000);
  assert.equal(stable.lines[0][0].y,50);
  assert.ok(stable.min<=-1 && stable.max>=1);
});

test('fresh samples replace duplicate archive timestamps, sorted, with bounded retention',()=>{
  assert.deepEqual(mergeSeries([{ts:2,val:4},{ts:1,val:2},{ts:3,val:1}],[{ts:2,val:8}],2),[{ts:2,val:8},{ts:3,val:1}]);
  assert.equal(mergeSeries([],Array.from({length:9500},(_,i)=>({ts:i,val:i})),0).length,8192);
});

test('template nodes are editable, inside the screen and reference selected points only',()=>{
  for (const template of templates) {
    const mapping = Object.fromEntries(template.slots.map((k,i)=>[k,'plant.'+i]));
    const {width,height,content:{nodes}}=buildLayout(template,mapping,'test');
    assert.equal(new Set(nodes.map(n=>n.id)).size,nodes.length);
    assert.deepEqual(new Set(deviceSubscriptions(nodes,[])),new Set(Object.values(mapping)));
    assert.equal(writesFor(nodes).size,0);
    for (const n of nodes) {
      assert.ok(n.x>=0 && n.y>=0 && n.width+n.x<=width && n.height+n.y<=height,n.name);
      assert.ok(SYMBOL_PALETTE.some(item=>item.type===n.type));
    }
    assert.deepEqual(deviceSubscriptions(buildLayout(template,{},'blank').content.nodes,[]),[]);
  }
  const remapped=mapNode({type:'stat_card',props:{tagIds:['a','b']}},s=>'x.'+s,s=>s);
  assert.deepEqual(remapped.props.tagIds,['x.a','x.b']);
});

test('automatic mapping checks exact name, type and engineering unit',()=>{
  const template=templates[0];
  const tags=[
    {id:'PIPE.FLOW',dataType:'float',unit:'m³/h'},
    {id:'TANK01.LEVEL',dataType:'float',unit:'mm'},
    {id:'PUMP01.RUN',dataType:'float',unit:''},
    {id:'PUMP02.RUN',dataType:'bool',unit:''},
    {id:'PIPE.PRESSURE',dataType:'float',unit:''},
  ];
  assert.deepEqual(suggestedMapping(template,tags),{'PIPE.FLOW':'PIPE.FLOW','PUMP02.RUN':'PUMP02.RUN'});
  assert.equal(slotInfo('FEED01.KW').accepts({dataType:'float',unit:'kWh'}),false);
});

test('all five dashboard widgets handle disconnection, previews use the supplied values',()=>{
  function render(type,online) {
    const props=SYMBOL_PALETTE.find(item=>item.type===type).defaultProps;
    return renderToStaticMarkup(React.createElement(RuntimeMode.Provider,{value:{online,display:true}},
      React.createElement(PreviewPoints.Provider,{value:{a:p(24),b:p(18)}},
        React.createElement(SymbolRenderer,{node:{type,id:'t',width:420,height:220,props:{...props,tagIds:['a','b']}},interactive:false}))));
  }
  for(const type of widgetTypes) assert.match(render(type,false),/数据中断/);
  assert.match(render('stat_card',true),/42.0/);
  assert.match(render('status_grid',true),/未知/);
});
