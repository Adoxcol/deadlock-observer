// The stream overlay: a browser source in OBS on the observer PC. It draws what /api/overlay says, which holds only what
// the picture has already reached. It goes on stream, so it never shows an error: without a fresh answer it shows nothing.

import { keepFresh } from './fresh.js';
import { breakable, overStage, plated, sceneStage, turning, unit, wear } from './scenes.js';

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
/** A number, its k set smaller. */
const figure = (node, value) => { if (node.textContent !== value) node.replaceChildren(...unit(value)); };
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
  figure($(`souls-${name}`), souls(t.souls)); text($(`kills-${name}`), whole(t.kills));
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
/** A name: one line from `max` px down to `mid`, then two down to `min`. Only one too long even for that is cut short. */
function fitName(node, name, max, mid, min) {
  node.classList.remove('two');
  if (fitText(node, name, max, mid)) return;
  node.textContent = breakable(name);
  node.classList.add('two');
  for (let px = mid; px >= min; px--) { node.style.fontSize = `${px}px`; /* A third line, not the letters' tails. */ if (node.scrollHeight < node.clientHeight * 1.3 && node.scrollWidth <= node.clientWidth) return; }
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
  for (const [side, own] of [['amber', 'Amber'], ['sapphire', 'Sapphire']]) fitName($(`team-${side}`), setup[side].name ?? own, 28, 20, 15);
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
    const fresh = !node.isConnected;
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] ?? null);
    // Only measurable once it's on the page.
    if (fresh && node.firstChild.textContent) fitName(node.firstChild, node.firstChild.textContent, 26, 20, 15);
  });
}

/** The game is paused: a sign with how long already, and once it goes on, `stats`: numbers that stand still. Everything but the time is drawn once. */
function drawPause(p, rejuv) {
  const box = $('pause'); box.hidden = !p;
  if (!p) { box.dataset.is = ''; box.replaceChildren(); return; }
  box.classList.toggle('low', rejuv);
  const s = p.stats; const is = s ? JSON.stringify([s, setupIs]) : 'sign';
  if (box.dataset.is !== is) {
    box.dataset.is = is;
    const head = () => [make('span', 'pause-mark', make('i', ''), make('i', '')), 'Paused', make('span', 'pause-time')];
    const bars = (a, b) => { const all = a + b; return all > 0 ? [make('span', 'pause-bars', ...[['amber', a], ['sapphire', b]].filter(([, v]) => v > 0).map(([side, v]) => { const i = make('i', side); i.style.flex = `${v / all} 0 0`; return i; }))] : []; };
    const row = (what, a, b, say) => (a === null || b === null || a + b === 0 ? [] : [make('div', 'pause-row', make('b', 'amber', ...unit(say(a))), make('span', '', make('small', '', what), ...bars(a, b)), make('b', 'sapphire', ...unit(say(b))))]);
    const best = (side) => {
      const h = s.best[side]; if (!h) return make('div', side);
      const face = make('span', 'badge'); badge(face, { ...h, alive: true }, 'icon');
      return make('div', side, face, make('p', '', make('b', '', h.name ?? h.hero ?? '?'), make('span', '', ...unit(souls(h.heroDamage)), ' damage')));
    };
    box.replaceChildren(s ? make('div', 'pause-stats', make('div', 'pause-head', ...head()),
      ...(s.fight ? row('Kills in the last fight', s.fight.amber, s.fight.sapphire, String) : []),
      ...(s.lead ? row(s.lead.since === null ? 'Biggest souls lead so far' : `Biggest souls lead since ${clock(s.lead.since)}`, s.lead.amber, s.lead.sapphire, souls) : []),
      ...row('Damage to heroes', s.damage.amber, s.damage.sapphire, souls),
      ...(s.best.amber || s.best.sapphire ? [make('div', 'pause-best', best('amber'), best('sapphire'))] : []),
    ) : make('div', 'pause-sign', ...head()));
    for (const n of box.querySelectorAll('.pause-best p > b')) fitName(n, n.textContent, 23, 18, 14);
  }
  text(box.querySelector('.pause-time'), clock(p.sec));
}

