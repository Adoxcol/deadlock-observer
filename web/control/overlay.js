// The stream overlay: a browser source in OBS on the observer PC. It draws what /api/overlay says, which holds only what
// the picture has already reached. It goes on stream, so it never shows an error: without a fresh answer it shows nothing.

import { sceneStage } from './scenes.js';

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

const whole = (n) => (n === null ? '–' : String(n));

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
  img.addEventListener('load', () => { if (node.dataset.hero === id) node.replaceChildren(img); }); // the letter would show through a dead hero's faded portrait
  img.addEventListener('error', () => { if (node.dataset.hero === id) node.dataset.retryAt = String(Date.now() + PORTRAIT_RETRY_MS); });
  img.src = `/hero/${id}/${size}`;
}

/** Exactly `n` children in `row`, each made by `create`. */
function resize(row, n, create) {
  while (row.children.length > n) row.lastChild.remove();
  while (row.children.length < n) row.append(create());
}
const make = (tag, cls, ...kids) => { const e = document.createElement(tag); e.className = cls; e.append(...kids); return e; };

function drawTeam(name, t) {
  text($(`souls-${name}`), souls(t.souls)); text($(`kills-${name}`), whole(t.kills));
  const rejuv = $(`rejuv-${name}`); rejuv.hidden = !t.rejuv;
  if (t.rejuv) text(rejuv, `REJUV ×${t.rejuv.count}${t.rejuv.left === null ? '' : `  ${clock(t.rejuv.left)}`}`);
  const row = $(`heroes-${name}`);
  resize(row, t.heroes.length, () => make('span', 'unit', make('span', 'badge'), make('span', 'life', make('b', '')), make('i', 'up')));
  t.heroes.forEach((h, i) => {
    const [face, life, up] = row.children[i].children;
    badge(face, h, 'icon');
    life.firstChild.style.transform = `scaleX(${h.hpRatio ?? 0})`;
    up.hidden = !h.ultReady;
  });
}

/** Text in one line, made smaller until it fits (from `max` px down to `min`). */
function fitText(node, value, max, min) {
  node.textContent = value;
  for (let px = max; px >= min; px -= 2) { node.style.fontSize = `${px}px`; if (node.scrollWidth <= node.clientWidth) return true; }
  return false;
}
/** A team name: one line while it can be read, then two. */
function fitTeam(node, name) {
  node.classList.remove('two');
  if (fitText(node, name, 28, 20)) return;
  node.classList.add('two');
  for (let px = 20; px >= 15; px--) { node.style.fontSize = `${px}px`; /* A third line, not the letters' tails. */ if (node.scrollHeight < node.clientHeight * 1.3 && node.scrollWidth <= node.clientWidth) return; }
}

/** The staff's match setup: names, logos and the series score. Fetched when `/api/overlay` names another version. */
let setup = null; let setupIs = null; let setupDrawn = null;
function drawSetup() {
  // Names can only be measured while the bar shows.
  if (setupDrawn === setupIs) return;
  setupDrawn = setupIs;
  for (const side of ['amber', 'sapphire']) {
    const t = setup[side]; const logo = $(`logo-${side}`);
    logo.hidden = !t.logo;
    if (t.logo) logo.src = t.logo; else logo.removeAttribute('src');
    $(`pips-${side}`).replaceChildren(...Array.from({ length: setup.bestOf > 1 ? Math.ceil(setup.bestOf / 2) : 0 }, (_, i) => {
      const p = document.createElement('i'); p.className = i < t.wins ? 'pip won' : 'pip'; return p;
    }));
  }
  // After both sides' logos and score, which take room from the names.
  for (const [side, own] of [['amber', 'Amber'], ['sapphire', 'Sapphire']]) fitTeam($(`team-${side}`), setup[side].name ?? own);
}

function drawBar(b) {
  $('bar').hidden = !b;
  if (!b) return;
  text($('clock'), clock(b.time));
  drawTeam('amber', b.amber); drawTeam('sapphire', b.sapphire); drawSetup();
  // The arrow points at the team that leads: Amber is always on the left.
  const lead = b.amber.souls === null || b.sapphire.souls === null ? 0 : b.amber.souls - b.sapphire.souls;
  text($('lead'), Math.abs(lead) < 50 ? '' : lead > 0 ? `◀ +${souls(lead)}` : `+${souls(-lead)} ▶`);
  $('lead').className = `lead ${lead > 0 ? 'amber' : 'sapphire'}`;
}

