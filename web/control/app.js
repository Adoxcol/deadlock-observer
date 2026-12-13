// The control room: the spectator's control API (src/observer/control.ts) in a browser. Plain JavaScript, no build step.
// Every name on screen comes from telemetry, so text goes in with textContent, never as HTML.

const TOKEN_KEY = 'observer-control-token';
const QUIET = /^:(status|roster|help)$/; // answered to the asker only, so their replies are shown here
const MAX_LOG = 400;
const TEAMS = [2, 3];
const TEAM_NAMES = { 2: 'Amber', 3: 'Sapphire' };
const SVG = 'http://www.w3.org/2000/svg';

/** The director's reasons (director.ts `Why`) in words. */
const WHY = {
  initial: 'first shot', 'better-shot': 'a better shot', emergency: 'a kill is coming elsewhere', 'kill-followup': 'following the killer',
  'kill-teammate': "the victim's teammate", 'kill-next': 'the next kill', 'target-dead': 'the hero died', 'target-lost': 'lost the hero',
  refocus: 'back to the fight', 'ambient-rotate': 'looking around', 'side-swap': 'the other side', 'team-balance': 'team balance',
  manual: 'your take', planned: 'planned ahead', hold: 'holding', 'min-hold': 'minimum hold', cooldown: 'cooling down after a cut',
  'pre-kill-lock': 'a kill is coming: staying', confirming: 'confirming a better shot', 'death-hold': 'holding on the death',
  locked: 'locked', paused: 'paused', reframe: 'reframing', 'telemetry-stale': 'telemetry stopped', 'no-heroes': 'no heroes to show',
};

const $ = (id) => document.getElementById(id);
let token = takeToken();
let state = null;
let streamOk = false;

// ---------- Token ----------

/** The token from the address (`#token=…`, which the browser never sends anywhere), kept for this tab only. */
function takeToken() {
  const m = /(?:^#|&)token=([\w-]+)/.exec(location.hash);
  if (m) {
    sessionStorage.setItem(TOKEN_KEY, m[1]);
    history.replaceState(null, '', location.pathname + location.search);
    return m[1];
  }
  return sessionStorage.getItem(TOKEN_KEY);
}

// A new run's address pasted into this tab changes only the part after `#`, which doesn't reload the page: take it here.
addEventListener('hashchange', () => {
  const t = takeToken();
  if (!t || t === token) return;
  token = t;
  if ($('token-dialog').open) $('token-dialog').close();
  connect();
});

function askToken() {
  const d = $('token-dialog');
  if (!d.open) d.showModal();
}
$('token-form').addEventListener('submit', async (e) => {
  e.preventDefault(); // closed by hand: the page's policy allows no form submissions
  let v = $('token-input').value.trim();
  if (!v) return;
  $('token-error').textContent = '';
  if (/^\d{8}$/.test(v)) {
    try {
      const res = await fetch('/api/pair', { method: 'POST', headers: { Authorization: `Bearer ${v}` } });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? 'Pairing failed.');
      v = body.token;
    } catch (e) { $('token-error').textContent = e.message; return; }
  }
  $('token-input').value = '';
  $('token-dialog').close();
  token = v; sessionStorage.setItem(TOKEN_KEY, v);
  connect();
});

// Phone access is explicitly enabled from the local control room; phones cannot manage pairing.
const localRoom = ['127.0.0.1', 'localhost'].includes(location.hostname);
$('phone-open').hidden = !localRoom;
async function phoneAccess(method = 'GET') {
  $('phone-enable').disabled = true; $('phone-disable').disabled = true;
  try {
    const res = await fetch('/api/remote', { method, headers: { Authorization: `Bearer ${token}` } });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? 'Could not change phone access.');
    $('phone-addresses').replaceChildren(...body.urls.map((url) => {
      const p = document.createElement('p'); p.textContent = url; return p;
    }));
    $('phone-code').textContent = body.enabled ? `Pairing code: ${body.code}` : '';
    $('phone-note').textContent = body.enabled
      ? `Pair before ${new Date(body.expiresAt).toLocaleTimeString()}. Paired phones stay connected until access is turned off or this match ends. Turn access off and on for a new code.`
      : 'Phone access is off.';
    $('phone-enable').hidden = body.enabled; $('phone-disable').hidden = !body.enabled;
  } catch (e) { $('phone-note').textContent = e.message; }
  finally { $('phone-enable').disabled = false; $('phone-disable').disabled = false; }
}
$('phone-open').addEventListener('click', () => { $('phone-dialog').showModal(); phoneAccess(); });
$('phone-enable').addEventListener('click', () => phoneAccess('POST'));
$('phone-disable').addEventListener('click', () => phoneAccess('DELETE'));
$('phone-close').addEventListener('click', () => $('phone-dialog').close());

