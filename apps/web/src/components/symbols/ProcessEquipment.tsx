import {memo, useId} from 'react';
import type {CanvasNode} from '../../types/scada';
import {pathOf} from '../workbench/geometry';

const paint = (id:string) => 'url(#'+id+')';

export function Finish({id,color}:{id:string;color:string}) {
  return <defs>
    <linearGradient id={id+'steel'} x2="0" y2="1">
      <stop stopColor="#516274"/><stop offset=".14" stopColor="#d7e6f1"/>
      <stop offset=".34" stopColor="#97aec2"/><stop offset=".69" stopColor="#425468"/>
      <stop offset=".95" stopColor="#1e2c3d"/><stop offset="1" stopColor="#8597aa"/>
    </linearGradient>
    <linearGradient id={id+'enamel'} x2="0" y2="1">
      <stop stopColor="#192c3e"/><stop offset=".12" stopColor={color}/>
      <stop offset=".22" stopColor="#dcf9fc"/><stop offset=".32" stopColor={color}/>
      <stop offset="1" stopColor="#112235"/>
    </linearGradient>
    <radialGradient id={id+'face'} cx=".33" cy=".21" r=".83">
      <stop stopColor="#f1fafa"/><stop offset=".34" stopColor={color}/>
      <stop offset=".81" stopColor="#21364a"/><stop offset="1" stopColor={color}/>
    </radialGradient>
  </defs>;
}

export const Pump = memo(function Pump({running,fault}:{running:boolean;fault:boolean}) {
  const id=useId();
  const color=fault ? '#fb525b' : running ? '#26daa2' : '#91a6be';
  const steel=paint(id+'steel'), enamel=paint(id+'enamel');
  return <svg aria-hidden viewBox="0 0 120 90" className="min-h-0 w-full flex-1">
    <Finish id={id} color={color}/>
    <path d="M22 81L30 57H94L101 81Z" fill={steel} stroke="#111d2b"/>
    <rect x="12" y="78" width="96" height="8" rx="2" fill={steel}/>
    <rect x="37" y="35" width="82" height="20" fill={steel}/>
    <rect x="54" y="22" width="52" height="46" rx="10" fill={enamel} stroke="#101f30"/>
    <rect x="73" y="14" width="20" height="10" rx="2" fill={steel}/>
    {[29,35,41,47,53,59].map(y=><path key={y} d={'M69 '+y+'h30'} stroke="#102438" strokeOpacity=".7" strokeWidth="2"/>)}
    <rect x="99" y="24" width="8" height="42" rx="3" fill={steel}/>
    <path d="M21 43V9H57V20H38V45Z" fill={enamel} stroke="#102031"/>
    <rect x="54" y="5" width="6" height="20" rx="1" fill={steel}/>
    <rect x="1" y="34" width="20" height="22" fill={steel}/>
    <rect x="2" y="29" width="6" height="32" rx="1" fill={steel}/>
    <circle cx="41" cy="45" r="34" fill={paint(id+'face')} stroke="#192c40" strokeWidth="2"/>
    <circle cx="41" cy="45" r="25" fill="#0a1a29" stroke={steel} strokeWidth="4"/>
    {Array.from({length:8},(_,i)=><circle key={i} transform={'rotate('+i*45+' 41 45)'} cx="41" cy="15" r="1.8" fill={steel} stroke="#243646"/>)}
    <g transform="translate(41 45)">
      <g className={running && !fault ? 'animate-impeller' : undefined}>
        {Array.from({length:6},(_,i)=><path key={i} transform={'rotate('+i*60+')'} d="M-3 -3Q-3 -17 13 -17Q3 -13 4 0Z" fill={color}/>)}
      </g>
    </g>
    <circle cx="41" cy="45" r="7" fill={steel} stroke="#112235"/>
    <circle cx="41" cy="45" r="2.5" fill="#25354b"/>
  </svg>;
});

export const Valve = memo(function Valve({open}:{open:boolean}) {
  const id=useId(), color=open?'#2cddac':'#f6b64c';
  const steel=paint(id+'steel'), enamel=paint(id+'enamel');
  return <svg aria-hidden viewBox="0 0 96 72" className="min-h-0 w-full flex-1">
    <Finish id={id} color={color}/>
    <rect x="44" y="18" width="8" height="30" fill={steel}/>
    <rect x="29" y="5" width="38" height="20" rx="5" fill={enamel} stroke="#102131"/>
    <rect x="38" y="10" width="20" height="10" rx="2" fill="#132235"/>
    <path d={open?'M41 15H55':'M48 11V19'} stroke={color} strokeWidth="3"/>
    <rect x="0" y="35" width="96" height="22" fill={steel}/>
    <path d="M13 29L48 41L83 29V63L48 51L13 63Z" fill={enamel} stroke="#1d3140"/>
    {[8,81].map(x=><rect key={x} x={x} y="26" width="7" height="40" rx="1.5" fill={steel} stroke="#273645"/>)}
    <circle cx="48" cy="46" r="17" fill={paint(id+'face')} stroke={steel} strokeWidth="3"/>
    <path d={open?'M38 46H58':'M48 36V56'} stroke="#132638" strokeWidth="5" strokeLinecap="round"/>
  </svg>;
});

