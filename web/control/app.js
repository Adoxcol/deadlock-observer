// The control room: the spectator's control API (src/observer/control.ts) in a browser. Plain JavaScript, no build step.
// Every name on screen comes from telemetry, so text goes in with textContent, never as HTML.

import { qrMatrix } from './qr.js';
import { bestPlayer, camSpaces, countdown, gameNumber, mmss, overStage, sceneStage, seriesWinner } from './scenes.js';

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

/** Where the picture delay comes from (sync.ts `SyncSource`). */
const DELAY_FROM = { console: 'measured', playback: 'measured', marks: 'your mark', fixed: 'set by you', assumed: 'assumed', estimated: 'estimated' };

const $ = (id) => document.getElementById(id);
let token = takeToken();
let state = null;
let streamOk = false;
let remoteSession = null;
let remoteConnected = false;
let remotePollRunning = false;
let remotePollTimer;
let remoteCursor = 0;
const localRoom = ['127.0.0.1', 'localhost'].includes(location.hostname);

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

/** An invite (`#join=12345678`) fills in the join code, so a guest only types a name. The browser never sends this part. */
function takeInvite() {
  const code = /(?:^#|&)join=(\d{8})(?:&|$)/.exec(location.hash)?.[1];
  if (!code || localRoom) return false;
  history.replaceState(null, '', location.pathname + location.search);
  $('token-input').value = code;
  showJoinCode(false);
  return true;
}
/** The code stays out of the way while an invite's code works; a refused one brings the field back. */
function showJoinCode(shown) {
  $('token-label').hidden = !shown; $('token-input').hidden = !shown;
  $('token-help').textContent = localRoom ? "Paste the spectator's token."
    : shown ? "Enter your name and the host's join code, then wait for approval."
    : 'Type your name. The host then lets you in.';
}
showJoinCode(true);
takeInvite();

// A new run's address pasted into this tab changes only the part after `#`, which doesn't reload the page: take it here.
addEventListener('hashchange', () => {
  if (takeInvite()) { $('token-error').textContent = ''; if (!token) askToken(); return; }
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
    const submit = $('token-form').querySelector('button[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const res = await fetch('/api/pair', { method: 'POST', headers: { Authorization: `Bearer ${v}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: $('guest-name').value.trim() }), signal: AbortSignal.timeout(8000) });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? 'Pairing failed.');
      v = body.token;
    } catch (e) { $('token-error').textContent = e.message; showJoinCode(true); return; }
    finally { submit.disabled = false; }
  }
  $('token-input').value = ''; showJoinCode(true);
  $('token-dialog').close();
  token = v; sessionStorage.setItem(TOKEN_KEY, v);
  connect();
});

// Phone access is explicitly enabled from the local control room; phones cannot manage pairing.
$('phone-open').hidden = !localRoom;
$('guest-name-label').hidden = localRoom; $('guest-name').hidden = localRoom;
$('remote-banner').hidden = localRoom;
if (!localRoom) {
  $('token-title').textContent = 'Join the control room'; $('token-submit').textContent = 'Ask to join';
  $('room').hidden = true; $('token-input').inputMode = 'numeric'; }
let hostBusy = false;
let hostPolling = false;
let hostError = ''; // a failed action's reason, kept through the refreshes until the next action
async function phoneAccess(method = 'GET', path = '/api/remote', data) {
  if (hostBusy || (method === 'GET' && hostPolling)) return;
  if (method === 'GET') hostPolling = true;
  else {
    hostBusy = true; hostError = '';
    if (method === 'POST' && path === '/api/internet') showNote('Creating the link. This takes a few seconds…');
    for (const b of $('phone-dialog').querySelectorAll('button')) b.disabled = true;
  }
  try {
    const res = await fetch(path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(55_000) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? 'Could not change remote access.');
    if (method !== 'GET' || !hostBusy) renderHostRoom(body);
  } catch (e) {
    if (method !== 'GET') hostError = e.message;
    if (method !== 'GET' || !hostBusy) showNote(hostError || e.message, 'bad');
  } finally {
    if (method === 'GET') hostPolling = false; else hostBusy = false;
    if (!hostBusy) for (const b of $('phone-dialog').querySelectorAll('button')) b.disabled = false;
  }
}
function showNote(text, kind = '') {
  const note = $('phone-note');
  note.hidden = !text; note.dataset.kind = kind;
  if (note.textContent !== text) note.textContent = text;
}
/** Off: one button. On: who's here (requests first), the invite, then everything rarely needed. */
function renderHostRoom(body) {
  const on = body.enabled || body.internetEnabled;
  showNote(hostError || body.internetError, 'bad');
  $('rr-start').hidden = on;
  for (const id of ['rr-people', 'rr-invite', 'rr-more', 'rr-foot']) $(id).hidden = !on;
  $('phone-add').hidden = body.enabled; $('internet-add').hidden = body.internetEnabled;
  $('internet-disable').hidden = !(body.internetEnabled && body.enabled);
  renderInvite(body);
  renderPeople($('phone-people'), body, true);
  $('phone-replays').setAttribute('aria-pressed', String(body.replays)); $('phone-replays').textContent = `Phone replays: ${body.replays ? 'on' : 'off'}`;
  const waiting = body.participants.filter((p) => p.connected && (!p.approved || p.wantsControl)).length;
  const open = $('phone-open');
  open.textContent = waiting ? `Remote room · ${waiting} waiting` : 'Remote room';
  open.classList.toggle('btn-alert', waiting > 0); open.classList.toggle('btn-ghost', waiting === 0);
}
$('phone-open').addEventListener('click', () => { $('phone-dialog').showModal(); phoneAccess(); });
for (const id of ['phone-enable', 'phone-add']) $(id).addEventListener('click', () => phoneAccess('POST'));
for (const id of ['internet-enable', 'internet-add']) $(id).addEventListener('click', () => phoneAccess('POST', '/api/internet'));
for (const id of ['phone-renew', 'rr-renew-big']) $(id).addEventListener('click', () => phoneAccess('POST', '/api/remote/renew'));
$('phone-replays').addEventListener('click', (e) => phoneAccess('POST', '/api/remote/replays', { on: e.currentTarget.getAttribute('aria-pressed') !== 'true' }));
$('phone-disable').addEventListener('click', () => phoneAccess('DELETE'));
$('internet-disable').addEventListener('click', () => phoneAccess('DELETE', '/api/internet'));
$('phone-close').addEventListener('click', () => $('phone-dialog').close());
if (localRoom) setInterval(() => { if (token) phoneAccess(); }, 2000);

