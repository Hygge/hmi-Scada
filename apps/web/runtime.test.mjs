import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('.', import.meta.url)), configFile: false,
  server: {middlewareMode: true, ws: false, hmr: false, watch: null},
  optimizeDeps: {noDiscovery: true}, esbuild: {jsx: 'automatic'},
});
after(() => vite.close());
const load = path => vite.ssrLoadModule('/src/' + path);
const {fitCanvas, displaySettings, rotationPause} = await load('components/runtime/display.ts');
const {RuntimeMode} = await load('components/runtime/RuntimeCanvas.tsx');
const {PreviewPoints, SymbolRenderer} = await load('components/symbols/SymbolRenderer.tsx');
const {ScadaWsClient} = await load('transport/wsClient.ts');
const {platform} = await load('platform/adapter.ts');
const {useTagStore} = await load('stores/useTagStore.ts');

test('auto fit scales up to 4K and down to small portrait windows without clipping', () => {
  const screen = {width:1280, height:760};
  for (const [w,h] of [[3840,2076], [1920,1029], [1366,732], [210,560], [1600,180]]) {
    const k = fitCanvas(screen,w,h);
    assert.ok(Math.abs(1280*k-w)<.001 || Math.abs(760*k-h)<.001);
    assert.ok(1280*k<=w+.001 && 760*k<=h+.001);
  }
  assert.ok(fitCanvas(screen,3840,2076)>2.7);
});

test('rotation requires opt-in and pauses for unavailable data or active unacknowledged critical alarms', () => {
  assert.deepEqual(displaySettings('?interval=5'), {display:false,seconds:0});
  assert.deepEqual(displaySettings('?display=1&interval=1'), {display:true,seconds:0});
  assert.deepEqual(displaySettings('?display=1&interval=30'), {display:true,seconds:30});
  const critical = {severity:'critical', state:'active_unacked'};
  assert.ok(rotationPause(false,2,[]));
  assert.ok(rotationPause(true,1,[]));
  assert.ok(rotationPause(true,2,[critical]));
  assert.equal(rotationPause(true,2,[{...critical,state:'active_acked'}]),'');
  assert.equal(rotationPause(true,2,[{...critical,severity:'warning'}]),'');
});

const good = {tagId:'p', quality:'good', value:true, ts:'2026-01-01T00:00:00Z'};
function symbol(type, point, online=true, display=true) {
  const node = {id:'n',type,width:150,height:70,name:'设备',props:{clickable:true},tagId:'p'};
  return renderToStaticMarkup(React.createElement(RuntimeMode.Provider, {value:{display,online}},
    React.createElement(PreviewPoints.Provider,{value:{p:point}},
      React.createElement(SymbolRenderer,{node,interactive:!display}))));
}

test('offline, missing and stale points never show normal state, zero or running animation', () => {
  assert.match(symbol('indicator',undefined),/未采样/);
  assert.match(symbol('indicator',{...good,value:null}),/无有效值/);
  assert.match(symbol('indicator',{...good,value:false}),/正常/);
  assert.match(symbol('indicator',{...good,quality:'bad',details:{reason:'stale'}}),/数据过期/);
  assert.match(symbol('pump',good),/animate-impeller/);
  assert.doesNotMatch(symbol('pump',good,false),/animate-impeller|运行/);
  assert.doesNotMatch(symbol('pipe',good,false),/animate-pipe/);
  assert.doesNotMatch(symbol('alarm_table',good,false),/当前无活动报警/);
  assert.match(symbol('value_card',{...good,quality:'uncertain'}),/质量不确定/);
});

test('display suppresses control inputs, navigation and administrative widgets', () => {
  for (const type of ['control_button','numeric_input','dropdown','nav_button','popup_button','permission_manager','log_manager']) {
    assert.doesNotMatch(symbol(type,good),/<button|<select|<input/);
  }
  assert.match(symbol('control_button',good,true,false),/<button/);
  assert.doesNotMatch(symbol('control_button',good,false,false),/<button/);
});

test('bad measurements interrupt the trend and cannot become a replacement zero', () => {
  const {applyBatch} = useTagStore.getState();
  applyBatch([{...good,value:5}, {...good,value:0,quality:'bad'}]);
  assert.equal(useTagStore.getState().trends.p,undefined);
  applyBatch([{...good,value:7}]);
  assert.deepEqual(useTagStore.getState().trends.p.map(p=>p.val),[7]);
});

