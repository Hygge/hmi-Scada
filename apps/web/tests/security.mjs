// Run from apps/web using node --test tests/security.mjs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const vite = await createServer({
  configFile: false, appType:'custom', esbuild:{jsx:'automatic'},
  server: {middlewareMode:true, hmr:false, watch:null},
  optimizeDeps: {noDiscovery:true},
});
after(async () => vite.close());

const api = await vite.ssrLoadModule('/src/transport/api.ts');
const {SecurityCenter} = await vite.ssrLoadModule('/src/components/security/SecurityCenter.tsx');
const {RoleManager,PasswordForm} = await vite.ssrLoadModule('/src/components/security/RoleManager.tsx');
const {connection} = api;
const viewer = {
  name:'worker',role:'viewer',customRoles:['duty'],permissions:['write'],hasPassword:true,
  projects:['p1'],projectWrites:{p1:['t1']},writeTags:null,managed:true,enabled:true,
};
const admin = {...viewer,name:'chief',role:'admin',customRoles:[],projects:null,projectWrites:null};
const render = (component,props) => renderToStaticMarkup(React.createElement(component,props));

test('write permission is intersected with project and tag grants', () => {
  connection.user=viewer;
  connection.projectId='p1';
  assert.equal(api.canWrite('t1'),true);
  assert.equal(api.canWrite('t2'),false);
  connection.projectId='p2';
  assert.equal(api.canWrite('t1'),false);
  connection.projectId='p1';
  connection.user={...viewer,permissions:[]};
  assert.equal(api.canWrite('t1'),false);
  assert.equal(api.canManageUsers({...admin,projects:['p1']}),false);
});

test('management tabs and password form follow identity', () => {
  globalThis.window={__SCADA_SERVER_URL__:'https://example.test'};
  connection.user=viewer;
  const personal=render(SecurityCenter,{projects:[]});
  assert.match(personal,/我的权限/);
  assert.doesNotMatch(personal,/角色管理|新建用户/);
  assert.match(render(PasswordForm,{target:viewer}),/当前密码/);
  connection.user=admin;
  const html=render(SecurityCenter,{projects:[]});
  assert.match(html,/角色管理/);
  assert.match(html,/新建用户/);
  assert.doesNotMatch(render(PasswordForm,{target:viewer}),/当前密码/);
  const roles=render(RoleManager,{roles:[{name:'duty',description:'',permissions:['write']}],users:[viewer]});
  assert.match(roles,/写入变量/);
  assert.match(roles,/worker/);
  assert.match(roles,/请先解除用户关联/);
  delete globalThis.window;
});

test('short-lived credentials stay bound to one server and expire', async () => {
  const data = new Map();
  globalThis.sessionStorage = {
    getItem:key=>data.get(key), setItem:(key,value)=>data.set(key,value), removeItem:key=>data.delete(key),
  };
  globalThis.window={__SCADA_SERVER_URL__:'https://example.test'};
  try {
    api.rememberSession('temporary',3600);
    assert.equal(api.savedSession(),'temporary');
    window.__SCADA_SERVER_URL__='http://intranet.example.test';
    assert.equal(api.savedSession(),undefined);
    await assert.rejects(api.scadaApi.passwordLogin('worker','fake'),/HTTPS/);
    window.__SCADA_SERVER_URL__='http://127.0.0.1:8080';
    assert.ok(api.passwordTransport());
    api.rememberSession('temporary',-1);
    assert.equal(api.savedSession(),undefined);
  } finally {
    delete globalThis.window;
    delete globalThis.sessionStorage;
  }
});

test('role editor renders project scope and disabled navigation never opens a missing target',async()=>{
  const {ScreenAccessEditor}=await vite.ssrLoadModule('/src/components/security/ScreenAccessEditor.tsx');
  const {SymbolRenderer}=await vite.ssrLoadModule('/src/components/symbols/SymbolRenderer.tsx');
  const editor=render(ScreenAccessEditor,{projects:[{id:'p1',name:'Pump'}],value:{p1:{}}});
  assert.match(editor,/Pump · 已配置/);
  assert.match(editor,/限制本工程画面/);
  const node={id:'nav',type:'nav_button',name:'next',props:{targetScreenId:'page2'}};
  const renderButton=(interactive,ids)=>render(SymbolRenderer,{node,interactive,accessibleScreens:new Set(ids)});
  assert.match(renderButton(true,['page1']),/disabled/);
  assert.match(renderButton(false,['page2']),/disabled/);
  assert.doesNotMatch(renderButton(true,['page2']),/disabled/);
});

test('operation requests carry the project, screen and exact instance through confirmation',async()=>{
  const original=globalThis.fetch;
  globalThis.window={__SCADA_SERVER_URL__:'https://example.test',location:{href:'https://example.test/'}};
  connection.user={...viewer,restrictedProjects:['p1']};
  connection.projectId='p1';
  connection.authenticate('test-session');
  const source={screenId:'page1',nodeId:'泵/2 & 1'};
  const requests=[];
  globalThis.fetch=async (url,init)=>{
    requests.push([new URL(url),init.headers]);
    if (requests.length===1) return Response.json({confirmation:'key'},{status:428});
    return Response.json({});
  };
  try {
    assert.equal(api.restrictedScreens(),true);
    assert.equal(api.restrictedScreens('p2'),false);
    await api.scadaApi.writeTag('t1',true,undefined,true,source);
    await api.scadaApi.ackAlarm('alarm',undefined,source);
    assert.equal(requests.length,3);
    assert.equal(requests[1][1]['X-Scada-Confirm'],'key');
    for(const [url] of requests){
      assert.equal(url.searchParams.get('projectId'),'p1');
      assert.equal(url.searchParams.get('screenId'),source.screenId);
      assert.equal(url.searchParams.get('nodeId'),source.nodeId);
    }
  } finally {
    globalThis.fetch=original;
    delete globalThis.window;
  }
});
