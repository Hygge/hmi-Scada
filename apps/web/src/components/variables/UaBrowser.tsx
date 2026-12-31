import { useEffect, useMemo, useState } from 'react';
import { Folder, RefreshCw } from 'lucide-react';
import { scadaApi } from '../../transport/api';
import type { DeviceConfig, TagDefinition, TagDataType } from '../../types/scada';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';

interface Node {
  name:string; nodeId:string; variable:boolean; uaType:string|null; dataType:TagDataType|null;
  readable:boolean; writable:boolean; value:string|null; quality:string|null;
}
interface Props {
  device:DeviceConfig; projectId:string; rows:TagDefinition[]; group:string;
  add:(tags:TagDefinition[])=>void; close:()=>void;
}
const input='min-w-0 rounded border border-zinc-700 bg-black/20 px-2 py-1.5 text-zinc-100 outline-none focus:border-blue-500';
const root={name:'Objects',nodeId:'i=85'};

export function UaBrowser({device,projectId,rows,group,add,close}:Props) {
  const [trail,go]=useState([root]);
  const [parent,setParent]=useState(root.nodeId);
  const [search,filter]=useState('');
  const [nodes,show]=useState<Node[]>([]);
  const [chosen,choose]=useState(new Map<string,Node>());
  const [busy,loading]=useState(true);
  const [error,fail]=useState('');
  const [prefix,setPrefix]=useState(device.id+'_');
  const [groupName,setGroup]=useState(group);
  const [write,setWrite]=useState(false);
  const [preview,review]=useState(false);

  useEffect(()=>{
    const controller=new AbortController();
    const current=trail[trail.length-1];
    loading(true);show([]);fail('');filter('');setParent(current.nodeId);
    scadaApi.opcua<Node[]>('browse',{deviceId:device.id,config:device.config,nodeId:current.nodeId},controller.signal)
      .then(result=>{if(!controller.signal.aborted)show(result);})
      .catch(e=>{if(!controller.signal.aborted)fail(String(e));})
      .finally(()=>{if(!controller.signal.aborted)loading(false);});
    return ()=>controller.abort();
  },[device,trail]);

  const existing=useMemo(()=>new Set(rows.filter(t=>t.deviceId===device.id).map(t=>t.address)),[rows,device.id]);
  const visible=nodes.filter(n=>(n.name+' '+n.nodeId).toLowerCase().includes(search.toLowerCase()));
  const allowed=(n:Node)=>!!n.dataType && n.readable && !existing.has(n.nodeId);
  const available=visible.filter(allowed);
  const toggle=(list:Node[],checked:boolean)=>choose(prev=>{
    const next=new Map(prev);
    for(const n of list)if(checked)next.set(n.nodeId,n);else next.delete(n.nodeId);
    return next;
  });
  const draft=useMemo(()=>{
    const used=new Set(rows.map(t=>t.id));
    const result:TagDefinition[]=[];
    for(const n of chosen.values()){
      if(!n.dataType || existing.has(n.nodeId))continue;
      const base=(prefix+n.name).replace(/[^\p{L}\p{N}_]/gu,'_').slice(0,96)||'UA';
      let id=base;
      for(let i=2;used.has(id);i++)id=base+'_'+i;
      used.add(id);
      result.push({id,projectId,name:n.name,deviceId:device.id,groupName:groupName.trim(),scope:'external',address:n.nodeId,
        dataType:n.dataType,writable:write&&n.writable,unit:'',pollIntervalMs:0,acquisitionMode:'cov',byteOrder:'ABCD',
        udtName:null,minValue:null,maxValue:null,deadband:0,archive:false,description:''});
    }
    return result;
  },[rows,chosen,existing,prefix,groupName,write,device.id,projectId]);

  return <DialogSurface wide="full" title={'OPC UA · 节点浏览与批量导入　'+device.name} cancel={close}>
    <div className="space-y-3 p-5 text-xs text-zinc-300">
      <div className="flex flex-wrap items-center gap-2">
        {trail.map((t,i)=><button key={i} className="text-blue-300 hover:underline" onClick={()=>{review(false);go(trail.slice(0,i+1));}}>{i?' / ':''}{t.name}</button>)}
        <span className="ml-auto text-zinc-500">{String(device.config.endpoint)}</span>
      </div>
      {!preview && <form className="flex gap-2" onSubmit={e=>{e.preventDefault();go([root,{name:parent,nodeId:parent.trim()}]);}}>
        <input aria-label="父节点 NodeId" className={input+' flex-1'} required value={parent} onChange={e=>setParent(e.target.value)}/>
        <button className={dialogCancel}>跳转</button>
        <button type="button" title="刷新节点" className={dialogCancel} onClick={()=>go([...trail])}><RefreshCw size={14}/></button>
        <input type="search" className={input+' w-56'} value={search} onChange={e=>filter(e.target.value)} placeholder="搜索名称或 NodeId"/>
      </form>}
      <div className="h-[min(42vh,420px)] overflow-auto rounded-lg border border-zinc-700 bg-black/10">
        {preview?<table className="w-full text-left [&_td]:p-2 [&_th]:p-2">
          <thead className="sticky top-0 bg-zinc-800"><tr><th>变量 ID</th><th>名称</th><th>NodeId</th><th>类型</th><th>权限</th></tr></thead>
          <tbody>{draft.map(t=><tr key={t.id} className="border-t border-zinc-800"><td>{t.id}</td><td>{t.name}</td><td>{t.address}</td><td>{t.dataType}</td><td>{t.writable?'读写':'只读'}</td></tr>)}</tbody>
        </table>:<table className="w-full text-left [&_td]:p-2 [&_th]:p-2">
          <thead className="sticky top-0 bg-zinc-800"><tr>
            <th><input type="checkbox" aria-label="全选可导入变量" checked={available.length>0&&available.every(n=>chosen.has(n.nodeId))} disabled={!available.length} onChange={e=>toggle(available,e.target.checked)}/></th>
            <th>节点名称</th><th>NodeId</th><th>类型</th><th>值</th><th>质量</th><th>访问</th>
          </tr></thead>
          <tbody>{visible.map(n=><tr key={n.nodeId} className="border-t border-zinc-800 hover:bg-blue-500/5">
            <td>{n.variable && <input type="checkbox" aria-label={n.name} disabled={!allowed(n)} checked={chosen.has(n.nodeId)} onChange={e=>toggle([n],e.target.checked)}/>}</td>
            <td><button className="flex items-center gap-2 text-blue-200 hover:underline" title="查看子节点" onClick={()=>go([...trail,n])}>{!n.variable&&<Folder size={15}/>}{n.name}</button></td>
            <td className="max-w-xs break-all font-mono text-zinc-400">{n.nodeId}</td><td>{n.uaType==='Null'?'非标量或未知':n.uaType}</td>
            <td className="max-w-40 truncate">{n.value}</td><td className={n.quality?.startsWith('Good')?'text-emerald-400':'text-amber-300'}>{n.quality}</td>
            <td>{!n.variable?'目录':existing.has(n.nodeId)?'已添加':!n.readable?'不可读':!n.dataType?'不支持':n.writable?'读写':'只读'}</td>
          </tr>)}</tbody>
        </table>}
        {!preview && !visible.length && <p className={'p-10 text-center '+(error?'text-rose-300':'text-zinc-400')}>{error||(busy?'正在读取节点和权限…':'未找到子节点')}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label>变量 ID 前缀　<input className={input} value={prefix} onChange={e=>setPrefix(e.target.value)}/></label>
        <label>变量组　<input className={input} value={groupName} onChange={e=>setGroup(e.target.value)}/></label>
        <label><input type="checkbox" checked={write} onChange={e=>setWrite(e.target.checked)}/> 允许写入服务器授权的节点</label>
      </div>
      <div className="flex items-center gap-3 border-t border-zinc-700 pt-3">
        <span className="mr-auto text-zinc-400">已选 {draft.length} 项 · 重名自动编号，加入点表后请保存</span>
        <button className={dialogCancel} onClick={()=>{choose(new Map());review(false);}}>清空选择</button>
        <button className={dialogCancel} onClick={close}>取消</button>
        {preview && <button className={dialogCancel} onClick={()=>review(false)}>继续选点</button>}
        <button className={dialogPrimary} disabled={!draft.length} onClick={()=>preview?add(draft):review(true)}>{preview?'加入点表':'预览导入'}</button>
      </div>
    </div>
  </DialogSurface>;
}
