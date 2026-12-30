// The full-screen scenes, drawn the same on the stream (overlay.js) and in the control room's preview (app.js). They show
// only what the staff typed or chose, on a 1920×1080 page. The strips that lie over the live match are here too.

export const el = (cls, ...kids) => { const e = document.createElement('div'); e.className = cls; e.append(...kids); return e; };
const SIDES = [['amber', 'Amber'], ['sapphire', 'Sapphire']];

/** 9:05, or 1:05:00 from an hour up. Rounded up, so it says 5:00 for the whole first second and never 0:00 with time left. */
export function countdown(sec) {
  const s = Math.ceil(sec); const two = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** The largest text that fits its width and `tall` px, over as many lines as that takes. Only words break, unless even `min` is too large. */
export function fit(node, max, min, tall) {
  node.style.overflowWrap = 'normal';
  for (let px = max; px >= min; px -= 2) {
    node.style.fontSize = `${px}px`;
    if (node.scrollWidth <= node.clientWidth && node.offsetHeight <= tall) return;
  }
  node.style.overflowWrap = 'anywhere';
}

function logo(team) {
  const img = new Image(); img.alt = ''; img.className = 'sc-logo'; img.src = team.logo;
  return img;
}
export const nameOf = (show, side, own) => show[side].name ?? own;
const other = (side) => (side === 'amber' ? 'sapphire' : 'amber');
export const souls = (n) => (n === null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
export const whole = (n) => (n === null ? '–' : String(n));
/** A number's parts: its k or % is set smaller. */
export function unit(value) {
  const m = /^(.*\d)([k%])$/.exec(value);
  if (!m) return [value];
  const small = document.createElement('small'); small.textContent = m[2];
  return [m[1], small];
}
export const num = (cls, value) => el(`sc-num ${cls}`, ...unit(value));
/** A name that may go on at a second line after an underscore, not only at a space. The mark it adds is invisible. */
export const breakable = (name) => name.replace(/_(?=[^_\u200b])/g, '_\u200b');
export const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
/** A hero's portrait, with the hero's letter until it loads or when there is none. */
function face(p) {
  const e = el('sc-face', (p.hero ?? '?').replace(/^The /, '').slice(0, 1).toUpperCase());
  if (p.heroId === null) return e;
  const img = new Image(); img.alt = '';
  img.addEventListener('load', () => e.replaceChildren(img)); img.src = `/hero/${p.heroId}/icon`;
  return e;
}
export const detail = (...parts) => parts.filter(Boolean).join('  ·  ');
const inSeries = (show) => show.bestOf > 1;
const winsNeeded = (show) => Math.ceil(show.bestOf / 2);
/** The next game's number; null without a series, or once it's won. */
function nextGame(show) {
  if (!inSeries(show) || Math.max(show.amber.wins, show.sapphire.wins) >= winsNeeded(show)) return null;
  return show.amber.wins + show.sapphire.wins + 1;
}

/** Who has won the series, as the server says it (show.ts); null while it goes on. */
export const seriesWinner = (show) => (show.bestOf === null ? null : ['amber', 'sapphire'].find((s) => show[s].wins >= winsNeeded(show)) ?? null);
const gamesWon = (show) => show.amber.wins + show.sapphire.wins;
/** The number of game `i` in the list: games typed into the score only came before it. */
export const gameNumber = (show, i) => Math.max(0, gamesWon(show) - show.games.length) + i + 1;
/** The games so far, when every one is in the list: with some missing, their numbers would be a guess. */
const allGames = (show) => (inSeries(show) && show.games.length && show.games.length === gamesWon(show) ? show.games : []);

/**
 * The place of the player to suggest from a team's stats, or -1: their share of the team's kills and assists, damage and
 * souls, less their share of its deaths. Only a suggestion: a person chooses.
 */
export function bestPlayer(players) {
  const sum = (of) => players.reduce((a, p) => a + of(p), 0) || 1; let best = -1; let most = -Infinity;
  const parts = [(p) => p.kills + p.assists, (p) => p.heroDamage, (p) => p.souls, (p) => p.deaths]; const all = parts.map(sum);
  players.forEach((p, i) => { const s = parts.map((of, n) => of(p) / all[n]); const score = s[0] + s[1] + s[2] - s[3]; if (score > most) { most = score; best = i; } });
  return best;
}
const part = (n, of) => (n === null || !of ? null : Math.min(100, Math.round((n / of) * 100)));
const most = (values) => Math.max(0, ...values.filter((v) => v !== null));

// ---- pictures and graphics

/** Playable heroes, only to decorate: one without a picture is passed over. */
const ROSTER = [1, 2, 3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 25, 27, 31, 35, 50, 52, 58, 60, 63, 64, 65, 66, 67, 69, 72, 76, 77, 78, 79, 80, 81, 84, 85, 87];
const TURN_MS = 4000;
const shuffled = (list) => list.map((v) => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);

/** Fades a hero's cut-out into the panel, over the one that is there. Until it loads the panel stays as it is. */
function put(panel, heroId, kind, failed) {
  const img = new Image(); img.alt = ''; if (kind === 'render') img.className = 'sc-render';
  if (failed) img.addEventListener('error', failed);
  img.addEventListener('load', () => { const old = [...panel.querySelectorAll('img')]; panel.querySelector('.sc-letter')?.remove(); panel.append(img); for (const o of old) { o.classList.add('sc-gone'); setTimeout(() => o.remove(), 700); } });
  img.src = `/hero/${heroId}/${kind}`;
}
/** One person's hero, with the hero's letter when there is no picture. `large` asks for a render first (portraits.ts). */
function poster(p, kind, large = false) {
  const e = el('sc-poster', el('sc-letter', (p.hero ?? '?').replace(/^The /, '').slice(0, 1).toUpperCase()));
  if (p.heroId !== null) { if (large) put(e, p.heroId, 'render', () => put(e, p.heroId, kind)); else put(e, p.heroId, kind); }
  return e;
}
/** Heroes to decorate with, in a random order that goes on from scene to scene, so none stands beside itself. */
const cast = { order: shuffled(ROSTER), next: 0, none: false };
/** Puts the next hero that has a render in the place, or anyone's card when none does. */
function enter(node, missed = 0) {
  if (missed >= cast.order.length) cast.none = true;
  const id = cast.order[cast.next++ % cast.order.length];
  if (cast.none) put(node, id, 'card'); else put(node, id, 'render', () => enter(node, missed + 1));
}
/** A hero as large as there is: the render, or the picture where they celebrate. */
const large = (node, heroId) => put(node, heroId, 'render', () => put(node, heroId, 'gloat'));
/**
 * Heroes standing side by side, one of them changing at a time: these heroes in turn when `own` has more than there are
 * places, or anyone. Decoration: a group, not one for each player.
 */
function crowd(cls, count, own = null) {
  const each = Array.from({ length: count }, () => el('sc-place-for')); let at = Date.now(); let turn = 0; let next = 0;
  const come = own && own.length > count ? (e) => large(e, own[next++ % own.length]) : (e) => enter(e);
  each.forEach(come);
  return { node: el(`sc-crowd ${cls}`, ...each), tick() { if (Date.now() - at >= 2 * TURN_MS) { at = Date.now(); come(each[turn++ % count]); } } };
}
/** A team as it played, one large hero for each player, with their names under them when `named`. */
function squad(cls, players, named = false) {
  const fits = [];
  const node = el(`sc-squad ${cls}`, ...players.map((p) => {
    const hero = el('sc-mate-hero', el('sc-letter', (p.hero ?? '?').replace(/^The /, '').slice(0, 1).toUpperCase())); if (p.heroId !== null) large(hero, p.heroId);
    if (!named) return el('sc-mate', hero);
    const name = el('sc-name', p.name ?? p.hero ?? '–'); fits.push([name, 34, 20, 44]);
    return el('sc-mate', hero, el('sc-tab', name, el('sc-line', (p.name && p.hero) ?? '')));
  }));
  return { node, fits };
}
/** The players a team had in the newest game that has them; null when none does. */
function playersOf(show, side) {
  const players = show.games.findLast((g) => g.stats)?.stats[side].players ?? [];
  return players.some((p) => p.heroId !== null) ? players : null;
}
/** Those players' heroes, for decoration: what a team last played, not anyone. */
const heroesOf = (players) => players?.map((p) => p.heroId).filter((id) => id !== null) ?? null;
/** The last game's players, when `story` tells of that game and not of a newer one that isn't in the list yet. */
function castOf(show, story) {
  const g = show.games.at(-1);
  return g?.stats && g.time !== null && g.winner === story.winner && Math.abs(g.time - story.time) < 60 ? g.stats : null;
}
/** A bar filled to n of max; empty without a number. */
function bar(n, max) {
  const fill = el('sc-fill'); fill.style.width = `${n === null || !max ? 0 : Math.max(1.5, Math.min(100, (n / max) * 100))}%`;
  return el('sc-bar', fill);
}
/** A ring filled to a percentage, with the figure inside. */
function ring(label, value) {
  const NS = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 100 100');
  for (const cls of ['sc-track', ...(value ? ['sc-arc'] : [])]) {
    const c = document.createElementNS(NS, 'circle'); c.setAttribute('class', cls);
    for (const [k, v] of [['cx', 50], ['cy', 50], ['r', 43], ['pathLength', 100]]) c.setAttribute(k, v);
    if (cls === 'sc-arc') c.setAttribute('stroke-dasharray', `${value} 100`);
    svg.append(c);
  }
  return el('sc-ring', el('sc-dial', svg, num('', value === null ? '–' : `${value}%`)), el('sc-line', label));
}
const nth = (n) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
/** Where a number stands among everyone's in the game: "Most in the game" or "3rd of 12". */
function place(n, all) {
  const known = all.filter((v) => v !== null);
  if (n === null || known.length < 2) return '';
  const at = known.filter((v) => v > n).length + 1;
  return at === 1 ? 'Most in the game' : `${nth(at)} of ${known.length}`;
}

/**
 * Where each caster's picture goes, by how many there are: 16:9, on whole pixels, so a webcam in OBS can be given the same
 * size and place.
 */
const SEATS = {
  1: { w: 928, h: 522, y: 100, x: [496] }, 2: { w: 896, h: 504, y: 104, x: [48, 976] },
  3: { w: 592, h: 333, y: 230, x: [36, 664, 1292] }, 4: { w: 448, h: 252, y: 260, x: [34, 502, 970, 1438] },
};
/** The see-through spaces of these casters: [{ name, x, y, w, h }] on the 1920×1080 page. */
export function camSpaces(casters) {
  const s = SEATS[casters.length];
  return casters.flatMap((c, i) => (c.cam ? [{ name: c.name, x: s.x[i], y: s.y, w: s.w, h: s.h }] : []));
}
const at = (node, x, y, w, h) => { Object.assign(node.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` }); return node; };

// ---- how the match went

const MINUTE_STEPS = [1, 2, 5, 10, 15, 20, 30]; const SOUL_STEPS = [500, 1000, 2000, 5000, 10_000, 20_000, 50_000, 100_000];
let graphs = 0;
/**
 * The souls lead over the match: Amber's above the middle line, Sapphire's below it. `box`: the room left around the plot. `marks`:
 * numbers or dots on the moments given. The axis starts where the lead was first known, which is mid-match when the observer joined then.
 */
export function leadGraph(story, { w, h, box, size, rows, marks, numbered, rejuv }) {
  const NS = 'http://www.w3.org/2000/svg'; const id = `sc-lead-${++graphs}`;
  const put = (tag, at, text) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(at)) n.setAttribute(k, v); if (text !== undefined) n.textContent = text; return n; };
  const { points } = story; const from = points[0][0]; const span = Math.max(1, points.at(-1)[0] - from);
  // Room for a small lead too, so a level match doesn't look like a landslide.
  const hi = Math.max(1000, story.best.amber?.lead ?? 0) * 1.08; const lo = Math.max(1000, story.best.sapphire?.lead ?? 0) * 1.08;
  const x = (t) => box.left + ((t - from) / span) * (w - box.left - box.right); const y = (k) => box.top + ((hi - k) / (hi + lo)) * (h - box.top - box.bottom);
  const zero = y(0); const foot = h - box.bottom; const right = w - box.right;
  const leadAt = (t) => { const i = points.findIndex((p) => p[0] >= t); if (i <= 0) return points.at(i)[1]; const [a, b] = [points[i - 1], points[i]]; return a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0] || 1); };
  const line = points.map(([t, k]) => `${x(t).toFixed(1)},${y(k).toFixed(1)}`).join(' L'); const area = `M${x(from)},${zero} L${line} L${right},${zero}Z`;
  const svg = put('svg', { width: w, height: h, class: 'sc-graph' });
  const half = (side, top, tall) => { const c = put('clipPath', { id: `${id}-${side}` }); c.append(put('rect', { x: 0, y: top, width: w, height: tall })); return c; };
  svg.append(half('amber', 0, zero), half('sapphire', zero, h - zero));
  const step = SOUL_STEPS.find((s) => (hi + lo) / s <= rows) ?? SOUL_STEPS.at(-1);
  for (let k = Math.floor(hi / step) * step; k >= -lo; k -= step) if (k) svg.append(put('line', { class: 'sc-grid', x1: box.left, x2: right, y1: y(k), y2: y(k) }), put('text', { class: 'sc-axis', x: box.left - 12, y: y(k) + size * 0.36, 'text-anchor': 'end', 'font-size': size }, `${Math.abs(k) / 1000}k`));
  svg.append(put('path', { class: 'sc-area sc-of-amber', d: area, 'clip-path': `url(#${id}-amber)` }), put('path', { class: 'sc-area sc-of-sapphire', d: area, 'clip-path': `url(#${id}-sapphire)` }));
  if (rejuv) for (const r of story.rejuv) {
    const a = x(r.from); const b = x(r.to);
    svg.append(put('rect', { class: `sc-held sc-of-${r.side}`, x: a, y: box.top - 10, width: b - a, height: foot - box.top + 16 }));
    if (b - a > 150) svg.append(put('text', { class: 'sc-held-name', x: (a + b) / 2, y: foot - 2, 'text-anchor': 'middle', 'font-size': size * 0.86 }, 'Rejuvenator'));
  }
  svg.append(put('path', { class: 'sc-edge', d: `M${line}` }), put('line', { class: 'sc-zero', x1: box.left, x2: right, y1: zero, y2: zero }));
  marks.forEach((m, i) => {
    const at = { cx: x(m.t), cy: y(leadAt(m.t)) };
    if (numbered) svg.append(put('circle', { class: 'sc-spot', ...at, r: 24 }), put('text', { class: 'sc-spot-no', x: at.cx, y: at.cy + 12, 'text-anchor': 'middle', 'font-size': 34 }, String(i + 1)));
    else svg.append(put('circle', { class: `sc-dot sc-of-${m.side}`, ...at, r: 8 }));
  });
  const every = (MINUTE_STEPS.find((m) => span / 60 / m <= 7) ?? 60) * 60;
  for (let t = Math.ceil(from / every) * every; t <= from + span; t += every) if (t > 0) svg.append(put('text', { class: 'sc-axis', x: x(t), y: h - 12, 'text-anchor': 'middle', 'font-size': size }, mmss(t)));
  return svg;
}
const FIGHT_STEPS = [5, 10, 15, 30, 60];
/** Boxes `wide` px, as near as can be to where each belongs (ascending), without one over another, between `from` and `to`. */
function spread(places, wide, from, to) {
  const groups = [];
  for (const x of places) {
    let g = { n: 1, sum: x };
    // A group's first box is at its middle less half of what stands in it.
    const start = (a) => Math.max(from, Math.min(to - a.n * wide, a.sum / a.n - (a.n * wide) / 2));
    while (groups.length && start(groups.at(-1)) + groups.at(-1).n * wide > start(g)) { const a = groups.pop(); g = { n: a.n + g.n, sum: a.sum + g.sum }; }
    groups.push(g);
  }
  return groups.flatMap((g) => { const a = Math.max(from, Math.min(to - g.n * wide, g.sum / g.n - (g.n * wide) / 2)); return Array.from({ length: g.n }, (_, i) => a + i * wide); });
}
/** Both teams' damage over a fight, with every kill on the line of the team that got it. */
function fightGraph(f, w, h) {
  const NS = 'http://www.w3.org/2000/svg'; const { points, kills } = f; const [left, right, top, foot] = [60, w - 246, 138, h - 62];
  const put = (tag, at, text) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(at)) n.setAttribute(k, v); if (text !== undefined) n.textContent = text; return n; };
  const span = Math.max(1, points.at(-1)[0]); const hi = Math.max(1000, points.at(-1)[1], points.at(-1)[2]);
  const x = (t) => left + (t / span) * (right - left); const y = (d) => foot - (d / hi) * (foot - top); const row = (side) => (side === 'amber' ? 1 : 2);
  const done = (t, i) => { const at = points.findIndex((p) => p[0] >= t); if (at <= 0) return points.at(at)[i]; const [a, b] = [points[at - 1], points[at]]; return a[i] + ((b[i] - a[i]) * (t - a[0])) / (b[0] - a[0] || 1); };
  const svg = put('svg', { width: w, height: h, class: 'sc-graph' });
  const every = FIGHT_STEPS.find((s) => span / s <= 7) ?? 120;
  for (let t = 0; t <= span; t += every) svg.append(put('line', { class: 'sc-grid', x1: x(t), x2: x(t), y1: top - 28, y2: foot }), put('text', { class: 'sc-axis', x: x(t), y: h - 22, 'text-anchor': 'middle', 'font-size': 26 }, `${t} s`));
  svg.append(put('line', { class: 'sc-zero', x1: left, x2: right, y1: foot, y2: foot }));
  const order = points.at(-1)[1] >= points.at(-1)[2] ? ['sapphire', 'amber'] : ['amber', 'sapphire'];
  const line = (side) => points.map((p) => `${x(p[0]).toFixed(1)},${y(p[row(side)]).toFixed(1)}`).join(' L');
  svg.append(put('path', { class: `sc-under sc-of-${order[1]}`, d: `M${left},${foot} L${line(order[1])} L${right},${foot}Z` }), ...order.map((side) => put('path', { class: `sc-dealt sc-of-${side}`, d: `M${line(side)}` })));
  // The kills in a row along the top, each joined to its moment: across first, then straight down, so no two lines cross.
  const free = w - 20 - 176; const size = Math.min(64, Math.floor(free / kills.length / 3.1)); const wide = Math.min(size * 3.1, free / kills.length); const tag = size * 2.8;
  const tags = spread(kills.map((k) => x(k.t)), wide, 176, w - 20).map((a, i) => {
    const k = kills[i]; const spot = [x(k.t), y(done(k.t, row(k.killer.side)))]; const mid = a + wide / 2;
    svg.append(put('path', { class: 'sc-tie', d: `M${mid},${20 + size} V${28 + size} L${spot[0]},120 V${spot[1]}` }));
    const who = (p, cls) => { const e = face(f[p.side][p.player]); e.classList.add(`sc-of-${p.side}`, ...cls); return e; };
    const e = el('sc-kill', who(k.killer, []), el('', '▶'), who(k.victim, ['sc-dead'])); e.style.fontSize = `${size}px`;
    return at(e, mid - tag / 2, 20, tag, size);
  });
  for (const k of kills) svg.append(put('circle', { class: 'sc-hit', cx: x(k.t), cy: y(done(k.t, row(k.killer.side))), r: 9 }));
  // The totals at the ends of their lines, but never one over the other.
  const ends = [1, 2].map((i) => y(points.at(-1)[i])); const short = Math.max(0, 54 - Math.abs(ends[0] - ends[1])) / 2; const up = ends[0] <= ends[1] ? 0 : 1; ends[up] -= short; ends[1 - up] += short;
  const over = Math.max(0, Math.max(...ends) + 27 - foot);
  return [svg, el('sc-line sc-dealt-title', 'Damage'), ...tags, ...SIDES.map(([side], i) => { const e = num(`sc-dealt-sum sc-lit sc-of-${side}`, souls(points.at(-1)[row(side)])); Object.assign(e.style, { left: `${right + 22}px`, top: `${ends[i] - 27 - over}px` }); return e; })];
}

/** What a moment is called: the winner's name, then what they did. */
const MOMENTS = {
  rejuv: () => 'take the Rejuvenator', steal: () => 'steal the Rejuvenator', rift: () => 'win the Rift', urn: () => 'deliver the Soul Urn',
  walker: (n) => (n > 1 ? `destroy ${n} Walkers` : 'destroy a Walker'), base: (n) => (n > 1 ? `destroy ${n} Base Guardians` : 'destroy a Base Guardian'), shrine: (n) => (n > 1 ? `destroy ${n} Shrines` : 'destroy a Shrine'),
};
export function momentName(m, team) {
  const score = m.kills && `${m.kills[m.side]}\u2060–\u2060${m.kills[other(m.side)]}`; // kept on one line
  return m.kind !== 'fight' ? `${team} ${MOMENTS[m.kind](m.count)}` : m.last ? `${team} win the last fight ${score}` : `${team} win a fight ${score}`;
}
/** A time between two moments, as people say it: whole minutes, or seconds. */
const lasting = (sec) => (sec % 60 === 0 ? (sec === 60 ? 'minute' : `${sec / 60} minutes`) : `${sec} seconds`);
/** A lead in the colour of the team that has it. */
const leadNum = (cls, lead) => num(`${cls} ${lead > 0 ? 'sc-of-amber sc-lit' : lead < 0 ? 'sc-of-sapphire sc-lit' : ''}`, souls(Math.abs(lead)));

// ---- items

const KINDS = [['weapon', 'Gun'], ['vitality', 'Vitality'], ['spirit', 'Spirit']];
const costOf = (items, kind) => items.reduce((a, i) => a + (kind && i.kind !== kind ? 0 : i.cost), 0);
/** The dearest first, then by kind. */
export const dearest = (items) => { const at = (i) => KINDS.findIndex(([k]) => k === i.kind); return [...items].sort((a, b) => b.cost - a.cost || at(a) - at(b)); };
/** An item's picture with a foot in its kind's colour; the foot alone until it loads. */
function tile(i) {
  const e = el(`sc-item sc-${i.kind}`); const img = new Image(); img.alt = '';
  img.addEventListener('load', () => e.prepend(img)); img.src = `/icon/${i.id}`;
  return e;
}
/** What was spent on each kind, as one bar in three colours. */
export const kindBar = (items) => el('sc-kindbar', ...KINDS.flatMap(([kind]) => { const n = costOf(items, kind); if (!n) return []; const e = el(`sc-${kind}`); e.style.flexGrow = n; return [e]; }));
const kindSums = (items) => el('sc-kinds', ...KINDS.map(([kind, label]) => el(`sc-kind sc-${kind}`, el('sc-line', label), num('', souls(costOf(items, kind))))));
const worth = (p) => el('sc-worth', num('sc-souls', souls(p.spent)), el('sc-line', 'in items'));
const record = (p) => num('sc-record', [p.kills, p.deaths, p.assists].map(whole).join(' / '));
export const called = (p) => p.name ?? p.hero ?? '–';

/** Each builds its scene and returns [what to fit: node, largest, smallest, height], and what to do with the countdown. */
const BUILD = {
  soon(root, show) {
    const fits = []; const art = SIDES.map(([side]) => crowd(`sc-of-${side}`, 2, heroesOf(playersOf(show, side))));
    SIDES.forEach(([side, own], i) => {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      root.append(el(`sc-half sc-of-${side}`, art[i].node, el(`sc-plate sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name))));
      fits.push([name, 120, 40, name.parentNode]);
    });
    const title = el('sc-title', 'Starting soon');
    const info = detail(show.event, show.round, inSeries(show) && `Best of ${show.bestOf}`);
    const line = el('sc-line', info); const clock = el('sc-clock'); const time = el('sc-time', clock);
    root.append(el('sc-foot', el('sc-words', title, line), time));
    fits.push([title, 150, 60, 170], [line, 40, 24, 110]);
    return { fits, tick() { for (const a of art) a.tick(); }, time(left) {
      time.hidden = left === null;
      if (left === null) return;
      set(clock, left > 0 ? countdown(left) : 'Any moment now', left > 0 ? 180 : 84, 300);
    } };
  },
  casters(root, show) {
    const seats = SEATS[show.casters.length]; const fits = []; const crowds = []; const decorate = (cls, own) => { const c = crowd(cls, 1, own); crowds.push(c); return c.node; };
    if (!seats) return { fits };
    const back = el('sc-behind'); const few = show.casters.length < 3; const plate = few ? 120 : 150;
    // Holes in everything the scene paints: what is under this source in OBS shows there.
    const holes = camSpaces(show.casters).map((s) => `M${s.x} ${s.y}h${s.w}v${s.h}h-${s.w}z`).join('');
    back.style.clipPath = `path(evenodd, "M0 0h1920v1080h-1920z${holes}")`;
    const line = el('sc-line', detail(show.event, show.round, inSeries(show) && `Best of ${show.bestOf}`));
    if (few) back.append(el('sc-desk', line)); else back.append(el('sc-desk sc-tall', el('sc-best', 'Casters'), line));
    fits.push([line, 40, 24, few ? 60 : 56]);
    if (show.casters.length === 1) back.append(at(decorate('sc-aside'), 0, seats.y, 460, seats.h + plate), at(decorate('sc-aside'), 1460, seats.y, 460, seats.h + plate));
    root.append(back);
    show.casters.forEach((c, i) => {
      const box = c.cam ? el('sc-cam') : decorate('sc-cam sc-aside'); const name = el('sc-name', c.name); const role = el('sc-line', c.role ?? '');
      root.append(at(box, seats.x[i], seats.y, seats.w, seats.h), at(el('sc-badge', el('sc-namebox', name), role), seats.x[i] - 8, seats.y + seats.h, seats.w + 16, plate));
      fits.push([role, few ? 34 : 28, 18, few ? 48 : 60], [name, few ? 76 : 60, 24, name.parentNode]);
    });
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      back.append(el(`sc-foe sc-of-${side} sc-${side}`, decorate('', heroesOf(playersOf(show, side))), ...(t.logo ? [logo(t)] : []), el('sc-namebox', name), ...(inSeries(show) ? [el('sc-score', String(t.wins))] : [])));
      fits.push([name, 90, 28, name.parentNode]);
    }
    return { fits, tick() { for (const c of crowds) c.tick(); } };
  },
  break(root, show) {
    const next = nextGame(show); const rows = el('sc-rows'); const fits = [];
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      rows.append(el(`sc-row sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name), ...(inSeries(show) ? [el('sc-score', String(t.wins))] : [])));
      fits.push([name, 120, 36, name.parentNode]);
    }
    const games = allGames(show);
    if (next || games.length) {
      const list = el('sc-list', ...games.map((g, i) => {
        const [, own] = SIDES.find(([s]) => s === g.winner);
        return el(`sc-won sc-${g.winner}`, el('sc-no', String(i + 1)), el('sc-who', nameOf(show, g.winner, own)), el('sc-no', g.time === null ? '' : mmss(g.time)));
      }));
      rows.append(el('sc-row sc-next', ...(next ? [el('sc-up', el('sc-small', 'Up next'), el('sc-game', 'Game ', num('', String(next))))] : []), ...(games.length ? [list] : [])));
    }
    const back = el('sc-back'); const event = el('sc-event', show.event ?? '');
    const line = el('sc-line', detail(show.round, inSeries(show) && `Best of ${show.bestOf}`)); const art = crowd('sc-solo', 1, heroesOf(show.games.at(-1)?.stats?.[show.games.at(-1).winner].players));
    root.append(art.node, el('sc-left', el('sc-big', 'Break'), el('sc-info', back, event, line)), rows);
    fits.push([event, 60, 28, 140], [line, 40, 24, 110]);
    return { fits, tick: art.tick, time(left) { back.hidden = left === null; if (left !== null) set(back, left > 0 ? `Back in ${countdown(left)}` : 'Back any moment', 84, 110); } };
  },
  matchup(root, show) {
    const fits = []; const crowds = [];
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own)); const players = show.lineup?.[side] ?? [];
      // Without players yet the name has the lower part, under heroes that only decorate.
      const art = players.length ? null : crowd(`sc-of-${side}`, 2); if (art) crowds.push(art);
      const top = el(players.length ? 'sc-top' : `sc-plate sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name));
      root.append(el(`sc-team sc-of-${side} sc-${side}${players.length ? '' : ' sc-alone'}`, ...(players.length ? [top, el('sc-cards', ...players.map((p) => {
        const who = el('sc-name', p.name ?? '–'); fits.push([who, 34, 20, 44]);
        return el('sc-card', poster(p, 'card'), el('sc-tab', who, el('sc-line', p.hero ?? '')));
      }))] : [art.node, top])));
      fits.push([name, players.length ? 96 : 150, 36, name.parentNode]);
    }
    const best = inSeries(show) ? `Best of ${show.bestOf}` : ''; const round = el('sc-line', show.round ?? '');
    if (best || show.round) { root.append(el('sc-mid', ...(best ? [el('sc-best', best)] : []), round)); fits.push([round, 32, 20, 84]); }
    return { fits, tick() { for (const a of crowds) a.tick(); } };
  },
  result(root, show) {
    const g = show.games.at(-1);
    if (!g) return { fits: [] };
    const [, own] = SIDES.find(([s]) => s === g.winner); const t = show[g.winner]; const lose = other(g.winner);
    const name = el('sc-name', `${nameOf(show, g.winner, own)} win`);
    const line = el('sc-line', detail(inSeries(show) && `Game ${gameNumber(show, show.games.length - 1)}`, g.time !== null && mmss(g.time), show.round));
    const score = inSeries(show) ? [el('sc-score', `${t.wins}–${show[lose].wins}`)] : [];
    const art = g.stats ? squad(`sc-of-${g.winner}`, g.stats[g.winner].players) : crowd(`sc-of-${g.winner}`, 4);
    root.append(el(`sc-band sc-${g.winner}${g.stats ? '' : ' sc-alone'}`, art.node, ...(t.logo ? [logo(t)] : []), el('sc-said', line, el('sc-namebox', name), ...(g.stats ? score : [])), ...(g.stats ? [] : score)));
    const fits = [[line, 36, 24, 50], [name, g.stats ? 130 : 220, 36, name.parentNode]];
    if (g.stats) {
      const all = [...g.stats.amber.players, ...g.stats.sapphire.players]; const top = { heroDamage: most(all.map((p) => p.heroDamage)), souls: most(all.map((p) => p.souls)) };
      const meter = (p, of) => el('sc-meter', el('sc-n', ...unit(souls(p[of]))), bar(p[of], top[of]));
      for (const [side, mine] of SIDES) {
        const s = g.stats[side]; const team = el('sc-name', nameOf(show, side, mine));
        root.append(el(`sc-table sc-of-${side}`,
          el('sc-head', el('sc-namebox', team), el('sc-sum', `${whole(s.kills)} kills`), el('sc-sum', ...unit(souls(s.souls)), ' souls')),
          el('sc-tr sc-th', el('', ''), el('', 'Player'), ...['K', 'D', 'A', 'Damage', 'Souls'].map((h) => el('sc-n', h))),
          ...s.players.map((p) => el('sc-tr', face(p), el('sc-id', el('sc-who', p.name ?? p.hero ?? '–'), el('sc-line', (p.name && p.hero) ?? '')),
            ...[p.kills, p.deaths, p.assists].map((v) => el('sc-n', whole(v))), meter(p, 'heroDamage'), meter(p, 'souls')))));
        fits.push([team, 46, 24, team.parentNode]);
      }
    }
    return { fits, tick: art.tick };
  },
  key(root, show) {
    const k = show.key; const fits = [];
    if (!k) return { fits };
    for (const [side, own] of SIDES) {
      const p = k[side]; const name = el('sc-name', p.name ?? p.hero ?? '–'); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
      root.append(el(`sc-star sc-of-${side}`, poster(p, 'card', true), el(`sc-plate sc-${side}`, el('sc-namebox', name), line)));
      fits.push([line, 32, 22, 84], [name, 110, 30, name.parentNode]);
    }
    const rows = [['Kills', 'kills', whole], ['Deaths', 'deaths', whole], ['Assists', 'assists', whole], ['Hero damage', 'heroDamage', souls], ['Souls', 'souls', souls]];
    const round = el('sc-line', show.round ?? '');
    root.append(el('sc-duel', el('sc-best', 'Key players'), round, ...rows.map(([label, of, say]) => {
      const a = k.amber[of]; const b = k.sapphire[of]; const lead = a === null || b === null ? 0 : (of === 'deaths' ? b - a : a - b); const top = most([a, b]);
      return el('sc-vs', num(lead < 0 ? 'sc-less' : '', say(a)), el('sc-line', label), num(lead > 0 ? 'sc-less' : '', say(b)), el('sc-tug', bar(a, top), bar(b, top)));
    }), el('sc-line sc-when', k.time === null ? '' : `At ${mmss(k.time)}`)));
    fits.push([round, 30, 20, 76]);
    return { fits };
  },
  story(root, show) {
    const s = show.story; const fits = []; const crowds = []; const turns = s?.marks.filter((m) => m.top) ?? [];
    if (!turns.length) return { fits };
    const called = (side) => nameOf(show, side, SIDES.find(([x]) => x === side)[1]);
    root.append(el(`sc-turns${turns.length === 1 ? ' sc-one' : ''}`, ...turns.map((m, i) => {
      const title = el('sc-name', momentName(m, called(m.side))); fits.push(turns.length === 1 ? [title, 56, 30, 150] : [title, 42, 22, 56]); let art;
      if (m.player) art = poster(m.player, 'card', true); else { const own = heroesOf(castOf(show, s)?.[m.side].players); const c = crowd('', 2, own && [...own.slice(i * 2), ...own.slice(0, i * 2)]); crowds.push(c); art = c.node; }
      const who = m.player && (m.player.name ?? m.player.hero);
      return el(`sc-turn sc-of-${m.side}`, art, el('sc-when-no', num('', String(i + 1)), num('sc-light', mmss(m.t))),
        ...(who ? [el(`sc-hero sc-${m.side}`, el('sc-who', who), ...(m.playerKills ? [num('', String(m.playerKills)), el('sc-line', m.playerKills === 1 ? 'kill' : 'kills')] : []))] : []),
        el('sc-told', title, el('sc-gain', num('sc-souls', m.gain > 0 ? `+${souls(m.gain)}` : '0'),
          el('', el('sc-line', m.sec ? `souls in the next ${lasting(m.sec)}` : 'souls'), el('sc-shift', el('sc-line', 'Lead'), leadNum('', m.before), num('', '→'), leadNum('', m.after))))));
    })));
    const lead = Math.round((s.souls.amber - s.souls.sapphire) / 100) * 100; const first = lead < 0 ? 'sapphire' : 'amber'; const second = other(first); const most = s.best[second];
    const name = (side) => { const n = el('sc-name', called(side)); fits.push([n, 40, 20, 50]); return n; };
    root.append(el('sc-course', leadGraph(s, { w: 1500, h: 420, box: { left: 88, right: 34, top: 36, bottom: 58 }, size: 28, rows: 5, marks: turns, numbered: true, rejuv: true })),
      el('sc-sums', el(`sc-${first}`, name(first), num('', lead ? `+${souls(Math.abs(lead))}` : 'Level'), el('sc-line', `${lead ? 'ahead ' : ''}at ${s.winner ? 'the end, ' : ''}${mmss(s.time)}`)),
        el(`sc-${second}`, name(second), num('', most ? `+${souls(most.lead)}` : '0'), el('sc-line', most ? `their biggest lead, ${mmss(most.t)}` : 'never ahead'))));
    return { fits, tick() { for (const c of crowds) c.tick(); } };
  },
  fight(root, show) {
    const f = show.fight; const fits = [];
    if (!f) return { fits };
    const called = (side) => nameOf(show, side, SIDES.find(([x]) => x === side)[1]); const won = (side) => f.kills.filter((k) => k.killer.side === side).length;
    const team = (side) => { const n = el('sc-name', called(side)); fits.push([n, 58, 26, 106]); return el(`sc-fight-team sc-${side}`, ...(show[side].logo ? [logo(show[side])] : []), el('sc-namebox', n)); };
    const score = (side) => num(f.winner === other(side) ? 'sc-lost' : '', String(won(side)));
    root.append(el('sc-fight-top', team('amber'), el('sc-fight-score', score('amber'), el('', el('sc-name', 'Team fight'), num('', mmss(f.t))), score('sapphire')), team('sapphire')));
    const p = f[f.best.side][f.best.player]; const name = el('sc-name', breakable(p.name ?? p.hero ?? '–')); fits.push([name, 50, 24, 62]);
    root.append(el(`sc-fight-best sc-of-${f.best.side}`, poster(p, 'card', true),
      el(`sc-fight-who sc-${f.best.side}`, el('sc-line', 'Best in the fight'), name, el('sc-line', p.name ? p.hero ?? '' : ''), el('sc-fight-did', num('', [p.kills, p.deaths, p.assists].map(whole).join(' / ')), num('', souls(p.heroDamage)), el('sc-line', 'damage')))));
    root.append(el('sc-fight-graph', ...fightGraph(f, 1436, 622)));
    const ults = SIDES.flatMap(([side]) => f[side].filter((x) => x.ult !== null).map((x) => ({ side, ...x }))).sort((a, b) => a.ult - b.ult);
    root.append(el(`sc-ults${ults.length > 6 ? ' sc-many' : ults.length < 5 ? ' sc-few' : ''}`, el('sc-line', 'Ultimates'), ...(ults.length ? ults.map((x) => { const e = face(x); e.classList.add(`sc-of-${x.side}`); return el('sc-ult', e, el('', el('sc-line', (x.hero ?? '').replace(/^The /, '')), num('', x.ult < 0 ? 'Opened' : `${Math.floor(x.ult)} s`))); }) : [el('sc-line sc-none', 'Nobody used one')])));
    // What it did to the souls lead.
    const ahead = (n) => (n > 0 ? 'amber' : n < 0 ? 'sapphire' : null); const l = f.lead; const facts = [];
    const fact = (title, ...kids) => { const t = el('sc-line', title); fits.push([t, 26, 18, 66]); facts.push(el('sc-fact', t, el('sc-fact-is', ...kids))); };
    if (!l) fact('Souls lead', num('', '–'));
    else {
      const one = ahead(l.before) ?? ahead(l.after); const gain = l.after - l.before; const gained = ahead(gain);
      fact(one && ahead(l.after) !== other(one) ? `${called(one)} lead, before and after` : 'Souls lead, before and after', leadNum('', l.before), el('sc-to', '▶'), leadNum('', l.after));
      const mine = !gained || gained === f.winner;
      fact(mine ? 'Souls swing' : `Souls swing, to ${called(gained)}`, num(mine ? 'sc-souls' : `sc-lit sc-of-${gained}`, gain ? `+${souls(Math.abs(gain))}` : '0'));
      if (l.later !== null) fact(ahead(l.later) ? `Two minutes later, ${called(ahead(l.later))}` : 'Two minutes later', ahead(l.later) ? num(`sc-lit sc-of-${ahead(l.later)}`, `+${souls(Math.abs(l.later))}`) : num('', 'Level'));
    }
    root.append(el(`sc-facts${facts.length < 3 ? ' sc-two' : ''}`, ...facts));
    return { fits };
  },
  builds(root, show) {
    const b = show.builds; const fits = [];
    if (!b) return { fits };
    const most3 = most(SIDES.flatMap(([side]) => KINDS.map(([kind]) => costOf(b[side].flatMap((p) => p.items), kind))));
    for (const [side, own] of SIDES) {
      const team = el('sc-name', nameOf(show, side, own)); const all = b[side].flatMap((p) => p.items); const t = show[side];
      fits.push([team, 54, 26, 88]);
      const row = (p) => {
        const name = el('sc-name', called(p)); fits.push([name, 36, 20, 42]);
        return el('sc-buyer', face(p), el('sc-buyer-id', name, el('sc-buyer-nums', num('sc-souls', souls(p.spent)), record(p)), kindBar(p.items)),
          el('sc-slots', ...dearest(p.items).map(tile), ...Array.from({ length: Math.max(0, 12 - p.items.length) }, () => el('sc-item sc-free'))));
      };
      const count = new Map(); for (const i of all) count.set(i.id, (count.get(i.id) ?? 0) + 1);
      const top = [...count].filter(([, n]) => n > 1).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([id, n]) => { const e = tile(all.find((i) => i.id === id)); e.append(num('sc-times', `×${n}`)); return e; });
      const total = b[side].reduce((a, p) => (a === null || p.spent === null ? null : a + p.spent), 0);
      root.append(el(`sc-buyers sc-of-${side}`, el(`sc-buyers-head sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', team)),
        ...[...b[side]].sort((x, y) => (y.souls ?? 0) - (x.souls ?? 0)).map(row),
        el(`sc-buyers-foot sc-${side}`, el('', num('sc-total', souls(total)), el('sc-line', 'souls in items')),
          el('sc-shares', ...KINDS.map(([kind, label]) => { const n = costOf(all, kind); return el(`sc-share sc-${kind}`, el('sc-line', label), bar(n, most3), num('', souls(n))); })),
          ...(top.length ? [el('', el('sc-line', 'Most bought'), el('sc-top3', ...top))] : []))));
    }
    root.append(el('sc-buyers-title', el('sc-best', 'Builds'), num('', mmss(b.time))));
    return { fits };
  },
  versus(root, show) {
    const b = show.builds; const fits = [];
    if (!b?.versus) return { fits };
    for (const [side, own] of SIDES) {
      const p = b[side][b.versus[side]]; const name = el('sc-name', called(p)); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
      fits.push([name, 76, 26, 88], [line, 28, 18, 38]);
      root.append(el(`sc-rival sc-of-${side}`, poster(p, 'card', true), el(`sc-rival-name sc-${side}`, name, line, record(p)),
        el('sc-rival-sum', worth(p), kindBar(p.items), kindSums(p.items)),
        el('sc-rival-items', ...dearest(p.items).map((i) => { const n = el('sc-line', i.name); fits.push([n, 24, 17, 62]); return el('sc-priced', tile(i), el('', n, num('sc-souls', souls(i.cost)))); }))));
    }
    root.append(el('sc-rival-title', el('sc-best', 'Build against build'), num('', mmss(b.time))));
    return { fits };
  },
  timeline(root, show) {
    const b = show.builds; const fits = [];
    if (!b?.one) return { fits };
    const { side, player } = b.one; const p = b[side][player]; const [, own] = SIDES.find(([s]) => s === side);
    const early = p.items.filter((i) => !i.known); const timed = p.items.filter((i) => i.known).sort((x, y) => x.at - y.at); const n = timed.length;
    const name = el('sc-name', called(p)); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
    fits.push([name, 98, 34, 108], [line, 32, 20, 42]);
    // Up to six in a row, more in two. The hero's side of the scene stays, so what is left has to hold twelve.
    const rows = n > 6 ? 2 : 1; const cols = rows === 2 ? Math.ceil(n / 2) : Math.max(4, n); const wide = 1272; const gap = 24; const w = (wide - gap * (cols - 1)) / cols;
    const from = early.length ? Math.max(...early.map((i) => i.at)) : 0; const x = (t) => 6 + ((t - from) / Math.max(1, b.time - from)) * (wide - 12);
    const put = (tag, at) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(at)) e.setAttribute(k, v); return e; };
    const axis = put('svg', { width: wide, height: 134, class: 'sc-axis-line' }); axis.append(put('rect', { class: 'sc-along', x: 0, y: 32, width: wide, height: 12 }));
    timed.forEach((i, at) => { if (rows === 1) axis.append(put('path', { d: `M${x(i.at)} 38 V84 H${at * (w + gap) + 22} V134` })); });
    for (const i of timed) axis.append(put('circle', { cx: x(i.at), cy: 38, r: 12 }));
    const small = cols > 4 || rows === 2;
    const cards = timed.map((i) => {
      const item = el('sc-line sc-bought-name', i.name); fits.push(small ? [item, 24, 17, 58] : [item, 32, 22, 76]);
      const made = el('sc-line sc-made', i.from ? `from ${i.from}` : KINDS.find(([k]) => k === i.kind)[1]); fits.push([made, small ? 20 : 24, 14, 40]);
      const gain = (value, label) => el('', num('', value === '–' ? value : `+${value}`), el('sc-line', small ? label : `${label} since`));
      return el('sc-bought', el('sc-bought-top', tile(i), el('', num('', mmss(i.at)), num('sc-souls', souls(i.cost)))), item, made,
        el('sc-since', gain(whole(i.kills), 'kills'), gain(souls(i.damage), 'damage')));
    });
    const grid = el('sc-boughts', ...cards); grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    const flat = early.length > 7 || rows === 2;
    root.append(el(`sc-maker sc-of-${side}`, poster(p, 'card', true), el(`sc-maker-name sc-${side}`, name, line, record(p))),
      el('sc-making', el('sc-making-title', el('sc-best', 'How the build came together'), num('', mmss(b.time))), el('sc-making-sum', worth(p), el('', kindBar(p.items), kindSums(p.items))),
        ...(early.length ? [el(`sc-early${flat ? ' sc-flat' : ''}`, el('sc-line', `Before ${mmss(from)}`), el('sc-early-items', ...early.map((i) => { const t = el('sc-line', i.name); fits.push(flat ? [t, 21, 15, 78] : [t, 21, 15, 48]); return el('', tile(i), t); })))] : []),
        el(`sc-course-of${small ? ' sc-small-buys' : ''}${rows === 2 ? ' sc-two-rows' : ''}`, axis, ...(small ? [el('sc-line sc-note', 'Kills and damage since each purchase')] : []), grid)));
    return { fits };
  },
  mvp(root, show) {
    const i = show.games.findLastIndex((g) => g.mvp); const g = show.games[i];
    if (!g) return { fits: [] };
    const { side, player } = g.mvp; const [, own] = SIDES.find(([s]) => s === side); const team = g.stats[side]; const p = team.players[player];
    const all = [...g.stats.amber.players, ...g.stats.sapphire.players]; const mates = team.players.map((x) => x.heroDamage);
    const name = el('sc-name', p.name ?? p.hero ?? '–'); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
    const top = el('sc-line', detail(show.event, inSeries(show) && `Game ${gameNumber(show, i)}`, g.time !== null && mmss(g.time)));
    const tile = (label, value) => el('sc-tile', el('sc-num', whole(value)), el('sc-line', label));
    const meter = (label, of) => { const values = all.map((x) => x[of]);
      return el('sc-long', el('sc-line', label), num('', souls(p[of])), el('sc-line sc-place', place(p[of], values)), bar(p[of], most(values))); };
    root.append(el(`sc-mvp sc-of-${side} sc-${side}`, poster(p, 'gloat', true), el('sc-said', top, el('sc-tag', 'MVP'), el('sc-namebox', name), line,
      el('sc-tiles', tile('Kills', p.kills), tile('Deaths', p.deaths), tile('Assists', p.assists),
        ring('Part in kills', part(p.kills === null || p.assists === null ? null : p.kills + p.assists, team.kills)),
        ring('Team damage', part(p.heroDamage, mates.reduce((a, v) => a + (v ?? 0), 0)))),
      meter('Hero damage', 'heroDamage'), meter('Souls', 'souls'))));
    return { fits: [[top, 34, 22, 84], [line, 44, 26, 110], [name, 170, 40, name.parentNode]] };
  },
  winner(root, show) {
    const side = seriesWinner(show);
    if (!side) return { fits: [] };
    const [, own] = SIDES.find(([s]) => s === side); const t = show[side]; const games = allGames(show); const players = playersOf(show, side);
    const art = players ? squad(`sc-of-${side}`, players, true) : crowd(`sc-of-${side}`, 4);
    const name = el('sc-name', nameOf(show, side, own)); const line = el('sc-line', detail(show.event, show.round));
    root.append(el(`sc-champ sc-of-${side} sc-${side}${games.length ? '' : ' sc-alone'}`, art.node,
      el('sc-crown', ...(t.logo ? [logo(t)] : []), el('sc-said', line, el('sc-namebox', name)),
        el('sc-wins', ...(inSeries(show) ? [el('sc-small', 'win the series'), el('sc-num', `${t.wins}–${show[other(side)].wins}`)] : [el('sc-small', 'win the match')])))));
    const fits = [[line, 38, 24, 60], [name, 190, 44, name.parentNode], ...(art.fits ?? [])];
    if (games.length) root.append(el('sc-strip', ...games.map((g, i) => {
      const [, o] = SIDES.find(([s]) => s === g.winner); const who = el('sc-name', nameOf(show, g.winner, o));
      fits.push([who, 58, 20, 86]);
      return el(`sc-cell sc-${g.winner}`, el('sc-line', detail(`Game ${i + 1}`, g.time !== null && mmss(g.time))), who);
    })));
    return { fits, tick: art.tick };
  },
};

