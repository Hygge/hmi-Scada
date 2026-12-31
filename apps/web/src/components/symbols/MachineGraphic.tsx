import {memo, useId, type CSSProperties} from 'react';
import {Finish} from './ProcessEquipment';
import type {MachineType} from './machineCatalog';

interface Parts {
  steel:string; enamel:string; face:string; lamp:string; moving:boolean; position?:boolean;
}

function Wheel({x,y,r,steel,face,moving,fan=false}:{x:number;y:number;r:number;fan?:boolean} & Pick<Parts,'steel'|'face'|'moving'>) {
  return <g transform={'translate('+x+' '+y+') scale('+r/50+')'}>
    <circle r="49" fill="#0c1c2d" stroke={steel} strokeWidth="4"/>
    <g className={moving?'machine-spin':undefined}>
      {Array.from({length:6},(_,i)=><path key={i} transform={'rotate('+i*60+')'}
        d={fan?'M0 -7Q-17 -25 -5 -43Q9 -49 21 -38Q12 -12 0 -7Z':'M-4 -9L-3 -46H3L5 -9Z'}
        fill={fan?face:steel} stroke="#c3dfec" strokeWidth=".65"/>)}
    </g>
    <circle r="12" fill={face} stroke={steel} strokeWidth="3"/>
    <circle r="4" fill="#23354a"/>
  </g>;
}

function Fan(p:Parts) {
  return <>
    <rect x="6" y="6" width="108" height="108" rx="12" fill={p.steel} stroke="#172736" strokeWidth="2"/>
    <rect x="10" y="10" width="100" height="100" rx="10" fill="#243648"/>
    <circle cx="60" cy="60" r="51" fill={p.enamel}/>
    <Wheel {...p} x={60} y={60} r={47} fan/>
    {[0,90,180,270].map(a=><g key={a} transform={'rotate('+a+' 60 60)'}>
      <circle cx="18" cy="18" r="4" fill={p.steel} stroke="#111d2d"/>
      <path d="M16 18H20" stroke="#233748" strokeWidth="1.5"/>
    </g>)}
    <circle cx="60" cy="60" r="29" stroke="#b3cbdf" opacity=".32" fill="none"/>
  </>;
}

function Motor(p:Parts) {
  return <>
    <path d="M37 76H128L137 101H30Z" fill={p.steel}/>
    <rect x="23" y="99" width="120" height="7" rx="2" fill={p.steel}/>
    <rect x="5" y="26" width="52" height="65" rx="13" fill={p.steel}/>
    {[22,28,34].map(x=><path key={x} d={'M'+x+' 33v49'} stroke="#344b63" strokeWidth="3"/>)}
    <rect x="35" y="20" width="96" height="76" rx="8" fill={p.enamel} stroke="#0f2437"/>
    <rect x="53" y="8" width="43" height="15" rx="2" fill={p.steel}/>
    <rect x="50" y="6" width="49" height="5" rx="1" fill={p.enamel}/>
    {Array.from({length:8},(_,i)=><path key={i} d={'M42 '+(30+i*8)+'h70'} stroke="#122538" strokeWidth="4" opacity=".65"/>)}
    <rect x="55" y="44" width="29" height="22" rx="2" fill="#1c3043" stroke={p.steel}/>
    <path d="M61 50h17M61 55h17M61 60h9" stroke="#98b2c7" strokeWidth="2"/>
    <ellipse cx="123" cy="58" rx="30" ry="38" fill={p.face} stroke={p.steel} strokeWidth="4"/>
    <ellipse cx="124" cy="58" rx="19" ry="25" fill="#132337" stroke={p.steel} strokeWidth="3"/>
    <g transform="translate(124 58) scale(.76 1)">
      <g className={p.moving?'machine-spin':undefined}>
        {[0,90,180,270].map(a=><path key={a} d="M-4 -10L-5 -21H5L4 -10Z" transform={'rotate('+a+')'} fill={p.enamel}/>)}
      </g>
    </g>
    <rect x="123" y="50" width="47" height="16" fill={p.steel}/>
    <ellipse cx="170" cy="58" rx="6" ry="8" fill={p.steel} stroke="#293c50"/>
  </>;
}

