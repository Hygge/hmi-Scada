import type {Project} from '../../types/scada';
import { ScreenAccessEditor } from './ScreenAccessEditor';
import { useState } from 'react';
import { connection, forgetSession, permissionLabels, scadaApi, type CustomRole, type Permission, type SessionUser } from '../../transport/api';

const button = 'rounded border border-zinc-600 bg-zinc-800 px-3 py-2 hover:bg-zinc-700 disabled:opacity-40';
const field = 'rounded border border-zinc-700 bg-zinc-950 px-3 py-2';
const primary = 'rounded bg-blue-600 px-4 py-2 text-white hover:bg-blue-500 disabled:opacity-40';

export function RoleManager({roles, users, refresh, busy, setBusy, projects}: {
  projects:Project[];
  roles: CustomRole[]; users: SessionUser[]; refresh: () => Promise<void>; busy: boolean; setBusy: (busy: boolean) => void;
}) {
  const [draft,setDraft] = useState<CustomRole>();
  const [creating,setCreating] = useState(false);
  const [error,setError] = useState('');
  const [filter,setFilter] = useState('');
  const edit = (role?:CustomRole) => {
    setCreating(!role);
    setDraft(role ?? {name:'',description:'',permissions:[]});
    setError('');
  };
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await action(); setDraft(undefined); await refresh(); }
    catch(e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <div className="min-h-0 flex-1 overflow-auto p-5">
    {error && <p role="alert" className="mb-3 text-red-300">{error}</p>}
    {draft ? <form onSubmit={e => {
      e.preventDefault();
      void run(() => scadaApi.saveRole({...draft,name:draft.name.trim()},creating));
    }}>
      <fieldset disabled={busy} className="mx-auto max-w-4xl space-y-4">
        <h3 className="text-base font-semibold">{creating ? '新建角色' : '编辑角色'}</h3>
        <label className="grid gap-2">角色名称<input className={field} required disabled={!creating} maxLength={48} value={draft.name}
          placeholder="例如 夜班班长" onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
        <label className="grid gap-2">说明<input className={field} maxLength={200} value={draft.description}
          onChange={e=>setDraft({...draft,description:e.target.value})}/></label>
        <div className="grid grid-cols-2 gap-2">
          {(Object.keys(permissionLabels) as Permission[]).map(key => <label key={key} className="flex gap-3 rounded border border-zinc-700 p-3">
            <input type="checkbox" checked={draft.permissions.includes(key)} onChange={e=>setDraft({...draft,
              permissions:e.target.checked ? [...draft.permissions,key] : draft.permissions.filter(x=>x!==key)})}/>
            {permissionLabels[key]}
          </label>)}
        </div>
        <p className="leading-6 text-zinc-400">角色权限取并集。配方下发还需要变量写入权限和对应点位授权。角色不授予用户管理权。修改角色会使关联用户的密码会话失效，恢复写入权限后原点位授权仍适用。</p>
        <ScreenAccessEditor projects={projects} value={draft.screenAccess??{}} change={screenAccess=>setDraft({...draft,screenAccess})}/>
        <div className="flex justify-end gap-3">
          <button type="button" className={button} onClick={()=>{setDraft(undefined);setError('');}}>取消</button>
          <button className={primary} disabled={!draft.name.trim()}>保存角色</button>
        </div>
      </fieldset>
    </form> : <>
      <div className="mb-4 flex items-center justify-between">
        <input className={field} placeholder="搜索自定义角色" value={filter} onChange={e=>setFilter(e.target.value)}/>
        <button className={primary} disabled={busy} onClick={()=>edit()}>新建角色</button>
      </div>
      <p className="mb-4 text-zinc-400">查看员、操作员和管理员为内置角色。可在用户管理中为每个账号附加多个自定义角色。</p>
      <table className="w-full text-left"><thead className="bg-zinc-800">
        <tr>{['自定义角色','操作权限','关联用户','操作'].map(title=><th className="p-3" key={title}>{title}</th>)}</tr>
      </thead><tbody>{roles.filter(r=>r.name.toLowerCase().includes(filter.trim().toLowerCase())).map(r=>{
        const members=users.filter(u=>u.customRoles.includes(r.name));
        return <tr key={r.name} className="border-b border-zinc-800">
          <td className="max-w-56 break-all p-3">{r.name}<div className="mt-1 text-zinc-400">{r.description}</div></td>
          <td className="max-w-sm p-3 leading-6">{r.permissions.map(p=>permissionLabels[p]).join('、') || '无附加权限'}
            {Object.entries(r.screenAccess??{}).map(([id,screens])=><p className="break-all text-sky-300" key={id}>
              {projects.find(p=>p.id===id)?.name??id} · {Object.keys(screens).length} 个可访问画面
            </p>)}</td>
          <td className="max-w-52 break-all p-3">{members.map(u=>u.name).join('、') || '无'}</td>
          <td className="whitespace-nowrap p-3"><button className="mr-4 text-blue-300" disabled={busy} onClick={()=>edit(r)}>编辑</button>
            <button className="text-red-300 disabled:opacity-40" disabled={!!members.length || busy}
              title={members.length?'请先解除用户关联':'删除角色'} onClick={()=>void run(()=>scadaApi.removeRole(r.name))}>删除</button></td>
        </tr>;
      })}</tbody></table>
      {!roles.length && <p className="p-12 text-center text-zinc-400">暂无自定义角色</p>}
    </>}
  </div>;
}

export function PasswordForm({target,busy,setBusy,close,refresh}: {
  target: SessionUser; busy:boolean; setBusy:(value:boolean)=>void; close:()=>void; refresh:()=>Promise<void>;
}) {
  const own = target.name === connection.user?.name;
  const [old,setOld]=useState('');
  const [password,setPassword]=useState('');
  const [repeat,setRepeat]=useState('');
  const [error,setError]=useState('');
  async function submit() {
    if(password!==repeat) {setError('两次输入的密码不一致');return;}
    setBusy(true);
    setError('');
    try {
      await scadaApi.updatePassword(target.name,password,own ? old : undefined);
      if(own) {forgetSession(); location.reload();return;}
      close();
      await refresh();
    } catch(e) {setError(String(e));}
    finally {setBusy(false);}
  }
  return <form className="m-auto w-full max-w-md p-5" onSubmit={e=>{e.preventDefault();void submit();}}>
    <fieldset disabled={busy} className="grid gap-4">
      <h3 className="break-all text-base font-semibold">{own?'修改密码':'设置密码'} · {target.name}</h3>
      {own && <input type="password" required className={field} autoComplete="current-password" placeholder="当前密码" value={old} onChange={e=>setOld(e.target.value)}/>}
      <input type="password" required minLength={12} className={field} autoComplete="new-password" placeholder="新密码，至少 12 个字符" value={password} onChange={e=>setPassword(e.target.value)}/>
      <input type="password" required className={field} autoComplete="new-password" placeholder="再次输入新密码" value={repeat} onChange={e=>setRepeat(e.target.value)}/>
      <p className="leading-5 text-amber-300">保存后该账号的所有会话和个人令牌都会失效，请用新密码重新登录。</p>
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <div className="flex justify-end gap-3"><button className={button} type="button" onClick={close}>取消</button><button className={primary}>保存密码</button></div>
    </fieldset>
  </form>;
}