/** The fight that just ended: who won it, both teams' kills and damage, and everyone who was near. It never changes, so it is drawn once. */
function drawFight(f) {
  const box = $('fight'); const is = f ? JSON.stringify([f, setupIs]) : '';
  if (box.dataset.is === is) return;
  // Another fight comes in as the first one did.
  const again = f && box.dataset.t !== String(f.t);
  box.dataset.is = is; box.dataset.t = f ? f.t : ''; box.hidden = !f;
  if (!f) { box.replaceChildren(); return; }
  if (again) { box.style.animation = 'none'; void box.offsetWidth; box.style.animation = ''; }
  const name = make('b', ''); const gain = f.lead ? f.lead.after - f.lead.before : 0; const gained = gain > 0 ? 'amber' : 'sapphire';
  // Green for the winner's souls, as everywhere; the other team's in its own colour.
  box.replaceChildren(make('div', `fight-won ${f.winner ?? ''}`, name, ...(gain ? [make('span', gained === f.winner ? '' : gained, ...unit(`+${souls(Math.abs(gain))}`))] : [])),
    ...['amber', 'sapphire'].map((side) => make('div', `fight-side ${side}`, make('b', '', String(f.kills.filter((k) => k.killer.side === side).length)),
      ...f[side].slice(0, 6).map((p) => { const b = make('span', 'badge'); badge(b, { ...p, alive: !p.deaths }, 'icon'); return b; }),
      make('span', '', ...unit(souls(f[side].reduce((a, p) => a + (p.heroDamage ?? 0), 0)))))));
  fitName(name, f.winner ? `${setup?.[f.winner].name ?? (f.winner === 'amber' ? 'Amber' : 'Sapphire')} win the fight` : 'Even fight', 23, 17, 13);
}

/** An item just bought: its line never changes, so it is drawn once. */
function buyLine({ id, who, item }) {
  const face = make('span', 'badge'); badge(face, { ...who, alive: true }, 'icon'); const pic = make('span', 'pic'); icon(pic, item.id);
  const node = make('div', `buy ${item.kind} ${who.team === 2 ? 'amber' : 'sapphire'}`, face, make('b', '', who.name ?? who.hero ?? '?'), pic,
    make('span', 'what', make('span', '', item.name), make('small', '', make('b', '', ...unit(souls(item.cost))), KINDS.find(([k]) => k === item.kind)[1])));
  node.dataset.id = id;
  return node;
}
function drawBought(list) {
  const box = $('bought');
  for (const node of [...box.children]) if (!list.some((p) => p.id === node.dataset.id)) node.remove();
  list.forEach((p, i) => {
    const old = [...box.children].find((x) => x.dataset.id === p.id); const node = old ?? buyLine(p);
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] ?? null);
    if (!old) { const name = node.querySelector(':scope > b'); fitName(name, name.textContent, 21, 15, 12); }
  });
}

/** A kill's line never changes, so it is drawn once. */
function killLine(k) {
  const face = (h, alive) => { const b = make('span', 'badge'); badge(b, { ...h, alive }, 'icon'); return b; };
  const name = (h) => make('b', '', h.name ?? h.hero ?? '?'); const side = (h) => `part ${h.team === 2 ? 'amber' : 'sapphire'}`;
  const node = make('div', 'kill'); node.dataset.id = k.id;
  if (k.killer) node.append(make('span', side(k.killer), face(k.killer, true), name(k.killer), make('span', 'helpers', ...k.assists.map((h) => face(h, true)))));
  node.append(make('span', `how${k.firstBlood ? ' first' : ''}`, k.firstBlood ? 'FIRST\nBLOOD' : k.killer ? '▶' : 'DIED'), make('span', side(k.victim), name(k.victim), face(k.victim, false)));
  return node;
}
function drawFeed(list) {
  const box = $('feed');
  for (const node of [...box.children]) if (!list.some((k) => k.id === node.dataset.id)) node.remove();
  list.forEach((k, i) => {
    const old = [...box.children].find((x) => x.dataset.id === k.id); const node = old ?? killLine(k);
    if (box.children[i] !== node) box.insertBefore(node, box.children[i] ?? null);
    if (!old) for (const n of node.querySelectorAll('.part > b')) fitName(n, n.textContent, 21, 14, 12);
  });
}