let inviteUrl = null; // the address being shared, when there is more than one
let inviteText = '';
function renderInvite(body) {
  const addresses = [...(body.internetUrl ? [['Anywhere', body.internetUrl]] : []),
    ...body.urls.map((url, i) => [i ? `My network (${new URL(url).hostname})` : 'My Wi-Fi', url])];
  if (!addresses.length) { inviteUrl = null; inviteText = ''; return; }
  if (!addresses.some(([, url]) => url === inviteUrl)) inviteUrl = addresses[0][1];
  const expired = Date.now() > body.expiresAt;
  $('rr-share').hidden = expired; $('rr-expired').hidden = !expired;
  $('rr-until').textContent = new Date(body.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  $('phone-addresses').textContent = inviteUrl; $('phone-code').textContent = expired ? '(expired)' : body.code;

  // Rebuilt only when the addresses change, so a refresh can't replace a button under the pointer.
  const kinds = $('rr-kinds'); const key = JSON.stringify(addresses);
  if (kinds.dataset.key !== key) {
    kinds.dataset.key = key;
    kinds.replaceChildren(...addresses.map(([name, url]) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = name; b.dataset.url = url;
      b.addEventListener('click', () => { inviteUrl = url; phoneAccess(); });
      return b;
    }));
  }
  kinds.hidden = expired || addresses.length < 2;
  for (const b of kinds.children) b.setAttribute('aria-pressed', String(b.dataset.url === inviteUrl));

  const text = `${inviteUrl}/#join=${body.code}`;
  if (text !== inviteText) { inviteText = text; drawQr(text); }
}
$('rr-copy').addEventListener('click', async () => {
  const done = await copyText(inviteText);
  $('rr-copy').textContent = done ? 'Copied. Now paste it' : "Couldn't copy: see More options";
  setTimeout(() => { $('rr-copy').textContent = 'Copy invite link'; }, 2500);
});
function drawQr(text) {
  const canvas = $('phone-qr');
  const grid = qrMatrix(text);
  canvas.hidden = !grid; // too long to fit: the link still works
  if (!grid) return;
  const scale = 6; const quiet = 4; // the standard's empty border, in modules
  canvas.width = canvas.height = (grid.length + 2 * quiet) * scale;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = '#000';
  grid.forEach((row, y) => row.forEach((dark, x) => { if (dark) g.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale); }));
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* refused or missing: the older way below */ }
  // Inside an open dialog: the rest of the page can't take focus while it's open.
  const area = document.createElement('textarea'); area.value = text; area.className = 'sr';
  (document.querySelector('dialog[open]') ?? document.body).append(area); area.select();
  const done = document.execCommand('copy'); area.remove();
  return done;
}

/** What a host can do with someone: [action, label, look]. At most one green button per person: the likely next step. */
function personActions(person, session) {
  if (person.host) return session.controller ? [['takeback', 'Take back control', 'btn-primary']] : [];
  if (!person.approved) return [...(person.connected ? [['approve-control', 'Let them control', 'btn-go']] : []), ['approve', 'Watch only', 'btn-ghost'], ['remove', 'Decline', 'btn-danger']];
  const give = person.id !== session.controller && person.connected;
  return [...(give ? [['control', 'Give control', person.wantsControl ? 'btn-go' : 'btn-ghost']] : []), ['remove', 'Remove', 'btn-danger']];
}
function personStatus(person, session) {
  if (!person.host && !person.connected) return ['off', 'Lost connection'];
  if (!person.approved) return ['ask', 'Wants to join. Only let in people you know'];
  if (person.host ? !session.controller : person.id === session.controller) return ['control', 'Controls the camera'];
  return person.wantsControl ? ['ask', 'Asks for camera control'] : ['watch', 'Watching'];
}
function renderPeople(container, session, host) {
  // Rows and buttons are kept while they mean the same, so a refresh can't replace one under a finger.
  const existing = new Map([...container.children].map((row) => [row.dataset.id, row]));
  const people = [{ id: 'host', host: true, approved: true, connected: true, name: host ? 'You (this PC)' : 'Host' }, ...session.participants];
  for (const person of people) {
    let row = existing.get(person.id);
    if (!row) {
      row = document.createElement('div'); row.className = 'person'; row.dataset.id = person.id;
      const text = document.createElement('div'); text.className = 'person-text';
      text.append(document.createElement('b'), document.createElement('span'));
      row.append(text); container.append(row);
    }
    const [kind, status] = personStatus(person, session);
    row.dataset.kind = kind;
    row.querySelector('b').textContent = `${person.name}${person.id === session.self ? ' (you)' : ''}`;
    row.querySelector('span').textContent = status;
    const actions = host ? personActions(person, session) : []; const key = JSON.stringify(actions);
    if (row.dataset.actions !== key) {
      row.dataset.actions = key;
      for (const b of row.querySelectorAll('button')) b.remove();
      row.append(...actions.map(([action, label, look]) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = `btn btn-sm ${look}`; b.dataset.action = action; b.textContent = label;
        b.addEventListener('click', () => phoneAccess('POST', '/api/participants', { id: person.id, action }));
        return b;
      }));
    }
    existing.delete(person.id);
  }
  for (const row of existing.values()) row.remove();
}

function remoteBanner(text, kind) { $('remote-state').textContent = text; $('remote-banner').dataset.kind = kind; $('remote-leave').hidden = !token; }
function renderRemoteSession(session) {
  remoteSession = session;
  const self = session.participants.find((p) => p.id === session.self);
  const mine = session.approved && session.controller === session.self;
  if (!session.approved) remoteBanner('Waiting for the host to let you in…', 'wait');
  else if (mine) remoteBanner('You control the camera. Tap a player to show them.', 'control');
  else remoteBanner(`You're watching. ${session.participants.find((p) => p.id === session.controller)?.name ?? 'The host'} controls the camera.`, 'watch');
  $('remote-request').hidden = !session.approved || mine;
  $('remote-request').disabled = !!self?.wantsControl;
  $('remote-request').textContent = self?.wantsControl ? 'Asked. Waiting for the host' : 'Ask for control';
  renderPeople($('remote-people'), session, false);
  syncRemoteControls();
}
function syncRemoteControls() {
  if (localRoom) return;
  const enabled = remoteConnected && remoteSession?.approved && remoteSession.controller === remoteSession.self;
  for (const b of document.querySelectorAll('button[data-cmd], #cmd button, #cmd-line')) b.disabled = !enabled;
  if (state?.obs?.replay?.playing) $('b-replay-last').disabled = true;
}
async function remoteAction(path) {
  const response = await fetch(path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Remote access changed. Reconnect or ask the host.');
  return response.json();
}
$('remote-request').addEventListener('click', () => remoteAction('/api/control/request').then(renderRemoteSession).catch((e) => { $('remote-state').textContent = e.message; }));
$('remote-leave').addEventListener('click', async () => {
  try { await remoteAction('/api/leave'); } catch { /* forgetting the token still disconnects this browser */ }
  token = null; sessionStorage.removeItem(TOKEN_KEY); remoteSession = null; remoteConnected = false;
  $('room').hidden = true; $('remote-people').replaceChildren(); remoteBanner('You left the room.', 'watch'); syncRemoteControls(); askToken();
});
async function pollRemote() {
  if (remotePollRunning || !token) return;
  remotePollRunning = true;
  const auth = token;
  try {
    const path = remoteSession?.approved ? `/api/poll?after=${remoteCursor}` : '/api/session';
    const response = await fetch(path, { headers: { Authorization: `Bearer ${auth}` }, signal: AbortSignal.timeout(8000) });
    if (token !== auth) return;
    if (response.status === 401 || response.status === 403) {
      token = null; sessionStorage.removeItem(TOKEN_KEY); remoteSession = null;
      $('room').hidden = true; $('remote-people').replaceChildren(); remoteBanner('You were disconnected. Ask the host for a new invite.', 'bad');
      askToken(); return;
    }
    if (!response.ok) throw new Error('Connection interrupted');
    const body = await response.json();
    remoteConnected = true;
    renderRemoteSession(body.session ?? body);
    if (body.state) {
      $('room').classList.remove('stale'); render(body.state); syncRemoteControls();
      for (const item of body.logs) addLog(item.line);
      remoteCursor = body.cursor;
    } else if (!body.approved) { $('room').hidden = true; setStatus('Waiting for approval', 'warn'); }
  } catch {
    remoteConnected = false; remoteBanner('Connection lost. Trying again… If the host stopped sharing, ask for a new invite.', 'bad'); $('remote-request').hidden = true; stale();
  } finally {
    remotePollRunning = false; syncRemoteControls();
    if (token) remotePollTimer = setTimeout(pollRemote, 1000);
  }
}

// ---------- API ----------

async function command(line) {
  if (!token) { askToken(); return; }
  if (!localRoom && (!remoteConnected || remoteSession?.controller !== remoteSession?.self)) { addLog('Ask the host for camera control first.', 'bad'); return; }
  try {
    const res = await fetch('/api/command', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ line, epoch: remoteSession?.epoch }), signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401) { askToken(); return; }
    const body = await res.json();
    if (!res.ok) { addLog(`not sent (${res.status}): ${body.error ?? 'error'}`, 'bad'); return; }
    // Other commands' replies come back through the log stream; questions are answered here only.
    if (QUIET.test(line) || (localRoom && !streamOk)) for (const r of body.replies) addLog(r, 'reply');
  } catch (e) { addLog(`not sent: ${e.message}`, 'bad'); }
}