/** What a team did, after its name; the Mid-Boss has no team yet. */
const WINS = {
  rejuv: (n) => (n > 1 ? `Took Rejuvenator ×${n}` : 'Took Rejuvenator'), steal: (n) => (n > 1 ? `Stole Rejuvenator ×${n}` : 'Stole Rejuvenator'),
  midboss: () => 'Mid-Boss down', rift: () => 'Won the Rift', urn: () => 'Delivered the Soul Urn',
  guardian: (n) => (n > 1 ? `Destroyed ${n} Guardians` : 'Destroyed a Guardian'), walker: (n) => (n > 1 ? `Destroyed ${n} Walkers` : 'Destroyed a Walker'),
  base: (n) => (n > 1 ? `Destroyed ${n} Base Guardians` : 'Destroyed a Base Guardian'), shrine: (n) => (n > 1 ? `Destroyed ${n} Shrines` : 'Destroyed a Shrine'),
  patron: () => 'Broke the Patron',
};
function drawPopups(list) {
  const box = $('popups'); const known = list.filter((p) => WINS[p.kind]);
  for (const node of [...box.children]) if (!known.some((p) => p.id === node.dataset.id)) node.remove();
  known.forEach((p, i) => {
    let node = [...box.children].find((x) => x.dataset.id === p.id);
    if (!node) {
      const side = p.team === 2 ? 'amber' : p.team === 3 ? 'sapphire' : '';
      node = make('div', `popup ${side}`, make('b', ''), make('span', '')); node.dataset.id = p.id;
      text(node.firstChild, side ? setup?.[side].name ?? (side === 'amber' ? 'Amber' : 'Sapphire') : '');
    }
    text(node.lastChild, WINS[p.kind](p.count));
    // Only when it isn't there already: moving a pop-up would play its entrance again.
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] ?? null);
  });
}

/** A kill's line never changes, so it is drawn once. */
function killLine(k) {
  const face = (h, alive) => { const b = make('span', 'badge'); badge(b, { ...h, alive }, 'icon'); return b; };
  const name = (h) => make('b', '', h.name ?? h.hero ?? '?'); const side = (h) => `part ${h.team === 2 ? 'amber' : 'sapphire'}`;
  const node = make('div', 'kill'); node.dataset.id = k.id;
  if (k.killer) node.append(make('span', side(k.killer), face(k.killer, true), name(k.killer), make('span', 'helpers', ...k.assists.map((h) => face(h, true)))));
  node.append(make('span', 'how', k.firstBlood ? 'FIRST BLOOD' : k.killer ? '▶' : 'DIED'), make('span', side(k.victim), name(k.victim), face(k.victim, false)));
  return node;
}
function drawFeed(list) {
  const box = $('feed');
  for (const node of [...box.children]) if (!list.some((k) => k.id === node.dataset.id)) node.remove();
  list.forEach((k, i) => {
    const node = [...box.children].find((x) => x.dataset.id === k.id) ?? killLine(k);
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] ?? null);
  });
}

/** The casters' names, for as long as the server says. Drawn anew each time, so the strip slides in. */
function drawNames(on) {
  const box = $('names');
  if (!on) { box.hidden = true; return; }
  if (!box.hidden && box.dataset.is === setupIs) return;
  box.dataset.is = setupIs; box.hidden = false;
  box.replaceChildren(...(setup.casters ?? []).map((c) => make('div', 'caster', make('b', '', c.name), make('span', '', c.role ?? ''))));
  for (const c of box.children) for (const [node, max, min] of [[c.firstChild, 36, 18], [c.lastChild, 21, 15]]) fitText(node, node.textContent, max, min);
}

let shown = null;
/** An ability's or item's icon in `node`; its dark tile until it loads, or when there is none. */
function icon(node, id) {
  if (node.dataset.id === String(id) && !(Number(node.dataset.retryAt) < Date.now())) return;
  node.dataset.id = String(id); delete node.dataset.retryAt;
  node.replaceChildren();
  const img = new Image(); img.alt = '';
  img.addEventListener('load', () => { if (node.dataset.id === String(id)) node.replaceChildren(img); });
  img.addEventListener('error', () => { if (node.dataset.id === String(id)) node.dataset.retryAt = String(Date.now() + PORTRAIT_RETRY_MS); });
  img.src = `/icon/${id}`;
}

