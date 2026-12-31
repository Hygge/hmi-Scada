type FilePicker = (options: { suggestedName: string }) => Promise<{ createWritable: () => Promise<WritableStream<Uint8Array>> }>;

export async function downloadCsv(filename: string, load: () => Promise<Response>, signal: AbortSignal) {
  const picker = (window as Window & { showSaveFilePicker?: FilePicker }).showSaveFilePicker;
  const file = picker ? await picker.call(window, { suggestedName: filename }) : null;
  const response = await load();
  if (file && response.body) {
    await response.body.pipeTo(await file.createWritable(), { signal });
    return;
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}


export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && ch === ',') {
      row.push(field); field = '';
    } else if (!quoted && (ch === '\n' || ch === '\r')) {
      row.push(field);
      if (row.some(Boolean)) rows.push(row);
      field = ''; row = [];
    } else field += ch;
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  if (field || row.length) rows.push([...row, field]);
  return rows;
}
