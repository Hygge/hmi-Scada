import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, FileCheck2, History, RotateCcw, Upload, X } from 'lucide-react';
import { AuditLog } from '../security/AuditLog';
import { platform } from '../../platform/adapter';
import { useProjectStore } from '../../stores/useProjectStore';
import { scadaApi, type ProjectPackage, type ProjectPreview, type ProjectReport, type ProjectVersion } from '../../transport/api';
import type { Project, Screen } from '../../types/scada';

const button = 'inline-flex items-center justify-center gap-1.5 rounded border border-zinc-600 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40';
const primary = button + ' border-blue-500! bg-blue-600! hover:bg-blue-500!';
const field = 'min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs outline-none focus:border-blue-500';
const labels = { auto: '自动备份', manual: '手动版本', release: '发布版本', restore: '回滚前备份' };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export async function downloadPackage(project: Project, version?: string) {
  const response = await scadaApi.packageFile(project.id, version);
  const name = project.name.replace(/[\\/:*?"<>|]/g, '_');
  platform.downloadBlob(name + (version ? '-' + version.slice(0, 8) : '') + '.scada-project.json', await response.blob());
}

function Dialog({ title, close, busy, error, children }: {
  title: string; close: () => void; busy: boolean; error: string; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); if (!busy) close(); }}
      className="m-auto w-[850px] max-w-[95vw] rounded-lg border border-zinc-700 bg-[#1b1b20] p-0 text-xs text-zinc-200 shadow-2xl backdrop:bg-black/60">
      <header className="flex items-center gap-2 border-b border-zinc-700 px-5 py-3">
        <History size={16} className="shrink-0 text-blue-400" />
        <h2 className="flex-1 truncate text-sm font-medium">{title}</h2>
        {busy && <span role="status" className="text-zinc-400">处理中…</span>}
        <button aria-label="关闭" disabled={busy} onClick={close} className="rounded p-1 hover:bg-zinc-700"><X size={16} /></button>
      </header>
      <div className="max-h-[76vh] space-y-4 overflow-y-auto p-5">
        {error && <div role="alert" className="rounded bg-red-950 p-3 break-words text-red-200">{error}</div>}
        {children}
      </div>
    </dialog>
  );
}

function Report({ report: r }: { report: ProjectReport }) {
  return <section className="rounded border border-zinc-700 bg-zinc-950/40">
    <div className="flex flex-wrap items-center gap-3 p-3">
      <FileCheck2 size={16} className={r.errors ? 'text-red-400' : 'text-emerald-400'} />
      <strong className={r.errors ? 'text-red-300' : 'text-emerald-300'}>{r.errors ? r.errors + ' 处错误' : '校验通过'}</strong>
      {!!r.warnings && <span className="text-amber-300">{r.warnings} 条警告</span>}
      <span className="ml-auto text-zinc-400">{r.screens} 个画面　{r.devices} 台设备　{r.tags} 个测点　{r.rules} 条报警规则</span>
    </div>
    <ul className="max-h-60 divide-y divide-zinc-800 overflow-y-auto">
      {r.issues.map((issue, i) => <li key={i} className="grid grid-cols-[3rem_1fr_1.2fr] gap-2 px-3 py-2 break-all">
        <span className={issue.level === 'error' ? 'text-red-300' : 'text-amber-300'}>{issue.level === 'error' ? '错误' : '警告'}</span>
        <span className="text-zinc-400">{issue.location}</span><span>{issue.message}</span>
      </li>)}
    </ul>
    {r.errors + r.warnings > r.issues.length && <p className="p-3">仅展示前 {r.issues.length} 项，请修正后重新校验。</p>}
  </section>;
}

export function ValidationDialog({ project, draft, close }: { project: Project; draft?: Screen; close: () => void }) {
  const [report, setReport] = useState<ProjectReport>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    scadaApi.validateProject(project.id, draft).then((r) => { if (live) setReport(r); })
      .catch((e) => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [project.id, draft]);
  return <Dialog title={'工程校验 · ' + project.name} close={close} busy={false} error={error}>
    <p className="text-zinc-400">{draft ? '已包含当前画面的未保存修改。其他配置以服务端已保存内容为准。' : '检查服务端已保存的工程配置。'}</p>
    {report ? <Report report={report} /> : !error && <p>正在校验…</p>}
  </Dialog>;
}