test('clock is shared, pauses when hidden and is released after the final consumer',async t=>{
  const {subscribeDisplayTick}=await load('components/runtime/displayClock.ts');
  const doc=Object.assign(new EventTarget(),{hidden:false});
  const timers=new Map();
  let next=0;
  globalThis.document=doc;
  globalThis.window={setInterval:fn=>{timers.set(++next,fn);return next;},clearInterval:id=>timers.delete(id)};
  t.after(()=>{delete globalThis.document;delete globalThis.window;});
  let calls=0;
  const off=Array.from({length:100},()=>subscribeDisplayTick(()=>calls++));
  assert.equal(timers.size,1);
  assert.equal(calls,100);
  doc.hidden=true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(timers.size,0);
  doc.hidden=false;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(calls,200);
  off.forEach(fn=>fn());
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(timers.size,0);
  assert.equal(calls,200);
});

test('duplicate timestamps replace a sample and a long burst stays bounded',()=>{
  const {applyBatch}=useTagStore.getState();
  const batch=Array.from({length:5000},(_,i)=>({...good,tagId:'burst',ts:new Date(i*1000).toISOString(),value:i}));
  applyBatch(batch);
  applyBatch([{...batch.at(-1),value:6},batch[1]]);
  const samples=useTagStore.getState().trends.burst;
  assert.equal(samples.length,90);
  assert.equal(samples.at(-1).val,6);
  assert.equal(samples.at(-2).val,4998);
});

test('heartbeat accepts quiet connections, detects silent stalls and resubscribes before recovery', async t => {
  const sockets = [], states = [], timers = new Map(), received = [];
  const events = new EventTarget();
  let now = 1000, next = 0, finish;
  const schedule = (fn, delay) => {timers.set(++next,{fn,delay}); return next;};
  const run = delay => {
    const item = [...timers.values()].find(timer => timer.delay === delay);
    assert.ok(item, 'expected timer ' + delay);
    item.fn();
  };
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(){sockets.push(this);}
    send(packet){this.sent.push(JSON.parse(packet));}
    message(op,points){this.onmessage({data:JSON.stringify({op,points})});}
    close(){this.readyState=3;}
  }
  const old = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  globalThis.window = Object.assign(events, {setInterval:schedule,setTimeout:schedule,
    clearInterval:id=>timers.delete(id),clearTimeout:id=>timers.delete(id)});
  t.after(()=>{globalThis.WebSocket=old;delete globalThis.window;});
  t.mock.method(platform,'getWsUrl',()=> 'ws://localhost/ws');
  t.mock.method(Date,'now',()=>now);
  let refreshCount=0;
  const client = new ScadaWsClient(points=>received.push(...points),s=>states.push(s),()=>{},'project',
    ()=>new Promise(resolve=>{refreshCount++;finish=resolve;}));
  client.setSubscriptions(['p']);
  client.connect();
  const first=sockets[0];
  first.onopen();
  first.message('ready');
  assert.equal(states.at(-1),'syncing');
  for(let i=0;i<100;i++) first.message('refresh');
  assert.equal(refreshCount,1);
  finish();
  await Promise.resolve();
  assert.equal(refreshCount,2);
  assert.equal(states.at(-1),'syncing');
  finish();
  await Promise.resolve();
  assert.equal(states.at(-1),'connected');
  for (let i=0;i<5;i++){
    now+=5000;run(5000);
    assert.equal(first.sent.at(-1).op,'ping');
    first.message('pong');
  }
  now+=15000;run(5000);
  assert.equal(states.at(-1),'timeout');
  first.message('batch',[good]);
  first.onclose({code:1006});
  assert.equal(received.length,0);
  run(1000);
  const second=sockets[1];
  second.onopen();
  assert.deepEqual(second.sent[1],{op:'subscribe',tagIds:['p']});
  second.message('ready');
  second.message('snapshot',[good]);
  assert.equal(received.length,1);
  assert.equal(states.at(-1),'syncing');
  finish();
  await Promise.resolve();
  assert.equal(states.at(-1),'connected');
  let unauthorized=false;
  events.addEventListener('scada:unauthorized',()=>{unauthorized=true;});
  second.onclose({code:4003});
  assert.ok(unauthorized);
  assert.equal(timers.size,0);
  client.disconnect();
});
