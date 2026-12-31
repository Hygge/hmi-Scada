import {themes,type Theme} from '../symbols/boardTheme';

export function ThemePicker({value,onChange}:{value?:string;onChange:(id:Theme)=>void}) {
  return <div role="group" aria-label="看板主题" className="text-xs">
    <div className="mb-1.5 text-zinc-400">看板主题</div>
    <div className="grid max-w-sm grid-cols-3 gap-1.5">
      {(Object.keys(themes) as Theme[]).map(id=>{
        const t = themes[id];
        return <button type="button" key={id} aria-pressed={id===value} onClick={()=>onChange(id)}
          className="rounded-md border border-zinc-700 px-1 py-1.5 text-slate-100 hover:brightness-125 aria-pressed:border-sky-400"
          style={{background:t.panel}}>
          <span className="mb-1 flex justify-center gap-1">{t.accents.map(c=><i key={c} className="size-2 rounded-full" style={{background:c}}/>)}</span>
          {t.name}
        </button>;
      })}
    </div>
  </div>;
}
