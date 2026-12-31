import type {CSSProperties} from 'react';
import {isMachine} from './machineCatalog';
import type {CanvasNode, Screen} from '../../types/scada';

export const themes = {
  ocean: {name:'深海蓝', background:'#07111f', panel:'#0c182a', raised:'#132942', border:'#263c55', caption:'#83b5d6',
    accents:['#38bdf8','#2dd4bf','#a78bfa','#fbbf24']},
  jade: {name:'松石青', background:'#051817', panel:'#0b2526', raised:'#123938', border:'#26504e', caption:'#8ed1c7',
    accents:['#42e6c2','#6acbff','#b0dd74','#ffbb70']},
  graphite: {name:'石墨金', background:'#141416', panel:'#202126', raised:'#323237', border:'#45454a', caption:'#dbbe94',
    accents:['#ffca73','#7dd3fc','#c4b5fd','#71e4ca']},
};
export type Theme = keyof typeof themes;

export function palette(id?: string) {
  return id && Object.hasOwn(themes,id) ? themes[id as Theme] : themes.ocean;
}

export function boardStyle(id?:string) {
  const t = palette(id);
  return {'--board-panel':t.panel,'--board-raised':t.raised,'--board-border':t.border,'--board-caption':t.caption} as CSSProperties;
}

// Remap palette colours only. Never recolour alarm states, controls or custom drawing primitives.
export function recolor(node:CanvasNode, from:typeof themes.ocean, to:typeof themes.ocean) {
  const props = {...node.props};
  const key = node.type === 'trend' ? 'lineColor' : node.type === 'pipe' ? 'fluidColor'
    : node.type === 'tank' ? 'liquidColor' : node.type === 'rect' && node.name === '标题色条' ? 'fillColor'
    : isMachine(node.type) || ['metric','stat_card','ranking','value_card'].includes(node.type) ? 'accentColor' : '';
  const index = from.accents.indexOf(String(props[key]));
  if (key && index >= 0) props[key] = to.accents[index];
  else if (node.type === 'rect' && node.name === '工艺底板') {
    if (props.fillColor === from.panel) props.fillColor = to.panel;
    if (props.strokeColor === from.border) props.strokeColor = to.border;
  } else if (node.type === 'text' && props.color === from.caption) props.color = to.caption;
  else return node;
  return {...node,props};
}

export function switchTheme(screen:Pick<Screen,'content'>, theme:Theme) {
  const from = palette(screen.content.theme), to = palette(theme);
  return {background:to.background,content:{...screen.content,theme,
    nodes:screen.content.nodes.map(node=>recolor(node,from,to))}};
}
