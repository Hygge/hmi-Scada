import { useState } from 'react';
import { dialogs } from '../common/dialogs';
import { scadaApi } from '../../transport/api';
import type { DeviceConfig } from '../../types/scada';

interface Certificate { fingerprint:string; expires:string; subject:string; issuer:string }
interface Store { client:Certificate; der:string; trusted:Certificate|null; saved:boolean }
interface Endpoint {
  name:string; url:string; securityMode:string; securityPolicy:string;
  certificate:Certificate|null; identities:string[];
}
interface Discovery { servers:string[]; endpoints:Endpoint[] }
const policies=['Basic256Sha256','Aes128_Sha256_RsaOaep','Aes256_Sha256_RsaPss'];
const button='rounded-md border border-blue-400/25 bg-blue-500/10 px-3 py-1.5 text-blue-200 hover:bg-blue-500/20 disabled:opacity-40';

function Cert({title,cert}:{title:string;cert:Certificate}) {
  return <div className="min-w-0 rounded-md bg-black/20 px-3 py-2 leading-5">
    <b>{title}</b> · {cert.subject} · 有效至 {new Date(cert.expires).toLocaleDateString()}
    <div className="text-zinc-400">签发者 {cert.issuer}</div>
    <div className="break-all font-mono text-[11px] text-blue-200">SHA-256　{cert.fingerprint}</div>
  </div>;
}