// ---- over the live match

/** The difference between two numbers as they are shown, so the three agree. */
function gap(a, b, percent = false) {
  if (a === null || b === null) return '';
  const tenths = (n) => (n >= 1000 ? Math.round(n / 100) * 100 : Math.round(n)); const d = Math.abs(tenths(a) - tenths(b));
  return d ? `+${percent ? d : souls(d)}` : '';
}
const OVER = {
  build(root, { side, player: p }, show) {
    // Only an item bought or sold draws it anew; the numbers move on.
    const is = JSON.stringify([side, p.heroId, p.name, show[side].name, p.items.map((i) => i.id)]);
    if (root.dataset.is !== is) {
      const first = !root.querySelector('.sc-own'); root.dataset.is = is; const fits = [];
      const name = el('sc-name', called(p)); const line = el('sc-line', p.name ? p.hero ?? '' : ''); fits.push([name, 44, 20, 54], [line, 25, 16, 32]);
      const strip = el(`sc-own sc-of-${side}${first ? '' : ' sc-again'}`, el('sc-own-who', poster(p, 'card', true), el(`sc-own-name sc-${side}`, name, line, record(p))),
        el('sc-own-build', el('sc-own-sum', worth(p), kindSums(p.items)), el('sc-own-items', ...dearest(p.items).map((i) => { const n = el('sc-line', i.name); fits.push([n, 21, 14, 48]); return el('', tile(i), n); }))));
      root.replaceChildren(strip);
      for (const f of fits) fit(...f);
    }
    root.querySelector('.sc-record').replaceWith(record(p));
  },
  lead(root, { story: s }, show) {
    const lead = Math.round((s.souls.amber - s.souls.sapphire) / 100) * 100; const side = lead < 0 ? 'sapphire' : 'amber';
    const name = el('sc-name', lead ? nameOf(show, side, SIDES.find(([x]) => x === side)[1]) : 'Level');
    // The souls change all the time: the strip itself stays, or it would rise into view again with each change.
    let strip = root.querySelector('.sc-lead');
    if (!strip) { strip = el('sc-lead'); root.replaceChildren(strip); }
    strip.replaceChildren(el('sc-lead-what', el('sc-best', 'Souls lead'), ...(s.best.amber || s.best.sapphire ? [el('sc-line', 'Biggest leads'), el('sc-chips', ...SIDES.flatMap(([x]) => (s.best[x] ? [num(`sc-${x}`, souls(s.best[x].lead))] : [])))] : [])),
      leadGraph(s, { w: 800, h: 250, box: { left: 72, right: 24, top: 18, bottom: 44 }, size: 25, rows: 4.5, marks: s.marks }),
      el(`sc-lead-now ${lead ? `sc-${side}` : 'sc-even'}`, name, num('', lead ? `+${souls(Math.abs(lead))}` : '0'),
        el('sc-line', `${souls(s.souls[side])} to ${souls(s.souls[other(side)])}`), el('sc-line', s.changes === 1 ? '1 lead change' : `${s.changes || 'No'} lead changes`)));
    fit(name, 34, 18, 44);
  },
  duel(root, d, show) {
    // The heroes stay while their numbers move on.
    const is = JSON.stringify(SIDES.map(([side]) => [d[side].heroId, d[side].name, nameOf(show, side, side)])); let body = root.querySelector('.sc-both');
    if (root.dataset.is !== is || !body) {
      root.dataset.is = is; body = el('sc-both'); const fits = [];
      root.replaceChildren(...SIDES.map(([side, own]) => {
        const p = d[side]; const name = el('sc-name', p.name ?? p.hero ?? '–'); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
        fits.push([name, 36, 18, 42], [line, 23, 15, 30]);
        return el(`sc-side sc-of-${side}`, poster(p, 'card', true), el(`sc-side-name sc-${side}`, name, line));
      }), el('sc-both-top', el('sc-best', 'Head to head')), body);
      for (const f of fits) fit(...f);
    }
    const { amber: a, sapphire: b } = d; const share = (p, side) => part(p.kills === null || p.assists === null ? null : p.kills + p.assists, d.kills[side]);
    const row = (label, x, y, say, cls = '') => {
      const top = most([x, y]); const ahead = x === null || y === null || x === y ? '' : x > y ? 'amber' : 'sapphire';
      return el(`sc-versus ${cls}`, num(ahead === 'sapphire' ? 'sc-less' : '', say(x)), bar(x, top), el('sc-what', el('sc-line', label), num(ahead ? `sc-of-${ahead} sc-lit` : '', gap(x, y, cls === 'sc-percent'))), bar(y, top), num(ahead === 'amber' ? 'sc-less' : '', say(y)));
    };
    const kda = (p) => el('sc-num sc-kda', ...[p.kills, p.deaths, p.assists].flatMap((v, i) => (i ? [Object.assign(document.createElement('i'), { textContent: '/' }), whole(v)] : [whole(v)])));
    body.replaceChildren(row('Souls', a.souls, b.souls, souls, 'sc-in-souls'), row('Damage', a.heroDamage, b.heroDamage, souls),
      row('Part in kills', share(a, 'amber'), share(b, 'sapphire'), (n) => (n === null ? '–' : `${n}%`), 'sc-percent'), el('sc-versus sc-kdas', kda(a), el('sc-line', 'Kills / deaths / assists'), kda(b)));
  },
};
/** Draws a strip over the live match into `root`: `draw(strip, show)`, or `draw(null)` to take it off. It comes in once, then only its numbers move. */
export function overStage(root) {
  let is = '';
  root.classList.add('sc-over');
  return function draw(strip, show) {
    const want = strip && show && OVER[strip.kind] ? JSON.stringify([strip, SIDES.map(([side]) => [show[side].name, show[side].colour])]) : '';
    if (want === is) return;
    is = want;
    if (root.dataset.kind !== (want && strip.kind)) { root.replaceChildren(); delete root.dataset.is; root.dataset.kind = want && strip.kind; }
    if (want) { wear(root, show); OVER[strip.kind](root, strip, show); }
  };
}

