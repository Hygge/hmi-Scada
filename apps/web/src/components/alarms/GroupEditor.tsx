import { useMemo, useState } from 'react';
import type { AlarmGroupMeta, TagDefinition } from '../../types/scada';
import { DialogSurface, dialogInput, dialogCancel, dialogPrimary } from '../common/DialogHost';
import { alarmTree } from './groups';

interface Props {
  initial: AlarmGroupMeta;
  groups: AlarmGroupMeta[];
  tags: TagDefinition[];
  close: () => void;
  save: (group: AlarmGroupMeta) => Promise<void>;
}

export function GroupEditor({ initial, groups, tags, close, save }: Props) {
  const [name, setName] = useState(initial.name);
  const [parent, setParent] = useState(initial.parentId ?? '');
  const [description, setDescription] = useState(initial.description ?? '');
  const [chosen, setChosen] = useState(() => new Set(initial.tagIds));
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const parents = useMemo(() => alarmTree(groups.filter(g => g.id !== initial.id)).rows, [groups, initial.id]);
  const sources = useMemo(() => Array.from(new Set(tags.map(t => t.deviceId))), [tags]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tags.filter(t => (!source || t.deviceId === source) &&
      [t.id, t.name, t.groupName, t.udtName].some(v => v?.toLowerCase().includes(q)));
  }, [tags, source, query]);
  const select = (list: TagDefinition[], add: boolean) => {
    const next = new Set(chosen);
    for (const t of list) { if (add) next.add(t.id); else next.delete(t.id); }
    setChosen(next);
  };
  return <DialogSurface title={initial.name ? '编辑报警组' : '新建报警组'} wide cancel={() => { if (!busy) close(); }}>
    <form className="space-y-3 p-5 text-sm" onSubmit={async e => {
      e.preventDefault();
      if (!name.trim() || busy) return;
      setBusy(true);
      try {
        await save({ ...initial, name: name.trim(), parentId: parent || null, description: description.trim(), tagIds: [...chosen] });
        close();
      } catch (e) { setError(String(e)); setBusy(false); }
    }}>
      <div className="grid grid-cols-2 gap-3">
        <label>组名<input className={dialogInput + ' mt-1'} required value={name} onChange={e => setName(e.target.value)} /></label>
        <label>上级报警组<select className={dialogInput + ' mt-1'} value={parent} onChange={e => setParent(e.target.value)}>
          <option value="">顶层</option>{parents.map(({ group, path }) => <option key={group.id} value={group.id}>{path}</option>)}
        </select></label>
      </div>
      <input aria-label="说明" className={dialogInput} placeholder="用途说明（可选）" value={description} onChange={e => setDescription(e.target.value)} />
      <div className="flex items-center gap-3 text-xs">
        <b className="mr-auto">直接关联变量 · {chosen.size} 个</b>
        <button type="button" className="text-blue-300" onClick={() => select(shown, true)}>选中筛选结果</button>
        <button type="button" className="text-blue-300" onClick={() => select(shown, false)}>移除筛选结果</button>
      </div>
      <div className="flex gap-2">
        <select aria-label="筛选设备" className={dialogInput + ' max-w-44'} value={source} onChange={e => setSource(e.target.value)}>
          <option value="">全部设备与来源</option>{sources.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
        <input className={dialogInput} placeholder="搜索变量 ID、名称、变量组或结构体" value={query} onChange={e => setQuery(e.target.value)} />
      </div>
      <div className="h-52 overflow-auto rounded-md border border-zinc-700 bg-zinc-950/40">
        {shown.map(t => <label key={t.id} className="flex cursor-pointer items-center gap-3 border-b border-white/5 px-3 py-2 text-xs hover:bg-zinc-800">
          <input type="checkbox" checked={chosen.has(t.id)} onChange={e => select([t], e.target.checked)} />
          <span className="min-w-0 flex-1 truncate font-mono text-blue-200">{t.id}</span>
          <span className="max-w-52 truncate text-zinc-300">{t.name}</span>
          <span className="text-zinc-500">{t.deviceId}</span>
        </label>)}
        {!shown.length && <p className="p-4 text-zinc-500">没有匹配的变量</p>}
      </div>
      <p className="text-xs text-zinc-400">上级组汇总所有子组。历史统计使用当前分组，一个变量可以加入多个组。</p>
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      <footer className="flex justify-end gap-2">
        <button type="button" className={dialogCancel} disabled={busy} onClick={close}>取消</button>
        <button className={dialogPrimary} disabled={busy || !name.trim()}>保存报警组</button>
      </footer>
    </form>
  </DialogSurface>;
}