/** The lanes, bases, standing towers, camps that are up and the Mid-Boss, in the shapes of the game's own map. Drawn anew only when one of them changes. */
const TOWER_SIZE = { guardian: 24, walker: 34, shrine: 20, patron: 26 };
let baseIs = '';
function drawMapBase(base) {
  const is = JSON.stringify(base ?? null);
  if (is === baseIs) return;
  baseIs = is;
  const put = (tag, cls, at) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); n.setAttribute('class', cls); for (const k in at) n.setAttribute(k, at[k]); return n; };
  const side = (team) => (team === 2 ? 'amber' : team === 3 ? 'sapphire' : 'open'); const k = (v) => Math.round(v * 1000);
  const diamond = (x, y, r) => `${x},${y - r} ${x + r},${y} ${x},${y + r} ${x - r},${y}`;
  const nodes = [];
  for (const l of base?.lanes ?? []) nodes.push(put('polyline', `lane ${side(l.team)}`, { points: l.points.map(([x, y]) => `${k(x)},${k(y)}`).join(' ') }));
  for (const o of base?.towers ?? []) {
    const x = k(o.x); const y = k(o.y); const r = TOWER_SIZE[o.kind] ?? 20;
    // The base: half a ring behind its Patron, open towards the map.
    if (o.kind === 'patron') { const s = o.team === 2 ? 1 : 0; nodes.push(put('path', `home ${side(o.team)}`, { d: `M${x - 83},${y} A83,83 0 0 ${1 - s} ${x + 83},${y} L${x + 38},${y} A38,38 0 0 ${s} ${x - 38},${y} Z` })); }
    nodes.push(put('polygon', `tower ${side(o.team)}`, { points: diamond(x, y, r) }));
    if (o.kind === 'walker' || o.kind === 'shrine') nodes.push(put('polygon', 'hollow', { points: diamond(x, y, r * 0.45) }));
    if (o.kind === 'guardian') nodes.push(put('polygon', 'hollow', { points: `${x},${y + 2} ${x - 7},${y - 15} ${x},${y - 22} ${x + 7},${y - 15}` }));
  }
  // An observer from before these sends neither.
  for (const c of base?.camps ?? []) nodes.push(put('circle', 'camp', { cx: k(c.x), cy: k(c.y), r: [8, 11, 15][c.size - 1] }));
  if (base?.midBoss) { const x = k(base.midBoss.x); const y = k(base.midBoss.y); nodes.push(put('polygon', 'boss', { points: diamond(x, y, 32) }), put('polygon', 'hollow', { points: diamond(x, y, 18) }), put('polygon', 'boss', { points: diamond(x, y, 8) })); }
  $('map-base').replaceChildren(...nodes);
}

/** The living heroes on the map. Without its picture there is no map: marks on nothing would say nothing. */
let mapAt = 0; let mapReady = false;
$('map-art').addEventListener('load', () => { mapReady = true; });
function drawMap(list) {
  // An observer from before the minimap sends none.
  const on = !!list && mapReady;
  if (list && !mapReady && Date.now() - mapAt > PORTRAIT_RETRY_MS) { mapAt = Date.now(); $('map-art').src = `/map?${mapAt}`; }
  $('map').hidden = !on;
  const box = $('map-heroes');
  if (!on) { box.replaceChildren(); return; }
  for (const node of [...box.children]) if (!list.some((h) => String(h.controller) === node.dataset.id)) node.remove();
  for (const h of list) {
    let node = [...box.children].find((x) => x.dataset.id === String(h.controller));
    // A respawn or a teleport jumps; anything else glides to where the next answer puts it.
    const jump = !node || Math.hypot(h.x - node.dataset.x, h.y - node.dataset.y) > 0.06;
    if (!node) { node = make('span', '', make('span', 'badge')); node.dataset.id = String(h.controller); box.append(node); }
    node.dataset.x = h.x; node.dataset.y = h.y;
    node.className = `mark ${h.team === 2 ? 'amber' : 'sapphire'}${h.onAir ? ' on-air' : ''}`;
    node.style.transition = jump ? 'none' : '';
    node.style.left = `${h.x * 100}%`; node.style.top = `${h.y * 100}%`;
    badge(node.firstChild, { ...h, alive: true }, 'icon');
  }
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
  const who = `${c.controller}/${name}`;
  // Another hero's bar shows at once: sliding from the last hero's health would look like damage or healing.
  $('card-hp').style.transition = shown === who ? '' : 'none';
  $('card-hp').style.transform = `scaleX(${c.hpRatio ?? 0})`;
  if (shown !== who) {
    shown = who;
    figure($('card-souls'), souls(c.souls));
    fitName($('card-name'), name, 38, 22, 14);
  }
  figure($('card-souls'), souls(c.souls));
  text($('card-level'), c.level === null ? '' : String(c.level));
  text($('card-health'), c.alive ? whole(c.health) : 'DEAD');
  text($('card-kda'), `${whole(c.kills)} / ${whole(c.deaths)} / ${whole(c.assists)}`);
  figure($('card-damage'), souls(c.heroDamage)); text($('card-lh'), whole(c.lastHits));
  drawAbilities(c); drawSpent(c.spent); drawItems(c.items);
}

