// One visual refresh timer per document. Telemetry and fault reporting run independently.
const listeners = new Set<(now:number)=>void>();
let timer:number | undefined;

function tick() {
  const now = Date.now();
  for (const listener of listeners) listener(now);
}

function visibility() {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
  if (document.hidden) return;
  timer = window.setInterval(tick,1000);
  tick();
}

export function subscribeDisplayTick(listener:(now:number)=>void) {
  listeners.add(listener);
  if (listeners.size===1) {
    document.addEventListener('visibilitychange',visibility);
    visibility();
  } else if (!document.hidden) listener(Date.now());
  return ()=>{
    listeners.delete(listener);
    if (listeners.size) return;
    document.removeEventListener('visibilitychange',visibility);
    if (timer !== undefined) window.clearInterval(timer);
    timer=undefined;
  };
}
