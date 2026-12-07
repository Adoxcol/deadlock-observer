// The control room: the spectator's control API (src/observer/control.ts) in a browser. Plain JavaScript, no build step.
// Every name on screen comes from telemetry, so text goes in with textContent, never as HTML.

const TOKEN_KEY = 'observer-control-token';
const QUIET = /^:(status|roster|help)$/; // answered to the asker only, so their replies are shown here
const MAX_LOG = 400;
const TEAM_NAMES = { 2: 'Amber', 3: 'Sapphire' };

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

function askToken() {
  const d = $('token-dialog');
  if (!d.open) d.showModal();
}
$('token-form').addEventListener('submit', (e) => {
  e.preventDefault(); // closed by hand: the page's policy allows no form submissions
  const v = $('token-input').value.trim();
  if (!v) return;
  $('token-dialog').close();
  token = v; sessionStorage.setItem(TOKEN_KEY, v);
  connect();
});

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
    setStatus('Disconnected: retrying', 'bad'); stale();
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

// ---------- Rendering ----------

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const clock = (t) => { if (t === null || t === undefined) return '–'; const s = Math.max(0, Math.floor(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const secs = (s) => (s === null || s === undefined ? '–' : `${s < 10 ? s.toFixed(1) : Math.round(s)} s`);
const worth = (n) => (n === null || n === undefined ? '' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function setStatus(text, kind) { const s = $('status'); s.textContent = text; s.dataset.kind = kind; }
/** The last state shown is no longer live (the spectator stopped, or this is another run's token): dimmed until it is. */
function stale() { $('room').classList.add('stale'); }

function render(s) {
  state = s;
  const gate = $('gate');
  if (s.error) { setStatus(`Spectator error: ${s.error}`, 'bad'); return; }
  if (s.gate) {
    gate.hidden = false; gate.textContent = `Holding (${s.gate.reason}): ${s.gate.note}`;
    $('room').hidden = true; setStatus('Roster check', 'warn');
    return;
  }
  gate.hidden = true; $('room').hidden = false;
  if (s.paused) setStatus('Paused: the camera is yours', 'warn');
  else if (s.hold) setStatus(`Holding (${s.hold.reason})`, 'warn');
  else setStatus('Driving the camera', 'ok');
  $('status').title = s.hold ? s.hold.note : '';

  const p = s.picture;
  $('f-picture').textContent = p.delaySec === null ? 'delay unknown' : `${secs(p.delaySec)} behind (${p.delayFrom})${p.showing === null ? '' : ` · ${clock(p.showing)}`}`;
  $('f-ahead').textContent = p.showing === null || p.telemetry === null ? '–' : secs(p.telemetry - p.showing);
  $('f-console').textContent = s.console.state;
  $('f-console').title = s.console.note ?? '';
  $('f-cuts').textContent = `${s.cuts}${s.overviews ? ` · ${s.overviews} overviews` : ''}`;

  $('b-pause').textContent = s.paused ? 'Resume' : 'Pause';
  $('b-pause').dataset.cmd = s.paused ? ':resume' : ':pause';
  $('b-lock').textContent = s.locked ? 'Unlock' : 'Lock';
  $('b-lock').dataset.cmd = s.locked ? ':unlock' : ':lock';
  $('b-lock').setAttribute('aria-pressed', String(s.locked));
  $('b-director').setAttribute('aria-pressed', String(s.manual === null && !s.cue && !s.locked));

  renderHeroes(s);
  renderFights(s);
}

const nameOf = (s, c) => { const r = s.roster.find((x) => x.controller === c); return r ? (r.name ?? r.hero) : `#${c}`; };
/** `:take 3` by slot when the hero has one, else `:take #12` by controller (a name could match someone else). */
const takeLine = (s, c) => { const r = s.roster.find((x) => x.controller === c); return r && r.slot !== null ? `:take ${r.slot}` : `:take #${c}`; };

function renderHeroes(s) {
  const live = new Map(s.heroes.map((h) => [h.controller, h]));
  const showing = s.picture.showing;
  for (const team of [2, 3]) {
    const list = $(`team-${team}`);
    list.replaceChildren(...s.roster.filter((r) => r.team === team).map((r) => {
      const h = live.get(r.controller);
      const li = el('li', 'tile');
      const b = el('button', 'hero'); b.type = 'button';
      b.dataset.cmd = takeLine(s, r.controller);
      b.title = `Show ${r.name ?? r.hero} until you press Director (${b.dataset.cmd})`;
      const top = el('div', 'top');
      top.append(el('span', 'name', r.name ?? `#${r.controller}`), el('span', 'hero-name', r.hero));
      const tags = el('div', 'tags');
      if (s.onAir?.controller === r.controller) tags.append(el('span', 'tag on-air', s.onAir.view === 'overview' ? 'OVERVIEW' : 'ON AIR'));
      else if (s.director?.wants === r.controller) tags.append(el('span', 'tag next', 'NEXT'));
      if (s.manual === r.controller) tags.append(el('span', 'tag manual', 'YOURS'));
      const hp = el('div', 'hp'); const fill = el('div', 'fill'); hp.append(fill);
      const stats = el('div', 'stats');
      if (h) {
        const ratio = h.health !== null && h.maxHealth ? Math.max(0, Math.min(1, h.health / h.maxHealth)) : null;
        fill.style.width = `${Math.round((ratio ?? 0) * 100)}%`;
        fill.dataset.level = ratio === null ? 'none' : ratio < 0.3 ? 'low' : ratio < 0.6 ? 'mid' : 'high';
        stats.append(el('span', 'worth', worth(h.netWorth)));
        if (h.ultReady) stats.append(el('span', 'ult', 'ULT'));
      }
      // Two clocks: telemetry (the tile) runs ahead of the picture, so a death can still be to come there, or a hero
      // already back in telemetry can still be dead on screen.
      const deadOnScreen = s.picture.dead.includes(r.controller);
      if (h && !h.alive && h.diedAt !== null && showing !== null && h.diedAt > showing && !deadOnScreen) {
        li.classList.add('dying');
        stats.append(el('span', 'death', `dies on screen in ${secs(h.diedAt - showing)}`));
      } else if (deadOnScreen || (h && !h.alive)) {
        li.classList.add('dead');
        stats.append(el('span', 'death', h?.alive ? 'dead on screen · back in telemetry' : 'dead'));
      }
      b.append(top, tags, hp, stats);
      li.append(b);
      return li;
    }));
  }
}

function renderFights(s) {
  const list = $('fights');
  $('fights-empty').hidden = s.upcoming.length > 0;
  list.replaceChildren(...s.upcoming.map((f) => {
    const li = el('li', 'fight');
    if (f.onScreen) li.classList.add('now');
    const cued = s.cue?.fight === f.id;
    if (cued) li.classList.add('cued');
    const head = el('div', 'head');
    head.append(el('span', 'when', f.onScreen ? 'ON SCREEN' : `in ${secs(f.startsIn)}`), el('span', 'id', `#${f.id}`));
    const sizes = Object.entries(f.sides).map(([, m]) => m.length).join('v');
    const tags = el('div', 'tags');
    tags.append(el('span', 'tag', sizes || `${f.peak}`));
    if (f.imminent) tags.append(el('span', 'tag', 'closing in'));
    if (f.objective) tags.append(el('span', 'tag', 'objective'));
    if (f.kills) tags.append(el('span', 'tag kill', `${f.kills} kill${f.kills === 1 ? '' : 's'} ahead`));
    tags.append(el('span', 'tag dim', f.ongoing ? `${secs(f.runsFor)}+` : `${secs(f.runsFor)}`));
    const sides = el('div', 'sides');
    for (const [team, members] of Object.entries(f.sides)) {
      const side = el('div', 'side'); side.dataset.team = team;
      side.append(el('span', 'side-name', TEAM_NAMES[team] ?? `Team ${team}`), ...members.map((c) => el('span', 'who', nameOf(s, c))));
      sides.append(side);
    }
    const actions = el('div', 'actions');
    const follow = el('button', cued ? 'on' : '', cued ? (s.cue.taken === null ? 'Following: waiting' : 'Following') : 'Follow');
    follow.type = 'button'; follow.dataset.cmd = cued ? ':cue off' : `:cue ${f.id}`;
    follow.title = cued ? 'Stop following (:cue off)' : `Cut to it as it reaches the picture, then back to the director (:cue ${f.id})`;
    actions.append(follow);
    if (f.focus !== null) {
      const now = el('button', '', `Show ${nameOf(s, f.focus)} now`); now.type = 'button';
      now.dataset.cmd = takeLine(s, f.focus); now.title = `${now.dataset.cmd}, until you press Director`;
      actions.append(now);
    }
    li.append(head, tags, sides, actions);
    return li;
  }));
}

function addLog(line, kind) {
  const list = $('log');
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
  for (const part of String(line).split('\n')) list.append(el('li', kind ?? '', part));
  while (list.children.length > MAX_LOG) list.firstChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
}

// ---------- Input ----------

document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-cmd]');
  if (!b) return;
  command(b.dataset.cmd);
  // Director: the director drives freely again, so the lock goes too (on the terminal they're separate commands).
  if (b.id === 'b-director' && state?.locked) command(':unlock');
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

connect();
