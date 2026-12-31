import { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { canManageUsers, scadaApi } from '../../transport/api';
import { downloadCsv } from '../../transport/csv';
import type { AuditLogRecord, Project } from '../../types/scada';

const actions: Record<string, string> = {
  project_import_preview: '预览工程包', project_import: '导入工程', project_export: '导出工程',
  project_version: '保存版本', project_release: '发布版本', project_restore: '回滚工程',
  project_validate: '工程校验', project_version_export: '读取版本快照',
  change_password: '修改密码', reset_password: '重置密码', logout: '退出登录', revoke_user: '强制下线',
  create_role: '创建角色', update_role: '修改角色', delete_role: '删除角色',
  session_check: '登录校验', create_user: '创建用户', update_user: '编辑用户', delete_user: '删除用户', rotate_token: '重置令牌',
  recipe_submit: '提交配方', recipe_item: '配方参数写入', recipe_result: '配方执行结果',
  script_debug: '脚本调试', script_run: '脚本运行', script_write: '脚本写入',
  write_tag: '写入变量', ack_alarm: '确认报警', suppress_alarm: '抑制报警', release_alarm: '解除抑制',
  save_alarm_rule: '保存报警规则', delete_alarm_rule: '删除报警规则', project_start: '启动工程',
  project_stop: '停止工程', project_reload: '重载工程', export_audit: '导出审计',
};
const input = 'rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 [color-scheme:dark]';
const btn = 'rounded border border-zinc-600 bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700 disabled:opacity-40';
const pageSize = 50;
export function AuditLog({ projects, fixed, refresh = 0, versionId }: { projects: Project[]; fixed?: boolean; refresh?: number; versionId?: string }) {
  const system = !fixed && canManageUsers();
  const initial = system ? '' : projects[0]?.id;
  const [scope, setScope] = useState(initial);
  const [query, setQuery] = useState(() => new URLSearchParams());
  const [cursors, setCursors] = useState<number[]>([]);
  const [rows, setRows] = useState<AuditLogRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const exporting = useRef<AbortController | null>(null);
  useEffect(() => () => exporting.current?.abort(), []);
  useEffect(() => {
    if (!scope && !system) return;
    const ctl = new AbortController();
    const params = new URLSearchParams(query);
    if (scope) params.set('projectId', scope);
    if (versionId) params.set('versionId', versionId);
    params.set('limit', String(pageSize + 1));
    if (cursors.length) params.set('beforeId', String(cursors[cursors.length - 1]));
    setLoading(true);
    setError('');
    setRows([]);
    scadaApi.auditPage(!scope, params, ctl.signal).then((r) => {
      if (!ctl.signal.aborted) setRows(r);
    }).catch((e) => { if (!ctl.signal.aborted) setError(String(e)); })
      .finally(() => { if (!ctl.signal.aborted) setLoading(false); });
    return () => ctl.abort();
  }, [scope, query, cursors, refresh, system, versionId]);

  async function exportRows() {
    const ctl = new AbortController();
    exporting.current = ctl;
    const params = new URLSearchParams(query);
    if (scope) params.set('projectId', scope);
    if (versionId) params.set('versionId', versionId);
    setSaving(true);
    setError('');
    try {
      await downloadCsv('audit-' + (scope || 'system') + '-' + Date.now() + '.csv',
        () => scadaApi.exportAudit(!scope, params, ctl.signal), ctl.signal);
    } catch (e) {
      if (!ctl.signal.aborted && (e as Error).name !== 'AbortError') setError(String(e));
    } finally { setSaving(false); }
  }

  if (!system && !scope) return <p className="p-5">当前账号没有获授权的工程。</p>;
  return <section className="flex h-full min-h-80 flex-col gap-3 p-4 text-xs text-zinc-200">
    <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      const next = new URLSearchParams();
      for (const key of ['start','end','operator','action','target','success']) {
        const value = String(data.get(key) || '').trim();
        if (value) next.set(key, key === 'start' || key === 'end' ? new Date(value).toISOString() : value);
      }
      setCursors([]);
      setQuery(next);
    }}>
      {!fixed && <select className={input + ' max-w-56'} aria-label="审计范围" value={scope} disabled={saving}
        onChange={(e) => { setCursors([]); setScope(e.target.value); }}>
        {system && <option value="">系统 · 用户与权限</option>}
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
      <input className={input} type="datetime-local" step="1" name="start" aria-label="审计开始时间" />至
      <input className={input} type="datetime-local" step="1" name="end" aria-label="审计结束时间" />
      <input className={input + ' w-28'} name="operator" placeholder="操作人" />
      <input className={input + ' w-40'} list="audit-actions" name="action" placeholder="操作类型" />
      <datalist id="audit-actions">{Object.entries(actions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</datalist>
      <input className={input + ' w-40'} name="target" placeholder="目标路径包含" />
      <select name="success" className={input} aria-label="操作结果"><option value="">全部结果</option><option value="true">成功</option><option value="false">失败</option></select>
      <button type="submit" className={btn} disabled={saving}>查询</button>
      <button type="button" className={btn} disabled={saving} onClick={(e) => { e.currentTarget.form?.reset(); setQuery(new URLSearchParams()); setCursors([]); }}>重置</button>
      <button type="button" className={btn + ' flex items-center gap-2 text-blue-300'} disabled={loading || !rows.length}
        onClick={() => saving ? exporting.current?.abort() : void exportRows()}>
        <Download size={14} />{saving ? '取消导出' : '导出查询结果 CSV'}
      </button>
    </form>
    {error && <div role="alert" className="text-red-300">{error}</div>}
    <div className="min-h-0 flex-1 overflow-auto rounded border border-zinc-700">
      <table className="w-full text-left"><thead className="sticky top-0 bg-[#25252c] text-zinc-400">
        <tr>{['时间','操作人','操作','目标','结果','详情'].map(s => <th key={s} className="p-2">{s}</th>)}</tr></thead>
        <tbody>{rows.slice(0, pageSize).map(r => <tr key={r.id} className="border-t border-zinc-800 align-top hover:bg-zinc-800/60">
          <td className="whitespace-nowrap p-2">{new Date(r.ts).toLocaleString()}</td>
          <td className="max-w-32 break-all p-2">{r.operator}</td>
          <td className="p-2 text-blue-300" title={r.action}>{actions[r.action] || r.action}
            {typeof r.payload.releaseNo === 'number' && <div>V{r.payload.releaseNo}</div>}
            {typeof r.payload.backupVersionId === 'string' && <div className="text-zinc-400">已备份 · {r.payload.backupVersionId.slice(0,8)}</div>}
          </td>
          <td className="max-w-72 break-all p-2 font-mono">{r.target}</td>
          <td className={'p-2 ' + (r.success ? 'text-emerald-300' : 'text-red-300')}>{r.success ? '成功' : '失败'}</td>
          <td className="p-2"><details><summary className="cursor-pointer">{r.message}</summary>
            <pre className="mt-2 max-w-96 whitespace-pre-wrap break-all text-zinc-400">{JSON.stringify(r.payload, null, 2)}</pre></details></td>
        </tr>)}</tbody>
      </table>
      {!rows.length && <p className="py-12 text-center text-zinc-400">{loading ? '查询中…' : '暂无匹配的操作'}</p>}
    </div>
    <div className="flex items-center justify-end gap-3">
      <span className="mr-auto text-zinc-400">按记录编号倒序 · 每页 50 条 · CSV 包含本次查询的全部匹配项</span>
      <button className={btn} disabled={loading || !cursors.length} onClick={() => setCursors(cursors.slice(0,-1))}>上一页</button>
      第 {cursors.length + 1} 页
      <button className={btn} disabled={loading || rows.length <= pageSize} onClick={() => setCursors([...cursors, rows[pageSize-1].id])}>下一页</button>
    </div>
  </section>;
}
