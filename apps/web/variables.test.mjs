// From apps/web run node --test variables.test.mjs. Use Vite's TS resolver without starting an HTTP listener.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const vite = await createServer({
  root: fileURLToPath(new URL('.', import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const { nextAddress, incrementTrailingNumber, remap } = await vite.ssrLoadModule('/src/components/variables/sequences.ts');
const { changes, issue } = await vite.ssrLoadModule('/src/components/variables/workbook.ts');
const next = (driverType, address, dataType, plcType) =>
  nextAddress({ address, dataType }, 1, { driverType, config: { plcType } });

const { parseFormat, parseLabels, formatted, timeValue, branches, bitPoint, wordWidth } =
  await vite.ssrLoadModule('/src/components/variables/valueFormats.ts');

test('indexed paths have natural order and remap as whole IDs in bit expressions', () => {
  const src = { id: 'Line.Pump[2].Status', dataType: 'uint64' };
  const tree = branches([{ id: 'Line.Pump[10].Status' }, src]);
  const array = tree.children.get('Line').children.get('Pump');
  assert.deepEqual([...array.children.keys()], ['[2]', '[10]']);
  assert.equal(array.children.get('[2]').children.get('Status').tag, src);
  const point = bitPoint(src, 'Lamp', 63, '状态');
  assert.equal(point.id, 'Lamp[63]');
  assert.equal(point.writable, false);
  assert.equal(remap(point, new Map([[src.id,'Backup[0]'],['2','X']])).expression, 'bit([Backup[0]], 63)');
  assert.equal(wordWidth(src), 64);
  assert.equal(wordWidth({ dataType: 'int' }, 'modbus_tcp'), 16);
  assert.equal(wordWidth({ ...src, numeric: { scale: {} } }), 0);
});

test('enum labels preserve exact integer codes and reject invalid spreadsheet input', () => {
  const max = '18446744073709551615';
  const labels = parseLabels('0=停止\n' + max + '=全开', { dataType: 'uint64' });
  assert.equal(formatted({ labels }, max), '全开');
  assert.equal(formatted({ labels }, false), '停止');
  assert.equal(formatted({ labels }, 5), undefined);
  assert.throws(() => parseLabels('2=故障', { dataType: 'bool' }), /超出范围/);
  assert.throws(() => parseLabels('1=A\n1=B', { dataType: 'int16' }), /重复/);
  assert.throws(() => parseLabels('32768=A', { dataType: 'int16' }), /超出范围/);
  assert.throws(() => parseFormat('{"labels":{"1":{}}}'), /状态文本/);
  assert.equal(parseFormat('{"encoding":"gbk"}').encoding, 'gbk');
});

test('spreadsheet comparison ignores key order and preserves real label edits', () => {
  const format = { encoding: 'utf8', labels: { '-1': '错误', '-2': '超时' }, timeUnit: '', utc: false };
  const copy = parseFormat(JSON.stringify({ ...format, labels: { '-2': '超时', '-1': '错误' } }));
  assert.deepEqual(changes({ format }, { format: copy }), []);
  copy.labels['-1'] = '故障';
  assert.equal(changes({ format }, { format: copy }).length, 1);
});

test('UTC debug writes round trip in seconds, milliseconds and ISO text', () => {
  for (const [timeUnit, type, expected, suffix] of [
    ['s', 'uint32', 60, ''], ['ms', 'int64', '60123', '.123'], ['iso', 'string', '1970-01-01T00:01:00.123Z', '.123'],
  ]) {
    const f = { timeUnit, utc: true };
    const input = '1970-01-01T00:01:00' + suffix;
    assert.equal(timeValue(f, input, type), expected);
    assert.equal(formatted(f, expected), input.replace('T', ' ') + ' UTC');
  }
  assert.match(formatted({ timeUnit: 'ms' }, '18446744073709551615'), /无效时间/);
});

const { parseProcessing, inputs, derived, defaults } = await vite.ssrLoadModule('/src/components/variables/processing.ts');
const { rawValue, writeIssue } = await vite.ssrLoadModule('/src/tagNumbers.ts');

test('processing drafts produce independent read-only results and preserve sample gaps', () => {
  const src = { id: 'Pump[0].Run', name: '水泵', scope: 'internal', dataType: 'bool', writable: true };
  const chain = [defaults.debounce, defaults.pulse];
  const result = derived(src, 'Starts', '次', chain, true);
  assert.equal(result.expression, '[Pump[0].Run]');
  assert.equal(result.dataType, 'float64');
  assert.equal(result.retain, true);
  assert.equal(result.writable, false);
  assert.equal(src.writable, true);
  assert.equal(derived(src, 'Filtered', '', [defaults.mean], true).retain, false);
  assert.deepEqual(inputs('1, 2，? 0'), [1, 2, null, 0]);
  assert.throws(() => inputs('1,NaN'));
  assert.throws(() => inputs('0 '.repeat(257)));
  assert.deepEqual(changes(result, { ...result, processing: parseProcessing(JSON.stringify(chain)) }), []);
  assert.equal(changes(result, { ...result, processing: [defaults.pulse] }).length, 1);
  assert.throws(() => parseProcessing('[{"kind":"curve","points":[[1,0],[2]]}]'));
  assert.throws(() => parseProcessing('[{"kind":"pulse","edge":"other"}]'));
});

test('piecewise writes follow the selected decreasing segment and recheck quantization', () => {
  const t = { dataType:'int16', processing:[{kind:'curve',points:[[0,100],[20,50],[100,0]]}] };
  assert.equal(rawValue(t, 25), 60);
  assert.equal(rawValue(t, 75), 10);
  assert.equal(rawValue(t, 50), 20);
  assert.equal(writeIssue(t,25), '');
  assert.match(writeIssue(t,101), /曲线范围/);
  assert.match(writeIssue({ ...t, minValue:25.1 },25.1), /取整/);
});

test('IDs, station prefixes, bit carry, register widths and strings', () => {
  assert.equal(incrementTrailingNumber('测温009'), '测温010');
  assert.equal(next('modbus_rtu_tcp', '7@hr:099.15', 'bool'), '7@hr:100.00');
  assert.equal(next('modbus_tcp', '400001', 'float32'), '400003');
  assert.equal(next('modbus_rtu', 'hr:10/7', 'string'), 'hr:17/7');
  assert.equal(next('siemens_s7', 'DB4.DBX8.7', 'bool'), 'DB4.DBX9.0');
  assert.equal(next('siemens_s7', 'DB4.DBS8/20', 'string'), 'DB4.DBS30/20');
  assert.equal(next('siemens_s7', 'VS8/20', 'string', 'S7-200 SMART'), 'VS29/20');
  assert.equal(next('mitsubishi_mc', 'X7', 'bool', 'FX'), 'X10');
  assert.equal(next('mitsubishi_mc', 'WFE', 'float32', 'Q'), 'W100');
  assert.equal(next('omron_fins', 'EMB:100.15', 'bool'), 'EMB:101.00');
  assert.equal(next('opc_ua', 'ns=2;s=Valve01', 'bool'), 'ns=2;s=Valve02');
  assert.equal(next('opc_ua', 'ns=2;s=Valve', 'bool'), 'ns=2;s=Valve');
});

test('copy maps only exact IDs inside the selected batch', () => {
  const old = {
    id: 'A', expression: '[A]+[AA]+[B]',
    acquisition: { conditionTagId: 'B', writeWhen: 'OUT', feedback: { tagId: 'A' } },
  };
  const copied = remap(old, new Map([['A', 'D.A'], ['B', 'D.B']]));
  assert.equal(copied.expression, '[D.A]+[AA]+[D.B]');
  assert.equal(copied.acquisition.conditionTagId, 'D.B');
  assert.equal(copied.acquisition.feedback.tagId, 'D.A');
  assert.equal(copied.acquisition.writeWhen, 'OUT');
  assert.equal(old.acquisition.feedback.tagId, 'A');
});

test('point sheet shows numeric and acquisition differences and rejects missing device', () => {
  const tag = { id: 'A', name: 'A', scope: 'external', address: 'hr:100', deviceId: 'PLC', dataType: 'float32',
    numeric: { decimals: 2 }, acquisition: { keepLast: true }, pollIntervalMs: 10, deadband: 0 };
  assert.deepEqual(changes(tag, { ...tag, retain: false }), []);
  assert.equal(changes(tag, { ...tag, numeric: { decimals: 0 }, acquisition: undefined }).length, 2);
  assert.match(issue(tag, new Map()), /设备/);
  assert.equal(issue(tag, new Map([['PLC', { driverType: 'modbus_tcp' }]])), '');
});