/** The four abilities with their upgrades; only the ultimate has a cooldown in the data. */
function drawAbilities(c) {
  const row = $('card-abilities'); const list = c.abilities ?? [];
  resize(row, list.length, () => make('span', 'ability', make('span', 'icon'), make('span', 'left'), make('span', 'tiers', ...[1, 2, 3].map(() => make('i', '')))));
  list.forEach((a, i) => {
    const node = row.children[i]; const [art, left, tiers] = node.children;
    const ult = i === 3 && a.tier !== null; const wait = ult && c.ultIn > 0;
    icon(art, a.id);
    node.className = `ability${a.tier === null ? ' off' : ''}${wait ? ' wait' : ''}${ult && c.ultReady ? ' ready' : ''}`;
    text(left, wait ? String(Math.ceil(c.ultIn)) : '');
    [...tiers.children].forEach((t, k) => { t.className = k < (a.tier ?? 0) ? 'on' : ''; });
  });
  // Without the ability list, the ultimate is still known.
  $('card-chip').hidden = list.length > 0 || !(c.ultReady || c.ultIn > 0);
  text($('card-chip'), c.ultReady ? 'Ult ready' : `Ult ${Math.ceil(c.ultIn ?? 0)} s`);
}

/** As many as the row holds: the newest, if a hero ever has more. */
const MAX_ITEMS = 12;
function drawItems(items) {
  const row = $('card-items'); const list = items.slice(-MAX_ITEMS);
  resize(row, list.length, () => make('span', 'item'));
  list.forEach((it, i) => { row.children[i].className = `item ${it.kind}`; icon(row.children[i], it.id); });
}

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
    text($('card-hero'), c.name && c.hero ? c.hero : '');
    text($('card-souls'), souls(c.souls));
    // A long name gets smaller, then takes the hero's place (the portrait shows the hero), and only then is cut short.
    if (!fitText($('card-name'), name, 38, 26)) { text($('card-hero'), ''); fitText($('card-name'), name, 38, 22); }
  }
  text($('card-souls'), souls(c.souls));
  text($('card-level'), c.level === null ? '' : String(c.level));
  text($('card-health'), c.alive ? whole(c.health) : 'DEAD');
  text($('card-kda'), `${whole(c.kills)} / ${whole(c.deaths)} / ${whole(c.assists)}`);
  text($('card-damage'), souls(c.heroDamage)); text($('card-lh'), whole(c.lastHits));
  drawAbilities(c); drawItems(c.items);
}

/**
 * The full-screen scene the staff put on. It stays when the observer stops answering, with its countdown running here:
 * it holds nothing that gets old, and the game behind it mustn't show because the app restarted.
 */
const FADE_MS = 400;
const drawScene = sceneStage($('scene'));
let stage = { scene: 'live', endsAt: null }; let offAt = 0;
function showScene() {
  const on = stage.scene !== 'live';
  const left = stage.endsAt === null ? null : Math.max(0, (stage.endsAt - Date.now()) / 1000);
  if (on) { offAt = 0; drawScene(stage.scene, setup, left, setupIs); } else if (!offAt) offAt = Date.now();
  $('scene').classList.toggle('on', on);
  // Emptied once it has faded.
  if (!on && Date.now() - offAt > FADE_MS) drawScene('live');
}

let freshAt = 0;
async function get(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1500) });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}
async function poll() {
  try {
    const view = await get('/api/overlay');
    // Before anything is drawn: the bar must not start with the wrong names.
    if (view.show !== setupIs) { setup = await get('/api/overlay/show'); setupIs = view.show; }
    stage = { scene: view.stage.scene, endsAt: view.stage.left === null ? null : Date.now() + view.stage.left * 1000 };
    drawBar(view.bar); drawCard(view.card); drawPopups(view.popups ?? []); drawFeed(view.feed ?? []); drawNames(!!view.stage.names);
    freshAt = Date.now();
  } catch {
    // The observer is off, and comes back on the same address.
    if (Date.now() - freshAt > STALE_MS) { drawBar(null); drawCard(null); drawPopups([]); drawFeed([]); drawNames(false); }
  }
  showScene();
  setTimeout(poll, POLL_MS);
}
if (key) poll();
