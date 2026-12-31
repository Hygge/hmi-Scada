import type { DeviceConfig, TagDefinition as Tag } from '../../types/scada';
import { isModbus, nextFinsAddress, nextMcAddress } from '../../transport/protocols';

export function incrementTrailingNumber(input: string, step = 1) {
  if (!step) return input;
  const m = input.match(/^(.*?)(\d+)$/);
  return m ? m[1] + String(BigInt(m[2]) + BigInt(step)).padStart(m[2].length, '0') : input + '_' + step;
}
export function isSmart(config: Record<string, unknown>) {
  return /200smart/i.test(String(config.plcType ?? config.cpuType).replace(/[- _]/g, ''));
}
function linear(t: Tag, step: number, s7: boolean, smart: boolean) {
  const raw = t.address.trim();
  const m = s7
    ? /^((?:DB\d+\.(?:DB)?|[IQMEAV])([XBWDLS]?))(\d+)(?:\.(\d+)|\/(\d+))?$/i.exec(raw)
    : /^((?:\d+\s*@\s*)?(?:(?:coil|di|hr|ir)\s*:\s*|[0134](?=\d{4,5}(?:[./]|$))))()(\d+)(?:\.(\d+)|\/(\d+))?$/i.exec(
        raw,
      );
  if (!m) return t.address;
  const [, prefix, code, digits, bit, length] = m,
    suffix = code.toUpperCase(),
    bits = s7 ? 8 : 16;
  const width = length
    ? Number(length) + (suffix === 'S' ? (smart ? 1 : 2) : 0)
    : s7
      ? suffix === 'B'
        ? 1
        : suffix === 'W' || t.dataType.endsWith('16')
          ? 2
          : t.dataType.endsWith('64')
            ? 8
            : 4
      : t.dataType.endsWith('64')
        ? 4
        : t.dataType.endsWith('32') || t.dataType === 'float'
          ? 2
          : 1;
  const next = Number(digits) + (bit == null ? step * width : Math.floor((Number(bit) + step) / bits));
  const tail =
    bit != null ? '.' + String((Number(bit) + step) % bits).padStart(bit.length, '0') : length ? '/' + length : '';
  return prefix + String(next).padStart(digits.length, '0') + tail;
}
export function nextAddress(t: Tag, step: number, d?: DeviceConfig) {
  if (!step || !t.address) return t.address;
  const p = d?.driverType;
  if (isModbus(p)) return linear(t, step, false, false);
  if (p === 'siemens_s7') return linear(t, step, true, isSmart(d!.config));
  if (p === 'mitsubishi_mc') return nextMcAddress(t, step, d!.config.plcType);
  if (p === 'omron_fins') return nextFinsAddress(t, step);
  if (p === 'opc_ua' && !/^(?:ns=\d+;)?[si]=.+\d$|^(?:ns=\d+;)?[si]=\d+$/i.test(t.address)) return t.address;
  if (p === 'simulator' && /^(?:\d+@)?(?:hr:|ir:|coil:|di:|[0134]\d{4})/i.test(t.address))
    return linear(t, step, false, false);
  return incrementTrailingNumber(t.address, step);
}
export function remap(t: Tag, ids: Map<string, string>): Tag {
  const link = (s: string) => ids.get(s) ?? s;
  const a = t.acquisition;
  return {
    ...t,
    id: link(t.id),
    expression: t.expression?.replace(/\[((?:[^\[\]]|\[\d+\])+)\]/g, (_, s) => '[' + link(s) + ']'),
    acquisition: a
      ? {
          ...a,
          conditionTagId: link(a.conditionTagId),
          writeWhen: link(a.writeWhen),
          feedback: a.feedback ? { ...a.feedback, tagId: link(a.feedback.tagId) } : a.feedback,
        }
      : undefined,
  };
}