// ---- the broadcast's own look

const INK = 0x0a0805;
const rgb = (n) => [n >> 16, (n >> 8) & 255, n & 255];
const light = (c) => c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
const hex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
/** The colour, made lighter until the scenes' black text is easy to read on it. */
export function readable(colour) {
  const c = rgb(parseInt(colour.slice(1), 16)); const ink = light(rgb(INK)) + 0.05;
  for (let k = 0; k <= 1; k += 0.02) { const t = c.map((v) => v + (255 - v) * k); if ((light(t) + 0.05) / ink >= 6) return hex(t); }
  return '#ffffff';
}
/** Two teams' colours that are hard to tell apart on stream. */
export function alike(a, b) {
  const [x, y] = [a, b].map((v) => { // OKLab
    const [r, g, l] = rgb(parseInt(v.slice(1), 16)).map((n) => n / 255).map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
    const [p, q, s] = [0.4122 * r + 0.5363 * g + 0.0515 * l, 0.2119 * r + 0.6807 * g + 0.1074 * l, 0.0883 * r + 0.2817 * g + 0.63 * l].map(Math.cbrt);
    return [0.2105 * p + 0.7936 * q - 0.0041 * s, 1.978 * p - 2.4286 * q + 0.4506 * s, 0.0259 * p + 0.7828 * q - 0.8087 * s];
  });
  return Math.hypot(...x.map((v, i) => v - y[i])) < 0.1;
}
/** Gives everything drawn inside `node` the teams' colours. */
export function wear(node, show) {
  for (const [side] of SIDES) {
    const c = show?.[side].colour ? readable(show[side].colour) : null; const dark = (k) => hex(rgb(parseInt(c.slice(1), 16)).map((v) => v * k));
    for (const [name, value] of [['', c], ['-deep', c && dark(0.7)], ['-low', c && dark(0.42)]]) {
      if (value) node.style.setProperty(`--team-${side}${name}`, value); else node.style.removeProperty(`--team-${side}${name}`);
    }
  }
}
/** A logo on a white or a black plate, whichever it stands out on; one without a clear background needs neither. */
export function plated(src) {
  const img = new Image(); img.alt = ''; const e = el('sc-plated', img);
  img.addEventListener('load', () => {
    const c = document.createElement('canvas'); c.width = c.height = 32; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, 32, 32);
    const { data } = g.getImageData(0, 0, 32, 32); let sum = 0; let seen = 0;
    for (let i = 0; i < data.length; i += 4) { const a = data[i + 3] / 255; seen += a; sum += a * light([data[i], data[i + 1], data[i + 2]]); }
    e.classList.toggle('sc-whole', seen > 1020); e.classList.toggle('sc-on-dark', seen > 0 && sum / seen > 0.45);
  });
  img.src = src;
  return e;
}
const SPONSOR_MS = 8000;
/** Sponsors in one place, each for a while. */
export function turning(list) {
  const each = list.map(plated); const node = el('sc-brand sc-sponsors sc-turning', ...each);
  const tick = () => { const now = Math.floor(Date.now() / SPONSOR_MS) % each.length; each.forEach((e, i) => e.classList.toggle('sc-now', i === now)); };
  tick(); return { node, tick };
}
/** Scenes with time to look around show every sponsor at once. */
const ALL_SPONSORS = ['soon', 'break'];
function brandOf(root, scene, brand) {
  if (brand?.logo) root.append(el('sc-brand sc-tourney', plated(brand.logo)));
  if (!brand?.sponsors.length) return null;
  if (ALL_SPONSORS.includes(scene)) { root.append(el('sc-brand sc-sponsors sc-every', ...brand.sponsors.map(plated))); return null; }
  const t = turning(brand.sponsors); root.append(t.node); return t.tick;
}