/** Souls in gun, vitality and spirit items. The bars are measured against the highest of the three. */
const KINDS = [['weapon', 'Gun'], ['vitality', 'Vitality'], ['spirit', 'Spirit']];
function drawSpent(spent) {
  const row = $('card-spent');
  row.hidden = !spent;
  if (!spent) return;
  if (!row.children.length) row.append(...KINDS.map(([kind, label]) => make('div', `spend ${kind}`, make('span', '', label), make('b', ''), make('i', ''))));
  const most = Math.max(1, ...KINDS.map(([kind]) => spent[kind]));
  KINDS.forEach(([kind], i) => { const [, value, fill] = row.children[i].children; figure(value, souls(spent[kind])); fill.style.transform = `scaleX(${spent[kind] / most})`; });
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

/** The souls lead or two players side by side, for as long as the server says, in the place of the card and the map. */
const drawStrip = overStage($('strip'));

/** The tournament's logo and its sponsors' in turn, over the player card. A strip needs the room, so they wait until it has gone. */
let turn = null;
function dressUp() {
  const brand = setup?.brand; const kids = [];
  wear($('stage'), setup); turn = null;
  if (brand?.live && brand.logo) kids.push(plated(brand.logo));
  if (brand?.live && brand.sponsors.length) { const t = turning(brand.sponsors); turn = t.tick; kids.push(t.node); }
  $('brand').replaceChildren(...kids);
}
function showBrand(on) { $('brand').hidden = !on; turn?.(); }

let freshAt = 0;
async function get(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1500) });
  keepFresh(res);
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}
async function poll() {
  try {
    const view = await get('/api/overlay');
    // Before anything is drawn: the bar must not start with the wrong names.
    if (view.show !== setupIs) { setup = await get('/api/overlay/show'); setupIs = view.show; dressUp(); }
    stage = { scene: view.stage.scene, endsAt: view.stage.left === null ? null : Date.now() + view.stage.left * 1000 };
    const strip = view.strip ?? null;
    drawBar(view.bar); drawStrip(strip, setup); showBrand(!!view.bar && !strip); drawCard(strip ? null : view.card); drawPause(view.pause ?? null, !!(view.bar?.amber.rejuv || view.bar?.sapphire.rejuv)); drawPopups(view.popups ?? []); drawFight(view.fight ?? null); drawBought(view.items ?? []); drawFeed(view.feed ?? []); drawMap(strip ? null : view.map); drawMapBase(view.mapBase); drawNames(!!view.stage.names);
    freshAt = Date.now();
  } catch {
    // The observer is off, and comes back on the same address.
    if (Date.now() - freshAt > STALE_MS) { drawBar(null); showBrand(false); drawStrip(null); drawCard(null); drawPause(null); drawPopups([]); drawFight(null); drawBought([]); drawFeed([]); drawMap(null); drawNames(false); }
  }
  showScene();
  setTimeout(poll, POLL_MS);
}
if (key) poll();