// ---------- API ----------

async function command(line) {
  if (!token) { askToken(); return; }
  try {
    const res = await fetch('/api/command', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ line }),
    });
    if (res.status === 401) { askToken(); return; }
    const body = await res.json();
    if (!res.ok) { addLog(`not sent (${res.status}): ${body.error ?? 'error'}`, 'bad'); return; }
    // Other commands' replies come back through the log stream; questions are answered here only.
    if (QUIET.test(line) || !streamOk) for (const r of body.replies) addLog(r, 'reply');
  } catch (e) { addLog(`not sent: ${e.message}`, 'bad'); }
}

/** Reads the server-sent events with fetch, which can send the token (EventSource can't). Reconnects on its own. */
async function connect() {
  if (!token) { setStatus('No token', 'bad'); askToken(); return; }
  if (connect.running) return;
  connect.running = true;
  try {
    const res = await fetch('/api/events', { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) { setStatus('Wrong token', 'bad'); stale(); askToken(); return; }
    if (!res.ok || !res.body) throw new Error(`events: ${res.status}`);
    streamOk = true;
    $('room').classList.remove('stale');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) { onEvent(buf.slice(0, i)); buf = buf.slice(i + 2); }
    }
    throw new Error('the spectator closed the connection');
  } catch (e) {
    streamOk = false;
    setStatus('Disconnected · retrying', 'bad'); stale();
    setTimeout(connect, 2000);
  } finally { connect.running = false; }
}

function onEvent(chunk) {
  let event = 'message'; const data = [];
  for (const l of chunk.split('\n')) {
    if (l.startsWith('event: ')) event = l.slice(7);
    else if (l.startsWith('data: ')) data.push(l.slice(6));
  }
  if (!data.length) return;
  const body = JSON.parse(data.join('\n'));
  if (event === 'state') render(body);
  else if (event === 'log') addLog(body.line);
}

