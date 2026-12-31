import { isModbus } from '../../transport/protocols';
import { useState } from 'react';
import { DialogSurface, dialogCancel, dialogPrimary } from '../common/DialogHost';
import type { CustomDataType, DeviceConfig, ProjectSettings, StructureChange, StructureInstance, StructurePreview, TagDefinition } from '../../types/scada';
import { scadaApi } from '../../transport/api';
import { conditionText } from '../alarms/conditions';
import { severities } from './MemberTemplates';

type Props = {
  type: CustomDataType;
  devices: DeviceConfig[];
  selected?: DeviceConfig;
  sync: boolean;
  tags: TagDefinition[];
  links: ProjectSettings['structureLinks'];
  close: () => void;
  created: (spec: StructureInstance, count: number) => void;
};

const input = 'mt-1 block w-full rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-zinc-100 focus:border-blue-500 disabled:text-zinc-400';
const baseFor = (d?: DeviceConfig) => d?.driverType==='omron_fins' ? 'DM0' : d?.driverType==='mitsubishi_mc' ? 'D0' : d?.driverType==='siemens_s7' ? (d.config.plcType==='S200Smart'?'VB0':'DB1.DBB0') : d && isModbus(d.driverType) ? 'hr:' + (d.config.baseAddr ?? 0) : '';
const kinds = { alarm: '报警', archive: '归档', tag: '变量', retired: '已移除成员' };

function describe(c: StructureChange, side: 'before' | 'after') {
  if (!c[side]) return side === 'before' ? '—' : c.locked ? '保留原变量和关联配置' : '移除此报警';
  if (c.kind === 'alarm') {
    const a = c[side]!;
    return [a.name, severities[a.severity], conditionText(a), a.inhibitTagId && '抑制变量 ' + a.inhibitTagId,
      '延时 ' + a.delaySecs + ' s', '死区 ' + a.deadband, a.enabled ? '启用' : '禁用', a.message].filter(Boolean).join(' · ');
  }
  if (c.kind === 'archive') {
    const a = c[side]!;
    const groups = a.groups.map(g => [g.name || g.id, g.enabled === false ? '暂停' : '启用',
      g.triggerMode === 'scheduled' ? '定时 ' + g.scheduleTimes?.join('、') : g.triggerMode === 'cycle' ? '周期 ' + g.archiveIntervalMs + ' ms' : '变化死区 ' + (g.archiveDeadband ?? 0),
      g.retentionDays ? '保留 ' + g.retentionDays + ' 天' : '永久保留'].join(' · '));
    return [(a.archive ? (groups.length ? '' : '默认变化归档') : '不归档'), ...groups].filter(Boolean).join(' / ');
  }
  const t = c[side]!;
  return [t.dataType, t.address, t.unit, t.description].filter(Boolean).join(' · ');
}

function autoSelect(c: StructureChange) {
  if (c.locked || c.conflict || !c.after) return false;
  return c.kind !== 'tag' || !c.before || (c.before.dataType === c.after.dataType && c.before.address === c.after.address);
}

function legacySpec(props: Props, name: string): StructureInstance {
  const tag = props.tags.find(t => t.udtName === props.type.name && t.id.startsWith(name + '.'))!;
  const device = props.devices.find(d => d.id === tag.deviceId && tag.scope === 'external');
  let base = '';
  if (device?.driverType === 'mqtt') base = tag.address.split('#')[0];
  if(device?.driverType==='omron_fins'){
    const field=props.type.fields.find(f=>name+'.'+f.name===tag.id);
    const m=/^((?:EM?[0-9A-F]{1,2}[:_]|E[0-9A-F]{1,2}\.|CIO|DM|WR|HR|AR|EM|[DWHA]))(\d+)/i.exec(tag.address);
    if(m && field) base=m[1]+(Number(m[2])-(parseInt(field.offset,10)||0));
  }
  if(device?.driverType==='mitsubishi_mc'){
    const field=props.type.fields.find(f=>name+'.'+f.name===tag.id);
    const m=/^(ZR|D|W|R)([0-9A-F]+)/i.exec(tag.address);
    if(m && field){
      const radix=/^(ZR|W)$/i.test(m[1])?16:10;
      base=m[1]+(parseInt(m[2],radix)-(parseInt(field.offset,10)||0)).toString(radix).toUpperCase();
    }
  }
  if(device?.driverType==='siemens_s7'){
    const field=props.type.fields.find(f=>name+'.'+f.name===tag.id);
    const m=/^((?:DB\d+\.DB|[MIQVEA]))[XBWDSL]?(\d+)/i.exec(tag.address);
    if(m && field) base=m[1]+'B'+(Number(m[2])-(parseInt(field.offset,10)||0));
  }
  if (device && isModbus(device.driverType)) {
    const field = props.type.fields.find(f => name + '.' + f.name === tag.id);
    const address = /^((?:\d+@)?(?:hr|ir)):(\d+)/.exec(tag.address);
    if (address && field) base = address[1] + ':' + (Number(address[2]) - (parseInt(field.offset,10) || 0));
  }
  return { name, typeId: props.type.id, deviceId: device?.id ?? null, base, interval:tag.pollIntervalMs || 500, writable:tag.writable };
}