/** The countdown's text; measured again only when its length changes, so the digits don't jump. */
function set(node, value, max, tall) {
  if (node.textContent === value) return;
  const same = node.textContent.length === value.length;
  node.textContent = value;
  if (!same) fit(node, max, 40, tall);
}

/**
 * Draws scenes into `root`. `draw(scene, show, left, version)`: `live` empties it, `left` is the countdown in seconds
 * (null: none), and another `version` draws it anew. The root must be laid out: names are measured.
 */
export function sceneStage(root) {
  let is = null; let built = null; let turn = null;
  root.classList.add('sc');
  return function draw(scene, show, left, version) {
    const want = BUILD[scene] && show ? `${scene}/${version}` : '';
    if (want !== is) {
      is = want;
      root.replaceChildren(); root.dataset.scene = want ? scene : 'live';
      if (want) wear(root, show);
      // Before the names are measured: some make room for it.
      root.classList.toggle('sc-has-logo', !!(want && show.brand?.logo)); root.classList.toggle('sc-has-sponsors', !!(want && show.brand?.sponsors.length));
      built = want ? BUILD[scene](root, show) : null; turn = want ? brandOf(root, scene, show.brand) : null;
      // A name's height is what its box leaves it, known only now.
      for (const [node, max, min, tall] of built?.fits ?? []) fit(node, max, min, typeof tall === 'number' ? tall : tall.clientHeight);
    }
    built?.time?.(left); built?.tick?.(); turn?.();
  };
}
