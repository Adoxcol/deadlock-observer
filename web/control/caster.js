// The caster page: facts to talk about, and everyone's numbers. It asks for /api/caster only, which knows nothing the picture hasn't
// shown yet (room.ts), and it can't change anything.
import { keepFresh } from './fresh.js';
import { called, dearest, el, kindBar, leadGraph, mmss, num, souls, unit, wear, whole } from './scenes.js';

const $ = (id) => document.getElementById(id);
const SIDES = [['amber', 'Amber'], ['sapphire', 'Sapphire']];
const key = new URLSearchParams(location.hash.slice(1)).get('key') ?? '';
const NEW_MS = 20_000;

const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const tag = (name, cls, ...kids) => { const e = document.createElement(name); e.className = cls; e.append(...kids); return e; };
/** Fills `node` again only when what it shows has changed, so nothing flickers. */
function fill(node, what, make) { const now = JSON.stringify(what); if (node.dataset.now !== now) { node.dataset.now = now; node.replaceChildren(...make()); } }

function picture(src, instead) {
  const img = new Image(); img.alt = ''; img.src = src;
  img.addEventListener('error', () => img.replaceWith(instead)); return img;
}
const face = (p) => { const letter = el('letter', (p.hero ?? '?').replace(/^The /, '').slice(0, 1)); return p.heroId === null ? letter : picture(`/hero/${p.heroId}/icon`, letter); };
/** Elsewhere than on the host's PC there are no item pictures: the item's own colour stays. */
const item = (i) => { const e = el(`sc-item sc-${i.kind}`, picture(`/icon/${i.id}`, el('letter', i.name.slice(0, 1)))); e.title = i.name; return e; };

/** A sign for a fact about a team, where a player's has their face. */
const SIGNS = {
  swing: 'M4 23 L12 14 L18 19 L28 8 M20 8 H28 V16', comeback: 'M28 24 V15 A9 9 0 0 0 10 15 V22 M4 16 L10 23 L16 16', changes: 'M4 11 H26 M20 5 L27 11 L20 17 M28 22 H6 M12 16 L5 22 L12 28',
  rejuv: 'M16 27 C4 18 4 7 11 7 C14 7 16 10 16 12 C16 10 18 7 21 7 C28 7 28 18 16 27Z', series: 'M10 5 H22 V13 A6 6 0 0 1 10 13Z M10 7 H5 A6 6 0 0 0 10 14 M22 7 H27 A6 6 0 0 1 22 14 M16 19 V26 M10 27 H22',
  fights: 'M6 5 L25 24 M26 5 L7 24 M4 21 L10 27 M28 21 L22 27', turn: 'M4 23 L12 14 L18 19 L28 8 M20 8 H28 V16',
};
function sign(kind) {
  const NS = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 32 32');
  const path = document.createElementNS(NS, 'path'); path.setAttribute('d', SIGNS[kind] ?? SIGNS.swing); svg.append(path); return svg;
}

// ---- facts

/** Facts the caster ticked off, for this match and this run of the observer. */
const used = { name: '', ids: new Set() };
function usedFor(match) {
  const name = `caster-used-${key.slice(0, 8)}-${match}`; if (used.name === name) return used.ids;
  used.name = name; used.ids = new Set(); seen.clear(); cards.clear(); first = true;
  try { used.ids = new Set(JSON.parse(sessionStorage.getItem(name) ?? '[]')); } catch { /* none */ }
  return used.ids;
}
const keepUsed = () => { try { sessionStorage.setItem(used.name, JSON.stringify([...used.ids])); } catch { /* this visit only */ } };
const seen = new Map(); const cards = new Map(); let first = true;

