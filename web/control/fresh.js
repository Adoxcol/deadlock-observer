// A page left open while Castlock is updated would go on with the old buttons. Every answer names the page files it goes with
// (src/observer/control.ts), so when that changes the page loads itself again.

const RETRY_MS = 1000;
let mine = null; let waiting = false;

/** `res`: any answer from this server. `busy`: someone would lose what they are typing, so it waits; `said` runs once then. */
export function keepFresh(res, { busy = () => false, said = () => {}, reload = () => location.reload() } = {}) {
  const now = res.headers.get('X-Castlock-Pages');
  if (!now || waiting) return;
  mine ??= now;
  if (now === mine) return;
  waiting = true;
  const go = () => { if (busy()) setTimeout(go, RETRY_MS); else reload(); };
  if (busy()) said();
  go();
}