/** Reads the server-sent events with fetch, which can send the token (EventSource can't). Reconnects on its own. */
async function connect() {
  if (!token) { setStatus(localRoom ? 'No token' : 'Not joined', 'bad'); askToken(); return; }
  if (!localRoom) { clearTimeout(remotePollTimer); remoteSession = null; remoteCursor = 0; return pollRemote(); }
  if (connect.running) return;
  connect.running = true;
  const open = new AbortController();
  try {
    const res = await fetch('/api/events', { headers: { Authorization: `Bearer ${token}` }, signal: open.signal });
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
    // An update that can't be drawn ends up here too, with the stream still open. The browser allows six, and then no button works.
  } finally { open.abort(); connect.running = false; }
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
  if (s.stage) renderStream(s.stage);
  document.body.classList.toggle('idle', !!s.idle);
  if (s.error) { setStatus(`Spectator error: ${s.error}`, 'bad'); return; }
  if (s.idle) {
    $('gate').hidden = false; $('gate-h').textContent = 'No match right now';
    $('gate-text').textContent = 'The camera controls come up when a match is being observed.';
    $('gate-more').textContent = localRoom ? 'Scenes and match setup work already.' : '';
    $('room').hidden = !s.obs; setStatus('Waiting for a match', 'wait');
    // The last match's clips, for a reel until the next one.
    if (s.obs) renderClips(s);
    return;
  }
  if (s.gate) {
    $('gate').hidden = false; $('gate-h').textContent = 'Roster check'; $('gate-text').textContent = `Holding (${s.gate.reason}): ${s.gate.note}`;
    $('gate-more').textContent = "The room opens once the check that this PC doesn't play in the match passes.";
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
  renderClips(s);
}

function renderFacts(s) {
  const p = s.picture;
  $('f-clock').textContent = clock(p.showing);
  $('f-picture').textContent = p.delaySec === null ? 'unknown' : secs(p.delaySec);
  const from = $('f-picture-from');
  from.textContent = p.delaySec === null ? '' : DELAY_FROM[p.delayFrom] ?? '';
  from.dataset.from = p.delayFrom ?? '';
  from.title = p.delayFrom === 'estimated' ? 'A guess: cuts can land a few seconds off. Press Kill on screen when a kill appears to measure it.' : '';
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
  else if (s.pin?.away) { drive.textContent = `${nameOf(s, s.pin.target)} dead · director`; drive.dataset.drive = 'director'; }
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
  const trim = s.picture.delayTrim; const t = $('b-trim');
  t.hidden = !trim; if (trim) t.textContent = `${Math.abs(trim)} s ${trim < 0 ? 'earlier' : 'later'} · reset`;
  const stay = $('b-stay');
  stay.hidden = !s.pin; stay.setAttribute('aria-pressed', String(!!s.pin?.stay)); stay.dataset.cmd = s.pin?.stay ? ':stay off' : ':stay on';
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

// ---------- OBS and clips ----------

/** One line on whether clips can be saved now, the most pressing thing first: [text, look]. */
function clipsNote(o) {
  if (o.state === 'off') return [localRoom ? 'Connect OBS to save clips of the fights on camera.' : 'The host has not connected OBS.', ''];
  if (o.state === 'connecting') return ['Connecting to OBS…', ''];
  if (o.state !== 'connected') return [`${o.note}.`, 'bad'];
  if (o.buffer === 'unavailable') return ['The replay buffer is turned off. Turn it on in OBS: Settings > Output > Replay Buffer.', 'bad'];
  if (o.buffer === 'stopped') return ["OBS's replay buffer is stopped. Start it in OBS to save clips.", 'bad'];
  if (o.buffer !== 'active') return ['Asking OBS for its replay buffer…', ''];
  const holds = o.bufferSec === null ? '' : ` Each clip holds up to the last ${o.bufferSec} s.`;
  const short = o.bufferSec !== null && o.bufferSec < 30 ? ' Longer fights won\'t fit: 45 s or more is better.' : '';
  if (o.bufferNextSec) return [`OBS still keeps only the last ${o.bufferSec} s. To use the new length, ${o.bufferNextSec} s, stop and start the replay buffer in OBS.`, 'warn'];
  if (o.autoClips && o.waiting) return [`Not clipping fights by itself: ${o.waiting}.${holds}`, 'warn'];
  return [`${o.autoClips ? 'Fights on camera are saved once they end on screen.' : 'Only the clips you ask for are saved.'}${holds}${short}`, short ? 'warn' : ''];
}

/** Before a replay: whether a fight comes meanwhile, and how long the newest one takes: [text, look]. Null when unknown. */
function quietNote(r) {
  const q = r?.ready ? r.quiet : null;
  if (!q || (q.takes === null && !r.playing)) return null;
  const about = q.estimated ? 'about ' : '';
  const first = !q.fight ? `No fight for at least ${about}${q.sec} s.` : q.sec > 0 ? `Fight in ${about}${q.sec} s.` : 'A fight is on screen now.';
  if (r.playing) return [first, q.fight && q.sec < (r.playing.left ?? 0) ? 'warn' : ''];
  return [`${first} The newest replay takes up to ${q.takes} s, or ${2 * q.takes} s slow.`, q.fight && q.sec < q.takes ? 'warn' : ''];
}

function makeClip() {
  const li = el('li', 'clip');
  const when = el('span', 'clip-when'); const main = el('div', 'clip-main'); const title = el('span', 'clip-title');
  const who = el('span', 'clip-who'); const file = el('span', 'clip-file'); const tags = el('div', 'clip-tags');
  const play = el('button', 'chip-btn clip-play', 'Play replay'); play.type = 'button';
  const slow = el('button', 'chip-btn', 'Slow'); slow.type = 'button'; const pick = el('button', 'chip-btn'); pick.type = 'button'; const plays = el('div', 'clip-plays'); plays.append(play, slow, pick);
  main.append(title, who, file); li.append(when, main, tags, plays);
  return {
    el: li,
    update({ s, c }) {
      li.dataset.state = c.state;
      const r = s.obs.replay;
      plays.hidden = !localRoom || !r?.ready || c.state !== 'saved' || !c.file; play.disabled = slow.disabled = !!r?.playing;
      slow.dataset.cmd = `:replay ${c.id} slow`; slow.title = `The same at half speed, which takes twice as long (:replay ${c.id} slow)`; slow.setAttribute('aria-label', `Play slow replay: ${c.title}`);
      play.dataset.cmd = `:replay ${c.id}`; play.title = `Play this clip on stream, without sound, then go back to the scene before it (:replay ${c.id})`; play.setAttribute('aria-label', `Play replay: ${c.title}`);
      const picked = !!s.obs.reel?.clips.some((x) => x.id === c.id);
      pick.textContent = picked ? 'In reel' : 'Add to reel'; pick.setAttribute('aria-pressed', String(picked)); pick.dataset.cmd = `:reel ${picked ? 'remove' : 'add'} ${c.id}`;
      pick.title = picked ? `Take it out of the reel (:reel remove ${c.id})` : `Play it with other clips in a row (:reel add ${c.id})`;
      when.textContent = clock(c.time); title.textContent = c.title;
      sync(who, TEAMS.flatMap((t) => (c.sides[t] ?? []).map((id) => ({ s, id, t }))), (x) => x.id, () => {
        const m = el('span', 'mono mono-xs');
        return { el: m, update({ s, id }) { setMono(m, rowOf(s, id)); m.title = nameOf(s, id); m.setAttribute('role', 'img'); m.setAttribute('aria-label', nameOf(s, id)); } };
      });
      file.textContent = c.state === 'failed' ? c.note ?? '' : c.file ?? '';
      const t = [];
      if (c.kills) t.push(el('span', 'tag kill', `${c.kills} kill${c.kills === 1 ? '' : 's'}`));
      if (c.more) t.push(el('span', 'tag dim', 'fight goes on'));
      if (c.estimated && c.kind === 'auto') { const x = el('span', 'tag dim', 'estimated timing'); x.title = 'The picture delay was a guess, so this may start or end a few seconds off.'; t.push(x); }
      t.push(el('span', `tag clip-${c.state}`, { saving: 'Saving…', saved: 'Saved', failed: 'Not saved' }[c.state]));
      tags.replaceChildren(...t);
    },
  };
}

function renderClips(s) {
  const o = s.obs;
  $('clips-card').hidden = !o || (!localRoom && o.state === 'off');
  $('b-clip').hidden = !o || o.state === 'off';
  if (!o) return;
  const [note, kind] = s.idle && o.state === 'connected' ? ['The clips of the last match. They leave this list when the next one starts; the files stay.', ''] : clipsNote(o);
  const n = $('clips-note'); if (n.textContent !== note) n.textContent = note;
  n.dataset.kind = kind;
  n.hidden = !kind && !s.idle && o.clips.length > 0; // all is well: the room goes to the clips
  $('obs-open').hidden = !localRoom || !!s.idle; $('obs-open').textContent = o.state === 'off' ? 'Connect OBS' : 'OBS settings';
  const auto = $('b-autoclips');
  auto.hidden = !localRoom || o.state === 'off' || !!s.idle; auto.setAttribute('aria-pressed', String(o.autoClips)); auto.dataset.cmd = `:clips auto ${o.autoClips ? 'off' : 'on'}`;
  const r = o.replay; const on = localRoom && o.state === 'connected';
  $('b-replay-setup').hidden = !on || !r || r.ready;
  // A guest: only while they have the camera and the host allows it.
  const guest = !localRoom && o.state === 'connected' && !!remoteSession?.replays && remoteSession.controller === remoteSession.self;
  $('b-replay-last').hidden = !(on || guest) || !r?.ready || !o.clips.some((c) => c.state === 'saved' && c.file); $('b-replay-last').disabled = !!r?.playing;
  renderReel(o, on);
  $('replay-row').hidden = !r?.playing; $('b-replay-back').hidden = !localRoom && !guest;
  const quiet = localRoom ? quietNote(r) : null; $('replay-quiet').hidden = !quiet;
  if (quiet) { if ($('replay-quiet').textContent !== quiet[0]) $('replay-quiet').textContent = quiet[0]; $('replay-quiet').dataset.kind = quiet[1]; }
  if (r?.playing) $('replay-what').textContent = `${r.playing.reel ? `Reel ${r.playing.reel.at} of ${r.playing.reel.of} · ` : ''}${r.playing.opening ? 'opening' : r.playing.left === null ? 'starting' : r.playing.left > 0 ? `${r.playing.left} s left` : r.playing.reel && r.playing.reel.at < r.playing.reel.of ? 'next clip' : 'going back'}${r.playing.slow ? ' · half speed' : ''} · ${r.playing.title}`;
  // The replay scene has its own buttons: picked by hand it would only show the last clip's end.
  const scenes = o.scenes.filter((name) => name !== r?.scene);
  $('scenes-row').hidden = !localRoom || scenes.length < 2;
  sync($('scenes'), scenes.map((name) => ({ name, on: name === o.scene })), (x) => x.name, () => {
    const b = el('button', 'chip-btn'); b.type = 'button';
    return { el: b, update({ name, on }) { b.textContent = name; b.dataset.cmd = `:scene ${name}`; b.setAttribute('aria-pressed', String(on)); b.title = `Switch OBS to ${name}`; } };
  });
  sync($('clips'), o.clips.map((c) => ({ s, c })), (x) => x.c.id, makeClip);
  renderOverlay(s.overlay, s.gameDisplay);
}

/** The clips to play in a row, in their order. */
function renderReel(o, on) {
  const r = o.replay; const reel = o.reel; const saved = o.clips.filter((c) => c.state === 'saved' && c.file).length;
  $('reel-row').hidden = !on || !r?.ready || !reel || (saved < 2 && !reel.clips.length);
  if ($('reel-row').hidden) return;
  const n = reel.clips.length;
  $('reel-sum').textContent = n ? `${n} clip${n === 1 ? '' : 's'}, up to ${reel.takes} s` : 'Add clips to play them in a row.';
  $('b-reel-play').hidden = $('b-reel-slow').hidden = $('b-reel-clear').hidden = !n; $('b-reel-play').disabled = $('b-reel-slow').disabled = !!r.playing;
  $('b-reel-all').hidden = n >= saved;
  $('b-reel-top').hidden = !o.clips.some((c) => c.state === 'saved' && c.file && c.kills > 0);
  sync($('reel'), reel.clips.map((c, i) => ({ c, i, n, on: !!r.playing?.reel && r.playing.id === c.id })), (x) => x.c.id, () => {
    const li = el('li'); const title = el('span', 'reel-title');
    const [up, down, out] = ['↑', '↓', '×'].map((t) => { const b = el('button', 'chip-btn', t); b.type = 'button'; return b; });
    li.append(title, up, down, out);
    return { el: li, update({ c, i, n: of, on: playing }) {
      li.dataset.on = String(playing); title.textContent = `${i + 1}. ${clock(c.time)} ${c.title}`; title.title = c.title;
      up.disabled = i === 0; down.disabled = i === of - 1;
      for (const [b, cmd, what] of [[up, 'up', 'Play earlier'], [down, 'down', 'Play later'], [out, 'remove', 'Take out of the reel']]) { b.dataset.cmd = `:reel ${cmd} ${c.id}`; b.title = `${what} (:reel ${cmd} ${c.id})`; b.setAttribute('aria-label', `${what}: ${c.title}`); }
    } };
  });
}

/** What the stream overlay shows now: [text, look]. */
function overlayNote(o) {
  if (state.stage?.scene !== 'live') return ['A full-screen scene is on stream, so these are hidden.', ''];
  if (!o.teamBar && !o.card && !o.popups && !o.items && !o.fights && !o.feed && !o.map) return ['Every piece is off.', ''];
  if (o.hidden) return [`Hidden on stream: ${o.hidden}.`, 'warn'];
  if (o.estimated) return ['Timed on an estimated delay, so it can run ahead of the picture. Press Kill on screen at the next kill.', 'warn'];
  return ['On stream, timed to the picture.', ''];
}
function renderOverlay(o, display) {
  $('overlay-row').hidden = !localRoom || !o;
  if (!o) return;
  for (const [id, piece, on] of [['b-ov-bar', 'bar', o.teamBar], ['b-ov-card', 'card', o.card], ['b-ov-popups', 'popups', o.popups], ['b-ov-items', 'items', o.items], ['b-ov-fights', 'fights', o.fights], ['b-ov-feed', 'feed', o.feed], ['b-ov-map', 'map', o.map]]) {
    $(id).hidden = on === undefined; $(id).setAttribute('aria-pressed', String(on)); $(id).dataset.cmd = `:overlay ${piece} ${on ? 'off' : 'on'}`;
  }
  const hud = $('b-gamehud');
  hud.hidden = !display; hud.setAttribute('aria-pressed', String(!!display?.hide)); hud.dataset.cmd = `:gamehud ${display?.hide ? 'on' : 'off'}`;
  const [note, kind] = overlayNote(o);
  if ($('ov-note').textContent !== note) $('ov-note').textContent = note;
  $('ov-note').dataset.kind = kind;
}
$('ov-copy').addEventListener('click', async () => {
  const b = $('ov-copy');
  let said = 'Could not copy';
  try {
    const res = await fetch('/api/overlay/link', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
    if (res.ok && await copyText((await res.json()).url)) said = 'Copied';
  } catch { /* said below */ }
  b.textContent = said; setTimeout(() => { b.textContent = 'Copy OBS link'; }, 2000);
});

// ---------- Pre-show check ----------

const CHECK_MARKS = { ok: ['✓', 'Ready'], warn: ['!', 'Look at this'], bad: ['✕', 'Not ready'], off: ['–', 'Not checked'] };
async function check() {
  const again = $('ck-again');
  if (again.disabled) return;
  again.disabled = true; $('ck-sum').textContent = 'Checking…'; $('ck-sum').dataset.kind = ''; $('ck-list').replaceChildren();
  try {
    const { items } = await setupCall({ method: 'POST', body: '{}' }, '/api/check');
    $('ck-list').replaceChildren(...items.map((i) => {
      const [mark, means] = CHECK_MARKS[i.state]; const li = el('li'); li.dataset.state = i.state;
      const sign = el('span', 'ck-mark', mark); sign.setAttribute('role', 'img'); sign.setAttribute('aria-label', means);
      const body = el('div'); body.append(el('b', '', i.name), el('span', 'ck-text', i.text));
      if (i.fix) {
        const fix = el('span', 'ck-fix');
        // Launch options such as -insecure stay whole at a line's end.
        for (const word of i.fix.split(/(?<=\s)(-\S+)/)) fix.append(/^-./.test(word) ? el('span', 'ck-word', word) : word);
        body.append(fix);
      }
      li.append(sign, body);
      return li;
    }));
    const bad = items.filter((i) => i.state === 'bad').length; const warn = items.filter((i) => i.state === 'warn').length;
    $('ck-sum').textContent = bad ? `${bad} ${bad === 1 ? 'thing is' : 'things are'} not ready${warn ? `, and ${warn} more to look at` : ''}.` : warn ? `Nothing is broken. ${warn} ${warn === 1 ? 'thing' : 'things'} to look at.` : 'Ready for the show.';
    $('ck-sum').dataset.kind = bad ? 'bad' : warn ? 'warn' : 'ok';
  } catch (e) { $('ck-sum').textContent = e.message; $('ck-sum').dataset.kind = 'bad'; }
  finally { again.disabled = false; }
}
$('check-open').addEventListener('click', () => { $('check-dialog').showModal(); void check(); });
$('ck-again').addEventListener('click', check);
$('ck-close').addEventListener('click', () => $('check-dialog').close());

async function setObs(body) {
  const buttons = $('obs-form').querySelectorAll('button');
  $('obs-error').textContent = '';
  for (const b of buttons) b.disabled = true;
  try {
    const res = await fetch('/api/obs', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    const answer = await res.json();
    if (!res.ok) throw new Error(answer.error ?? 'Could not change the OBS connection.');
    $('obs-dialog').close();
  } catch (e) { $('obs-error').textContent = e.message; }
  finally { for (const b of buttons) b.disabled = false; }
}
$('obs-open').addEventListener('click', () => {
  const o = state?.obs; const on = !!o && o.state !== 'off';
  $('obs-address').value = o?.address ?? '127.0.0.1:4455'; $('obs-off').hidden = !on;
  $('obs-password').placeholder = on ? 'Leave empty to keep the current one' : '';
  $('obs-error').textContent = ''; $('obs-dialog').showModal(); $('obs-password').focus();
});
$('obs-form').addEventListener('submit', (e) => { e.preventDefault(); setObs({ address: $('obs-address').value.trim(), password: $('obs-password').value }); });
$('obs-off').addEventListener('click', () => setObs({ address: null }));
$('obs-close').addEventListener('click', () => $('obs-dialog').close());
$('obs-dialog').addEventListener('close', () => { $('obs-password').value = ''; });

// ---------- Match setup ----------

const SIDES = ['amber', 'sapphire'];
/** The logos in the form, as PNG data URLs; the other fields hold their own values. */
const logos = { amber: null, sapphire: null };
/** The list of finished games as the open form has it, and whether its sides were swapped: the server swaps its own list. */
let setupGames = []; let setupSwapped = false; let hadGames = false;
const won = (side) => setupGames.filter((g) => g.winner === side).length;
const setupCall = async (init = {}, path = '/api/show') => {
  const res = await fetch(path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000) });
  const answer = await res.json();
  if (!res.ok) throw new Error(answer.error ?? 'Could not reach the observer.');
  return answer;
};
function setLogo(side, url) {
  logos[side] = url;
  const img = $(`ms-${side}-logo`);
  img.hidden = !url; $(`ms-${side}-clear`).hidden = !url;
  if (url) img.src = url; else img.removeAttribute('src');
}
/** Games won only count in a series, up to what wins it. */
function limitWins() {
  const n = Number($('ms-bestof').value); const most = n ? Math.ceil(n / 2) : 0;
  for (const side of SIDES) { const i = $(`ms-${side}-wins`); i.max = String(most); i.disabled = !n; const listed = won(side); i.min = String(n ? listed : 0); i.value = String(Math.max(n ? listed : 0, Math.min(most, Number(i.value)))); }
}
function fillSetup(s) {
  setupGames = s.games ?? setupGames;
  $('ms-bestof').value = s.bestOf === null ? '' : String(s.bestOf);
  for (const side of SIDES) { $(`ms-${side}-name`).value = s[side].name ?? ''; $(`ms-${side}-wins`).value = String(s[side].wins); setLogo(side, s[side].logo); }
  limitWins();
}
const readSetup = () => ({
  bestOf: $('ms-bestof').value ? Number($('ms-bestof').value) : null,
  ...Object.fromEntries(SIDES.map((side) => [side, { name: $(`ms-${side}-name`).value, wins: Number($(`ms-${side}-wins`).value), logo: logos[side] }])),
});
/** A picture file as a small PNG, whatever kind it was: the overlay shows it at 46 px. */
async function logoFrom(file) {
  const img = new Image();
  img.src = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(file); });
  await img.decode();
  const w = img.naturalWidth || 256; const h = img.naturalHeight || 256;
  for (const box of [256, 128]) {
    const k = Math.min(1, box / Math.max(w, h));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/png');
    if (url.length <= 400_000) return url;
  }
  throw new Error('too large');
}
$('ms-open').addEventListener('click', async () => {
  $('ms-error').textContent = ''; $('ms-save').disabled = true; $('setup-dialog').showModal();
  try { const s = await setupCall(); setupSwapped = false; hadGames = s.games.length > 0; fillSetup(s); $('ms-save').disabled = false; } catch (e) { $('ms-error').textContent = e.message; }
});
$('ms-bestof').addEventListener('change', limitWins);
$('ms-swap').addEventListener('click', () => {
  const s = readSetup(); setupSwapped = !setupSwapped;
  fillSetup({ ...s, amber: s.sapphire, sapphire: s.amber, games: setupGames.map((g) => ({ ...g, winner: g.winner === 'amber' ? 'sapphire' : 'amber' })) });
});
$('ms-reset').addEventListener('click', () => { const none = { name: null, logo: null, wins: 0 }; fillSetup({ bestOf: null, amber: none, sapphire: none, games: [] }); });
$('ms-new').addEventListener('click', () => { const s = readSetup(); fillSetup({ ...s, amber: { ...s.amber, wins: 0 }, sapphire: { ...s.sapphire, wins: 0 }, games: [] }); });
$('ms-close').addEventListener('click', () => $('setup-dialog').close());
for (const side of SIDES) {
  $(`ms-${side}-clear`).addEventListener('click', () => setLogo(side, null));
  $(`ms-${side}-file`).addEventListener('change', async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    $('ms-error').textContent = '';
    try { setLogo(side, await logoFrom(file)); } catch { $('ms-error').textContent = `Could not read ${file.name} as a picture. Try a PNG.`; }
  });
}
$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('ms-error').textContent = ''; $('ms-save').disabled = true;
  try { await setupCall({ method: 'POST', body: JSON.stringify({ ...readSetup(), swapped: setupSwapped, ...(hadGames && !setupGames.length ? { games: [] } : {}) }) }); $('setup-dialog').close(); }
  catch (err) { $('ms-error').textContent = err.message; }
  finally { $('ms-save').disabled = false; }
});