function card(f) {
  const node = tag('li', ''); const done = tag('button', 'used', '✓'); done.type = 'button'; done.title = 'Said it';
  const body = el('fact-body'); node.append(body, done);
  done.addEventListener('click', () => { used.ids.add(f.id); keepUsed(); draw(); });
  return { node, body, done };
}
function facts(list, match) {
  const gone = usedFor(match); const now = Date.now();
  for (const f of list) if (!seen.has(f.id)) seen.set(f.id, first ? 0 : now);
  first = false;
  const left = list.filter((f) => !gone.has(f.id));
  const nodes = left.map((f) => {
    let c = cards.get(f.id); if (!c) cards.set(f.id, (c = card(f)));
    const cls = `fact ${f.side ? `sc-of-${f.side}` : 'both'}${now - seen.get(f.id) < NEW_MS ? ' new' : ''}`; if (c.node.className !== cls) c.node.className = cls;
    c.done.setAttribute('aria-label', `Said it: ${f.big} ${f.text}`);
    fill(c.body, f, () => [
      el('fact-face', f.who ? face(f.who) : sign(f.kind), ...(f.item ? [item(f.item)] : [])),
      el('fact-words', ...(f.who ? [el('fact-who', tag('b', '', called(f.who)), ...(f.who.name && f.who.hero ? [f.who.hero] : []))] : []), el('fact-line', tag('strong', '', ...unit(f.big)), ` ${f.text}`)),
    ]);
    return c.node;
  });
  const host = $('facts');
  // Moved only when the order changed, so a button keeps the focus.
  if (nodes.length !== host.children.length || nodes.some((n, i) => host.children[i] !== n)) host.replaceChildren(...nodes);
  const hidden = list.length - left.length; $('back').hidden = !hidden; text($('back'), `Show ${hidden} used`); $('hint').hidden = !!hidden || !left.length;
  $('quiet').hidden = left.length > 0; text($('quiet'), hidden ? 'You have used them all. New ones come as the match goes on.' : 'Nothing stands out yet. Facts come as the match goes on.');
}
$('back').addEventListener('click', () => { used.ids.clear(); keepUsed(); draw(); });

// ---- players

const share = (cls, value, most) => { const e = el(`bar ${cls}`, el('')); e.firstChild.style.width = `${most && value !== null ? Math.max(2, (value / most) * 100) : 0}%`; return e; };
function players(m) {
  const all = SIDES.flatMap(([side]) => m[side].players); const most = (of) => Math.max(0, ...all.map((p) => p[of] ?? 0)); const top = { souls: most('souls'), heroDamage: most('heroDamage') };
  for (const [side] of SIDES) {
    const host = $(`players-${side}`); const list = m[side].players;
    while (host.children.length > list.length) host.lastChild.remove();
    list.forEach((p, i) => {
      if (!host.children[i]) { const b = tag('button', 'player'); b.type = 'button'; b.addEventListener('click', () => { open = [side, i]; one(); $('one').showModal(); }); host.append(tag('li', '', b)); }
      const b = host.children[i].firstChild; b.classList.toggle('dead', !p.alive);
      fill(b, [p, top], () => [
        el(`who-face${p.ult ? ' ult' : ''}`, face(p)),
        el('who', tag('b', '', called(p)), tag('span', '', p.alive ? (p.name ? p.hero ?? '' : '') : 'Dead')),
        el('kda', num('', [p.kills, p.deaths, p.assists].map(whole).join(' / ')), tag('span', '', 'K / D / A')),
        el('stat', num('', souls(p.heroDamage)), share('', p.heroDamage, top.heroDamage), tag('span', '', 'damage')),
        el('stat', num('sc-souls', souls(p.souls)), share('of-souls', p.souls, top.souls), tag('span', '', 'souls')),
        el('items', ...dearest(p.items).slice(0, 12).map(item)),
      ]);
    });
  }
}

