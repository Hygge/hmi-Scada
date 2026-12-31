import { useEffect, useState } from 'react';
import { Plus, ShieldCheck, X } from 'lucide-react';
import { canManageUsers, connection, scadaApi, type Policy, type SessionUser } from '../../transport/api';
import type { Project, TagDefinition } from '../../types/scada';
import { PasswordForm, RoleManager } from './RoleManager';
import { permissionLabels, passwordTransport, insecureMessage, type CustomRole } from '../../transport/api';
import { AuditLog } from './AuditLog';

const roles = { viewer: '查看员', operator: '操作员', admin: '管理员' };
const help = {
  viewer: '查看工程、历史、报警和工程审计，无控制权限。',
  operator: '可确认报警，并可写入已授权的变量。',
  admin: '可维护工程、配置采集、启停工程、抑制报警。全部工程且全部写入时还可管理用户。',
};
const btn = 'rounded border border-zinc-600 bg-zinc-800 px-3 py-1.5 text-xs hover:bg-zinc-700 disabled:opacity-40';
const field = 'rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-zinc-100';
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(v => v !== id) : [...ids, id];

function UserForm({user, projects, busy, cancel, save, available}: {
  available: CustomRole[];
  user?: SessionUser;
  projects: Project[];
  busy: boolean;
  cancel: () => void;
  save: (name: string, policy: Policy, description: string, password?: string) => void;
}) {
  const [name, setName] = useState(user?.name || '');
  const [displayName,setDisplayName] = useState(user?.displayName || '');
  const [department,setDepartment] = useState(user?.department || '');
  const [customRoles,setCustomRoles] = useState(user?.customRoles ?? []);
  const [usePassword,setUsePassword] = useState(passwordTransport());
  const [password,setPassword] = useState('');
  const [repeat,setRepeat] = useState('');
  const mismatch = !user && usePassword && password!==repeat;
  const [role, setRole] = useState<Policy['role']>(user?.role || 'viewer');
  const [enabled, setEnabled] = useState(user?.enabled ?? true);
  const [allProjects, setAllProjects] = useState(user?.projects === null);
  const [ids, setIds] = useState(user?.projects ?? []);
  const [allWrites, setAllWrites] = useState(user?.projectWrites === null);
  const [grants, setGrants] = useState(user?.projectWrites ?? {});
  const [tab, setTab] = useState('');
  const [tags, setTags] = useState<TagDefinition[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const allowed = projects.filter(p => allProjects || ids.includes(p.id));
  const selected = allowed.find(p => p.id === tab) ?? allowed[0];
  const projectId = selected?.id;
  const writable = role !== 'viewer' || available.some(r=>customRoles.includes(r.name) && r.permissions.includes('write'));
  const restrict = writable && !allWrites;
  useEffect(() => {
    setSearch('');
    setTags([]);
    setError('');
    if (!restrict || !projectId) return;
    let active = true;
    setLoading(true);
    scadaApi.listTags(projectId).then(rows => {
      if (active) setTags(rows.filter(t => t.writable && t.scope !== 'system'));
    }).catch(e => { if (active) setError(String(e)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, restrict]);
  const selectedTags = projectId ? grants[projectId] ?? [] : [];
  const filtered = tags.filter(t => (t.id + ' ' + t.name).toLowerCase().includes(search.toLowerCase()));
  const projectWrites = restrict ? Object.fromEntries(allowed.filter(p => grants[p.id]?.length).map(p => [p.id, grants[p.id]])) : {};
  const count = Object.values(projectWrites).reduce((n, list) => n + list.length, 0);

  return <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => {
    e.preventDefault();
    if (mismatch) return;
    const policy = {role, displayName, department, customRoles, enabled, allProjects, projects: allProjects ? [] : allowed.map(p => p.id),
      allWrites: writable && allWrites, projectWrites};
    const scope = allProjects ? '全部工程（含未来新增工程）' : allowed.map(p => p.name).join('、') || '无工程';
    const writes = policy.allWrites ? '全部可写变量' : count + ' 个指定变量';
    const warning = role === 'admin' && allProjects && policy.allWrites ? '\n此账号可管理其他用户和全部工程。' : '';
    save(name.trim(), policy, '确认' + (user ? '修改' : '创建') + '账号「' + name.trim() + '」？\n'
      + [roles[role],...customRoles].join('、') + ' · ' + (enabled ? '启用' : '停用') + '\n' + scope + '\n写入范围 · ' + writes + warning, !user && usePassword ? password : undefined);
  }}>
    <fieldset disabled={busy} className="min-h-0 flex-1 space-y-4 overflow-auto p-5">
      <h3 className="text-sm font-semibold">{user ? '编辑用户' : '新建用户'}</h3>
      <div className="flex flex-wrap items-center gap-4">
        <label>账号 <input required maxLength={64} disabled={!!user} className={field} value={name} placeholder="用户名称" onChange={e => setName(e.target.value)} /></label>
        <label>姓名 <input className={field} maxLength={64} value={displayName} onChange={e=>setDisplayName(e.target.value)}/></label>
        <label>部门 <input className={field} maxLength={64} value={department} onChange={e=>setDepartment(e.target.value)}/></label>
        <label>基础角色 <select className={field} aria-label="用户角色" value={role} onChange={e => setRole(e.target.value as Policy['role'])}>
          {Object.entries(roles).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
        <label><input type="checkbox" checked={enabled} onChange={() => setEnabled(!enabled)} /> 启用账号</label>
      </div>
      {!user && <div className="flex flex-wrap items-center gap-3 rounded bg-zinc-900 p-3">
        <label>登录方式 <select className={field} value={usePassword?'password':'token'} onChange={e=>{setUsePassword(e.target.value==='password');setPassword('');setRepeat('');}}>
          <option value="password" disabled={!passwordTransport()}>用户名和密码</option><option value="token">个人令牌</option>
        </select></label>
        {usePassword ? <>
          <input className={field} type="password" required autoComplete="new-password" minLength={12} placeholder="初始密码，至少 12 个字符" value={password} onChange={e=>setPassword(e.target.value)}/>
          <input className={field} type="password" required autoComplete="new-password" placeholder="确认初始密码" value={repeat} onChange={e=>setRepeat(e.target.value)}/>
        </> : <span className="text-zinc-400">{passwordTransport()?'保存后仅显示一次令牌':insecureMessage}</span>}
      </div>}
      <p className="text-zinc-400">基础角色 · {help[role]} 附加角色权限会累加。</p>
      <div className="flex flex-wrap gap-3"><b>附加角色</b>
        {!available.length && <span className="text-zinc-500">请先在角色管理中新建自定义角色</span>}
        {available.map(r=><label key={r.name} className="flex items-center gap-2">
          <input type="checkbox" checked={customRoles.includes(r.name)} onChange={()=>setCustomRoles(toggle(customRoles,r.name))}/>
          {r.name} <span className="text-zinc-400">{r.permissions.map(p=>permissionLabels[p]).join('、')}{Object.keys(r.screenAccess??{}).length>0 && ' · 含画面限制'}</span>
        </label>)}
      </div>
      {mismatch && repeat && <p role="alert" className="text-red-300">两次输入的密码不一致</p>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <div className="grid min-h-64 gap-4 md:grid-cols-[minmax(200px,1fr)_2fr]">
        <section className="rounded-lg border border-zinc-700 p-4">
          <h4 className="mb-3 text-sm">工程授权</h4>
          <label className="mb-3 block"><input type="checkbox" checked={allProjects} onChange={() => setAllProjects(!allProjects)} /> 全部工程，含新增工程</label>
          <div className="max-h-64 space-y-1 overflow-auto border-t border-zinc-700 pt-2">
            {projects.map(p => <label key={p.id} className="block break-all py-1">
              <input type="checkbox" disabled={allProjects} checked={allProjects || ids.includes(p.id)}
                onChange={() => setIds(toggle(ids,p.id))} /> {p.name}</label>)}
          </div>
        </section>
        <section className="space-y-3 rounded-lg border border-zinc-700 p-4">
          <h4 className="text-sm">变量写入权限</h4>
          {!writable ? <p className="text-zinc-400">当前角色没有写入权限。</p> : <>
            <label className="block"><input type="checkbox" checked={allWrites} onChange={() => setAllWrites(!allWrites)} /> 允许写入授权工程内全部可写变量</label>
            {restrict && (projectId ? <>
              <div className="flex flex-wrap gap-2">
                <select className={field + ' max-w-56'} value={projectId} aria-label="写入授权工程" onChange={e => setTab(e.target.value)}>
                  {allowed.map(p => <option key={p.id} value={p.id}>{p.name} ({grants[p.id]?.length ?? 0})</option>)}
                </select>
                <input className={field} placeholder="搜索变量 ID 或名称" value={search} onChange={e => setSearch(e.target.value)} />
              </div>
              <p className="text-zinc-400">当前工程已选 {selectedTags.length} 个 · 未勾选的变量不可写入
                <button type="button" className="ml-3 text-blue-300" onClick={() => setGrants({...grants, [projectId]: []})}>清空本工程</button>
              </p>
              <div className="max-h-52 overflow-auto">
                {loading ? '读取点表中…' : error || (!filtered.length && '没有匹配的可写变量')}
                {filtered.map(t => <label className="block break-all py-1.5" key={t.id}>
                  <input type="checkbox" checked={selectedTags.includes(t.id)} onChange={() => setGrants({...grants, [projectId]: toggle(selectedTags, t.id)})} />
                  <span className="ml-2 font-mono text-sky-300">{t.id}</span> · {t.name}</label>)}
              </div>
            </> : <p className="text-zinc-400">请先选择授权工程。</p>)}
          </>}
        </section>
      </div>
    </fieldset>
    <div className="flex items-center justify-end gap-3 border-t border-zinc-700 p-4">
      <button type="button" disabled={busy} className={btn} onClick={cancel}>取消</button>
      <button className={btn + ' text-blue-300'} disabled={busy || mismatch || !name.trim() || !!(restrict && projectId && (loading || error))}>保存用户</button>
    </div>
  </form>;
}

export function SecurityCenter({projects, close}: {projects: Project[]; close: () => void}) {
  const admin = canManageUsers();
  const [tab,setTab] = useState('users');
  const [available,setAvailable] = useState<CustomRole[]>([]);
  const [passwordTarget,setPasswordTarget] = useState<SessionUser>();
  const [page,setPage] = useState(0);
  const [users, setUsers] = useState<SessionUser[]>([]);
  const [editor, setEditor] = useState<SessionUser | 'new'>();
  const [secret, setSecret] = useState<{name: string; token: string}>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const filtered=users.filter(u=>[u.name,u.displayName,u.department,roles[u.role],...u.customRoles].join(' ').toLowerCase().includes(filter.toLowerCase()));
  const last=Math.max(0,Math.ceil(filtered.length/12)-1);
  const current=Math.min(page,last);
  async function refresh() {
    const [accounts,custom]=await Promise.all([scadaApi.users(),scadaApi.roles()]);
    setUsers(accounts); setAvailable(custom);
  }
  useEffect(() => {
    if (!admin) { setUsers(connection.user ? [connection.user] : []); return; }
    setBusy(true); refresh().catch(e => setError(String(e))).finally(()=>setBusy(false));
  }, [admin]);
  async function run(job: () => ReturnType<typeof scadaApi.saveUser>) {
    setBusy(true);
    setError('');
    try {
      const result = await job();
      if (result.token && result.user) setSecret({name: result.user.name, token: result.token});
      setEditor(undefined);
      await refresh();
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4">
    <section role="dialog" aria-label="用户权限与审计" className="flex h-[min(760px,92vh)] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-[#19191f] text-xs text-zinc-200 shadow-2xl">
      <header className="flex items-center gap-5 border-b border-zinc-700 px-5 py-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold"><ShieldCheck size={17} className="text-sky-400" />权限与安全</h2>
        {!editor && !secret && !passwordTarget && <>
          {[['users',admin?'用户管理':'我的权限'],...(admin?[['roles','角色管理']]:[]),['audit','操作审计']].map(([key,label])=>
            <button key={key} disabled={busy} className={key===tab?'text-blue-300':'text-zinc-400'} onClick={()=>{setTab(key);setError('');}}>{label}</button>)}
          {connection.user?.hasPassword && <button disabled={busy || !passwordTransport()} onClick={()=>setPasswordTarget(connection.user!)}>修改密码</button>}
        </>}
        <button aria-label="关闭权限中心" disabled={busy || !!secret} className="ml-auto disabled:opacity-30" onClick={close}><X size={18} /></button>
      </header>
      {error && <p className="break-all px-5 pt-3 text-red-300" role="alert">{error}</p>}
      {passwordTarget ? <PasswordForm target={passwordTarget} busy={busy} setBusy={setBusy} close={()=>setPasswordTarget(undefined)} refresh={refresh}/> :
      secret ? <div className="m-auto max-w-lg space-y-5 p-6">
        <h3 className="text-base">账号 {secret.name} 的个人访问令牌</h3>
        <p className="leading-5 text-amber-300">令牌仅显示一次。请安全保存并通过受保护的渠道交给账号本人。遗失后需要重置。</p>
        <code className="block select-all break-all rounded bg-black/40 p-4 text-sm">{secret.token}</code>
        <button className={btn} onClick={() => setSecret(undefined)}>已安全保存</button>
      </div> : editor ? <UserForm available={available} user={editor === 'new' ? undefined : editor} projects={projects} busy={busy}
        cancel={() => {setEditor(undefined);setError('');}}
        save={(name,policy,message,password) => void run(() => scadaApi.saveUser(name,policy,editor === 'new',message,password))} />
      : tab==='roles' ? <RoleManager projects={projects} roles={available} users={users} refresh={refresh} busy={busy} setBusy={setBusy}/>
      : tab==='audit' ? <div className="min-h-0 flex-1"><AuditLog projects={projects} /></div> :
      <div className="min-h-0 flex-1 space-y-4 overflow-auto p-5">
        <div className="grid gap-3 md:grid-cols-3">
          {Object.entries(help).map(([k,v]) => <div key={k} className="rounded-lg border border-zinc-700 bg-zinc-900 p-3">
            <h3 className="mb-1 font-semibold text-sky-300">{roles[k as SessionUser['role']]}</h3>
            <p className="leading-5 text-zinc-400">{v}</p>
          </div>)}
        </div>
        {admin && <div className="flex items-center justify-between">
          <input className={field} placeholder="账号、姓名、部门、角色" value={filter} onChange={e => {setFilter(e.target.value);setPage(0);}} />
          <button className={btn + ' flex items-center gap-1 text-blue-300'} disabled={busy} onClick={() => {setEditor('new');setError('');}}><Plus size={14} />新建用户</button>
        </div>}
        <table className="w-full text-left"><thead className="bg-zinc-800 text-zinc-400"><tr>
          {['账号','角色','状态','授权工程','变量写入','管理'].map(t => <th className="p-3" key={t}>{t}</th>)}
        </tr></thead><tbody>{filtered.slice(current*12,current*12+12).map(u => <tr key={u.name} className="border-b border-zinc-800">
          <td className="max-w-44 break-all p-3">{u.name}{u.name === connection.user?.name && ' · 当前'}
            <div className="text-zinc-400">{[u.displayName,u.department].filter(Boolean).join(' · ')}</div>
            {u.managed && <span className="text-zinc-500">{u.hasPassword?'已设置密码':'未设置密码'}</span>}</td>
          <td className="p-3">{[roles[u.role],...u.customRoles].join('、')}
            <details className="mt-1 max-w-56 text-zinc-400"><summary className="cursor-pointer">操作权限</summary>{u.permissions.map(p=>permissionLabels[p]).join('、') || '只读'}</details>
            {u.restrictedProjects?.length>0 && <p className="max-w-48 break-all text-amber-300">画面受限 · {u.restrictedProjects.map(id=>projects.find(p=>p.id===id)?.name??id).join('、')}</p>}</td>
          <td className={'p-3 ' + (u.enabled ? 'text-emerald-300' : 'text-zinc-500')}>{u.enabled ? '启用' : '停用'}</td>
          <td className="max-w-56 break-all p-3">{u.projects?.map(id => projects.find(p => p.id === id)?.name || id).join('、') ?? '全部工程'}{u.projects?.length === 0 && '无'}</td>
          <td className="max-w-60 break-all p-3">{!u.permissions.includes('write') ? '无' : <>
            {!u.writeTags && !u.projectWrites && '全部可写变量'}
            {u.writeTags && <div>{u.writeTags.join('、') || '无'}</div>}
            {u.projectWrites && (Object.values(u.projectWrites).flat().length ? <details><summary className="cursor-pointer">指定变量 · {Object.values(u.projectWrites).flat().length}</summary>
              {Object.entries(u.projectWrites).map(([id,list]) => <p key={id}>{projects.find(p => p.id === id)?.name || id} · {list.join('、')}</p>)}</details> : '无')}
          </>}</td>
          <td className="whitespace-nowrap p-3">{!u.managed ? '启动配置 · 只读' : !admin || u.name === connection.user?.name ? '只读' :
            <div className="flex gap-3 text-blue-300">
              <button disabled={busy} onClick={() => {setEditor(u);setError('');}}>编辑</button>
              <button disabled={busy || !passwordTransport()} title={passwordTransport()?'设置新密码':insecureMessage} onClick={()=>setPasswordTarget(u)}>{u.hasPassword?'重置密码':'设置密码'}</button>
              <button disabled={busy} onClick={()=>void run(()=>scadaApi.revokeUser(u.name))}>强制下线</button>
              <button disabled={busy} onClick={() => void run(() => scadaApi.rotateUser(u.name))}>重置令牌</button>
              <button className="text-red-300" disabled={busy} onClick={() => void run(() => scadaApi.deleteUser(u.name))}>删除</button>
            </div>}</td>
        </tr>)}</tbody></table>
        {admin && <div className="flex items-center justify-end gap-3 text-zinc-400">共 {filtered.length} 个账号 <button className={btn} disabled={!current} onClick={()=>setPage(current-1)}>上一页</button>{current+1} / {last+1}<button className={btn} disabled={current===last} onClick={()=>setPage(current+1)}>下一页</button></div>}
      </div>}
    </section>
  </div>;
}
