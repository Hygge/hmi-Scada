import {useLayoutEffect, useMemo, useRef, useState} from 'react';
import {useEditorStore} from '../../stores/useEditorStore';
import {useTagStore} from '../../stores/useTagStore';
import {DialogSurface, dialogCancel, dialogInput, dialogPrimary} from '../common/DialogHost';
import {uniqueName} from '../common/dialogs';
import {SymbolRenderer} from '../symbols/SymbolRenderer';
import {boardStyle, type Theme} from '../symbols/boardTheme';
import {ThemePicker} from './ThemePicker';
import {templates, buildLayout, suggestedMapping, slotInfo, type IndustrialTemplate} from './industrialTemplates';

export function IndustrialTemplateDialog({projectId,close}: {projectId:string;close:()=>void}) {
  const [template,select] = useState<IndustrialTemplate>(templates[0]);
  const tags = useTagStore(s=>s.definitionList);
  const screens = useEditorStore(s=>s.screens);
  const create = useEditorStore(s=>s.createScreen);
  const [name,setName] = useState(template.name);
  const [theme,setTheme] = useState<Theme>('ocean');
  const [folder,setFolder] = useState('工业看板');
  const [mapping,setMapping] = useState(()=>suggestedMapping(template,tags));
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [blank,setBlank] = useState(false);
  const preview = useRef<HTMLDivElement>(null);
  const [scale,setScale] = useState(.4);
  useLayoutEffect(()=>{
    const el=preview.current!;
    const resize=()=>setScale(el.clientWidth/1600);
    const observer=new ResizeObserver(resize);
    observer.observe(el);resize();
    return ()=>observer.disconnect();
  },[]);
  const layout = useMemo(()=>buildLayout(template,blank?{}:mapping,name.trim(),theme),[template,mapping,name,blank,theme]);
  const selected = Object.values(mapping).filter(Boolean);
  const missing = template.slots.length-selected.length;
  const issue = !name.trim() || !folder.trim() ? '请填写页面名称与目录'
    : uniqueName(screens.filter(s=>s.folder===folder.trim()).map(s=>s.name))(name.trim())
    || (!blank && new Set(selected).size !== selected.length ? '同一测点不能重复映射' :
      !blank && missing ? '还有 '+missing+' 个测点待选，也可以仅创建布局' : '');
  const save = async () => {
    if (issue || busy) return;
    setBusy(true);
    try {
      await create(projectId,name.trim(),folder.trim(),layout);
      useEditorStore.getState().setZoom(Math.max(.25,Math.min(1,(window.innerWidth-648)/1600,(window.innerHeight-250)/900)));
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return <DialogSurface title="工业组态模板" wide="full" cancel={()=>{if(!busy)close();}}>
    <fieldset disabled={busy} className="p-5 text-sm">
      <div className="mb-4 flex flex-wrap gap-2">
        {templates.map(t=><button type="button" key={t.id} aria-pressed={template.id===t.id}
          className="rounded-lg border border-zinc-700 px-4 py-2 text-zinc-300 aria-pressed:border-sky-600 aria-pressed:bg-sky-950 aria-pressed:text-sky-200"
          onClick={()=>{select(t);setMapping(suggestedMapping(t,tags));setName(t.name);setBlank(false);setError('');}}>{t.name}</button>)}
      </div>
      <div className="grid items-start gap-5 md:grid-cols-[minmax(0,1fr)_320px]">
        <div>
          <div className="relative aspect-video w-full overflow-hidden rounded-lg" ref={preview}>
            <div inert className="absolute origin-top-left" style={{...boardStyle(theme),width:1600,height:900,background:layout.background,transform:'scale('+scale+')'}}>
              {layout.content.nodes.map(n=><div key={n.id} className="absolute" style={{left:n.x,top:n.y,width:n.width,height:n.height}}>
                <SymbolRenderer node={n} interactive={false}/>
              </div>)}
            </div>
          </div>
          <div className="mt-3"><ThemePicker value={theme} onChange={setTheme}/></div>
          <p className="mt-3 text-zinc-300">{template.description}</p>
          <p className="mt-2 text-xs leading-5 text-zinc-400">1600 × 900 · 使用当前快照预览布局。创建为独立页面，可在画布上编辑每个图元。请核对量程和单位。</p>
        </div>
        <div className="grid gap-3 text-xs text-zinc-300">
          <label>页面名称<input className={dialogInput+' mt-1'} value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>保存目录<input className={dialogInput+' mt-1'} value={folder} onChange={e=>setFolder(e.target.value)}/></label>
          {!!template.slots.length && <>
            <label className="flex items-center gap-2"><input type="checkbox" checked={blank} onChange={e=>setBlank(e.target.checked)}/>仅创建布局，稍后逐个绑定</label>
            {!blank && <div className="max-h-[32vh] space-y-2 overflow-auto pr-1">
              {template.slots.map(key=>{
                const slot=slotInfo(key);
                return <label key={key} className="grid grid-cols-[105px_1fr] items-center gap-1">{slot.name} · {slot.unit==='bool'?'开关':slot.unit}
                  <select className="min-w-0 rounded border border-slate-700 bg-slate-950 p-1.5 text-sky-300" value={mapping[key] ?? ''}
                    onChange={e=>setMapping({...mapping,[key]:e.target.value})}>
                    <option value="">选择测点</option>
                    {tags.filter(slot.accepts).map(t=><option key={t.id} value={t.id}>{t.id} · {t.name}</option>)}
                  </select>
                </label>;
              })}
            </div>}
          </>}
        </div>
      </div>
      <footer className="mt-5 flex items-center justify-end gap-3 border-t border-zinc-700 pt-4">
        <span role="status" className="mr-auto text-amber-300">{error || issue}</span>
        <button type="button" className={dialogCancel} onClick={close}>取消</button>
        <button type="button" className={dialogPrimary} disabled={!!issue || busy} onClick={()=>void save()}>{busy?'创建中…':'创建并打开'}</button>
      </footer>
    </fieldset>
  </DialogSurface>;
}