/** The player whose build is open: [side, place]. */
let open = null;
function one() {
  const m = last?.match; const p = open && m?.[open[0]].players[open[1]]; if (!p) { if ($('one').open) $('one').close(); return; }
  const [side] = open; const per = (n) => (n === null || m.time < 60 ? '–' : souls(n / (m.time / 60)));
  $('one').className = `one sc-of-${side}`;
  fill($('one-body'), [p, side, Math.floor(m.time / 5)], () => {
    const name = el('one-name', called(p)); name.id = 'one-name';
    const stat = (v, what) => el('', num('', v), tag('span', '', what));
    return [
      el('one-top', el('one-art', p.heroId === null ? '' : picture(`/hero/${p.heroId}/card`, '')), el('one-words', name, el('one-hero', p.name ? p.hero ?? '' : ''),
        el('one-stats', stat([p.kills, p.deaths, p.assists].map(whole).join(' / '), 'K / D / A'), stat(p.streak === null || p.streak === undefined ? '–' : String(p.streak), 'kills this life'), stat(souls(p.heroDamage), 'damage'), stat(per(p.heroDamage), 'damage a minute'), stat(souls(p.souls), 'souls'), stat(per(p.souls), 'souls a minute')))),
      ...(p.items.length ? [kindBar(p.items)] : []),
      tag('ul', 'one-items', ...[...p.items].sort((a, b) => b.at - a.at || b.cost - a.cost).map((i) => tag('li', '', item(i), el('', tag('b', '', i.name),
        tag('span', '', [i.known ? `bought ${mmss(i.at)}` : `had it by ${mmss(i.at)}`, `${souls(i.cost)} souls`].join('  ·  ')),
        ...(i.known && i.kills ? [tag('span', 'since', `${i.kills} ${i.kills === 1 ? 'kill' : 'kills'} since`)] : []))))),
      ...(p.items.length ? [] : [tag('p', 'quiet', 'No items known yet.')]),
    ];
  });
}
$('one-close').addEventListener('click', () => $('one').close()); $('one').addEventListener('close', () => { open = null; });
$('one').addEventListener('click', (e) => { if (e.target === $('one')) $('one').close(); });

// ---- the page

let last = null; let wrong = null;
function graph(story) {
  $('graph-box').hidden = !story; if (!story) return;
  const w = Math.round($('graph').clientWidth); const h = w < 500 ? 170 : 210;
  if (w) fill($('graph'), [w, story], () => [leadGraph(story, { w, h, box: { left: 52, right: 14, top: 14, bottom: 34 }, size: 16, rows: 4, marks: story.marks.filter((m) => m.top), numbered: false, rejuv: true })]);
}
function draw() {
  document.body.classList.toggle('old', !!wrong);
  if (!last) { $('main').hidden = true; $('score').hidden = true; text($('said'), wrong ?? 'Connecting…'); return; }
  const { match: m, stage } = last; wear(document.documentElement, last); $('score').hidden = false; $('main').hidden = !m;
  for (const [side, own] of SIDES) {
    text($(`name-${side}`), last[side].name ?? own); text($(`souls-${side}`), m ? souls(m[side].souls) : '–'); text($(`kills-${side}`), m ? whole(m[side].kills) : '–');
    text($(`wins-${side}`), last.bestOf > 1 ? `${last[side].wins} won` : '');
  }
  text($('clock'), m ? mmss(m.time) : '–:––');
  const paused = !wrong && last.state === 'live' && m && m.paused !== null && m.paused !== undefined;
  $('paused').hidden = !paused; if (paused) text($('paused-for'), mmss(m.paused));
  const by = m && m.amber.souls !== null && m.sapphire.souls !== null ? m.amber.souls - m.sapphire.souls : null;
  $('lead').className = `lead ${by > 0 ? 'sc-of-amber' : by < 0 ? 'sc-of-sapphire' : ''}`; text($('lead'), by === null || m.winner ? '' : by === 0 ? 'Level' : `${by > 0 ? '◀ ' : ''}+${souls(Math.abs(by))}${by < 0 ? ' ▶' : ''}`);
  const on = stage.live ? '' : ` On stream: ${stage.scene}${stage.left ? `, ${mmss(stage.left)} left` : ''}.`;
  text($('said'), wrong ?? ({
    live: '', none: 'No match yet. Facts start with the next one.',
    waiting: m ? `The moment on screen isn't known right now. These numbers are from ${mmss(m.time)}.` : 'The match is about to start.',
    over: m?.winner ? `${last[m.winner].name ?? SIDES.find(([s]) => s === m.winner)[1]} win in ${mmss(m.time)}.` : 'The match is over.',
  }[last.state] + on).trim());
  if (m) { facts(m.facts, m.id); players(m); graph(m.story); }
  if ($('one').open) one();
}
async function ask() {
  try {
    const res = await fetch('/api/caster', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
    keepFresh(res);
    if (res.ok) { last = await res.json(); wrong = null; } else wrong = res.status === 401 ? 'This link no longer works. Ask the host for a new one.' : 'The observer has no answer right now. Trying again.';
  } catch { wrong = 'Not connected. Trying again.'; }
  draw(); setTimeout(ask, wrong ? 3000 : 1000);
}
addEventListener('resize', () => { if (last?.match) graph(last.match.story); });
addEventListener('hashchange', () => location.reload());
void ask();
