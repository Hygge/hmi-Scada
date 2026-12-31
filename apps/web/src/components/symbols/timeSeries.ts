export type Sample = {ts: number; val: number | null};

// Append only the new suffix of the store's overlapping snapshot. Keep the
// mutable queue outside React and publish a window at most once per visual tick.
export class LiveSeries {
  private queue:Sample[] = [];
  private start=0;

  append(batch:Sample[]) {
    const q=this.queue;
    const latest=q.at(-1)?.ts ?? -Infinity;
    let first=batch.length;
    while(first && batch[first-1].ts>=latest) first--;
    for(let i=first;i<batch.length;i++) {
      const item=batch[i];
      if (!Number.isFinite(item.ts)) continue;
      const last=q.at(-1);
      if (last?.ts===item.ts) q[q.length-1]=item;
      else if (!last || last.ts<item.ts) q.push(item);
    }
    this.start=Math.max(this.start,q.length-8192);
    if (this.start>=512) {
      this.queue=q.slice(this.start);
      this.start=0;
    }
  }

  snapshot(now:number, seconds:number) {
    const q=this.queue;
    while(this.start<q.length && q[this.start].ts<now-900000) this.start++;
    let i=q.length;
    while(i>this.start && q[i-1].ts>=now-seconds*1000) i--;
    return q.slice(i);
  }
}

// Merge the initial archive query with any live samples that arrived while it ran.
export function mergeSeries(older: Sample[], newer: Sample[], from: number) {
  const byTime = new Map<number,Sample>();
  for (const list of [older,newer]) for (const p of list) {
    if (p.ts >= from && Number.isFinite(p.ts)) byTime.set(p.ts,p);
  }
  return Array.from(byTime.values()).sort((a,b) => a.ts-b.ts).slice(-8192);
}

export function plotSeries(samples: Sample[], end: number, seconds: number, gapMs: number) {
  const from = end - seconds*1000;
  const groups: {ts:number; val:number}[][] = [];
  let previous = -Infinity, low = Infinity, high = -Infinity;
  for (const p of samples) {
    if (p.ts < from || p.ts > end) continue;
    if (p.val === null || !Number.isFinite(p.val)) { previous = -Infinity; continue; }
    if (p.ts-previous > gapMs) groups.push([]);
    groups[groups.length-1].push({ts:p.ts,val:p.val});
    low = Math.min(low,p.val);
    high = Math.max(high,p.val);
    previous = p.ts;
  }
  if (!groups.length) return null;
  const pad = (high-low)*.12 || Math.max(1,Math.abs(high)*.05);
  const min = low-pad, max = high+pad;
  const lines = groups.map(group => group.map(p => ({
    x:(p.ts-from)/seconds, y:100-(p.val-min)/(max-min)*100, ...p,
  })));
  return {lines,low,high,min,max};
}