export function OpcUaFields({config,deviceId,field}:{config:DeviceConfig['config'];deviceId:string;field:string}) {
  const [endpoint,setEndpoint]=useState(String(config.endpoint ?? 'opc.tcp://localhost:4840'));
  const [mode,setMode]=useState(String(config.securityMode ?? 'SignAndEncrypt'));
  const [policy,setPolicy]=useState(String(config.securityPolicy ?? policies[0]));
  const [identity,setIdentity]=useState(String(config.identity ?? 'Anonymous'));
  const [username,setUsername]=useState(String(config.username ?? ''));
  const [password,setPassword]=useState('');
  const [found,setFound]=useState<Discovery>();
  const [store,setStore]=useState<Store>();
  const [busy,setBusy]=useState(false);
  const [message,report]=useState('');
  const [error,fail]=useState('');
  const selected=found?.endpoints.find(e=>e.securityMode===mode && e.securityPolicy===policy);
  const peer=mode==='None'?null:selected?.certificate;
  function changeSecurity(value:string,p:string) {
    setMode(value);setPolicy(value==='None'?'None':p==='None'?policies[0]:p);
    if(value!=='SignAndEncrypt'){ setIdentity('Anonymous'); setPassword(''); }
    report('');fail('');
  }
  function changeEndpoint(value:string) {
    setEndpoint(value);setFound(undefined);report('');fail('');setPassword('');
  }

  async function action(op:string) {
    if(busy)return;
    report('');fail('');
    const fingerprint=op==='trust'?peer?.fingerprint:store?.trusted?.fingerprint;
    const payload={deviceId:deviceId.trim(),config:{endpoint:endpoint.trim(),securityMode:mode,securityPolicy:policy,
      identity:['test','credentials'].includes(op)?identity:'Anonymous',username:username.trim()},fingerprint};
    if(!payload.deviceId || payload.deviceId.includes('/')){fail('请先填写设备 ID');return;}
    setBusy(true);
    try {
      if(op==='trust' && !await dialogs.decide('请通过独立渠道核对服务器证书指纹后再信任。\n'+endpoint+'\nSHA-256 '+fingerprint,'信任服务器证书','已核对，信任'))return;
      if(op==='revoke' && !await dialogs.decide('该设备的加密会话将中断，同时清除已保存的密码。','撤销信任','撤销',true))return;
      if(op==='forget' && !await dialogs.decide('下次建立会话时需要重新保存密码。','清除本机密码','清除',true))return;
      if(op==='discover'){
        const result=await scadaApi.opcua<Discovery>(op,payload);
        setFound(result);report('发现 '+result.servers.length+' 个地址、'+result.endpoints.length+' 个端点');
      }else if(op==='test'){
        await scadaApi.opcua(op,payload);report('测试通过 · 会话建立成功');
      }else{
        if(op!=='certificates'){
          await scadaApi.opcua(op,op==='credentials'?{...payload,password}:payload);
          setPassword('');report('采集主机已更新');
        }
        setStore(await scadaApi.opcua<Store>('certificates',payload));
      }
    }catch(e){fail(String(e));}finally{setBusy(false);}
  }

  return <div className="col-span-full space-y-3">
    <div className="flex items-end gap-2">
      <label className="flex-1">服务器或发现服务地址<input name="endpoint" className={field} value={endpoint} required readOnly={busy} onChange={e=>changeEndpoint(e.target.value)}/></label>
      <button type="button" className={button+' h-8'} disabled={busy} onClick={()=>action('discover')}>发现服务器</button>
    </div>
    {found && <div className="space-y-1 rounded-md bg-black/15 p-2">
      {found.servers.filter(s=>s!==endpoint).map(s=><button key={s} className={button} type="button" disabled={busy} onClick={()=>changeEndpoint(s)}>{s} · 切换地址</button>)}
      <div className="max-h-40 overflow-y-auto">{[...found.endpoints].sort((a,b)=>Number(b.securityMode==='SignAndEncrypt')-Number(a.securityMode==='SignAndEncrypt')).map((ep,i)=>{
        const allowed=ep.securityMode==='None'?ep.securityPolicy==='None':policies.includes(ep.securityPolicy);
        return <button key={i} type="button" disabled={busy||!allowed} title={ep.url+' · '+ep.identities.join(' / ')}
          className={'flex w-full justify-between gap-3 rounded px-2 py-1.5 text-left hover:bg-zinc-700 disabled:opacity-40 '+(selected===ep?'bg-blue-500/20 text-blue-200':'')}
          onClick={()=>changeSecurity(ep.securityMode,ep.securityPolicy)}>
          <span>{ep.name} · {ep.securityMode} / {ep.securityPolicy}</span><span>{allowed?ep.identities.filter(v=>v==='Anonymous'||(v==='UserName'&&ep.securityMode==='SignAndEncrypt')).join(' · '):'不支持'}</span>
        </button>;
      })}</div>
    </div>}
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      <label>安全模式<select className={field} name="securityMode" value={mode} onChange={e=>changeSecurity(e.target.value,policy)}>
        <option value="SignAndEncrypt">签名并加密</option><option value="Sign">仅签名</option><option value="None">无安全保护</option>
      </select></label>
      <label>安全策略<select className={field} name="securityPolicy" value={policy} onChange={e=>changeSecurity(mode,e.target.value)}>
        {(mode==='None'?['None']:policies).map(p=><option key={p}>{p}</option>)}
      </select></label>
      <label>身份认证<select className={field} name="identity" value={identity} onChange={e=>{setIdentity(e.target.value);setPassword('');report('');}}>
        <option value="Anonymous">匿名</option><option disabled={mode!=='SignAndEncrypt'} value="UserName">用户名和密码</option>
      </select></label>
      <label>默认采样周期 (ms)<input name="pollMs" type="number" className={field} required min={10} max={86400000} defaultValue={Number(config.pollMs ?? 500)}/></label>
    </div>
    {mode==='None' && <p className="text-amber-300">无签名和加密，无法验证对端身份。仅用于隔离测试环境。</p>}
    {mode!=='None' && found && !selected && <p className="text-amber-300">请选择服务器支持的端点。</p>}
    {peer && <Cert title="服务器证书" cert={peer}/>}
    <div className="flex flex-wrap items-center gap-2">
      {peer && peer.fingerprint!==store?.trusted?.fingerprint && <button className={button} type="button" disabled={busy} onClick={()=>action('trust')}>核对并信任</button>}
      <button className={button} type="button" disabled={busy} onClick={()=>action('certificates')}>证书管理</button>
      {store && <a className={button} download="SCADA-Client.der" href={'data:application/octet-stream;base64,'+store.der}>导出客户端公钥证书</a>}
      {store?.trusted && <button className={button} type="button" disabled={busy} onClick={()=>action('revoke')}>撤销信任</button>}
      {store?.saved && <button className={button} type="button" disabled={busy} onClick={()=>action('forget')}>清除密码</button>}
    </div>
    {store?.trusted && <Cert title="已信任" cert={store.trusted}/>}
    {store && <Cert title="本机客户端" cert={store.client}/>}
    {identity==='UserName' && <div className="flex items-end gap-2">
      <label className="flex-1">用户名<input className={field} name="username" required value={username} onChange={e=>{setUsername(e.target.value);report('');}}/></label>
      <label className="flex-1">本机密码<input type="password" autoComplete="new-password" placeholder="单独保存，不随工程导出" className={field} value={password} onChange={e=>setPassword(e.target.value)}/></label>
      <button className={button} disabled={busy||!password||!username.trim()} type="button" onClick={()=>action('credentials')}>保存密码</button>
    </div>}
    <div className="flex items-center gap-3">
      <button type="button" className={button} disabled={busy||!!password} onClick={()=>action('test')}>测试连接</button>
      <span className="break-all text-zinc-400" role="status">{busy?'正在连接采集主机…':error?<span className="text-rose-300">{error}</span>:message||'证书和密码按工程、设备 ID 在采集主机立即生效。'}</span>
    </div>
    <input type="hidden" name="uaBusy" value={busy?'1':''}/>
    <input type="hidden" name="pendingPassword" value={password?'1':''}/>
  </div>;
}