// ---------- Helpers ----------

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
function icon(name, cls = 'i') {
  const s = document.createElementNS(SVG, 'svg'); s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVG, 'use'); u.setAttribute('href', `#i-${name}`); s.append(u);
  return s;
}
const clock = (t) => { if (t === null || t === undefined) return '–:––'; const s = Math.max(0, Math.floor(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const secs = (s) => (s === null || s === undefined ? '–' : `${s < 10 ? s.toFixed(1) : Math.round(s)} s`);
const souls = (n) => (n === null || n === undefined ? '–' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const human = (why) => (why ? WHY[why] ?? why.replace(/[-_]/g, ' ') : '');
const initials = (name) => (name ?? '?').split(/[\s&'-]+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
/** A steady muted hue per hero, behind their portrait or their letters. */
const hueOf = (name) => [...(name ?? '')].reduce((a, c) => a + c.charCodeAt(0) * 7, 0) % 360;

// ---------- Hero portraits ----------
// The spectator serves them (`/hero/<id>/icon|card`), fetched from deadlock-api: the repository holds none. Until one
// loads, or when there is none (offline), the hero's letters show instead.

const PORTRAIT_RETRY_MS = 60_000;
const loaded = new Set(); // portraits shown once: the browser has them, so they show at once
const missing = new Map(); // portrait address → when it failed

function portrait(heroId, size, onLoad) {
  if (heroId === null || heroId === undefined) return null;
  const src = `/hero/${heroId}/${size}`;
  const failed = missing.get(src);
  if (failed !== undefined && Date.now() - failed < PORTRAIT_RETRY_MS) return null;
  const img = new Image();
  img.alt = ''; img.decoding = 'async'; img.draggable = false;
  img.addEventListener('load', () => { loaded.add(src); missing.delete(src); onLoad(); }, { once: true });
  img.addEventListener('error', () => { loaded.delete(src); missing.set(src, Date.now()); img.remove(); }, { once: true });
  img.src = src;
  if (loaded.has(src)) onLoad();
  return img;
}

/** A hero's badge: their portrait (`icon`, or the taller `card`), with their letters until it loads. */
function setMono(node, r, dead = false, size = 'icon') {
  if (!r) { node.replaceChildren(); node.classList.remove('dead', 'pic'); delete node.dataset.team; delete node.dataset.key; return; }
  node.style.setProperty('--hue', String(hueOf(r.hero)));
  node.dataset.team = String(r.team);
  node.classList.toggle('dead', dead);
  node.title = r.hero;
  const key = `${r.heroId ?? r.hero}/${size}`;
  if (node.dataset.key === key) return; // the same hero: keep the portrait already there
  node.dataset.key = key;
  node.classList.remove('pic');
  const img = portrait(r.heroId, size, () => { if (node.dataset.key === key) node.classList.add('pic'); });
  img?.addEventListener('error', () => { if (node.dataset.key === key) node.classList.remove('pic'); }, { once: true });
  node.replaceChildren(el('span', 'ini', initials(r.hero)), ...(img ? [img] : []));
}

/**
 * Keeps a list's items in place between updates (keyed), so a button under the pointer or keyboard focus survives the
 * once-a-second state. `make` builds an item: { el, update(data) }.
 */
const keyed = new WeakMap(); // a list's items, gone with the list (a fight's sides)
function sync(list, items, keyOf, make) {
  let cache = keyed.get(list);
  if (!cache) keyed.set(list, (cache = new Map()));
  const seen = new Set();
  let prev = null;
  for (const item of items) {
    const k = keyOf(item); seen.add(k);
    let node = cache.get(k);
    if (!node) { node = make(); cache.set(k, node); }
    node.update(item);
    const want = prev ? prev.nextSibling : list.firstChild;
    if (want !== node.el) list.insertBefore(node.el, want);
    prev = node.el;
  }
  for (const [k, node] of cache) if (!seen.has(k)) { node.el.remove(); cache.delete(k); }
}

function setStatus(text, kind) { $('status-text').textContent = text; $('status').dataset.kind = kind; }
/** The last state shown is no longer live (the spectator stopped, or this is another run's token): dimmed until it is. */
function stale() { $('room').classList.add('stale'); }

const rowOf = (s, c) => s.roster.find((x) => x.controller === c) ?? null;
const nameOf = (s, c) => { const r = rowOf(s, c); return r ? (r.name ?? r.hero) : `#${c}`; };
/** `:take 3` by slot when the hero has one, else `:take #12` by controller (a name could match someone else). */
const takeLine = (s, c) => { const r = rowOf(s, c); return r && r.slot !== null ? `:take ${r.slot}` : `:take #${c}`; };

// ---------- Rendering ----------

function render(s) {
  state = s;
  if (s.error) { setStatus(`Spectator error: ${s.error}`, 'bad'); return; }
  if (s.gate) {
    $('gate').hidden = false; $('gate-text').textContent = `Holding (${s.gate.reason}): ${s.gate.note}`;
    $('room').hidden = true; setStatus('Roster check', 'warn');
    return;
  }
  $('gate').hidden = true; $('room').hidden = false;
  if (s.paused) setStatus('Paused · the camera is yours', 'warn');
  else if (s.hold) setStatus(`Holding · ${s.hold.reason}`, 'warn');
  else setStatus('Driving the camera', 'ok');
  $('status').title = s.hold ? s.hold.note : '';

  renderFacts(s);
  renderProgram(s);
  renderControls(s);
  for (const team of TEAMS) renderTeam(s, team);
  renderScore(s);
  renderAhead(s);
  renderFights(s);
}

function renderFacts(s) {
  const p = s.picture;
  $('f-clock').textContent = clock(p.showing);
  $('f-picture').textContent = p.delaySec === null ? 'unknown' : secs(p.delaySec);
  $('f-picture-from').textContent = p.delaySec === null ? '' : p.delayFrom ?? '';
  $('f-ahead').textContent = p.showing === null || p.telemetry === null ? '–' : `+${secs(p.telemetry - p.showing)}`;
  $('f-console').textContent = s.console.state;
  $('f-console').title = s.console.note ?? '';
  $('f-cuts').textContent = `${s.cuts}${s.overviews ? ` · ${s.overviews} overview${s.overviews === 1 ? '' : 's'}` : ''}`;
}

/** Who is on air, who drives the camera, and who the director wants next. */
function renderProgram(s) {
  const air = s.onAir; const r = air ? rowOf(s, air.controller) : null;
  const tally = $('tally');
  const [mode, label] = s.paused ? ['paused', 'Paused'] : s.hold ? ['hold', 'Holding'] : !air ? ['idle', 'Standby'] : air.view === 'overview' ? ['overview', 'Overview'] : ['live', 'On air'];
  tally.dataset.state = mode; $('tally-text').textContent = label;
  $('tally-time').textContent = air ? clock((s.at - air.at) / 1000) : '';

  const dead = !!air && s.picture.dead.includes(air.controller);
  setMono($('air-mono'), r, dead, 'card');
  const name = $('air-name');
  if (r) {
    name.textContent = r.name ?? r.hero; name.dataset.team = String(r.team);
    const bits = [r.hero, r.slot !== null ? `slot ${r.slot}` : null, air.view === 'overview' ? 'free camera above the fight' : null];
    $('air-hero').textContent = bits.filter(Boolean).join(' · ');
  } else {
    name.textContent = 'Nothing on air'; delete name.dataset.team;
    $('air-hero').textContent = s.cuts ? '' : 'The first cut comes with the first fight or hero worth showing';
  }

  // Who drives: the operator's overrides first, then the director.
  const drive = $('drive');
  const d = s.director;
  if (s.paused) { drive.textContent = 'You have the camera'; drive.dataset.drive = 'paused'; }
  else if (s.cue) { drive.textContent = s.cue.taken === null ? `Cue #${s.cue.fight} · waiting` : `Cue #${s.cue.fight}`; drive.dataset.drive = 'cue'; }
  else if (s.manual !== null) { drive.textContent = 'Your take'; drive.dataset.drive = 'you'; }
  else { drive.textContent = d ? `Director · ${d.mode}` : 'Director'; drive.dataset.drive = 'director'; }
  if (s.locked) { drive.textContent += ' · locked'; if (drive.dataset.drive === 'director') drive.dataset.drive = 'locked'; }
  $('air-why').textContent = d && !s.paused ? human(d.why) : '';
  const note = $('hold-note');
  note.hidden = !s.hold; note.textContent = s.hold ? s.hold.note : '';

  const wants = d?.wants ?? null; const w = wants === null ? null : rowOf(s, wants);
  setMono($('next-mono'), w);
  const nn = $('next-name');
  if (w) {
    nn.textContent = wants === air?.controller ? `Stay on ${w.name ?? w.hero}` : (w.name ?? w.hero); nn.dataset.team = String(w.team);
    $('next-why').textContent = [w.hero, human(d.why)].filter(Boolean).join(' · ');
  } else {
    nn.textContent = '–'; delete nn.dataset.team;
    $('next-why').textContent = d ? human(d.why) : 'No decision yet';
  }
}

function setButton(id, label, iconName, cmd, pressed) {
  const b = $(id);
  b.querySelector('.lbl').textContent = label;
  if (iconName) b.querySelector('use').setAttribute('href', `#i-${iconName}`);
  if (cmd) b.dataset.cmd = cmd;
  if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
}
function renderControls(s) {
  setButton('b-director', 'Director', null, null, s.manual === null && !s.cue && !s.locked && !s.paused);
  setButton('b-lock', s.locked ? 'Unlock' : 'Lock', s.locked ? 'unlock' : 'lock', s.locked ? ':unlock' : ':lock', s.locked);
  setButton('b-pause', s.paused ? 'Resume' : 'Pause', s.paused ? 'play' : 'pause', s.paused ? ':resume' : ':pause', s.paused);
}

/** Two clocks: telemetry (the tile) runs ahead of the picture, so a death may still be to come on screen, or a hero
 * already back in telemetry may still be dead on screen. */
function deathOf(s, r, h) {
  const showing = s.picture.showing;
  const deadOnScreen = s.picture.dead.includes(r.controller);
  if (h && !h.alive && h.diedAt !== null && showing !== null && h.diedAt > showing && !deadOnScreen) return { kind: 'dying', text: `Dies on screen in ${secs(h.diedAt - showing)}` };
  if (deadOnScreen) return { kind: 'dead', text: h?.alive ? 'Dead on screen · back in telemetry' : 'Dead' };
  if (h && !h.alive) return { kind: 'dead', text: 'Dead' };
  return null;
}

function makeTile() {
  const li = el('li', 'tile');
  const b = el('button', 'hero'); b.type = 'button';
  const mono = el('span', 'mono');
  const who = el('span', 'who');
  const r1 = el('span', 'r1'); const pname = el('span', 'pname'); const tags = el('span', 'tags'); r1.append(pname, tags);
  const hname = el('span', 'hname');
  const r3 = el('span', 'r3'); const hp = el('span', 'hp'); const fill = el('span', 'fill'); hp.append(fill);
  const hpv = el('span', 'hpv'); const death = el('span', 'death'); death.append(icon('skull'), el('span'));
  r3.append(hp, hpv, death);
  who.append(r1, hname, r3);
  const side = el('span', 'side'); const nw = el('span', 'nw'); nw.append(icon('soul'), el('span')); const ult = el('span', 'ult', 'ULT');
  side.append(nw, ult);
  b.append(mono, who, side); li.append(b);
  return {
    el: li,
    update({ s, r, h }) {
      const name = r.name ?? r.hero;
      b.dataset.cmd = takeLine(s, r.controller);
      b.title = `Show ${name} until you press Director (${b.dataset.cmd})`;
      const dd = deathOf(s, r, h);
      setMono(mono, r, dd?.kind === 'dead');
      pname.textContent = name;
      hname.textContent = r.slot !== null ? `${r.hero} · slot ${r.slot}` : r.hero;
      const t = [];
      if (s.onAir?.controller === r.controller) t.push(el('span', `tag ${s.onAir.view === 'overview' ? 'overview' : 'on-air'}`, s.onAir.view === 'overview' ? 'Overview' : 'On air'));
      else if (s.director?.wants === r.controller) t.push(el('span', 'tag next', 'Next'));
      if (s.manual === r.controller) t.push(el('span', 'tag yours', s.cue?.taken === r.controller ? 'Cue' : 'Yours'));
      tags.replaceChildren(...t);
      li.classList.toggle('on-air', s.onAir?.controller === r.controller);
      li.classList.toggle('yours', s.manual === r.controller);
      li.classList.toggle('dead', dd?.kind === 'dead');
      li.classList.toggle('dying', dd?.kind === 'dying');

      const ratio = h && h.health !== null && h.maxHealth ? Math.max(0, Math.min(1, h.health / h.maxHealth)) : null;
      fill.style.width = `${Math.round((ratio ?? 0) * 100)}%`;
      fill.dataset.level = ratio === null ? 'none' : ratio < 0.3 ? 'low' : ratio < 0.6 ? 'mid' : 'high';
      hp.hidden = !!dd; hpv.hidden = !!dd;
      hpv.textContent = ratio === null ? (h ? '–' : 'no data') : `${Math.round(ratio * 100)}%`;
      death.hidden = !dd; death.lastChild.textContent = dd?.text ?? '';
      nw.lastChild.textContent = souls(h?.netWorth);
      nw.hidden = !h || h.netWorth === null;
      ult.hidden = !h?.ultReady;
    },
  };
}

function renderTeam(s, team) {
  const live = new Map(s.heroes.map((h) => [h.controller, h]));
  const rows = s.roster.filter((r) => r.team === team).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
  sync($(`team-${team}`), rows.map((r) => ({ s, r, h: live.get(r.controller) ?? null })), (x) => x.r.controller, makeTile);
  const hs = rows.map((r) => live.get(r.controller)).filter(Boolean);
  const stat = $(`team-${team}-stat`);
  if (!hs.length) { stat.textContent = ''; return; }
  const b = (n) => el('b', '', String(n));
  stat.replaceChildren(b(hs.filter((h) => h.alive).length), `/${rows.length} alive`, el('br'), b(hs.filter((h) => h.ultReady).length), ' ult ready');
}

/** Souls and who is alive per team, from the newest telemetry: a scorebug between the two teams. */
function renderScore(s) {
  const total = {};
  for (const team of TEAMS) {
    const rows = s.roster.filter((r) => r.team === team).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
    const hs = rows.map((r) => [r, s.heroes.find((h) => h.controller === r.controller) ?? null]);
    total[team] = hs.reduce((a, [, h]) => a + (h?.netWorth ?? 0), 0);
    $(`souls-${team}`).textContent = hs.some(([, h]) => h?.netWorth !== null && h?.netWorth !== undefined) ? souls(total[team]) : '–';
    // A portrait per hero: drained and slashed when dead, ringed red when about to die on screen.
    sync($(`pips-${team}`), hs.map(([r, h]) => ({ s, r, h })), (x) => x.r.controller, () => {
      const pip = el('span', 'mono mono-pip');
      return {
        el: pip,
        update({ s, r, h }) {
          const d = deathOf(s, r, h);
          setMono(pip, r, d?.kind === 'dead');
          pip.classList.toggle('dying', d?.kind === 'dying');
          pip.title = `${r.name ?? r.hero} · ${r.hero}${d ? `: ${d.text.toLowerCase()}` : ''}`;
        },
      };
    });
  }
  const sum = total[2] + total[3];
  $('tug-2').style.flexGrow = String(sum ? total[2] / sum : 1);
  $('tug-3').style.flexGrow = String(sum ? total[3] / sum : 1);
  const lead = $('lead'); const diff = total[2] - total[3];
  if (!sum || Math.abs(diff) < 50) { lead.textContent = sum ? 'Souls even' : 'Souls'; delete lead.dataset.team; }
  else { const t = diff > 0 ? 2 : 3; lead.textContent = `${TEAM_NAMES[t]} +${souls(Math.abs(diff))}`; lead.dataset.team = String(t); }
}

/** The stretch between the picture and the newest telemetry, with each coming fight placed in it. */
function renderAhead(s) {
  const p = s.picture;
  const span = p.showing === null || p.telemetry === null ? 0 : p.telemetry - p.showing;
  $('ahead').hidden = span < 1 || !s.upcoming.length;
  if (span < 1) return;
  const track = $('ahead-track');
  track.style.setProperty('--tick', `${(100 * 5) / span}%`);
  $('ahead-end').textContent = `+${secs(span)} · newest telemetry`;
  const lanes = [];
  track.replaceChildren(...[...s.upcoming].sort((a, b) => a.startsIn - b.startsIn).map((f) => {
    const from = Math.max(0, f.startsIn) / span; const to = Math.min(1, (f.startsIn + f.runsFor) / span);
    let lane = lanes.findIndex((end) => end <= from);
    if (lane < 0) { lane = lanes.length; lanes.push(0); }
    lanes[lane] = to + 0.02;
    const b = el('span', 'blk', `#${f.id}`);
    if (f.kills) b.classList.add('kills'); else if (f.objective) b.classList.add('obj'); else if (f.imminent) b.classList.add('imminent');
    if (s.cue?.fight === f.id) b.classList.add('cued');
    b.style.left = `${from * 100}%`; b.style.width = `${Math.max(0.5, (to - from) * 100)}%`; b.style.top = `${4 + Math.min(lane, 1) * 14}px`;
    return b;
  }));
}

function makeFight() {
  const li = el('li', 'fight');
  const head = el('div', 'f-head'); const when = el('span', 'f-when'); const tags = el('div', 'f-tags'); const id = el('span', 'f-id');
  head.append(when, tags, id);
  const sides = el('div', 'f-sides');
  const left = el('div', 'f-side'); left.dataset.team = '2'; const right = el('div', 'f-side'); right.dataset.team = '3';
  sides.append(left, el('span', 'vs', 'VS'), right);
  const actions = el('div', 'f-actions');
  const follow = el('button', 'btn btn-primary btn-sm'); follow.type = 'button'; follow.append(icon('follow'), el('span'));
  const now = el('button', 'btn btn-ghost btn-sm'); now.type = 'button'; now.append(icon('take'), el('span'));
  actions.append(follow, now);
  li.append(head, sides, actions);
  return {
    el: li,
    update({ s, f }) {
      const cued = s.cue?.fight === f.id;
      li.classList.toggle('now', f.onScreen); li.classList.toggle('cued', cued);
      li.classList.toggle('obj', !!f.objective); li.classList.toggle('imminent', !!f.imminent);
      when.textContent = f.onScreen ? 'On screen' : `In ${secs(f.startsIn)}`;
      id.textContent = `#${f.id}`;
      const sizes = TEAMS.map((t) => f.sides[t]?.length ?? 0).join('v');
      const t = [el('span', 'tag', sizes)];
      if (f.imminent) t.push(el('span', 'tag', 'closing in'));
      if (f.objective) t.push(el('span', 'tag obj', 'objective'));
      if (f.kills) t.push(el('span', 'tag kill', `${f.kills} kill${f.kills === 1 ? '' : 's'} ahead`));
      t.push(el('span', 'tag dim', f.ongoing ? `${secs(f.runsFor)}+` : secs(f.runsFor)));
      tags.replaceChildren(...t);
      for (const [node, team] of [[left, 2], [right, 3]]) {
        // Kept in place (keyed), so the portraits don't reload every second.
        sync(node, (f.sides[team] ?? []).map((c) => ({ s, f, c })), (x) => x.c, () => {
          const chip = el('span', 'who-chip'); chip.dataset.team = String(team);
          const m = el('span', 'mono mono-xs'); const label = el('span');
          chip.append(m, label);
          return {
            el: chip,
            update({ s, f, c }) {
              setMono(m, rowOf(s, c), s.picture.dead.includes(c));
              label.textContent = nameOf(s, c);
              chip.classList.toggle('focus', c === f.focus);
              chip.title = c === f.focus ? 'The hero Follow and Show now cut to' : '';
            },
          };
        });
      }
      follow.lastChild.textContent = cued ? (s.cue.taken === null ? 'Following · waiting' : 'Following') : 'Follow';
      follow.dataset.cmd = cued ? ':cue off' : `:cue ${f.id}`;
      follow.setAttribute('aria-pressed', String(cued));
      follow.title = cued ? 'Stop following (:cue off)' : `Cut to it as it reaches the picture, then back to the director (:cue ${f.id})`;
      now.hidden = f.focus === null;
      if (f.focus !== null) {
        now.lastChild.textContent = `Show ${nameOf(s, f.focus)} now`;
        now.dataset.cmd = takeLine(s, f.focus); now.title = `${now.dataset.cmd}, until you press Director`;
      }
    },
  };
}

function renderFights(s) {
  $('fights-empty').hidden = s.upcoming.length > 0;
  sync($('fights'), s.upcoming.map((f) => ({ s, f })), (x) => x.f.id, makeFight);
}

/**
 * A log line with a portrait before each hero it names the way the spectator names one, `name (Hero, Team, slot N)`
 * (replay.ts), so a bare name can't match an ordinary word. The text stays as it was.
 */
function withPortraits(text) {
  const hits = [];
  for (const r of state?.roster ?? []) {
    const needle = `${r.name ?? `controller ${r.controller}`} (${r.hero}`;
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) hits.push({ i, end: i + needle.length, r });
  }
  if (!hits.length) return [text];
  hits.sort((a, b) => a.i - b.i || b.end - a.end);
  const out = []; let at = 0; let end = 0;
  for (const h of hits) {
    if (h.i < end) continue; // inside a longer name already marked
    if (h.i > at) out.push(text.slice(at, h.i));
    const m = el('span', 'mono mono-log'); m.setAttribute('aria-hidden', 'true'); setMono(m, h.r);
    out.push(m);
    at = h.i; end = h.end;
  }
  out.push(text.slice(at));
  return out;
}

function addLog(line, kind) {
  const list = $('log');
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
  for (const part of String(line).split('\n')) {
    const li = el('li', kind ?? '');
    const m = /^(\d{1,2}:\d{2}:\d{2})\s+(.*)$/s.exec(part);
    if (m) { li.append(el('span', 't', m[1]), ...withPortraits(m[2])); if (!kind && /\bCUE\b|\bcue\b/.test(m[2])) li.classList.add('cue'); }
    else li.append(...withPortraits(part));
    list.append(li);
  }
  while (list.children.length > MAX_LOG) list.firstChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
}

// ---------- Input ----------

function press(b) {
  command(b.dataset.cmd);
  // Director: the director drives freely again, so the lock goes too (on the terminal they're separate commands).
  if (b.id === 'b-director' && state?.locked) command(':unlock');
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-cmd]');
  if (b) press(b);
});
$('cmd').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('cmd-line'); const line = input.value.trim();
  if (!line) return;
  input.value = '';
  addLog(`> ${line}`, 'mine');
  if (line.startsWith('!')) { addLog('Raw console commands (!) are taken from the terminal only.', 'bad'); return; }
  command(line);
});
// Keys for the camera controls (shown on the buttons), and / for the command line. Not while typing or in the token dialog.
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.target.closest('input, textarea, dialog') || $('room').hidden) return;
  if (e.key === '/') { e.preventDefault(); $('cmd-line').focus(); return; }
  const b = document.querySelector(`.controls button[data-key="${CSS.escape(e.key.toLowerCase())}"]`);
  if (b) { e.preventDefault(); press(b); }
});

connect();