function Compressor(p:Parts) {
  return <>
    {[40,143].map(x=><circle key={x} cx={x} cy="121" r="12" fill="#142538" stroke={p.steel} strokeWidth="5"/>)}
    <path d="M18 92H9V45Q9 39 16 39H38M125 38H164V87" fill="none" stroke="#a5bfd0" strokeWidth="5"/>
    <rect x="15" y="68" width="153" height="53" rx="26" fill={p.enamel} stroke="#17283b" strokeWidth="2"/>
    {[46,135].map(x=><rect key={x} x={x} y="66" width="8" height="57" rx="2" fill={p.steel}/>)}
    <rect x="33" y="57" width="115" height="12" rx="2" fill={p.steel}/>
    {[-27,27].map(a=><g key={a} transform={'rotate('+a+' 110 56)'}>
      <rect x="98" y="9" width="24" height="46" rx="3" fill={p.steel}/>
      {[13,19,25,31].map(y=><rect key={y} x="94" y={y} width="32" height="4" fill={p.steel}/>)}
      <rect x="95" y="4" width="30" height="8" rx="2" fill={p.enamel}/>
    </g>)}
    <rect x="28" y="25" width="50" height="33" rx="5" fill={p.steel}/>
    <path d="M51 18L114 33V66L51 63Z" fill="#172738" stroke="#9aafbc" strokeWidth="2"/>
    <Wheel {...p} x={50} y={40} r={23}/>
    <circle cx="110" cy="50" r="16" fill={p.face} stroke={p.steel} strokeWidth="4"/>
    <rect x="71" y="86" width="42" height="18" rx="3" fill="#132438"/>
    <path d="M78 96h14m-14 -4h10" stroke="#b6cddd" strokeWidth="2"/>
    <circle cx="104" cy="95" r="4" fill={p.lamp}/>
  </>;
}

function Conveyor(p:Parts) {
  return <>
    {[38,168].map(x=><g key={x}>
      <rect x={x} y="58" width="11" height="34" fill={p.steel}/>
      <rect x={x-9} y="89" width="29" height="7" rx="2" fill={p.steel}/>
    </g>)}
    <path d="M49 87L79 60H139L168 87" stroke="#6c8da8" strokeWidth="6" fill="none"/>
    <rect x="6" y="34" width="206" height="41" rx="21" fill="#142639" stroke="#859bb0" strokeWidth="3"/>
    <rect x="7" y="35" width="204" height="39" rx="20" fill="none" stroke={p.lamp} strokeWidth="3.5"
      pathLength="300" strokeDasharray="9 6" className={p.moving?'machine-belt':undefined}/>
    {[28,68,108,148,188].map(x=><Wheel key={x} {...p} x={x} y={54} r={15}/>)}
    <rect x="28" y="60" width="160" height="10" rx="2" fill={p.enamel}/>
    {[36,92,148].map(x=><g key={x}>
      <rect x={x} y="7" width="35" height="25" rx="2" fill="#bb8754" stroke="#ecbd82"/>
      <path d={'M'+(x+15)+' 7v10h6V7'} fill="#f7cf9a"/>
      <path d={'M'+(x+4)+' 27h10'} stroke="#613f2c" strokeWidth="2"/>
    </g>)}
  </>;
}

function Mixer(p:Parts) {
  return <>
    {[24,86].map(x=><rect key={x} x={x} y="117" width="10" height="38" rx="2" fill={p.steel}/>)}
    <rect x="54" y="123" width="12" height="29" fill={p.steel}/>
    <rect x="49" y="148" width="22" height="5" fill={p.steel}/>
    <path d="M12 53Q12 34 60 34T108 53V118Q108 137 60 137T12 118Z" fill={p.steel} stroke="#192d43"/>
    <rect x="18" y="54" width="84" height="63" rx="7" fill="#0d2335" stroke="#bacede" strokeWidth="2"/>
    <rect x="54" y="25" width="12" height="79" fill={p.steel}/>
    <rect x="40" y="6" width="40" height="25" rx="5" fill={p.enamel} stroke="#152639"/>
    <path d="M39 31h42" stroke="#95b2c6" strokeWidth="5"/>
    {[47,53,59,65,71].map(x=><path key={x} d={'M'+x+' 10v16'} stroke="#132434" strokeWidth="2.5" opacity=".6"/>)}
    {[73,99].map(y=><g key={y} transform={'translate(60 '+y+') scale(1 .38)'}>
      <g className={p.moving?'machine-spin':undefined}>
        {[0,120,240].map(a=><path key={a} transform={'rotate('+a+')'} d="M-4 0L-9 -31L8 -34L4 0Z" fill={p.enamel} stroke="#ced9e3"/>)}
        <circle r="7" fill={p.steel}/>
      </g>
    </g>)}
    <path d="M25 59v51" stroke="white" strokeWidth="6" opacity=".16"/>
    <rect x="6" y="46" width="108" height="7" rx="2" fill={p.steel}/>
    <rect x="6" y="117" width="108" height="7" rx="2" fill={p.steel}/>
  </>;
}

function HeatExchanger(p:Parts) {
  return <>
    {[42,139].map(x=><path key={x} transform={'translate('+x+' 0)'} d="M-8 77H8L14 107H-14Z" fill={p.steel}/>)}
    <rect x="2" y="51" width="186" height="15" fill={p.steel}/>
    {[50,129].map((x,i)=><g key={x} transform={'translate('+x+' '+(i?84:6)+')'}>
      <rect x="-8" width="16" height="26" fill={p.steel}/>
      <rect x="-13" y={i?21:0} width="26" height="6" fill={p.steel}/>
    </g>)}
    <rect x="13" y="24" width="164" height="68" rx="24" fill={p.enamel} stroke="#263849"/>
    <rect x="33" y="34" width="124" height="48" rx="4" fill="#182c41"/>
    {[31,153].map(x=><rect key={x} x={x} y="20" width="8" height="76" rx="2" fill={p.steel}/>)}
    {[63,94,125].map(x=><rect key={x} x={x} y="35" width="5" height="46" fill={p.steel}/>)}
    {[41,52,63,74].map((y,i)=><g key={y} transform={'translate(0 '+y+')'}>
      <path d="M40 0H153" stroke={i%2?'#43b8fa':'#ff9955'} strokeWidth="6" opacity=".85"/>
      {p.moving && <path d={i%2?'M153 0H40':'M40 0H153'} stroke="#fff" strokeWidth="2" strokeDasharray="5 10" className="machine-belt"/>}
    </g>)}
  </>;
}

