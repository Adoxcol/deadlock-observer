// The stream overlay: a browser source in OBS on the observer PC. It draws what /api/overlay says, which holds only what
// the picture has already reached. It goes on stream, so it never shows an error: without a fresh answer it shows nothing.

const POLL_MS = 250;
/** Without an answer for this long, everything goes: an old score is worse than none. */
const STALE_MS = 2000;
const PORTRAIT_RETRY_MS = 60_000;

const $ = (id) => document.getElementById(id);
const key = /(?:^#|&)key=([\w-]+)/.exec(location.hash)?.[1] ?? '';

function fit() { $('stage').style.transform = `scale(${Math.min(innerWidth / 1920, innerHeight / 1080)})`; }
addEventListener('resize', fit);
fit();

const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const clock = (t) => { const s = Math.floor(Math.abs(t)); return `${t < 0 ? '-' : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const souls = (n) => (n === null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));

/** A hero's badge: the portrait the spectator serves, with the hero's letter until it loads or when there is none. */
function badge(node, h, size) {
  node.classList.toggle('dead', !h.alive);
  const id = String(h.heroId ?? '');
  if (node.dataset.hero === id && !(Number(node.dataset.retryAt) < Date.now())) return;
  node.dataset.hero = id; delete node.dataset.retryAt;
  node.textContent = (h.hero ?? '?').replace(/^The /, '').slice(0, 1).toUpperCase();
  if (h.heroId === null) return;
  const img = new Image();
  img.alt = '';
  // Only once it has loaded: a broken picture must not show on stream.
  img.addEventListener('load', () => { if (node.dataset.hero === id) node.append(img); });
  img.addEventListener('error', () => { if (node.dataset.hero === id) node.dataset.retryAt = String(Date.now() + PORTRAIT_RETRY_MS); });
  img.src = `/hero/${id}/${size}`;
}

function drawTeam(name, t) {
  text($(`souls-${name}`), souls(t.souls));
  const row = $(`heroes-${name}`);
  while (row.children.length > t.heroes.length) row.lastChild.remove();
  while (row.children.length < t.heroes.length) { const b = document.createElement('span'); b.className = 'badge'; row.append(b); }
  t.heroes.forEach((h, i) => badge(row.children[i], h, 'icon'));
}

function drawBar(b) {
  $('bar').hidden = !b;
  if (!b) return;
  text($('clock'), clock(b.time));
  drawTeam('amber', b.amber); drawTeam('sapphire', b.sapphire);
  // The arrow points at the team that leads: Amber is always on the left.
  const lead = b.amber.souls === null || b.sapphire.souls === null ? 0 : b.amber.souls - b.sapphire.souls;
  text($('lead'), Math.abs(lead) < 50 ? '' : lead > 0 ? `◀ +${souls(lead)}` : `+${souls(-lead)} ▶`);
}

let shown = null;
function drawCard(c) {
  const card = $('card');
  card.hidden = !c;
  if (!c) { shown = null; return; }
  card.classList.toggle('amber', c.team === 2); card.classList.toggle('sapphire', c.team === 3);
  badge($('card-badge'), c, 'card');
  const name = c.name ?? c.hero ?? '';
  const who = `${c.controller}/${name}/${c.hero}`;
  // Another hero's bar shows at once: sliding from the last hero's health would look like damage or healing.
  $('card-hp').style.transition = shown === who ? '' : 'none';
  $('card-hp').style.transform = `scaleX(${c.hpRatio ?? 0})`;
  if (shown !== who) {
    shown = who;
    text($('card-name'), name); text($('card-hero'), c.name && c.hero ? c.hero : '');
    // A long name gets smaller before it's cut short.
    const n = $('card-name');
    for (let px = 48; px >= 30; px -= 3) { n.style.fontSize = `${px}px`; if (n.scrollWidth <= n.clientWidth) break; }
  }
  text($('card-souls'), souls(c.souls));
  $('card-chip').hidden = c.alive && !c.ultReady;
  text($('card-chip'), c.alive ? 'Ult ready' : 'Dead');
}

let freshAt = 0;
async function poll() {
  try {
    const res = await fetch('/api/overlay', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1500) });
    if (!res.ok) throw new Error(String(res.status));
    const view = await res.json();
    drawBar(view.bar); drawCard(view.card);
    freshAt = Date.now();
  } catch {
    // The spectator is off between matches, and comes back on the same address.
    if (Date.now() - freshAt > STALE_MS) { drawBar(null); drawCard(null); }
  }
  setTimeout(poll, POLL_MS);
}
if (key) poll();