// ---------- Scenes ----------

const SCENES = { live: 'Live match', soon: 'Starting soon', casters: 'Casters', matchup: 'Match-up', key: 'Key players', break: 'Break', result: 'Game result', story: 'Turning points', fight: 'Team fight', builds: 'Builds', versus: 'Build against build', timeline: 'Build timeline', mvp: 'MVP', winner: 'Series winner' };
const TIMED = ['soon', 'break'];
const HINTS = {
  soon: 'Team names, logos and the score come from Match setup.', break: 'The score comes from Match setup, the games from Game result.',
  matchup: 'The players fill in once a match has loaded on stream.', winner: 'The games come from Game result.',
  mvp: "From the last game under Game result. The first choice is a suggestion from its stats.", key: 'Their numbers stay as they are when you press Put on stream.',
  builds: "Everyone's items as they are when you press Put on stream.", versus: 'Two players\' items, as they are when you press Put on stream.',
  timeline: 'When each item was bought. What a player had before the observer joined the match has no time.', build: "Shows over the live match for 20 seconds, with the player's items as they are on stream.",
  story: 'The fights and objectives that moved the souls lead most, up to the moment on stream.',
  fight: 'A fight of three kills or more, once it is over on stream. Damage counts only the players who were near.', duel: 'Shows over the live match for 20 seconds, with their numbers as they are on stream.',
};
/** What is on stream, with the countdown's end by this browser's clock. */
let onStream = { scene: 'live', endsAt: null };
const streamLeft = () => (onStream.endsAt === null ? null : Math.max(0, (onStream.endsAt - Date.now()) / 1000));
function renderStream(stage) {
  onStream = { scene: stage.scene, match: !!stage.match, endsAt: stage.left === null ? null : Date.now() + stage.left * 1000 };
  $('stream-bar').hidden = !localRoom; $('stream-bar').dataset.scene = stage.scene;
  $('st-name').textContent = SCENES[stage.scene] ?? stage.scene;
  $('st-left').textContent = stage.left === null ? '' : stage.left > 0 ? countdown(stage.left) : 'Time is up';
  $('st-more').hidden = stage.left === null;
  $('st-names').disabled = stage.scene !== 'live'; $('st-names').dataset.casters = stage.casters; $('st-names').setAttribute('aria-pressed', String(!!stage.names));
  for (const kind of ['lead', 'duel', 'build']) { $(`st-${kind}`).disabled = stage.scene !== 'live' || !stage.match; $(`st-${kind}`).setAttribute('aria-pressed', String(stage.strip === kind)); }
  for (const b of document.querySelectorAll('[data-scene].chip-btn')) b.setAttribute('aria-pressed', String(b.dataset.scene === stage.scene));
  $('sd-now').textContent = `On stream now: ${SCENES[stage.scene]}`;
}
const putOn = async (body) => renderStream(await setupCall({ method: 'POST', body: JSON.stringify(body) }, '/api/scene'));