export function StructureInstanceDialog(props: Props) {
  const { type, sync, tags, links, selected, devices, close, created } = props;
  const targets = devices.filter(d => isModbus(d.driverType) || d.driverType==='omron_fins' || d.driverType==='mitsubishi_mc' || d.driverType==='siemens_s7' || d.driverType==='mqtt');
  const names = [...new Set(tags.filter(t => t.udtName === type.name && t.id.indexOf('.') > 0).map(t => t.id.split('.')[0]))].sort();
  const initial = targets.find(d => d.id === selected?.id);
  const specFor = (name: string) => links?.[name]?.instance ?? legacySpec(props, name);
  const [spec, setSpec] = useState<StructureInstance>(() => sync ? specFor(names[0]) : {
    typeId: type.id, name: '', base: baseFor(initial), interval: 500, deviceId: initial?.id ?? null, writable: !initial,
  });
  const [preview, setPreview] = useState<StructurePreview>();
  const [checked, setChecked] = useState(new Set<string>());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const linked = sync && !!links?.[spec.name]?.instance;
  const device = targets.find(d => d.id === spec.deviceId);
  const mqtt = device?.driverType === 'mqtt';
  const change = (patch: Partial<StructureInstance>) => {
    setSpec({ ...spec, ...patch }); setError(''); setPreview(undefined); setChecked(new Set());
  };
  const toggle = (item: StructureChange, on: boolean) => {
    const next = new Set(checked);
    if (on) {
      next.add(item.key);
      const member = preview?.changes.find(c => c.tagId === item.tagId && c.kind === 'tag' && !c.before);
      if (member) next.add(member.key);
    } else {
      next.delete(item.key);
      if (item.kind === 'tag' && !item.before) {
        for (const c of preview?.changes ?? []) if (c.tagId === item.tagId) next.delete(c.key);
      }
    }
    setChecked(next);
  };
  return <DialogSurface wide={sync || preview ? 'full' : true} title={sync ? '同步已有实例' : '新建结构体实例'} cancel={() => { if (!busy) close(); }}>
    <form className="flex flex-col gap-4 p-5 text-xs text-zinc-300" onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      setBusy(true); setError('');
      const current = { ...spec, name: spec.name.trim(), base: spec.base.trim() };
      try {
        if (!preview) {
          const plan = await scadaApi.previewStructure(current, sync);
          setPreview(plan);
          const choices = plan.changes.filter(c => !sync || autoSelect(c));
          const skipped = new Set(plan.changes.filter(c => c.kind === 'tag' && !c.before && !choices.includes(c)).map(c => c.tagId));
          setChecked(new Set(choices.filter(c => !skipped.has(c.tagId)).map(c => c.key)));
        } else {
          const saved = await scadaApi.applyStructure(current, sync, preview.revision, [...checked]);
          created(current, sync ? saved.changes.length : saved.tags.length);
        }
      } catch (ex) { setError(String(ex)); setPreview(undefined); }
      finally { setBusy(false); }
    }}>
      <p className="text-blue-300">{type.name} · {type.fields.length} 个成员{sync && ' · ' + names.length + ' 个实例'}</p>
      <fieldset disabled={busy} className="grid grid-cols-2 gap-3">
        {sync ? <label>选择实例<select className={input} value={spec.name} onChange={e => change(specFor(e.target.value))}>
          {names.map(n => <option key={n} value={n}>{n}</option>)}
        </select></label> :
          <label>实例名<input className={input} autoFocus required maxLength={64} value={spec.name} placeholder="例如 Pump01" onChange={e => change({ name: e.target.value })}/></label>}
        <label>绑定目标<select className={input} disabled={linked} value={spec.deviceId ?? ''} onChange={e => {
          const next = targets.find(d => d.id === e.target.value);
          change({deviceId:next?.id ?? null, base:baseFor(next), writable:!next});
        }}>
          <option value="">内部变量</option>
          {targets.map(d => <option key={d.id} value={d.id}>{d.name} · {d.driverType}{d.enabled ? '' : ' · 已禁用'}</option>)}
        </select></label>
        {device && <label>{mqtt ? 'JSON 数据主题' : device.driverType==='omron_fins' ? '起始字 · DM100 / WR0 / EM0:100' : device.driverType==='mitsubishi_mc' ? '起始字 · D100 / W10 / R0 / ZR0' : device.driverType==='siemens_s7' ? '起始字节 · 成员按字节偏移' : '起始寄存器（可写 2@hr:10）'}<input disabled={linked} className={input} required value={spec.base} placeholder={mqtt ? 'factory/pump01' : baseFor(device)} onChange={e => change({base:e.target.value})}/></label>}
        {device && !mqtt && <label>采集周期 (ms)<input disabled={linked} className={input} type="number" required min={10} max={86400000} value={spec.interval} onChange={e => change({interval:+e.target.value})}/></label>}
        {device?.driverType==='omron_fins' && <p className="col-span-2 text-blue-300">按字偏移，位号 0–15。文本 +4/8 占 8 字。EM 区号使用十六进制。</p>}
        {device?.driverType==='mitsubishi_mc' && <p className="col-span-2 text-blue-300">偏移按字计算，字内位只读。含布尔成员的实例请选择只读模式。</p>}
        {!mqtt && <label className="col-span-2 flex items-center gap-2"><input disabled={linked} type="checkbox" checked={spec.writable} onChange={e => change({writable:e.target.checked})}/>允许写入新增成员</label>}
      </fieldset>
      {sync && !linked && <p className="text-amber-300">旧实例缺少同步记录，请核对设备和基地址。首次应用时保存绑定，无法确认来源的差异默认跳过。</p>}
      {sync && <p className="leading-5 text-zinc-400">只应用勾选项。现场改动、删除报警、地址或类型调整需手动勾选。同步归档会替换该成员的历史组，缩短保留期可能清理旧数据。内部变量类型变化后值将重置。</p>}
      {preview ? <div className="max-h-[42vh] overflow-auto rounded border border-zinc-700">
        <table className="w-full table-fixed text-left text-xs [&_td]:break-words [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2">
          <thead className="sticky top-0 bg-zinc-800 text-zinc-400"><tr>
            {sync && <th className="w-14">应用</th>}<th className="w-1/4">成员 / 配置</th>{sync && <th>现场配置</th>}<th>应用后</th>
          </tr></thead>
          <tbody>{preview.changes.map(c => <tr key={c.key} className="border-t border-zinc-800">
            {sync && <td><input type="checkbox" aria-label={c.tagId + ' ' + kinds[c.kind]} disabled={busy || c.locked} checked={checked.has(c.key)} onChange={e => toggle(c,e.target.checked)}/></td>}
            <td><div className="font-mono text-blue-300">{c.tagId}</div>
              <span className="text-zinc-400">{kinds[c.kind]}</span>
              <span className={c.conflict || !c.after ? 'ml-2 text-amber-300' : 'ml-2 text-emerald-400'}>
                {c.locked ? '保留' : c.conflict ? '现场差异' : !c.after ? '移除' : c.before ? '更新' : '新增'}
              </span>
            </td>
            {sync && <td className="text-zinc-400">{describe(c,'before')}</td>}<td>{describe(c,'after')}</td>
          </tr>)}</tbody>
        </table>
        {!preview.changes.length && <p className="p-6 text-center text-emerald-400">实例与模板一致，无需同步。</p>}
      </div> : <div className="max-h-56 overflow-auto rounded border border-zinc-700">
        <table className="w-full text-left text-xs [&_td]:px-3 [&_td]:py-2 [&_th]:px-3 [&_th]:py-2">
          <thead className="sticky top-0 bg-zinc-800 text-zinc-400"><tr><th>变量 ID</th><th>类型</th><th>偏移</th><th>单位</th><th>报警</th><th>归档</th></tr></thead>
          <tbody>{type.fields.map(f => <tr key={f.name} className="border-t border-zinc-800">
            <td className="font-mono text-blue-300">{(spec.name.trim() || '实例') + '.' + f.name+(f.arrayLen?'['+f.arrayLen+']':'')}</td>
            <td>{f.dataType==='struct'?'子结构体':f.dataType}</td><td>{f.offset}{f.arrayLen?' · 步长 '+f.stride:''}</td><td>{f.unit || '—'}</td><td>{f.alarmTemplates?.length ?? 0}</td>
            <td>{!f.archive ? '关闭' : f.archiveTemplate?.triggerMode === 'cycle' ? '周期' : '变化'}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      <footer className="flex items-center justify-end gap-3">
        {preview && <span className="mr-auto text-emerald-400">校验通过 · {sync ? '已选 ' + checked.size + ' / ' + preview.changes.length + ' 项' : '将新增 ' + preview.tags.length + ' 个变量'}</span>}
        <button type="button" className={dialogCancel} disabled={busy} onClick={close}>取消</button>
        <button className={dialogPrimary} disabled={busy || (!!preview && !checked.size)}>{busy ? '处理中…' : preview ? sync ? '确认同步' : '确认生成' : sync ? '预览差异' : '校验并预览'}</button>
      </footer>
    </form>
  </DialogSurface>;
}