export function ImportDialog({ projects, close, done }: { projects: Project[]; close: () => void; done: (p: Project) => void }) {
  const [file, setFile] = useState<{ raw: string; info: ProjectPreview }>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const conflict = (n: string, group: string) => projects.some((p) => p.groupName === group && p.name.trim() === n.trim());
  const duplicate = file && conflict(name, file.info.group);
  async function preview(input: File) {
    setBusy(true);
    setError('');
    setFile(undefined);
    try {
      if (input.size > 64 * 1024 * 1024 - 1024) throw new Error('工程包超过 64 MiB，请减小图片素材后重新导出。');
      const raw = await input.text();
      try { JSON.parse(raw); } catch { throw new Error('无法解析 JSON，请选择完整的工程包文件。'); }
      const info = await scadaApi.previewImport(raw);
      let next = info.name;
      for (let i = 1; conflict(next, info.group); i++) next = info.name + ' (副本 ' + i + ')';
      setName(next);
      setFile({ raw, info });
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }
  async function submit() {
    if (!file || busy || duplicate || file.info.report.errors || !name.trim()) return;
    setBusy(true);
    setError('');
    try {
      const created = await scadaApi.importProject(file.raw, name.trim());
      useProjectStore.setState((s) => ({ projects: [...s.projects.filter((p) => p.id !== created.id), created] }));
      done(created);
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }
  return <Dialog title="导入工程包" close={close} busy={busy} error={error}>
    <label className="block rounded border border-dashed border-zinc-600 bg-zinc-900 p-4">
      <span className="mb-3 block text-zinc-400">选择 .scada-project.json 文件，预览和校验不会写入工程。</span>
      <input type="file" disabled={busy} accept=".json,application/json" className="w-full file:mr-3 file:rounded file:bg-zinc-700 file:px-3 file:py-1.5"
        onChange={(e) => { const input = e.target.files?.[0]; if (input) void preview(input); else setFile(undefined); }} />
    </label>
    {file && <>
      <div className="flex items-center gap-3"><span>分组　{file.info.group}</span>
        <label className="flex flex-1 items-center gap-2">工程名称
          <input disabled={busy} className={field + ' flex-1'} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      {duplicate && <p className="text-amber-300">该分组中已存在同名工程，请更换名称。</p>}
      <Report report={file.info.report} />
    </>}
    <p className="leading-5 text-zinc-400">仅导入可信来源的文件。导入会创建独立工程，保留设备连接配置和脚本，默认停止采集。历史采样、报警事件、账号、审计和版本记录不会随包迁移。</p>
    <footer className="flex justify-end gap-2">
      <button className={button} disabled={busy} onClick={close}>取消</button>
      <button className={primary} disabled={busy || !file || !!duplicate || !name.trim() || !!file.info.report.errors} onClick={() => void submit()}>
        <Upload size={14} />导入为新工程
      </button>
    </footer>
  </Dialog>;
}


function compare(from: ProjectPackage, to: ProjectPackage) {
  const changes: string[] = [];
  function diff(group: string, before: object, after: object, root = true) {
    const old = new Map(Object.entries(before));
    const next = new Map(Object.entries(after));
    for (const key of new Set([...old.keys(), ...next.keys()])) {
      if (root && ['updatedAt', 'createdAt', 'status'].includes(key)) continue;
      const a = old.get(key);
      const b = next.get(key);
      if (a === b) continue;
      if (['settings', 'content', 'config', 'i18n'].includes(key) && a && b && typeof a === 'object' && typeof b === 'object') {
        diff(group + ' / ' + key, a, b, false);
      } else if (JSON.stringify(a) !== JSON.stringify(b)) {
        const numeric = typeof a === 'number' && typeof b === 'number';
        changes.push('修改 · ' + group + ' / ' + key + (numeric ? '　' + a + ' → ' + b : ''));
      }
    }
  }
  diff('工程', from.project, to.project);
  for (const [key, label] of [['screens', '画面'], ['devices', '设备'], ['tags', '测点'], ['alarmRules', '报警']] as const) {
    const old = new Map(from[key].map((item) => [item.id, item] as const));
    const next = new Map(to[key].map((item) => [item.id, item] as const));
    for (const [id, item] of old) {
      const other = next.get(id);
      if (!other) changes.push('删除 · ' + label + ' / ' + item.name + ' (' + id + ')');
      else diff(label + ' / ' + item.name + ' (' + id + ')', item, other);
    }
    for (const [id, item] of next) {
      if (!old.has(id)) changes.push('新增 · ' + label + ' / ' + item.name + ' (' + id + ')');
    }
  }
  return changes;
}

export function VersionsDialog({ project, close, restored }: { project: Project; close: () => void; restored: (p: Project) => void }) {
  const [versions, setVersions] = useState<ProjectVersion[]>([]);
  const [report, setReport] = useState<ProjectReport>();
  const [note, setNote] = useState('');
  const [target, setTarget] = useState('');
  const [diff, setDiff] = useState<{ title: string; changes: string[] }>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [running, setRunning] = useState(project.status === 'running');
  const [revision, setRevision] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [trace, setTrace] = useState<ProjectVersion>();
  const latest = versions.find(v => v.kind === 'release');
  const id = project.id;

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError('');
    setReport(undefined);
    setNotice('');
    setDiff(undefined);
    setTarget('');
    scadaApi.versions(id).then((data) => {
      if (!live) return;
      setVersions(data.versions);
      setRevision(data.revision);
      setRunning(data.running);
    })
      .catch((e) => { if (live) setError(message(e)); })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [id, refresh]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setDiff(undefined);
    setReport(undefined);
    try { await action(); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  }

  async function save(kind: 'manual' | 'release') {
    const check = kind === 'release' ? await scadaApi.validateProject(id) : undefined;
    if (check) {
      setReport(check);
      if (check.errors) return;
      if (check.revision !== revision) throw new Error('工程配置已变更，请刷新列表并核对最新配置。');
    }
    const created = await scadaApi.saveVersion(id, note.trim(), kind, check);
    if (created.revision) setRevision(created.revision);
    setVersions((rows) => [created, ...rows]);
    setNotice('已保存' + labels[kind] + '「' + created.note + '」');
    setNote('');
  }

  async function restore(v: ProjectVersion) {
    const updated = await scadaApi.restoreVersion(project, v, revision);
    useProjectStore.setState((s) => ({ projects: s.projects.map((p) => p.id === id ? updated : p) }));
    restored(updated);
  }

  async function showChanges(v: ProjectVersion) {
    const read = async (version?: string): Promise<ProjectPackage> => (await scadaApi.packageFile(id, version)).json();
    const [from, to] = await Promise.all([read(v.id), read(target)]);
    const name = versions.find((other) => other.id === target)?.note ?? '当前工程';
    setDiff({ title: v.note + ' → ' + name, changes: compare(from, to) });
  }

  if (trace) return <Dialog title={'关联审计 · ' + trace.note} close={() => setTrace(undefined)} busy={false} error="">
    <p className="break-all text-zinc-400">版本 {trace.id} · 包含创建、读取、回滚及触发备份的操作</p>
    <div className="h-[52vh]"><AuditLog fixed projects={[project]} versionId={trace.id} /></div>
    <button className={button} onClick={() => setTrace(undefined)}>返回版本列表</button>
  </Dialog>;

  return <Dialog title={'版本管理 · ' + project.name} close={close} busy={busy} error={error}>
    <div className="flex flex-wrap items-center gap-3 rounded border border-zinc-700 bg-zinc-950/40 p-3">
      <strong>最近发布　{latest ? 'V' + latest.releaseNo : '暂无'}</strong>
      {latest && <span className="max-w-56 truncate" title={latest.note}>{latest.note}</span>}
      {latest && <span className={latest.revision === revision ? 'text-emerald-300' : 'text-amber-300'}>
        {!latest.revision ? '旧版本，请手动对比' : latest.revision === revision ? '与当前配置一致' : '当前配置与发布版不同'}
      </span>}
      <button className={button + ' ml-auto'} disabled={busy} onClick={() => setRefresh(v => v + 1)}>刷新列表</button>
    </div>
    <p className="leading-5 text-zinc-400">版本记录服务端已保存的配置。发布前会校验工程，标记发布不会启停采集。首次编辑前自动备份，此后至少间隔 15 分钟，保留最近 10 份。导入或回滚前需要通过校验。</p>
    <div className="flex flex-wrap gap-2">
      <input aria-label="版本说明" className={field + ' flex-1'} placeholder="版本说明，例如 调整 1 号泵报警阈值" maxLength={160}
        disabled={busy} value={note} onChange={(e) => setNote(e.target.value)} />
      <button className={button} disabled={busy} onClick={() => void run(async () => setReport(await scadaApi.validateProject(id)))}>校验工程</button>
      <button className={button} disabled={busy || !revision || !note.trim()} onClick={() => void run(() => save('manual'))}>保存版本</button>
      <button className={primary} disabled={busy || !revision || !note.trim()} onClick={() => void run(() => save('release'))}>发布版本</button>
    </div>
    {notice && <p role="status" className="text-emerald-300">{notice}</p>}
    {running && <p className="text-amber-300">工程采集中。回滚前请先在工程管理页停止采集。</p>}
    {report && <Report report={report} />}
    <div className="flex items-center justify-between gap-3">
      <strong>历史版本 · {versions.length}</strong>
      <label className="flex items-center gap-2">对比目标
        <select className={field + ' max-w-80'} disabled={busy} value={target} onChange={(e) => { setTarget(e.target.value); setDiff(undefined); }}>
          <option value="">当前工程</option>
          {versions.map((v) => <option key={v.id} value={v.id}>{new Date(v.createdAt).toLocaleString()} · {v.note}</option>)}
        </select>
      </label>
    </div>
    {diff && <section className="rounded border border-zinc-700 bg-zinc-950/40 p-3">
      <div className="mb-2 flex justify-between"><strong className="break-all">{diff.title} · {diff.changes.length} 项变化{diff.changes.length > 500 && '（显示前 500 项）'}</strong>
        <button onClick={() => setDiff(undefined)}>收起</button></div>
      <ul className="max-h-44 space-y-1 overflow-auto break-all text-zinc-300">
        {diff.changes.slice(0, 500).map((line, i) => <li key={i}>{line}</li>)}
      </ul>
    </section>}
    <ul className="max-h-[38vh] divide-y divide-zinc-800 overflow-y-auto rounded border border-zinc-700">
      {!busy && !versions.length && <li className="p-7 text-center text-zinc-400">暂无版本，填写说明即可保存第一个版本。</li>}
      {versions.map((v) => <li key={v.id} className="flex flex-wrap items-center gap-3 px-3 py-3 hover:bg-zinc-800">
        <div className="min-w-44 flex-1">
          <div className="mb-1.5 flex items-center gap-2">
            <span className={v.kind === 'release' ? 'text-emerald-300' : 'text-blue-300'}>{labels[v.kind]}{v.releaseNo ? ' V' + v.releaseNo : ''}</span>
            <span className="truncate text-zinc-400">{new Date(v.createdAt).toLocaleString()} · {v.author} · {v.id.slice(0, 8)}</span>
          </div>
          <p className="break-all">{v.note}</p>
        </div>
        <button className={button} disabled={busy} onClick={() => setTrace(v)}>审计</button>
        <button className={button} disabled={busy || target === v.id} onClick={() => void run(() => showChanges(v))}>对比</button>
        <button className={button} disabled={busy} onClick={() => void run(() => downloadPackage(project, v.id))}><Download size={13} />导出</button>
        <button className={button} disabled={busy || running || !revision} onClick={() => void run(() => restore(v))}><RotateCcw size={13} />回滚</button>
      </li>)}
    </ul>
  </Dialog>;
}