/** Those that lie over the live match, and those with a choice of players. */
const STRIPS = ['duel', 'build']; const BUILDS = ['builds', 'versus', 'timeline', 'build'];
let picked = 'live'; let sceneShow = null; let lineup = null; let seen = null; let pool = null; let builds = null; let fights = []; const drawPreview = sceneStage($('sd-stage')); const drawOver = overStage($('sd-over'));
const typedMinutes = () => ($('sd-minutes').value === '' ? null : Number($('sd-minutes').value));
function preview() {
  for (const b of document.querySelectorAll('[data-pick]')) b.setAttribute('aria-pressed', String(b.dataset.pick === picked));
  $('sd-fields').hidden = picked === 'live' || picked === 'result'; $('gr').hidden = picked !== 'result';
  $('sd-timer').hidden = !TIMED.includes(picked); $('sd-hint').textContent = HINTS[picked] ?? '';
  $('sd-casters').hidden = picked !== 'casters'; document.querySelector('.scene-grid').classList.toggle('wide', picked === 'casters');
  const casters = readCasters().filter((c) => c.name);
  if (picked === 'casters') $('sd-hint').textContent = camHint(casters);
  $('sd-mvp').hidden = picked !== 'mvp'; $('sd-key').hidden = !['key', 'duel', 'versus'].includes(picked); $('sd-one').hidden = picked !== 'timeline' && picked !== 'build'; $('sd-fight').hidden = picked !== 'fight'; $('sd-words').hidden = picked === 'fight' || STRIPS.includes(picked) || BUILDS.includes(picked);
  const story = seen ? seen.story : sceneShow?.story;
  const missing = !sceneShow ? '' : picked === 'live' ? 'The game, with the overlay'
    : picked === 'casters' && !casters.length ? 'Type the casters\' names, and they show here.'
    : picked === 'result' && !sceneShow.games.length ? 'Confirm who won, and the result shows here.'
      : picked === 'winner' && sceneShow.bestOf === null ? 'Choose the series length in Match setup first.'
        : picked === 'winner' && !seriesWinner(sceneShow) ? 'Nobody has won the series yet.'
          : picked === 'mvp' && !mvpGame() ? "Confirm a game with its players' stats under Game result first."
            : BUILDS.includes(picked) && !hasBuilds() ? 'Nobody has bought an item in a match shown here yet.'
              : picked === 'timeline' && !builds[onePick().side][onePick().player]?.items.some((i) => i.known) ? "This player hasn't bought anything since the observer joined the match."
            : picked === 'fight' && !fightPick() ? 'No fight of three kills or more has been on stream yet.'
            : picked === 'story' && !story?.marks.some((m) => m.top) ? 'Nothing has moved the souls lead yet.'
              : STRIPS.includes(picked) && !(onStream.scene === 'live' && onStream.match) ? 'This shows over the live match. Put Live match on during a match first.'
                : (picked === 'key' || picked === 'duel') && !(pool?.amber.players.length && pool.sapphire.players.length) ? 'Choose the players once a match has been shown.' : '';
  $('sd-game').hidden = !missing; $('sd-game').textContent = missing;
  $('sd-put').disabled = !sceneShow || (!!missing && picked !== 'live');
  if (!sceneShow) return;
  for (const id of ['sd-stage', 'sd-over']) $(id).style.transform = `scale(${$('sd-preview').clientWidth / 1920})`;
  const show = { ...sceneShow, lineup, casters, story, event: $('sd-event').value.trim() || null, round: $('sd-round').value.trim() || null };
  if (!missing && picked === 'mvp') show.games = [...show.games.slice(0, -1), { ...mvpGame(), mvp: mvpPick() }];
  if (!missing && picked === 'key') { const k = keyPick(); show.key = { time: pool.time, amber: pool.amber.players[k.amber], sapphire: pool.sapphire.players[k.sapphire] }; }
  if (!missing && BUILDS.includes(picked)) show.builds = { ...builds, versus: keyPick(), one: onePick() };
  if (!missing && picked === 'fight') show.fight = fightPick();
  const own = !missing && picked === 'build' ? onePick() : null;
  const duel = !missing && picked === 'duel' ? keyPick() : null;
  drawOver(own ? { kind: 'build', side: own.side, player: builds[own.side][own.player] } : duel && { kind: 'duel', time: pool.time, amber: pool.amber.players[duel.amber], sapphire: pool.sapphire.players[duel.sapphire], kills: { amber: pool.amber.kills, sapphire: pool.sapphire.kills } }, show);
  const min = typedMinutes();
  drawPreview(missing || duel || own ? 'live' : picked, show, min > 0 ? min * 60 : null, JSON.stringify([show.event, show.round, picked === 'matchup' && lineup, picked === 'key' && show.key, picked === 'casters' && casters, picked === 'story' && story, picked === 'fight' && show.fight, BUILDS.includes(picked) && show.builds, show.games]) + sceneShow.opened);
}

