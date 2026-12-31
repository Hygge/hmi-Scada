import type { TagDefinition } from '../types/scada';

export function isModbus(protocol?: string) {
  return protocol==='modbus_tcp' || protocol==='modbus_rtu' || protocol==='modbus_rtu_tcp';
}

// S7 byte and word suffixes narrow legacy integer types.
export function s7IntegerWidth(address: string) {
  const suffix = /^(?:DB\d+\.(?:DB)?|[MIQVEA])([BW])\d+$/i.exec(address.trim())?.[1]?.toUpperCase();
  return suffix === 'B' ? 8 : suffix === 'W' ? 16 : undefined;
}

export function isS7Input(address: string) {
  return /^[IE]/i.test(address.trim());
}

export function isMcReadOnly(address:string) {
  return /^(?:X|DX|SM|SD|SB|SW|S\d|TS|CS|TC|CC|TN|CN)|\.\d+$/i.test(address.trim());
}

export function nextMcAddress(tag: TagDefinition, step: number, cpu: unknown) {
  const m = /^(SM|SD|SB|SW|DX|DY|ZR|TS|TC|TN|CS|CC|CN|[XYMLFVBSDWRZ])([\dA-F]+)(?:\.(\d+)|\/(\d+))?$/i.exec(tag.address.trim());
  if (!m) return tag.address;
  const [,prefix,digits,bit,length] = m;
  const name = prefix.toUpperCase();
  const fx = /^(?:FX|IQ-?F)$/i.test(String(cpu));
  const radix = fx && ['X','Y'].includes(name) ? 8 :
    ['X','Y','DX','DY','B','W','SB','SW','ZR'].includes(name) ? 16 : 10;
  if (!Array.from(digits).every(c=>Number.isInteger(parseInt(c,radix)))) return tag.address;
  const width = length ? Number(length) : tag.dataType.endsWith('64') ? 4 :
    tag.dataType==='bool' || tag.dataType.endsWith('16') ? 1 : 2;
  const next = parseInt(digits,radix) + (bit==null ? step*width : Math.floor((Number(bit)+step)/16));
  const tail = bit!=null ? '.' + ((Number(bit)+step)%16) : length ? '/' + length : '';
  return prefix + next.toString(radix).toUpperCase().padStart(digits.length,'0') + tail;
}

function isInputAddress(address: string) {
  return /^(?:\d+\s*@\s*)?(?:(?:di|ir)\s*:|[13]\d{4,5}(?:[./]|$))/i.test(address.trim());
}

export function isPlc(protocol?: string) {
  return protocol === 'opc_ua' || isModbus(protocol) || protocol === 'siemens_s7' || protocol === 'mitsubishi_mc' || protocol === 'omron_fins';
}

export function isReadOnlyAddress(protocol: string | undefined, address: string) {
  if (isModbus(protocol)) return isInputAddress(address);
  if (protocol==='siemens_s7') return isS7Input(address);
  if (protocol==='mitsubishi_mc') return isMcReadOnly(address);
  if (protocol==='omron_fins') return /^A(?:R)?\d/i.test(address.trim());
  return false;
}

export function nextFinsAddress(tag: TagDefinition, step: number) {
  const m = /^(EM?[0-9A-F]{1,2}[:_]|E[0-9A-F]{1,2}\.|CIO|DM|WR|HR|AR|EM|[DWHA])(\d+)(?:\.(\d+)|\/(\d+))?$/i.exec(tag.address.trim());
  if (!m) return tag.address;
  const [, prefix, digits, bit, length] = m;
  const width = length ? Number(length) : tag.dataType.endsWith('64') ? 4 : tag.dataType.endsWith('16') ? 1 : 2;
  const next = Number(digits) + (bit==null ? step*width : Math.floor((Number(bit)+step)/16));
  const tail = bit!=null ? '.' + String((Number(bit)+step)%16).padStart(bit.length,'0') : length ? '/' + length : '';
  return prefix + String(next).padStart(digits.length,'0') + tail;
}