function Transformer(p:Parts) {
  return <>
    <rect x="12" y="125" width="135" height="9" rx="2" fill={p.steel}/>
    <rect x="23" y="44" width="114" height="82" rx="6" fill={p.enamel} stroke="#102133"/>
    {[9,106].map(x=><g key={x}>
      {Array.from({length:6},(_,i)=><rect key={i} x={x+i*8} y="58" width="6" height="60" rx="2" fill={p.steel} stroke="#263a4a"/>)}
    </g>)}
    <rect x="12" y="41" width="135" height="10" rx="2" fill={p.steel}/>
    {[37,80,123].map(x=><g key={x} transform={'translate('+x+' 0)'}>
      <rect x="-5" y="6" width="10" height="37" rx="2" fill={p.steel}/>
      {[15,22,29,36].map(y=><ellipse key={y} cy={y} rx="12" ry="4" fill={p.steel} stroke="#273f53"/>)}
    </g>)}
    <rect x="61" y="68" width="38" height="40" rx="4" fill="#172635" stroke={p.steel}/>
    <path d="M80 73L65 99H95Z" fill="#ffcd53"/>
    <path d="M81 78L74 90H81L78 96L86 86H79Z" fill="#182233"/>
    <circle cx="80" cy="60" r="4" fill={p.lamp} stroke="#0f2635"/>
  </>;
}

function Breaker(p:Parts) {
  return <>
    {[24,55,86].map(x=><g key={x}>
      <rect x={x-10} y="6" width="20" height="128" rx="3" fill={p.steel}/>
      {[13,127].map(y=><circle key={y} cx={x} cy={y} r="4" fill="#253445" stroke="#bccfdd"/>)}
    </g>)}
    <rect x="8" y="20" width="94" height="100" rx="5" fill={p.steel} stroke="#0e1b2c"/>
    <rect x="14" y="26" width="82" height="88" rx="4" fill="#203548"/>
    <path d="M25 36H51M25 41H42" stroke="#c1d4e2" strokeWidth="2"/>
    <rect x="68" y="33" width="18" height="9" rx="2" fill={p.lamp}/>
    <rect x="32" y="49" width="45" height="56" rx="6" fill="#091726" stroke="#546f8a"/>
    <path d="M22 53v9" stroke="white" strokeWidth="2.5"/>
    <circle cx="22" cy="95" r="4" fill="none" stroke="white" strokeWidth="1.7"/>
    {p.position===undefined ? <text x="55" y="84" fill="#facd69" textAnchor="middle" fontSize="21">?</text> :
      <g transform={p.position?'translate(55 61)':'translate(55 93)'}>
        <rect x="-25" y="-10" width="50" height="20" rx="3" fill={p.enamel} stroke={p.steel} strokeWidth="2"/>
        <path d="M-16 -2H16M-16 2H16" stroke="#1c2b39" strokeWidth="2"/>
      </g>}
  </>;
}

const drawings = {
  fan:[Fan,'120 120'],motor:[Motor,'180 112'],compressor:[Compressor,'182 140'],
  conveyor:[Conveyor,'218 102'],mixer:[Mixer,'120 160'],heat_exchanger:[HeatExchanger,'190 116'],
  transformer:[Transformer,'160 140'],breaker:[Breaker,'110 140'],
} as const;

export const MachineGraphic=memo(function MachineGraphic({type,accent,state,position,speed=0,reverse=false}:{
  type:MachineType;accent:string;state:'on'|'off'|'fault'|'unknown';position?:boolean;speed?:number;reverse?:boolean;
}) {
  const id=useId();
  const [Shape,box]=drawings[type];
  const lamp={on:'#42f2b3',off:'#91a7be',fault:'#ff5866',unknown:'#fbbf24'}[state];
  const color=state==='on'?accent:state==='fault'?lamp:'#849bb3';
  const paint=(name:string)=>'url(#'+id+name+')';
  const motion={'--machine-speed':speed+'s','--machine-direction':reverse?'reverse':'normal'} as CSSProperties;
  return <svg aria-hidden="true" viewBox={'0 0 '+box} className="h-full min-h-0 w-full" style={motion}>
    <Finish id={id} color={color}/>
    <Shape steel={paint('steel')} enamel={paint('enamel')} face={paint('face')} lamp={lamp}
      moving={state==='on' && speed>0} position={position}/>
  </svg>;
});