/** The four rows of the form, empty ones too. */
const readCasters = () => [...$('sd-casters').children].map((row) => { const [name, role, cam] = row.querySelectorAll('input'); return { name: name.value.trim(), role: role.value.trim() || null, cam: cam.checked }; });
function fillCasters(list) {
  [...$('sd-casters').children].forEach((row, i) => { const [name, role, cam] = row.querySelectorAll('input'); const c = list[i]; name.value = c?.name ?? ''; role.value = c?.role ?? ''; cam.checked = c?.cam ?? true; });
}
/** Where the webcams go in OBS. */
function camHint(casters) {
  const spaces = camSpaces(casters); const [first] = spaces;
  if (!first) return casters.length ? 'Without a webcam a hero stands in.' : 'Up to four. Tick Webcam for a see-through space.';
  return `In OBS (1920 × 1080), put each webcam below the overlay in the source list. Size ${first.w} × ${first.h}, position (x, y): ${spaces.map((s) => `${s.name} ${s.x}, ${s.y}`).join('; ')}.`;
}

/** The last game, when it has the players' stats to choose an MVP from. */
const mvpGame = () => { const g = sceneShow.games.at(-1); return g?.stats && g.stats.amber.players.length + g.stats.sapphire.players.length ? g : null; };
const mvpPick = () => { const [side, player] = $('sd-mvp-who').value.split('/'); return { side, player: Number(player) }; };
const keyPick = () => ({ amber: Number($('sd-key-amber').value), sapphire: Number($('sd-key-sapphire').value) });
const onePick = () => { const [side, player] = $('sd-one-who').value.split('/'); return { side: side || 'amber', player: Number(player) }; };
const fightPick = () => fights.find((f) => String(f.t) === $('sd-fight-which').value) ?? null;
const hasBuilds = () => !!builds && SIDES.some((side) => builds[side].some((p) => p.items.length));
/** Fills a list of players, and keeps the choice while the same players are in it. */
function fillPlayers(select, options, first) {
  const is = JSON.stringify(options);
  if (select.dataset.is === is) return;
  select.dataset.is = is;
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value))); select.value = first;
}
function renderPlayers() {
  const name = (side) => sceneShow[side].name ?? (side === 'amber' ? 'Amber' : 'Sapphire');
  const who = (p) => (p.name && p.hero ? `${p.name} (${p.hero})` : p.name ?? p.hero ?? 'Unknown player');
  const g = mvpGame();
  if (g) {
    const order = g.winner === 'amber' ? SIDES : [...SIDES].reverse(); const at = g.mvp ?? { side: g.winner, player: bestPlayer(g.stats[g.winner].players) };
    // The game's number too: the same players in the next game get a new suggestion.
    $('sd-mvp-who').dataset.is = $('sd-mvp-who').dataset.game === JSON.stringify([sceneShow.games.length, g]) ? $('sd-mvp-who').dataset.is : '';
    $('sd-mvp-who').dataset.game = JSON.stringify([sceneShow.games.length, g]);
    fillPlayers($('sd-mvp-who'), order.flatMap((side) => g.stats[side].players.map((p, i) => [`${side}/${i}`, `${name(side)}: ${who(p)}`])), `${at.side}/${at.player}`);
  }
  if (builds) {
    // The hero on camera first; otherwise who has spent most.
    const onCamera = state?.roster?.find((r) => r.controller === state.onAir?.controller)?.heroId;
    const all = SIDES.flatMap((side) => builds[side].map((p, i) => ({ side, i, p })));
    const at = all.find(({ p }) => onCamera !== undefined && p.heroId === onCamera && p.items.length) ?? all.reduce((a, b) => ((b.p.spent ?? 0) > (a?.p.spent ?? -1) ? b : a), null);
    fillPlayers($('sd-one-who'), all.map(({ side, i, p }) => [`${side}/${i}`, `${name(side)}: ${who(p)}`]), at ? `${at.side}/${at.i}` : '');
  }
  // The newest first. One that was chosen stays chosen while the match goes on.
  const which = $('sd-fight-which'); const newest = which.selectedIndex <= 0; const was = which.value; const kills = (f, side) => f.kills.filter((k) => k.killer.side === side).length;
  fillPlayers(which, [...fights].reverse().map((f) => [String(f.t), `${mmss(f.t)}: ${f.winner ? `${name(f.winner)} won ${kills(f, f.winner)}–${f.kills.length - kills(f, f.winner)}` : `even, ${kills(f, 'amber')}–${kills(f, 'sapphire')}`}`]), !newest && fights.some((f) => String(f.t) === was) ? was : String(fights.at(-1)?.t ?? ''));
  for (const side of SIDES) {
    $(`sd-key-${side}-l`).textContent = name(side);
    if (pool) fillPlayers($(`sd-key-${side}`), pool[side].players.map((p, i) => [String(i), who(p)]), String(bestPlayer(pool[side].players)));
  }
}