export function Tank({level,color,reading,label,min,max,alert}:{
  level:number;color:string;reading:string;label:string;min:number;max:number;alert:boolean;
}) {
  const id=useId(), y=182-level*1.5;
  return <div className="relative flex h-full w-full flex-col items-center select-none" style={{containerType:'size'}}>
    <div className="relative min-h-0 w-full flex-1">
      <svg width="100%" height="100%" viewBox="0 0 144 212" preserveAspectRatio="none" aria-hidden>
        <Finish id={id} color={color}/>
        <defs>
          <linearGradient id={id+'glass'}>
            <stop stopColor="#091323"/><stop offset=".09" stopColor="#aacbdf" stopOpacity=".54"/>
            <stop offset=".26" stopColor="#edfaff" stopOpacity=".23"/><stop offset=".4" stopColor="#829eb6" stopOpacity=".07"/>
            <stop offset=".81" stopColor="#192837" stopOpacity=".52"/><stop offset="1" stopColor="#bdcede" stopOpacity=".84"/>
          </linearGradient>
        </defs>
        <rect x="31" y="177" width="82" height="31" rx="4" fill={paint(id+'steel')}/>
        <rect x="54" y="4" width="36" height="20" rx="3" fill={paint(id+'steel')}/>
        <path d="M9 32C9 6 135 6 135 32V182C135 208 9 208 9 182Z" fill="#122437" stroke="#849db4" strokeWidth="2"/>
        {level>0 && <>
          <path d={'M10 '+y+'H134V182C134 206 10 206 10 182Z'} fill={color} opacity=".86"/>
          <ellipse cx="72" cy={y} rx="62" ry="10" fill={color} stroke="#d9f8ff" strokeOpacity=".75"/>
        </>}
        <path d="M9 32C9 6 135 6 135 32V182C135 208 9 208 9 182Z" fill={paint(id+'glass')}/>
        <path d="M9 31C9 6 135 6 135 31Q72 14 9 31" fill={paint(id+'steel')}/>
        <path d="M10 182Q72 206 134 182" stroke="#d8e5f2" opacity=".6" fill="none" strokeWidth="3"/>
        {Array.from({length:21},(_,i)=><path key={i} d={'M125 '+(32+i*7.5)+'h'+(i%5===0?-13:-6)} stroke="#eff9ff" opacity=".88"/>)}
        {[max,min].map((v,i)=><text key={i} x="108" y={i?184:36} fill="white" fontSize="12" textAnchor="end" stroke="#132437" strokeWidth="3" paintOrder="stroke">{v}</text>)}
      </svg>
      <b className="absolute top-1/2 left-1/2 -translate-1/2 rounded-md border border-white/20 bg-slate-950/85 px-2 py-1 font-mono whitespace-nowrap" style={{fontSize:'min(12cqw,8cqh)',color:alert?'#fbbf24':'white'}}>{reading}</b>
    </div>
    <strong className="max-w-full truncate rounded bg-slate-950/75 px-2 text-slate-200" style={{fontSize:'min(11cqw,8cqh)'}}>{label}</strong>
  </div>;
}

export const Pipe = memo(function Pipe({node,active,unknown}:{node:CanvasNode;active:boolean;unknown:boolean}) {
  const props=node.props;
  const routed=Array.isArray(props.pathPoints);
  const width=routed ? Math.max(2,Math.min(64,Number(props.strokeWidth)||14)) :
    (props.orientation==='vertical' ? node.width : node.height)*.84;
  const points=pathOf(node);
  const coords=points.map(p=>p.x+','+p.y).join(' ');
  const fluid=String(props.fluidColor??'#38bdf8');
  const reverse=props.flowDirection==='reverse';
  const period=Math.max(16,Math.round(width*2.1));
  const speed=Math.min(240,Math.max(10,Number(props.flowSpeed) || 48));
  const motion=active && props.flowStyle!=='steady';
  return <svg width="100%" height="100%" fill="none" strokeLinejoin="round" strokeLinecap={routed?'round':'butt'} overflow="visible"
    data-flow={unknown?'unknown':active?'active':'idle'}>
    <polyline pointerEvents="stroke" points={coords} stroke={String(props.pipeColor??'#475569')} strokeWidth={width}/>
    <polyline points={coords} stroke="#d5e6fc" strokeOpacity=".48" strokeWidth={width*.84}/>
    <polyline points={coords} stroke="#152638" strokeWidth={width*.7}/>
    <polyline points={coords} stroke={unknown?'#fbbf24':active?fluid:'#718398'} strokeOpacity={unknown ? 1 : active ? .65 : .38}
      strokeDasharray={unknown?'2 6':undefined} strokeWidth={width*.5}/>
    {motion && <polyline className={reverse?'animate-pipe-reverse':'animate-pipe-forward'}
      points={coords} stroke={fluid} strokeWidth={width*.43} strokeLinecap="round"
      strokeDasharray={period*.42+' '+period*.58} style={{animationDuration:period/speed+'s','--flow-period':period} as React.CSSProperties}/>}
    {active && width>=8 && points.slice(1).map((end,i)=>{
      const start=points[i], dx=end.x-start.x, dy=end.y-start.y;
      if (Math.hypot(dx,dy)<width*3) return null;
      const angle=Math.atan2(dy,dx)*180/Math.PI+(reverse?180:0);
      const t=reverse ? .22 : .78;
      return <path key={i} transform={'translate('+(start.x+dx*t)+' '+(start.y+dy*t)+') rotate('+angle+') scale('+width/16+')'}
        d="M-3 -4L2 0L-3 4" stroke="white" strokeWidth="2.2" strokeLinecap="round"/>;
    })}
  </svg>;
});