/** The game's length and stats boxes follow the match on stream until the person changes them. */
let typedTime = false; let typedStats = false;
function renderGames() {
  if (!sceneShow) return;
  const name = (side) => sceneShow[side].name ?? (side === 'amber' ? 'Amber' : 'Sapphire');
  const fresh = seen && !seen.recorded;
  $('gr-seen').textContent = !seen ? 'No match has been shown yet, so there are no stats to add. You can still say who won.'
    : seen.recorded ? `The match just shown (${mmss(seen.time)}) is in the list.`
      : !seen.ended ? `The match is still running on stream, at ${mmss(seen.time)}.`
        : seen.winner ? `The match has ended on stream: the Patron fell to ${name(seen.winner)} at ${mmss(seen.time)}.`
          : `The match has ended, at ${mmss(seen.time)}. Who won isn't in its data.`;
  if (!typedTime) $('gr-time').value = fresh && seen.ended ? mmss(seen.time) : '';
  $('gr-stats').disabled = !fresh;
  if (!fresh) $('gr-stats').checked = false; else if (!typedStats) $('gr-stats').checked = seen.ended;
  for (const side of SIDES) {
    $(`gr-${side}`).textContent = `${name(side)} won`;
    $(`gr-${side}`).classList.toggle('likely', !!fresh && seen.ended && seen.winner === side);
  }
  const list = JSON.stringify([sceneShow.games.map((g) => [g.winner, g.time]), name('amber'), name('sapphire'), sceneShow.amber.wins, sceneShow.sapphire.wins]);
  if ($('gr-list').dataset.is === list) return; // a button under the pointer or in focus stays
  $('gr-list').dataset.is = list;
  $('gr-list').replaceChildren(...sceneShow.games.map((g, i) => {
    const li = document.createElement('li'); li.className = g.winner;
    const what = document.createElement('span'); what.textContent = `Game ${gameNumber(sceneShow, i)}: ${name(g.winner)} won${g.time === null ? '' : `, ${mmss(g.time)}`}`;
    const button = (label, body) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'chip-btn'; b.textContent = label; b.addEventListener('click', () => changeGames(body)); return b; };
    li.append(what, button('Other team won', { turn: i }), button('Remove', { remove: i }));
    return li;
  }));
}
function takeGames(r) {
  // The match goes on; what the person typed in this dialog stays.
  sceneShow = { ...r.show, opened: sceneShow?.opened ?? Date.now() }; lineup = r.lineup; seen = r.seen; pool = r.pool; builds = r.builds ?? null; fights = r.fights ?? [];
  renderGames(); renderPlayers(); preview();
}
async function changeGames(body) {
  $('sd-error').textContent = '';
  for (const b of $('gr').querySelectorAll('button')) b.disabled = true;
  try { const r = await setupCall({ method: 'POST', body: JSON.stringify(body) }, '/api/game'); typedTime = typedStats = false; takeGames(r); }
  catch (e) { $('sd-error').textContent = e.message; } finally { for (const b of $('gr').querySelectorAll('button')) b.disabled = false; }
}
for (const side of SIDES) $(`gr-${side}`).addEventListener('click', () => {
  const at = $('gr-time').value.trim(); const m = /^(\d{1,3}):([0-5]\d)$/.exec(at);
  if (at && !m) { $('sd-error').textContent = 'Length: minutes and seconds, for example 38:05.'; return; }
  void changeGames({ winner: side, time: m ? Number(m[1]) * 60 + Number(m[2]) : null, stats: $('gr-stats').checked });
});
$('gr-time').addEventListener('input', () => { typedTime = true; });
$('gr-stats').addEventListener('change', () => { typedStats = true; });
// Enter in the length would put a scene on stream.
$('gr-time').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
setInterval(() => {
  if (!$('scene-dialog').open || !sceneShow || !['result', 'matchup', 'key', 'story', 'fight', 'duel', ...BUILDS].includes(picked)) return;
  const was = sceneShow;
  // Not over a change made while this was on its way.
  setupCall({}, '/api/game').then((r) => { if (sceneShow === was) takeGames(r); }, () => {});
}, 2000);
/** Minutes to start from, for each scene; the last typed ones after that. */
const minutes = { live: '', soon: '10', casters: '', matchup: '', key: '', break: '5', result: '', story: '', fight: '', builds: '', versus: '', timeline: '', mvp: '', winner: '', duel: '', build: '' };
function pick(scene) { minutes[picked] = $('sd-minutes').value; picked = scene; $('sd-minutes').value = minutes[scene]; preview(); }
async function openScenes(scene) {
  $('sd-error').textContent = ''; sceneShow = null; delete $('sd-one-who').dataset.is; typedTime = typedStats = false;
  $('scene-dialog').showModal(); pick(scene); $('sd-put').focus();
  try {
    const r = await setupCall({}, '/api/game'); const { show } = r;
    $('sd-event').value = show.event ?? ''; $('sd-round').value = show.round ?? ''; fillCasters(show.casters);
    takeGames(r); $('sd-put').focus();
  } catch (e) { $('sd-error').textContent = e.message; }
}
for (const b of document.querySelectorAll('[data-scene].chip-btn')) b.addEventListener('click', () => openScenes(b.dataset.scene));
for (const b of document.querySelectorAll('[data-pick]')) b.addEventListener('click', () => pick(b.dataset.pick));
for (const id of ['sd-minutes', 'sd-event', 'sd-round', 'sd-mvp-who', 'sd-one-who', 'sd-key-amber', 'sd-key-sapphire']) $(id).addEventListener('input', preview);
$('sd-casters').addEventListener('input', preview);
$('st-names').addEventListener('click', (e) => {
  if (e.currentTarget.dataset.casters === '0') { openScenes('casters'); return; }
  putOn({ names: e.currentTarget.getAttribute('aria-pressed') !== 'true' }).catch((err) => addLog(`not changed: ${err.message}`, 'bad'));
});
/** Pressed again, it goes. */
const strip = (body) => putOn(body).catch((err) => addLog(`not changed: ${err.message}`, 'bad'));
$('st-lead').addEventListener('click', (e) => strip({ strip: e.currentTarget.getAttribute('aria-pressed') === 'true' ? null : 'lead' }));
for (const kind of STRIPS) $(`st-${kind}`).addEventListener('click', (e) => { if (e.currentTarget.getAttribute('aria-pressed') === 'true') strip({ strip: null }); else openScenes(kind); });
new ResizeObserver(preview).observe($('sd-preview'));
$('sd-close').addEventListener('click', () => $('scene-dialog').close());
$('scene-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('sd-error').textContent = ''; $('sd-put').disabled = true;
  const min = typedMinutes();
  try {
    await putOn(picked === 'duel' ? { strip: 'duel', key: keyPick() } : picked === 'build' ? { strip: 'build', one: onePick() } : picked === 'live' ? { scene: 'live' } : { scene: picked, seconds: min === null || !TIMED.includes(picked) ? null : min * 60, event: $('sd-event').value, round: $('sd-round').value,
      ...(picked === 'mvp' ? { mvp: mvpPick() } : picked === 'key' ? { key: keyPick() } : picked === 'versus' ? { versus: keyPick() } : picked === 'timeline' ? { one: onePick() } : picked === 'fight' ? { fight: fightPick()?.t } : picked === 'casters' ? { casters: readCasters() } : {}) });
    $('scene-dialog').close();
  } catch (err) { $('sd-error').textContent = err.message; } finally { $('sd-put').disabled = false; }
});
$('st-more').addEventListener('click', () => {
  putOn({ scene: onStream.scene, seconds: Math.min(4 * 3600, streamLeft() + 60) }).catch((e) => addLog(`not changed: ${e.message}`, 'bad'));
});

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
  if (b && !b.hidden && !b.disabled) { e.preventDefault(); press(b); }
});

connect();
