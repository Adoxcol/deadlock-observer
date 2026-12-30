// The control room: the spectator's control API (src/observer/control.ts) in a browser. Plain JavaScript, no build step.
// Every name on screen comes from telemetry, so text goes in with textContent, never as HTML.

import { qrMatrix } from './qr.js';
import { autoLength, autoView, autoWhen } from './auto.js';
import { bestPlayer, camSpaces, countdown, gameNumber, mmss, overStage, readable, sceneStage, seriesWinner } from './scenes.js';
import { colourField, colourNotes, yourLook } from './look.js';
import { matchReport } from './report.js';
import { keepFresh } from './fresh.js';
import { heroPictures } from './heroes.js';
import { sampleMatch, tour, tourSeen, tourSteps } from './tour.js';

const TOKEN_KEY = 'observer-control-token';
const QUIET = /^:(status|roster|help)$/; // answered to the asker only, so their replies are shown here
const MAX_LOG = 400;
const TEAMS = [2, 3];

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

// ---------- Screens ----------

const VIEW_KEY = 'observer-control-view';
/** Set up, Live match and Scenes by the tabs; Clips by its own tab on a phone; the log from Help or `/`. Kept through a reload. */
function setView(view) {
  document.body.dataset.view = view; sessionStorage.setItem(VIEW_KEY, view);
  // All clips belong to the live match where Clips has no tab of its own.
  const tab = view === 'clips' && getComputedStyle($('tab-clips')).display === 'none' ? 'camera' : view;
  for (const b of document.querySelectorAll('.tabs button')) { if (b.dataset.view === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  if ($('help').matches(':popover-open')) $('help').hidePopover();
  scrollTo(0, 0);
  if (view === 'log') { $('log').scrollTop = $('log').scrollHeight; $('cmd-line').focus(); }
}
for (const b of document.querySelectorAll('button[data-view]')) b.addEventListener('click', () => { setView(b.dataset.view); if (state) render(state); });
for (const id of ['tab-setup', 'tab-stream', 'obs-chip']) $(id).hidden = !localRoom;
document.body.classList.toggle('guest', !localRoom);
/** Whether a screen was chosen yet: before that, a host starts at Set up without a match and at the live match with one. */
let placed = false;
{ const was = sessionStorage.getItem(VIEW_KEY); if (['log', 'clips'].includes(was) || (localRoom && ['setup', 'camera', 'stream'].includes(was))) { placed = true; setView(was); } }

let saidTimer;
/** An answer to a press, shown for a few seconds on any screen: the log has its own. */
function say(text, kind = '', ms = kind === 'bad' ? 8000 : 4000) {
  if (document.body.dataset.view === 'log') return;
  const p = $('said'); p.hidden = false; p.dataset.kind = kind; p.textContent = String(text).split('\n')[0];
  clearTimeout(saidTimer); saidTimer = setTimeout(() => { p.hidden = true; p.textContent = ''; }, ms);
}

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
  open.textContent = waiting ? `Let ${waiting === 1 ? 'them' : `${waiting} people`} in` : 'Open'; open.classList.toggle('btn-alert', waiting > 0);
  $('phone-text').textContent = waiting ? `${waiting} waiting for you` : body.enabled || body.internetEnabled ? 'The room is open' : 'Let someone run the camera from their phone';
  const badge = $('setup-badge'); badge.hidden = !waiting; const text = `${waiting} waiting`; if (badge.textContent !== text) badge.textContent = text;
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

function remoteBanner(text, kind) {
  if (kind === 'bad' || !token) $('remote-banner').append($('remote-leave'));
  $('remote-state').textContent = text; $('remote-banner').dataset.kind = kind; $('remote-leave').hidden = !token;
}
function renderRemoteSession(session) {
  remoteSession = session;
  const self = session.participants.find((p) => p.id === session.self);
  const mine = session.approved && session.controller === session.self;
  if (!session.approved) remoteBanner('Waiting for the host to let you in…', 'wait');
  else if (mine) remoteBanner('You have the camera. Tap a player to show them.', 'control');
  else remoteBanner(`Watching. Camera: ${session.participants.find((p) => p.id === session.controller)?.name ?? 'the host'}`, 'watch');
  // Leave stays in view while waiting; in the room it goes under People, so the banner is one row on a phone.
  const leave = $('remote-leave'); const place = session.approved ? $('remote-people').parentElement : $('remote-banner');
  if (leave.parentElement !== place) place.append(leave);
  $('remote-request').hidden = !session.approved || mine;
  $('remote-request').disabled = !!self?.wantsControl;
  $('remote-request').textContent = self?.wantsControl ? 'Asked, waiting' : 'Ask for control';
  renderPeople($('remote-people'), session, false);
  syncRemoteControls();
}
function syncRemoteControls() {
  if (localRoom) return;
  const enabled = remoteConnected && remoteSession?.approved && remoteSession.controller === remoteSession.self;
  for (const b of document.querySelectorAll('button[data-cmd], #cmd button, #cmd-line')) b.disabled = !enabled;
  if (state && replayBusy(state)) $('b-replay-last').disabled = true;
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
    keepFresh(response, UPDATED);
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
      document.body.classList.remove('stale'); render(body.state); syncRemoteControls();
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
    if (body.replies[0]) say(body.replies[0]);
    // Other commands' replies come back through the log stream; questions are answered here only.
    if (QUIET.test(line) || (localRoom && !streamOk)) for (const r of body.replies) addLog(r, 'reply');
  } catch (e) { addLog(`not sent: ${e.message}`, 'bad'); }
}

/** Castlock was updated while this page was open: it loads again, but not over something half typed or an open window. */
const UPDATED = {
  busy: () => typedWords || typedCasters || typedTime || typedStats || !!document.querySelector('dialog[open]') || !!document.activeElement?.matches('input, textarea, select'),
  said: () => say('Castlock was updated. This page loads again when you have finished here.', '', 8000),
};

/** Reads the server-sent events with fetch, which can send the token (EventSource can't). Reconnects on its own. */
async function connect() {
  if (!token) { setStatus(localRoom ? 'No token' : 'Not joined', 'bad'); askToken(); return; }
  if (!localRoom) { clearTimeout(remotePollTimer); remoteSession = null; remoteCursor = 0; return pollRemote(); }
  if (connect.running) return;
  connect.running = true;
  const open = new AbortController();
  try {
    const res = await fetch('/api/events', { headers: { Authorization: `Bearer ${token}` }, signal: open.signal });
    keepFresh(res, UPDATED);
    if (res.status === 401) { setStatus('Wrong token', 'bad'); stale(); askToken(); return; }
    if (!res.ok || !res.body) throw new Error(`events: ${res.status}`);
    streamOk = true;
    document.body.classList.remove('stale');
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
const clock = (t) => { if (t === null || t === undefined) return '–:––'; const s = Math.max(0, Math.floor(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const secs = (s) => (s === null || s === undefined ? '–' : `${s < 10 ? s.toFixed(1) : Math.round(s)} s`);
const souls = (n) => (n === null || n === undefined ? '–' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const human = (why) => (why ? WHY[why] ?? why.replace(/[-_]/g, ' ') : '');
const initials = (name) => (name ?? '?').split(/[\s&'-]+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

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

function setStatus(text, kind) {
  if ($('status-text').textContent !== text) $('status-text').textContent = text;
  $('status').dataset.kind = kind; $('f-status').textContent = text;
}
/** The last state shown is no longer live (the spectator stopped, or this is another run's token): dimmed until it is. */
function stale() { document.body.classList.add('stale'); }

const rowOf = (s, c) => s.roster.find((x) => x.controller === c) ?? null;
const nameOf = (s, c) => { const r = rowOf(s, c); return r ? (r.name ?? r.hero) : `#${c}`; };
/** `:take 3` by slot when the hero has one, else `:take #12` by controller (a name could match someone else). */
const takeLine = (s, c) => { const r = rowOf(s, c); return r && r.slot !== null ? `:take ${r.slot}` : `:take #${c}`; };

// ---------- Rendering ----------

function render(s) {
  state = s;
  if (s.stage) renderStream(s.stage);
  $('need-obs').hidden = !localRoom || !!s.gate || obsReady(s);
  $('ready').hidden = !localRoom;
  if (localRoom) { place(s); renderReady(s); renderObsChip(s); }
  // The tour shows an example match while there is none.
  if (guide.on && (s.idle || s.gate)) { drawExample(); return; }
  if (!s.obs) for (const id of ['replay-row', 'scenes-row', 'overlay-row']) $(id).hidden = true;
  document.body.classList.toggle('idle', !!s.idle);
  if (s.idle || s.gate || s.error) {
    $('f-clock').textContent = '–:––'; $('f-delay').textContent = '';
    for (const id of ['f-picture', 'f-ahead', 'f-console', 'f-cuts']) $(id).textContent = '–';
  }
  if (s.error) { setStatus(`Spectator error: ${s.error}`, 'bad'); return; }
  if (s.idle) {
    $('gate').hidden = false; $('gate-h').textContent = 'No match right now';
    $('gate-text').textContent = `The players come up here by themselves when ${localRoom ? 'you open a match in Deadlock' : 'the host opens a match'}.`; $('gate-more').textContent = ''; $('gate-setup').hidden = !localRoom;
    $('room').hidden = !s.obs && document.body.dataset.view !== 'log'; setStatus('Waiting for a match', 'wait');
    // The last match's clips, for a reel until the next one.
    renderClips(s);
    offerTour(s);
    return;
  }
  if (s.gate) {
    $('gate').hidden = false; $('gate-setup').hidden = true; $('gate-h').textContent = 'Roster check'; $('gate-text').textContent = `Holding (${s.gate.reason}): ${s.gate.note}`;
    $('gate-more').textContent = "The room opens once the check that this PC doesn't play in the match passes.";
    $('room').hidden = true; setStatus('Roster check', 'warn');
    return;
  }
  $('gate').hidden = true; $('room').hidden = false;
  if (s.paused) setStatus('Camera stopped', 'warn');
  else if (s.hold) setStatus(`Holding · ${s.hold.reason}`, 'warn');
  else setStatus('Driving the camera', 'ok');
  $('status').title = s.hold ? s.hold.note : '';

  renderMatch(s);
  offerTour(s);
}
function renderMatch(s) {
  renderFacts(s);
  renderProgram(s);
  renderControls(s);
  for (const team of TEAMS) renderTeam(s, team);
  renderScore(s);
  renderFights(s);
  renderClips(s);
}

// ---------- Getting ready, and the tour ----------

/** Whether OBS has been set up or connected before. During a match its own connection says so. */
const obsReady = (s) => (!s.idle && s.obs ? s.obs.state !== 'off' : !!s.obsSet);

/** A host's first screen, and on to the live match as one opens. Never away from a dialog, or from Scenes. */
let hadMatch = null;
function place(s) {
  const match = !s.idle; const opens = hadMatch === false && match; hadMatch = match;
  if (guide.on) return;
  if (!placed) { placed = true; setView(match ? 'camera' : 'setup'); return; }
  if (opens && document.body.dataset.view === 'setup' && !document.querySelector('dialog[open]')) { setView('camera'); say('A match is open. This is the live match screen.'); }
}

/** The last "Test everything" of this page: how many things were not ready, and how many to look at. */
let checked = null;
/** What to do before the show, from top to bottom, the next thing lit. */
function renderReady(s) {
  const named = sceneShow && (sceneShow.amber.name || sceneShow.sapphire.name) ? teamNames() : null;
  const o = s.idle ? null : s.obs; const match = !s.idle;
  const obs = !o || o.state === 'off' ? 'Set up. Open OBS before the show.' : o.state !== 'connected' ? clipsNote(o)[0] : o.buffer !== 'active' ? clipsNote(o)[0] : o.replay?.ready ? 'Connected. Scenes, overlay and clips are ready.' : 'Connected. Press Change to add the replays.';
  const steps = [
    ['rd-obs', obsReady(s), obs, 'Adds the scenes, the overlay and clip saving for you.', 'Change', 'Set up OBS'],
    ['rd-teams', !!named, named ? `${named.amber} v ${named.sapphire}.${sceneShow.amber.logo || sceneShow.sapphire.logo ? '' : ' No logos yet.'}` : '', 'Names, logos and the series score, shown on every scene.', 'Edit teams', 'Name the teams'],
    ['rd-check', checked?.bad === 0, checked?.warn ? `Nothing is broken. ${checked.warn} to look at.` : 'Everything was ready.', checked?.bad ? `${checked.bad} ${checked.bad === 1 ? 'thing is' : 'things are'} not ready.` : 'Checks the match, OBS, clips and overlay in one go.', 'Check again', 'Run check'],
    ['rd-game', match, 'A match is open.', 'Castlock joins it by itself. Viewers can see Starting soon meanwhile.', '', 'Show Starting soon'],
  ];
  const next = steps.find(([, done]) => !done)?.[0] ?? null; const left = steps.filter(([, done]) => !done).length;
  steps.forEach(([id, done, yes, no, after, before], i) => {
    const li = $(id); li.dataset.done = String(done); li.classList.toggle('next', id === next);
    const mark = done ? '✓' : String(i + 1); const m = li.querySelector('.rd-mark'); if (m.textContent !== mark) m.textContent = mark;
    const text = li.querySelector('.rd-text'); const words = done ? yes : no; if (text.textContent !== words) text.textContent = words;
    const b = li.querySelector('.btn'); const label = done ? after : before; b.hidden = !label; if (b.textContent !== label) b.textContent = label;
    b.classList.toggle('btn-primary', id === next);
  });
  const sum = !left ? 'Everything is done.' : `Do these from top to bottom. ${left === 4 ? '' : `${4 - left} done, `}${left} to go.`;
  if ($('ready-sum').textContent !== sum) $('ready-sum').textContent = sum;
  $('rd-go').hidden = !match;
}
$('rd-wait').addEventListener('click', () => pick('soon'));

/** What OBS is doing, in the top bar on every screen. */
function renderObsChip(s) {
  const o = s.obs;
  const [text, kind] = !o || o.state === 'off' ? (s.obsSet ? ['OBS set up', ''] : ['Set up OBS', 'bad'])
    : o.state === 'connecting' ? ['OBS connecting', 'warn'] : o.state !== 'connected' ? ['OBS not connected', 'bad']
    : o.buffer !== 'active' ? ['OBS: no clips', 'warn'] : ['OBS ready', 'ok'];
  $('obs-chip').dataset.kind = kind; if ($('obs-chip-text').textContent !== text) $('obs-chip-text').textContent = text;
}

function drawExample() {
  document.body.classList.remove('idle');
  $('gate').hidden = true; $('room').hidden = false; setStatus('Example match', 'wait');
  renderMatch(sampleMatch());
}
const guide = tour({
  go: (view) => { if (document.body.dataset.view !== view) setView(view); },
  act: (what) => (what === 'obs' ? document.querySelector('.os-open') : $('ms-open')).click(),
  end: () => { setView(localRoom && state?.idle ? 'setup' : 'camera'); if (state) render(state); },
});
function startTour() {
  if (!state) return;
  if ($('help').matches(':popover-open')) $('help').hidePopover();
  guide.start(tourSteps({ host: localRoom, obs: obsReady(state) })); render(state);
}
let tourOffered = false;
/** By itself once, for someone new: a host before their first show, and a guest once they are let in. Never over a running show's controls. */
function offerTour(s) {
  if (tourOffered || document.querySelector('dialog[open]') || (!localRoom && s.idle)) return;
  tourOffered = true;
  if (!tourSeen() && (!localRoom || s.idle || !obsReady(s))) startTour();
}
for (const id of ['tour-open', 'rd-tour']) $(id).addEventListener('click', startTour);

function renderFacts(s) {
  const p = s.picture; const guess = p.delayFrom === 'estimated';
  $('f-clock').textContent = clock(p.showing);
  $('f-delay').textContent = p.delaySec === null ? 'Delay unknown' : `${guess ? 'About ' : ''}${secs(p.delaySec)} delay`;
  $('f-delay').dataset.from = p.delayFrom ?? '';
  $('f-picture').textContent = p.delaySec === null ? 'unknown' : [secs(p.delaySec), DELAY_FROM[p.delayFrom]].filter(Boolean).join(', ');
  $('delay-hint').hidden = !guess; $('b-kill').hidden = !guess;
  $('f-ahead').textContent = p.showing === null || p.telemetry === null ? '–' : secs(p.telemetry - p.showing);
  $('f-console').textContent = s.console.state;
  $('f-console').title = s.console.note ?? '';
  $('f-cuts').textContent = `${s.cuts}${s.overviews ? `, ${s.overviews} overview${s.overviews === 1 ? '' : 's'}` : ''}`;
}

/** Who is on air, who drives the camera, and who the director wants next. */
function renderProgram(s) {
  const air = s.onAir; const r = air ? rowOf(s, air.controller) : null; const d = s.director;
  const [mode, label] = s.paused ? ['paused', 'Camera stopped'] : s.hold ? ['hold', 'Holding'] : !air ? ['idle', 'Standby'] : air.view === 'overview' ? ['overview', 'Whole fight'] : ['live', 'On air'];
  const card = $('program'); card.dataset.state = mode;
  if (r) card.dataset.team = String(r.team); else delete card.dataset.team;
  $('tally-text').textContent = label;
  $('tally-time').textContent = air ? clock((s.at - air.at) / 1000) : '';
  setMono($('air-mono'), r, !!air && s.picture.dead.includes(air.controller));
  $('air-name').textContent = r ? r.name ?? r.hero : 'Nothing on air'; $('air-name').title = r ? r.hero : '';

  // Who drives: the operator's overrides first, then the director.
  const why = d ? human(d.why) : '';
  $('drive').textContent = (s.paused ? 'You have the camera'
    : s.cue ? `${s.cue.taken === null ? 'Waiting for' : 'Following'} fight #${s.cue.fight}`
    : s.pin?.away ? `${nameOf(s, s.pin.target)} is dead: auto camera`
    : s.manual !== null ? 'Your pick'
    : !air && !s.cuts ? 'Waiting for a hero worth showing'
    : `Auto camera${why ? `: ${why}` : ''}`) + (s.locked ? ', staying' : '');
  const note = $('hold-note');
  note.hidden = !s.hold; note.textContent = s.hold ? s.hold.note : '';

  const wants = d?.wants ?? null; const w = wants === null ? null : rowOf(s, wants);
  $('next-name').textContent = w ? (wants === air?.controller ? 'Next: stays here' : `Next: ${w.name ?? w.hero}`) : '';
  $('next-name').title = w ? [w.hero, why].filter(Boolean).join(' · ') : '';
}

function setButton(id, label, iconName, cmd, pressed) {
  const b = $(id);
  b.querySelector('.lbl').textContent = label;
  if (iconName) b.querySelector('use').setAttribute('href', `#i-${iconName}`);
  if (cmd) b.dataset.cmd = cmd;
  if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
}
function renderControls(s) {
  setButton('b-director', 'Auto camera', null, null, s.manual === null && !s.cue && !s.locked && !s.paused);
  setButton('b-lock', 'Stay on player', null, s.locked ? ':unlock' : ':lock', s.locked);
  setButton('b-pause', s.paused ? 'Camera stopped' : 'Stop camera', s.paused ? 'play' : 'pause', s.paused ? ':resume' : ':pause', s.paused);
  const trim = s.picture.delayTrim; const t = $('b-trim');
  t.hidden = !trim; if (trim) t.textContent = `Now ${Math.abs(trim)} s ${trim < 0 ? 'earlier' : 'later'}: reset`;
  const stay = $('b-stay');
  stay.hidden = !s.pin; stay.setAttribute('aria-pressed', String(!!s.pin?.stay)); stay.dataset.cmd = s.pin?.stay ? ':stay off' : ':stay on';
}

/** Two clocks: telemetry (the tile) runs ahead of the picture, so a death may still be to come on screen, or a hero
 * already back in telemetry may still be dead on screen. */
function deathOf(s, r, h) {
  const showing = s.picture.showing;
  const deadOnScreen = s.picture.dead.includes(r.controller);
  if (h && !h.alive && h.diedAt !== null && showing !== null && h.diedAt > showing && !deadOnScreen) return { kind: 'dying', text: `Dies in ${secs(h.diedAt - showing)}` };
  if (deadOnScreen) return { kind: 'dead', text: h?.alive ? 'Dead, back soon' : 'Dead' };
  if (h && !h.alive) return { kind: 'dead', text: 'Dead' };
  return null;
}

function makeTile() {
  const li = el('li', 'tile');
  const b = el('button', 'hero'); b.type = 'button';
  const mono = el('span', 'mono'); mono.setAttribute('aria-hidden', 'true');
  const slot = el('span', 'slot'); const flag = el('span', 'flag');
  const pname = el('span', 'pname'); const hname = el('span', 'sr');
  const row = el('span', 'row'); const nw = el('span', 'nw'); const now = el('span', 'state'); row.append(nw, now);
  const hp = el('span', 'hp'); const fill = el('span', 'fill'); hp.append(fill); const hpv = el('span', 'sr');
  const tx = el('span', 'tx'); tx.append(pname, hname, row, hp, hpv);
  b.append(mono, slot, flag, tx); li.append(b);
  return {
    el: li,
    update({ s, r, h }) {
      const name = r.name ?? r.hero;
      const air = s.onAir?.controller === r.controller; const mine = s.manual === r.controller;
      const dd = deathOf(s, r, h);
      b.dataset.cmd = takeLine(s, r.controller);
      b.title = `${r.hero}. Show ${name} until you press Auto camera (${b.dataset.cmd})`;
      setMono(mono, r, dd?.kind === 'dead');
      pname.textContent = name; hname.textContent = `, ${r.hero}, `;
      slot.textContent = r.slot === null ? '' : String(r.slot);
      // The most pressing first: one flag has room.
      const [kind, text] = dd?.kind === 'dying' ? ['dying', dd.text] : air ? ['air', s.onAir.view === 'overview' ? 'Whole fight' : 'On air']
        : mine ? ['yours', s.cue ? 'Your fight' : 'Your pick'] : s.director?.wants === r.controller ? ['next', 'Next'] : ['', ''];
      flag.dataset.kind = kind; flag.textContent = text;
      for (const [cls, on] of [['on-air', air], ['yours', mine], ['dead', dd?.kind === 'dead']]) li.classList.toggle(cls, on);

      const ratio = h && h.health !== null && h.maxHealth ? Math.max(0, Math.min(1, h.health / h.maxHealth)) : null;
      const shown = dd?.kind === 'dead' ? 0 : ratio ?? 0;
      fill.style.width = `${Math.round(shown * 100)}%`; fill.dataset.low = String(shown < 0.3);
      hpv.textContent = ratio === null || dd?.kind === 'dead' ? '' : `, ${Math.round(ratio * 100)}% health`;
      nw.textContent = !h || h.netWorth === null ? '' : souls(h.netWorth);
      now.textContent = !h ? 'No data' : dd?.kind === 'dead' ? dd.text : h.ultReady ? 'Ult' : '';
    },
  };
}

function renderTeam(s, team) {
  const live = new Map(s.heroes.map((h) => [h.controller, h]));
  const rows = s.roster.filter((r) => r.team === team).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
  sync($(`team-${team}`), rows.map((r) => ({ s, r, h: live.get(r.controller) ?? null })), (x) => x.r.controller, makeTile);
  const hs = rows.map((r) => live.get(r.controller)).filter(Boolean);
  $(`team-${team}-stat`).textContent = hs.length ? `${hs.filter((h) => h.alive).length} of ${rows.length} alive, ${hs.filter((h) => h.ultReady).length} ult ready` : '';
}

/** Each team's souls and who leads, from the newest telemetry. */
function renderScore(s) {
  const total = {};
  for (const team of TEAMS) {
    const worth = s.roster.filter((r) => r.team === team).map((r) => s.heroes.find((h) => h.controller === r.controller)?.netWorth).filter((n) => n !== null && n !== undefined);
    total[team] = worth.reduce((a, n) => a + n, 0);
    $(`souls-${team}`).textContent = worth.length ? souls(total[team]) : '–';
  }
  for (const team of TEAMS) { const ahead = total[team] - total[5 - team]; $(`lead-${team}`).textContent = ahead >= 50 && total[5 - team] ? `+${souls(ahead)}` : ''; }
}

function makeFight() {
  const li = el('li', 'fight');
  const head = el('div', 'f-head'); const when = el('span', 'f-when'); const what = el('span', 'f-what'); head.append(when, what);
  const sides = el('div', 'f-sides');
  const left = el('span', 'f-side'); left.dataset.team = '2'; const right = el('span', 'f-side'); right.dataset.team = '3';
  sides.append(left, el('span', 'vs', 'v'), right);
  const follow = el('button', 'f-go'); follow.type = 'button';
  li.append(head, sides, follow);
  return {
    el: li,
    update({ s, f, first }) {
      const cued = s.cue?.fight === f.id; const n = f.onScreen ? null : secs(f.startsIn).split(' ');
      li.classList.toggle('now', f.onScreen); li.classList.toggle('lit', cued || (first && !s.cue));
      when.replaceChildren(...(n ? [n[0], el('small', '', ' s')] : ['Now']));
      what.textContent = [f.kills ? `${f.kills} kill${f.kills === 1 ? '' : 's'}` : null, f.objective ? 'objective' : null, f.imminent ? 'closing in' : null].filter(Boolean).join(' · ');
      li.title = `Fight ${f.id}, ${f.ongoing ? 'at least ' : ''}${secs(f.runsFor)} long`;
      for (const [node, team] of [[left, 2], [right, 3]]) {
        const side = f.sides[team] ?? []; node.classList.toggle('many', side.length > 3);
        // Kept in place (keyed), so the portraits don't reload every second.
        sync(node, side.map((c) => ({ s, f, c })), (x) => x.c, () => {
          const m = el('span', 'mono'); m.setAttribute('role', 'img');
          return { el: m, update({ s, f, c }) {
            setMono(m, rowOf(s, c), s.picture.dead.includes(c));
            const who = `${nameOf(s, c)}${c === f.focus ? ', the one the camera follows' : ''}`;
            m.classList.toggle('focus', c === f.focus); m.title = who; m.setAttribute('aria-label', who);
          } };
        });
      }
      const go = cued ? (s.cue.taken === null ? 'Waiting for it' : 'Following') : 'Follow this fight';
      if (follow.textContent !== go) follow.textContent = go;
      follow.dataset.cmd = cued ? ':cue off' : `:cue ${f.id}`;
      follow.setAttribute('aria-pressed', String(cued)); follow.setAttribute('aria-label', `${go}, fight ${f.id}`);
      follow.title = cued ? 'Stop following (:cue off)' : `Cut to it as it reaches the picture, then back to the auto camera (:cue ${f.id})`;
    },
  };
}

function renderFights(s) {
  $('fights-empty').hidden = s.upcoming.length > 0;
  sync($('fights'), s.upcoming.map((f, i) => ({ s, f, first: i === 0 })), (x) => x.f.id, makeFight);
}

// ---------- OBS and clips ----------

/** One line on whether clips can be saved now, the most pressing thing first: [text, look]. */
function clipsNote(o) {
  if (o.state === 'off') return [localRoom ? 'Set up OBS to save clips of the fights on camera.' : 'The host has not connected OBS.', ''];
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

/** A clip is on stream, or the Team fight scene after it. */
const replayBusy = (s) => !!s.obs?.replay?.playing || typeof s.stage?.recap === 'number';

/** Stills of the clips from OBS, asked for once each. They need the token, so they can't be plain picture addresses. */
const stills = new Map();
const stillKey = (c) => `${c.id}|${c.time}|${c.title}`;
function stillOf(c) {
  if (!localRoom || !c.picture || !token) return null;
  const key = stillKey(c); if (stills.has(key)) return stills.get(key);
  stills.set(key, null);
  void (async () => {
    try {
      const res = await fetch(`/api/obs/clips/${c.id}/picture`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) return;
      const blob = await res.blob();
      const url = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(blob); });
      if (stills.has(key)) { stills.set(key, url); if (state) render(state); }
    } catch { /* its heroes stay */ }
  })();
  return null;
}
/** A clip's picture; without one, the heroes that were in it. */
function drawClipPic(box, s, c) {
  const url = stillOf(c) ?? c.example ?? null; let img = box.querySelector(':scope > img');
  if (url && !img) { img = el('img'); img.alt = ''; box.prepend(img); }
  if (img) { img.hidden = !url; if (url && img.getAttribute('src') !== url) img.src = url; }
  let faces = box.querySelector('.cp-faces'); if (!faces) { faces = el('span', 'cp-faces'); box.append(faces); }
  faces.hidden = !!url;
  const pickOf = (t) => [...(c.sides[t] ?? [])].sort((a, b) => Number(b === c.star) - Number(a === c.star)).slice(0, 1);
  sync(faces, url ? [] : TEAMS.flatMap(pickOf).map((id) => ({ s, id })), (x) => x.id, () => { const m = el('span', 'mono'); return { el: m, update({ s, id }) { setMono(m, rowOf(s, id)); } }; });
}

/** The newest clip that was played or put aside: later ones are new. Clip numbers start again with each match. */
const SEEN_KEY = 'observer-control-clip-seen';
let clipSeen = Number(sessionStorage.getItem(SEEN_KEY)) || 0;
function clipDone(id) { if (id > clipSeen) { clipSeen = id; sessionStorage.setItem(SEEN_KEY, String(id)); } }
const playable = (c) => c.state === 'saved' && !!c.file;
/** How long a new clip is offered above the players, in ms. */
const OFFER_MS = 120_000;
let offered = null; // { id, at }

function makeClip() {
  const li = el('li', 'clip');
  const pic = el('span', 'clip-pic'); const fresh = el('span', 'clip-new'); const when = el('span', 'clip-when'); pic.append(fresh, when);
  const main = el('div', 'clip-main'); const title = el('span', 'clip-title'); const sub = el('span', 'clip-sub');
  const who = el('span', 'clip-who'); const file = el('span', 'clip-file'); const tags = el('div', 'clip-tags');
  const button = (cls, text) => { const b = el('button', cls, text); b.type = 'button'; return b; };
  const fight = button('btn btn-go clip-fight', 'Fight replay: clip, then stats'); const play = button('btn clip-play'); const slow = button('btn clip-slow', 'Slow motion'); const pick = button('btn clip-pick');
  play.append(el('span', 'long', 'Play clip'), el('span', 'short', 'Play'));
  const plays = el('div', 'clip-plays'); plays.append(fight, play, slow, pick);
  main.append(title, sub, who, tags, file); li.append(pic, main, plays);
  return {
    el: li,
    update({ s, c }) {
      li.dataset.state = c.state; if (c.team) li.dataset.team = String(c.team); else delete li.dataset.team;
      const r = s.obs.replay;
      drawClipPic(pic, s, c);
      plays.hidden = !localRoom || !r?.ready || !playable(c); play.disabled = fight.disabled = slow.disabled = replayBusy(s);
      fight.hidden = !c.fight; fight.dataset.cmd = `:replay ${c.id} fight`; fight.title = `Play this clip, then its Team fight scene for 12 seconds, then go back to the live match (:replay ${c.id} fight)`; fight.setAttribute('aria-label', `Fight replay, clip then stats: ${c.title}`);
      slow.dataset.cmd = `:replay ${c.id} slow`; slow.title = `The same at half speed, which takes twice as long (:replay ${c.id} slow)`; slow.setAttribute('aria-label', `Slow motion: ${c.title}`);
      play.dataset.cmd = `:replay ${c.id}`; play.title = `Play this clip on stream, without sound, then go back to the scene before it (:replay ${c.id})`; play.setAttribute('aria-label', `Play clip: ${c.title}`);
      const picked = !!s.obs.reel?.clips.some((x) => x.id === c.id);
      pick.textContent = picked ? 'In reel' : 'Add to reel'; pick.setAttribute('aria-pressed', String(picked)); pick.dataset.cmd = `:reel ${picked ? 'remove' : 'add'} ${c.id}`;
      pick.title = picked ? `Take it out of the reel (:reel remove ${c.id})` : `Play it with other clips in a row (:reel add ${c.id})`;
      const isNew = playable(c) && c.id > clipSeen && !s.idle;
      const word = c.state === 'saving' ? 'Saving…' : c.state === 'failed' ? 'Not saved' : isNew ? 'New' : ''; fresh.hidden = !word; if (fresh.textContent !== word) fresh.textContent = word;
      const at = [clock(c.time), c.takes ? `${c.takes} s` : null].filter(Boolean).join(' · '); when.textContent = at;
      title.textContent = c.title; title.title = c.title;
      sub.textContent = c.state === 'failed' ? 'Not saved' : c.state === 'saving' ? 'Saving…' : [at, c.kills ? `${c.kills} kill${c.kills === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ');
      sync(who, TEAMS.flatMap((t) => (c.sides[t] ?? []).map((id) => ({ s, id, t }))), (x) => x.id, () => {
        const m = el('span', 'mono mono-xs');
        return { el: m, update({ s, id }) { setMono(m, rowOf(s, id)); m.title = nameOf(s, id); m.setAttribute('role', 'img'); m.setAttribute('aria-label', nameOf(s, id)); } };
      });
      file.textContent = c.state === 'failed' ? c.note ?? '' : c.file ?? '';
      const t = [];
      if (c.kills) t.push(el('span', 'tag kill', `${c.kills} kill${c.kills === 1 ? '' : 's'}`));
      if (c.more) t.push(el('span', 'tag dim', 'fight goes on'));
      if (c.estimated && c.kind === 'auto') { const x = el('span', 'tag dim', 'estimated timing'); x.title = 'The picture delay was a guess, so this may start or end a few seconds off.'; t.push(x); }
      tags.replaceChildren(...t); tags.hidden = !t.length;
    },
  };
}

/** A new clip is offered once above the players, with whether now is a good moment. It stays put meanwhile, so nothing jumps. */
function renderNewClip(s, on) {
  const o = s.obs; const r = o?.replay; const c = o?.clips.find(playable) ?? null;
  if (r?.playing) clipDone(r.playing.id);
  if (c && c.id > clipSeen && offered?.id !== c.id) offered = { id: c.id, at: Date.now() };
  const show = on && !s.idle && !!r?.ready && !replayBusy(s) && !!c && c.kind === 'auto' && c.id > clipSeen && offered?.id === c.id && Date.now() - offered.at < OFFER_MS && (s.stage?.scene ?? 'live') === 'live';
  $('new-clip').hidden = !show;
  if (!show) return;
  const title = `New clip: ${c.title}`; if ($('nc-title').textContent !== title) $('nc-title').textContent = title;
  const q = r.quiet; const about = q?.estimated ? 'about ' : ''; const wait = !!q?.fight && c.takes > q.sec;
  $('nc-when').textContent = !q ? 'Show it when nothing is happening.' : !wait ? 'Things are quiet now. A good moment to show it.' : q.sec > 0 ? `A fight starts in ${about}${q.sec} s. Better wait.` : 'A fight is on screen. Better wait.';
  $('new-clip').dataset.kind = wait ? 'wait' : 'go';
  drawClipPic($('nc-pic'), s, c);
  const go = $('nc-show'); go.dataset.cmd = `:replay ${c.id}${c.fight ? ' fight' : ''}`; const label = c.fight ? 'Show fight replay' : 'Show clip'; if (go.textContent !== label) go.textContent = label;
  $('nc-no').dataset.clip = String(c.id);
}
$('nc-no').addEventListener('click', (e) => { clipDone(Number(e.currentTarget.dataset.clip)); if (state) render(state); });

function renderClips(s) {
  const o = s.obs;
  const none = !o || (!localRoom && o.state === 'off');
  $('clips-card').hidden = $('tab-clips').hidden = none; document.body.classList.toggle('no-clips', none);
  $('b-clip').hidden = !o || o.state === 'off';
  $('obs-open').hidden = !o || !!s.idle; if (o) $('obs-open').textContent = o.state === 'off' ? 'Connect OBS' : 'OBS settings';
  if (!o) { $('new-clip').hidden = true; return; }
  if (clipSeen > (o.clips[0]?.id ?? 0)) { clipSeen = 0; sessionStorage.removeItem(SEEN_KEY); }
  for (const key of stills.keys()) if (!o.clips.some((c) => stillKey(c) === key)) stills.delete(key);
  const [note, kind] = s.idle && o.state === 'connected' ? ['The clips of the last match. They leave this list when the next one starts; the files stay.', ''] : clipsNote(o);
  const n = $('clips-note'); if (n.textContent !== note) n.textContent = note;
  n.dataset.kind = kind;
  n.hidden = !kind && !s.idle && o.clips.length > 0; // all is well: the room goes to the clips
  const count = o.clips.length; $('b-clips-all').hidden = !count; if (!localRoom) $('b-clips-all').textContent = 'All clips';
  $('os-clips').hidden = !localRoom || o.state === 'connected' || !!s.idle;
  const auto = $('b-autoclips');
  auto.hidden = !localRoom || o.state === 'off' || !!s.idle; auto.setAttribute('aria-pressed', String(o.autoClips)); auto.dataset.cmd = `:clips auto ${o.autoClips ? 'off' : 'on'}`;
  const r = o.replay; const on = localRoom && o.state === 'connected';
  $('b-replay-setup').hidden = !on || !r || r.ready;
  // A guest plays the newest clip: only while they have the camera and the host allows it.
  const guest = !localRoom && o.state === 'connected' && !!remoteSession?.replays && remoteSession.controller === remoteSession.self;
  $('b-replay-last').hidden = !guest || !r?.ready || !o.clips.some(playable); $('b-replay-last').disabled = replayBusy(s);
  renderReel(o, on, replayBusy(s));
  $('replay-row').hidden = !replayBusy(s); $('b-replay-back').hidden = !localRoom && !guest;
  const quiet = localRoom && !s.idle ? quietNote(r) : null; $('replay-quiet').hidden = !quiet;
  if (quiet) { if ($('replay-quiet').textContent !== quiet[0]) $('replay-quiet').textContent = quiet[0]; $('replay-quiet').dataset.kind = quiet[1]; }
  if (r?.playing) $('replay-what').textContent = `${r.playing.reel ? `Reel ${r.playing.reel.at} of ${r.playing.reel.of}` : r.playing.fight ? 'Fight replay' : 'Replay'} · ${r.playing.opening ? 'opening' : r.playing.left === null ? 'starting' : r.playing.left > 0 ? `${r.playing.left} s left` : r.playing.reel && r.playing.reel.at < r.playing.reel.of ? 'next clip' : 'going back'}${r.playing.slow ? ' · half speed' : ''} · ${r.playing.title}${r.playing.fight ? ' · then its Team fight scene' : ''}`;
  else if (typeof s.stage?.recap === 'number') $('replay-what').textContent = `Team fight scene · ${s.stage.recap} s left, then the live match`;
  // The replay scene has its own buttons: picked by hand it would only show the last clip's end.
  const scenes = o.scenes.filter((name) => name !== r?.scene);
  $('scenes-row').hidden = !localRoom || scenes.length < 2;
  sync($('scenes'), scenes.map((name) => ({ name, on: name === o.scene })), (x) => x.name, () => {
    const b = el('button', 'chip-btn'); b.type = 'button';
    return { el: b, update({ name, on }) { b.textContent = name; b.dataset.cmd = `:scene ${name}`; b.setAttribute('aria-pressed', String(on)); b.title = `Switch OBS to ${name}`; } };
  });
  renderNewClip(s, on);
  if (!$('new-clip').hidden) $('replay-quiet').hidden = true; // it says the same
  const fresh = s.idle ? 0 : o.clips.filter((c) => playable(c) && c.id > clipSeen).length;
  $('clips-badge').hidden = !fresh; const badge = String(fresh); if ($('clips-badge').textContent !== badge) $('clips-badge').textContent = badge;
  sync($('clips'), o.clips.map((c) => ({ s, c })), (x) => x.c.id, makeClip);
  renderOverlay(s.overlay, s.gameDisplay);
}

/** The clips to play in a row, in their order. */
function renderReel(o, on, busy) {
  const r = o.replay; const reel = o.reel; const saved = o.clips.filter((c) => c.state === 'saved' && c.file).length;
  $('reel-row').hidden = !on || !r?.ready || !reel || (saved < 2 && !reel.clips.length);
  if ($('reel-row').hidden) return;
  const n = reel.clips.length;
  $('reel-sum').textContent = n ? `${n} clip${n === 1 ? '' : 's'}, up to ${reel.takes} s` : 'Add clips to play them in a row.';
  $('b-reel-play').hidden = $('b-reel-slow').hidden = $('b-reel-clear').hidden = !n; $('b-reel-play').disabled = $('b-reel-slow').disabled = busy;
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
  if (state.stage?.scene !== 'live') return ['A full-screen scene is on stream, so the pieces over the match are hidden.', ''];
  if (!o.teamBar && !o.card && !o.popups && !o.items && !o.fights && !o.feed && !o.map) return ['Every piece is off. Press one on the picture to show it.', ''];
  if (o.hidden) return [`Hidden on stream: ${o.hidden}.`, 'warn'];
  if (o.estimated) return ['Timed on an estimated delay, so it can run ahead of the picture. At the next kill, press Kill on screen under Help, or K.', 'warn'];
  return ['Press a piece on the picture to hide or show it.', ''];
}
function renderOverlay(o, display) {
  $('overlay-row').hidden = !localRoom || !o;
  $('b-gamehud').hidden = !localRoom || !display;
  if (!o) return;
  for (const [id, piece, on] of [['b-ov-bar', 'bar', o.teamBar], ['b-ov-card', 'card', o.card], ['b-ov-popups', 'popups', o.popups], ['b-ov-items', 'items', o.items], ['b-ov-fights', 'fights', o.fights], ['b-ov-feed', 'feed', o.feed], ['b-ov-map', 'map', o.map]]) {
    $(id).hidden = on === undefined; $(id).setAttribute('aria-pressed', String(on)); $(id).dataset.cmd = `:overlay ${piece} ${on ? 'off' : 'on'}`;
  }
  const hud = $('b-gamehud');
  hud.setAttribute('aria-pressed', String(!!display?.hide)); hud.dataset.cmd = `:gamehud ${display?.hide ? 'on' : 'off'}`;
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

// ---------- Caster page ----------

/** Its links: always one for this PC, and one for each way in while the Remote room is open. */
async function casterLinks() {
  let links = null;
  try {
    const res = await fetch('/api/caster/link', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
    if (res.ok) links = await res.json();
  } catch { /* said below */ }
  $('cp-off').textContent = links ? '' : 'The link could not be read. Is the observer running?'; $('cp-off').hidden = !!links;
  if (links) $('cp-go').href = links.url; else $('cp-go').removeAttribute('href');
  const far = links ? [...(links.internet ? [['Copy internet link', links.internet]] : []), ...links.wifi.map((url, i) => [i ? `Copy link (${new URL(url).hostname})` : 'Copy Wi-Fi link', url])] : [];
  const copies = (b, name, url) => { b.type = 'button'; b.textContent = name; b.onclick = async () => { b.textContent = await copyText(url) ? 'Copied' : 'Could not copy'; setTimeout(() => { b.textContent = name; }, 2000); }; return b; };
  copies($('cp-copy'), 'Copy link', links?.url ?? ''); $('cp-copy').disabled = !links;
  const buttons = far.map(([name, url]) => copies(el('button', 'btn'), name, url));
  if (!buttons.length) {
    const b = el('button', 'btn', 'Invite a helper'); b.type = 'button';
    b.addEventListener('click', () => { $('cp-dialog').close(); $('phone-open').click(); }); buttons.push(b);
  }
  $('cp-far').replaceChildren(el('b', '', 'Somewhere else'), ...buttons);
  $('cp-note').textContent = far.length ? 'Anyone with the link can read the page until the match ends or you stop sharing. Then send a new one.'
    : 'For a phone, a tablet or a caster at home, press Invite a helper and start sharing. Then their link is here.';
}
for (const b of document.querySelectorAll('.cp-open')) b.addEventListener('click', () => { void casterLinks(); $('cp-dialog').showModal(); });
$('cp-close').addEventListener('click', () => $('cp-dialog').close());

// ---------- Pre-show check ----------

const CHECK_MARKS = { ok: ['✓', 'Ready'], warn: ['!', 'Look at this'], bad: ['✕', 'Not ready'], off: ['–', 'Not checked'] };
/** One line of a check: its mark, what it is, and how to put it right. */
function checkRow(i) {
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
}
async function check() {
  const again = $('ck-again');
  if (again.disabled) return;
  again.disabled = true; $('ck-sum').textContent = 'Checking…'; $('ck-sum').dataset.kind = ''; $('ck-list').replaceChildren();
  try {
    const { items } = await setupCall({ method: 'POST', body: '{}' }, '/api/check');
    $('ck-list').replaceChildren(...items.map(checkRow));
    const bad = items.filter((i) => i.state === 'bad').length; const warn = items.filter((i) => i.state === 'warn').length;
    $('ck-sum').textContent = bad ? `${bad} ${bad === 1 ? 'thing is' : 'things are'} not ready${warn ? `, and ${warn} more to look at` : ''}.` : warn ? `Nothing is broken. ${warn} ${warn === 1 ? 'thing' : 'things'} to look at.` : 'Ready for the show.';
    $('ck-sum').dataset.kind = bad ? 'bad' : warn ? 'warn' : 'ok';
    checked = { bad, warn }; if (state) render(state);
  } catch (e) { $('ck-sum').textContent = e.message; $('ck-sum').dataset.kind = 'bad'; }
  finally { again.disabled = false; }
}
$('check-open').addEventListener('click', () => { $('check-dialog').showModal(); void check(); });
$('ck-again').addEventListener('click', check);
$('ck-close').addEventListener('click', () => $('check-dialog').close());

// ---------- Set up OBS ----------

/** Once connected, going on is the next step; before that, setting up is. */
function osButtons(connected) {
  $('os-next').hidden = !connected;
  $('os-go').textContent = connected ? 'Check again' : 'Set up OBS'; $('os-go').classList.toggle('btn-primary', !connected);
}
/** OBS is ready: on to the next thing under Get ready, or to the tour's next step. */
function afterObs(text) {
  $('os-dialog').close();
  if (state?.idle) state = { ...state, obsSet: true }; // before the next state says so
  if (guide.at('obs')) { render(state); guide.next(`${text} `); return; }
  if (document.body.dataset.view !== 'setup') { if (state) render(state); say(text); return; }
  if (state) render(state);
  const next = document.querySelector('#ready li.next'); next?.querySelector('.btn')?.focus();
  say(next ? `${text} Next: ${next.querySelector('b').textContent}.` : text, '', 7000);
}
function sayObsSetup(text, kind) { $('os-sum').textContent = text; $('os-sum').dataset.kind = kind; }
for (const b of document.querySelectorAll('.os-open')) b.addEventListener('click', () => {
  $('os-before').hidden = false; $('os-pass').hidden = true; $('os-list').replaceChildren(); sayObsSetup('', ''); osButtons(false);
  $('os-dialog').showModal(); $('os-go').focus();
});
$('os-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const go = $('os-go'); if (go.disabled) return;
  const password = $('os-pass').hidden ? '' : $('os-password').value;
  go.disabled = true; $('os-list').replaceChildren(); sayObsSetup('Setting up OBS…', '');
  try {
    const { connected, refused, items } = await setupCall({ method: 'POST', body: JSON.stringify(password ? { password } : {}), signal: AbortSignal.timeout(60_000) }, '/api/obs/setup');
    $('os-before').hidden = connected; $('os-list').replaceChildren(...items.map(checkRow));
    const left = items.filter((i) => i.state === 'bad' || i.state === 'warn').length;
    if (connected && !left && $('os-dialog').open) { afterObs('OBS is ready.'); return; }
    if (connected) sayObsSetup(left ? `OBS is set up, but ${left} ${left === 1 ? 'thing needs' : 'things need'} you.` : 'OBS is ready.', left ? 'warn' : 'ok');
    else sayObsSetup(password && refused ? 'OBS refused that password.' : 'OBS is not set up yet.', 'bad');
    $('os-pass').hidden = !refused; if (refused) $('os-password').focus();
    osButtons(connected); if (connected) $('os-next').focus();
  } catch (err) { sayObsSetup(err.name === 'TimeoutError' ? 'OBS took too long. Look at what it has now, then press Set up OBS again.' : err.message, 'bad'); }
  finally { go.disabled = false; }
});
$('os-next').addEventListener('click', () => afterObs('OBS is connected.'));
$('os-close').addEventListener('click', () => $('os-dialog').close());
$('os-dialog').addEventListener('close', () => { $('os-password').value = ''; });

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

// ---------- Teams and series ----------

const SIDES = ['amber', 'sapphire'];
/** The logos in the form, as PNG data URLs; the other fields hold their own values. */
const logos = { amber: null, sapphire: null };
/** The teams' colours in the form. */
const noteColours = () => { for (const side of SIDES) $(`ms-${side}-logo`).parentElement.style.background = colours[side].get() ? readable(colours[side].get()) : ''; $('ms-note').textContent = colourNotes({ amber: colours.amber.get(), sapphire: colours.sapphire.get() }); };
const colours = Object.fromEntries(SIDES.map((side) => [side, colourField($(`ms-${side}-colour`), side, () => noteColours())]));
/** The list of finished games as the open form has it, and whether its sides were swapped: the server swaps its own list. */
let setupGames = []; let setupSwapped = false; let hadGames = false;
const won = (side) => setupGames.filter((g) => g.winner === side).length;
const setupCall = async (init = {}, path = '/api/show') => {
  const res = await fetch(path, { signal: AbortSignal.timeout(8000), ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': init.type ?? 'application/json' } });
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
  for (const side of SIDES) { $(`ms-${side}-name`).value = s[side].name ?? ''; $(`ms-${side}-wins`).value = String(s[side].wins); setLogo(side, s[side].logo); colours[side].set(s[side].colour); }
  noteColours();
  limitWins();
}
const readSetup = () => ({
  bestOf: $('ms-bestof').value ? Number($('ms-bestof').value) : null,
  ...Object.fromEntries(SIDES.map((side) => [side, { name: $(`ms-${side}-name`).value, wins: Number($(`ms-${side}-wins`).value), logo: logos[side], colour: colours[side].get() }])),
});
/** A picture file as a PNG no larger than it is ever shown, whatever kind it was. */
async function logoFrom(file, sizes = [256, 128]) {
  const img = new Image();
  img.src = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(file); });
  await img.decode();
  const w = img.naturalWidth || 256; const h = img.naturalHeight || 256;
  for (const box of sizes) {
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
$('ms-reset').addEventListener('click', () => { const none = { name: null, logo: null, colour: null, wins: 0 }; fillSetup({ bestOf: null, amber: none, sapphire: none, games: [] }); });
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
const NEXT = { ...SCENES, duel: 'Head to head', build: "Player's build" };
const TIMED = ['soon', 'break'];
const HINTS = {
  live: 'The game, with the pieces that are on.', result: 'Say who won first. Putting it on stream is a separate press.',
  soon: 'Team names, logos and the score come from Teams and series under Set up.', break: 'The score comes from Teams and series, the games from Game result.',
  matchup: 'The players fill in once a match has loaded on stream.', winner: 'The games come from Game result.',
  mvp: "From the last game under Game result. The first choice is a suggestion from its stats.", key: 'Their numbers stay as they are when you press Put on stream.',
  builds: "Everyone's items as they are when you press Put on stream.", versus: 'Two players\' items, as they are when you press Put on stream.',
  timeline: 'When each item was bought. What a player had before the observer joined the match has no time.', build: "Shows over the live match for 20 seconds, with the player's items as they are on stream.",
  story: 'The fights and objectives that moved the souls lead most, up to the moment on stream.',
  fight: 'A fight of three kills or more, once it is over on stream. Damage counts only the players who were near.', duel: 'Shows over the live match for 20 seconds, with their numbers as they are on stream.',
};
/** What is on stream, with the countdown's end by this browser's clock. */
let onStream = { scene: 'live', strip: null, match: false, endsAt: null };
const streamLeft = () => (onStream.endsAt === null ? null : Math.max(0, (onStream.endsAt - Date.now()) / 1000));
function renderStream(stage) {
  onStream = { scene: stage.scene, strip: stage.strip ?? null, match: !!stage.match, endsAt: stage.left === null ? null : Date.now() + stage.left * 1000 };
  const replay = !!state?.obs?.replay?.playing;
  $('stream-bar').hidden = !localRoom; $('on-stream').dataset.scene = replay ? 'replay' : stage.scene;
  // Without OBS or a match nothing is on stream yet.
  $('on-stream').hidden = !localRoom || (!!state?.idle && !obsReady(state) && stage.scene === 'live');
  const name = replay ? 'Replay' : SCENES[stage.scene] ?? stage.scene; if ($('st-name').textContent !== name) $('st-name').textContent = name;
  $('st-left').textContent = stage.left === null ? '' : stage.left > 0 ? countdown(stage.left) : 'Time is up';
  $('st-more').hidden = stage.left === null;
  $('st-names').disabled = stage.scene !== 'live'; $('st-names').dataset.casters = stage.casters; $('st-names').setAttribute('aria-pressed', String(!!stage.names));
  for (const kind of ['lead', 'duel', 'build']) { $(`st-${kind}`).disabled = stage.scene !== 'live' || !stage.match; $(`st-${kind}`).setAttribute('aria-pressed', String(stage.strip === kind)); }
  $('st-back').disabled = stage.scene === 'live';
  drawNow(); takeAuto(stage.auto);
}
const putOn = async (body) => renderStream(await setupCall({ method: 'POST', body: JSON.stringify(body) }, '/api/scene'));

/** Those that lie over the live match, and those with a choice of players. */
const STRIPS = ['duel', 'build']; const BUILDS = ['builds', 'versus', 'timeline', 'build'];
let picked = 'live'; let sceneShow = null; let lineup = null; let seen = null; let pool = null; let builds = null; let fights = []; const drawPreview = sceneStage($('sd-stage')); const drawOver = overStage($('sd-over'));
const typedMinutes = () => ($('sd-minutes').value === '' ? null : Number($('sd-minutes').value));
let putting = false;
const shown = () => localRoom && document.body.dataset.view === 'stream' && !document.hidden;
const toWidth = (stage, box) => { stage.style.transform = `scale(${box.clientWidth / 1920})`; };
heroPictures({ $, setupCall });
matchReport({ $, setupCall, bench: $('rp-bench') });
yourLook({ $, setupCall, logoFrom, current: () => ({ lineup }), toWidth });
const storyNow = () => (seen ? seen.story : sceneShow?.story);

// ---------- Automatic show (autoShow.ts) ----------

let auto = null; let autoAt = 0; let allScenes = false; let autoWait = false;
/** Scenes shows the running order. All scenes brings the usual page back while the show goes on. */
const showView = () => !!auto?.on && !allScenes;
const teamNames = () => Object.fromEntries(SIDES.map((s) => [s, sceneShow?.[s].name ?? (s === 'amber' ? 'Amber' : 'Sapphire')]));
/** The status with its countdown brought up to this moment. */
const autoNow = () => { const gone = (Date.now() - autoAt) / 1000; const n = auto.next; return n && n.left !== null && auto.mode === 'run' ? { ...auto, next: { ...n, left: Math.max(0, n.left - gone) } } : auto; };
function takeAuto(a) {
  if (!a || !localRoom) return;
  const was = showView(); auto = a; autoAt = Date.now();
  if (!a.on) allScenes = false;
  if (was !== showView()) { for (const f of [...ORDER, ...ROWS]) f.is = ''; }
  renderAuto(); if (showView() || was) preview();
}
async function autoDo(what) {
  if (autoWait) return;
  autoWait = true; renderAuto();
  const scene = auto.next?.scene;
  const body = what === 'yes' ? { auto: 'go', scene } : SIDES.includes(what) ? { auto: 'won', side: what } : { auto: what, scene };
  try { await putOn(body); void askGames(); return true; } catch (e) { say(e.message, 'bad'); return false; }
  // The next button takes this one's place: a double press must not reach it.
  finally { setTimeout(() => { autoWait = false; renderAuto(); }, 600); }
}
const LOOKS = { hold: 'btn-alert', on: 'btn-go', yes: 'btn-go', amber: 'win-amber', sapphire: 'win-sapphire' };
function fillAuto(box, v) {
  const set = (q, text) => { const n = box.querySelector(q); if (n && n.textContent !== text) n.textContent = text; };
  const bar = box.id === 'auto-bar';
  box.dataset.look = v.look; box.style.setProperty('--part', v.part ?? 0);
  set('.au-title', bar && v.num ? `${v.title} ${v.num}${v.unit === 'minutes' ? '' : ` ${v.unit}`}` : v.title); set('.au-num', v.num ?? ''); set('.au-text', bar || !v.num ? v.text : v.unit);
  const list = box.querySelector('.au-buttons'); const buttons = bar ? [...v.buttons, ['stop', 'Stop show']] : v.buttons; const is = JSON.stringify(buttons);
  if (list.dataset.is !== is) {
    list.dataset.is = is; const had = document.activeElement?.closest?.('.au-buttons') === list;
    list.replaceChildren(...buttons.map(([id, label]) => { const b = el('button', `btn ${LOOKS[id] ?? ''}`, label); b.type = 'button'; b.dataset.auto = id; b.addEventListener('click', () => void autoDo(id)); return b; }));
    if (had) list.firstChild?.focus();
  }
  for (const b of list.children) b.disabled = autoWait;
}
function renderAuto() {
  if (!auto) return;
  const view = document.body.dataset.view; const on = auto.on; const v = on ? autoView(autoNow(), onStream.scene, SCENES, teamNames()) : null;
  // Elsewhere only when something is about to change or waits for an answer.
  $('auto-bar').hidden = !on || (view === 'stream' ? !allScenes : v.look === 'wait');
  $('stream-bar').classList.toggle('in-show', showView());
  $('auto-panel').hidden = !showView(); $('au-order').hidden = !showView(); $('au-stop').hidden = $('au-view').hidden = !on;
  const texts = [['au-view', allScenes ? 'Show order' : 'All scenes'], ['au-open', on ? 'Settings' : 'Automatic show'], ['show-h', showView() ? 'Show order' : 'Scenes']];
  for (const [id, t] of texts) if ($(id).textContent !== t) $(id).textContent = t;
  if (v) { fillAuto($('auto-bar'), v); fillAuto($('auto-panel'), v); }
  if (showView()) renderOrder();
  if ($('auto-dialog').open) renderSteps();
}
setInterval(() => { if (auto?.on && !document.hidden) renderAuto(); }, 250);

/** Small pictures of scenes: what each would show now. One at a time, and again after 20 s, like the tiles. */
let ORDER = []; let ROWS = []; let framesTimer;
function frame(scene) {
  const pic = el('span', 'tile-pic'); pic.setAttribute('aria-hidden', 'true'); pic.inert = true;
  const root = el('span', scene === 'live' ? 'tile-game' : 'tile-stage'); pic.append(root);
  return { pic, scene, root, draw: scene === 'live' ? null : sceneStage(root), at: 0, is: '' };
}
function drawFrames() {
  if (framesTimer === undefined && sceneShow && shown()) framesTimer = setTimeout(nextFrame, 60);
}
function nextFrame() {
  framesTimer = undefined;
  if (!sceneShow || !shown()) return;
  const all = [...($('auto-dialog').open ? ROWS : []), ...(showView() ? ORDER : [])];
  const typed = JSON.stringify([sceneShow.event, sceneShow.round, sceneShow.amber, sceneShow.sapphire, sceneShow.bestOf, sceneShow.games, sceneShow.casters, sceneShow.brand, seen?.ended]);
  const f = all.find((x) => x.draw && x.pic.clientWidth && (x.is !== typed + x.pic.clientWidth || Date.now() - x.at > TILE_MS));
  if (!f) return;
  const show = foresee(f.scene);
  toWidth(f.root, f.pic); f.draw(show ? f.scene : 'live', show, TIMED.includes(f.scene) ? auto.settings.steps[f.scene].sec : null, show ? versionOf(f.scene, show) : '');
  f.pic.classList.toggle('empty', !show); f.at = Date.now(); f.is = typed + f.pic.clientWidth;
  framesTimer = setTimeout(nextFrame, 60);
}
/** What the show would put on for a scene: with the game that just ended and the players its stats suggest. Null while there is nothing to show. */
function foresee(scene) {
  if (scene === 'live') return null;
  const show = { ...sceneShow, lineup, story: storyNow() };
  if (seen?.ended && seen.winner && !seen.recorded && auto.step === 'live') {
    show.games = [...(show.bestOf === null ? [] : show.games), { winner: seen.winner, time: seen.time, stats: { amber: seen.amber, sapphire: seen.sapphire }, mvp: null }];
    if (show.bestOf !== null) show[seen.winner] = { ...show[seen.winner], wins: show[seen.winner].wins + 1 };
  }
  const g = show.games.at(-1);
  // During a match the last game's result would read as this one's.
  if (['result', 'mvp', 'story'].includes(scene) && !(g && ['result', 'mvp', 'story', 'break', 'winner', 'live'].includes(auto.step) && (auto.step !== 'live' || seen?.ended))) return null;
  if (scene === 'story') return show.story?.marks.some((m) => m.top) ? show : null;
  if (scene === 'winner') return seriesWinner(show) ? show : null;
  if (scene === 'mvp') { if (!g.stats) return null; show.games = [...show.games.slice(0, -1), { ...g, mvp: g.mvp ?? { side: g.winner, player: bestPlayer(g.stats[g.winner].players) } }]; }
  if (scene === 'key') { if (!pool?.amber.players.length || !pool.sapphire.players.length) return null; show.key = { time: pool.time, ...Object.fromEntries(SIDES.map((s) => [s, pool[s].players[bestPlayer(pool[s].players)]])) }; }
  return show;
}
/** The right picture during the show. */
function previewNext() {
  const scene = auto.next?.scene; const name = scene ? SCENES[scene] : 'Nothing more';
  if ($('sd-name').textContent !== name) $('sd-name').textContent = name;
  const show = scene && sceneShow ? foresee(scene) : null;
  $('sd-game').hidden = !!show; $('sd-game').textContent = !scene ? 'The series is won' : scene === 'live' ? 'The game, with the overlay' : 'Fills in when the game is over';
  if (!shown()) return;
  for (const id of ['sd-stage', 'sd-over']) toWidth($(id), $('sd-preview'));
  drawOver(null, sceneShow); drawPreview(show ? scene : 'live', show, TIMED.includes(scene) ? auto.settings.steps[scene].sec : null, show ? versionOf(scene, show) : '');
}
function renderOrder() {
  const list = $('au-order'); const is = JSON.stringify(auto.order.map((s) => s.scene));
  if (list.dataset.is !== is) {
    list.dataset.is = is; list.style.setProperty('--n', auto.order.length);
    ORDER = auto.order.map(({ scene }) => { const f = frame(scene); f.li = el('li'); f.li.append(el('span', 'au-when'), f.pic, el('span', 'au-name', SCENES[scene]), el('span', 'au-for')); return f; });
    list.replaceChildren(...ORDER.map((f) => f.li));
  }
  const left = autoNow().next?.left;
  auto.order.forEach((s, i) => {
    const { li } = ORDER[i]; li.dataset.is = s.is; if (s.is === 'now') li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    const say = s.is === 'done' ? 'Done' : s.is === 'missed' ? 'Left out' : s.is === 'now' ? (left > 0 && auto.mode === 'run' ? `${autoLength(Math.ceil(left))} left` : 'On stream') : s.by === 'series' ? 'Stays on' : autoLength(s.sec);
    for (const [q, t] of [['.au-when', autoWhen(s.by)], ['.au-for', say]]) if (li.querySelector(q).textContent !== t) li.querySelector(q).textContent = t;
  });
  drawFrames();
}

const saveAuto = async (settings) => { $('au-error').textContent = ''; try { await putOn({ auto: 'set', settings }); } catch (e) { $('au-error').textContent = e.message; } };
function renderSteps() {
  const { steps, after, ask } = auto.settings; const list = $('au-steps'); const order = ['soon', 'matchup', 'key', 'live', ...after, 'break', 'winner']; const is = order.join();
  $('au-ask').setAttribute('aria-pressed', String(ask)); $('au-start').hidden = auto.on;
  if (list.dataset.is !== is) {
    const had = document.activeElement?.dataset?.move ? [document.activeElement.closest('li')?.dataset.scene, document.activeElement.dataset.move] : null;
    list.dataset.is = is;
    ROWS = order.map((scene) => {
      const f = frame(scene); const li = f.li = el('li'); li.dataset.scene = scene; const name = SCENES[scene];
      const when = scene === after[0] ? '6 s after the Patron falls' : after.includes(scene) ? `After ${SCENES[after[after.indexOf(scene) - 1]]}`
        : { soon: 'You press Start show', matchup: 'Players are on stream, before 2:00', key: 'After Match-up', live: 'Then, or at once if joined later', break: 'More games to play', winner: 'The series is won' }[scene];
      const words = el('div', 'au-words'); words.append(el('b', '', name), el('small', '', when));
      const button = (cls, text, label, click) => { const b = el('button', `btn ${cls}`, text); b.type = 'button'; b.setAttribute('aria-label', label); b.addEventListener('click', click); return b; };
      const time = el('div', 'au-time'); const step = TIMED.includes(scene) ? 60 : 5; const most = TIMED.includes(scene) ? 7200 : 600;
      const add = (n) => () => { const now = auto.settings.steps[scene].sec; void saveAuto({ steps: { [scene]: { sec: Math.min(most, Math.max(step, now + n)) } } }); };
      if (scene === 'live' || scene === 'winner') time.append(el('span', '', scene === 'live' ? 'Whole game' : 'Stays on'));
      else time.append(button('', '−', `${name}: shorter`, add(-step)), el('output'), button('', '+', `${name}: longer`, add(step)));
      const move = el('div', 'au-move');
      if (after.includes(scene)) for (const [by, sign, word] of [[-1, '↑', 'earlier'], [1, '↓', 'later']]) {
        const b = button('', sign, `${name}: ${word}`, () => { const a = [...auto.settings.after]; const i = a.indexOf(scene); [a[i], a[i + by]] = [a[i + by], a[i]]; void saveAuto({ after: a }); });
        b.dataset.move = word; b.disabled = !after[after.indexOf(scene) + by]; move.append(b);
      }
      const on = scene === 'live' ? el('span', 'au-always', 'Always') : button('au-on', '', name, () => void saveAuto({ steps: { [scene]: { on: !auto.settings.steps[scene].on } } }));
      li.append(f.pic, words, move, time, on); return f;
    });
    list.replaceChildren(...ROWS.map((f) => f.li));
    if (had) list.querySelector(`[data-scene="${had[0]}"] [data-move="${had[1]}"]:enabled, [data-scene="${had[0]}"] [data-move]:enabled`)?.focus();
  }
  for (const { scene, li } of ROWS) {
    const s = steps[scene]; if (!s) continue;
    li.classList.toggle('off', !s.on); const on = li.querySelector('.au-on'); on.setAttribute('aria-pressed', String(s.on)); on.textContent = s.on ? 'On' : 'Off';
    const o = li.querySelector('output'); if (o) o.textContent = autoLength(s.sec);
  }
  drawFrames();
}
$('au-open').addEventListener('click', () => { $('au-error').textContent = ''; $('auto-dialog').showModal(); renderAuto(); });
$('au-close').addEventListener('click', () => $('auto-dialog').close());
$('au-ask').addEventListener('click', () => void saveAuto({ ask: !auto.settings.ask }));
$('au-start').addEventListener('click', async () => {
  $('au-error').textContent = '';
  try { await putOn({ auto: 'start' }); $('auto-dialog').close(); void askGames(); } catch (e) { $('au-error').textContent = e.message; }
});
$('au-stop').addEventListener('click', () => void autoDo('stop'));
$('au-view').addEventListener('click', () => { allScenes = !allScenes; renderAuto(); preview(); drawTiles(); });

/** Why a scene can't go on stream yet; empty when it can. */
function lacks(scene) {
  if (!sceneShow || scene === 'live') return '';
  if (scene === 'casters') return readCasters().some((c) => c.name) ? '' : "Type the casters' names, and they show here.";
  if (scene === 'result') return sceneShow.games.length ? '' : 'Confirm who won, and the result shows here.';
  if (scene === 'winner') return sceneShow.bestOf === null ? 'Choose the series length under Set up, Teams and series, first.' : seriesWinner(sceneShow) ? '' : 'Nobody has won the series yet.';
  if (scene === 'mvp') return mvpGame() ? '' : "Confirm a game with its players' stats under Game result first.";
  if (BUILDS.includes(scene) && !hasBuilds()) return 'Nobody has bought an item in a match shown here yet.';
  if (scene === 'timeline' && !builds[onePick().side][onePick().player]?.items.some((i) => i.known)) return "This player hasn't bought anything since the observer joined the match.";
  if (scene === 'fight') return fightPick() ? '' : 'No fight of three kills or more has been on stream yet.';
  if (scene === 'story') return storyNow()?.marks.some((m) => m.top) ? '' : 'Nothing has moved the souls lead yet.';
  if (STRIPS.includes(scene) && !(onStream.scene === 'live' && onStream.match)) return 'This shows over the live match. Put Live match on during a match first.';
  if ((scene === 'key' || scene === 'duel') && !(pool?.amber.players.length && pool.sapphire.players.length)) return 'Choose the players once a match has been shown.';
  return '';
}

function preview() {
  if (showView()) return previewNext();
  if ($('sd-name').textContent !== NEXT[picked]) $('sd-name').textContent = NEXT[picked];
  $('sd-fields').hidden = picked === 'live' || picked === 'result'; $('gr').hidden = picked !== 'result';
  $('sd-timer').hidden = !TIMED.includes(picked); $('sd-hint').textContent = HINTS[picked] ?? '';
  $('sd-casters').hidden = $('sd-facts').hidden = picked !== 'casters';
  const casters = readCasters().filter((c) => c.name);
  if (picked === 'casters') $('sd-hint').textContent = camHint(casters);
  $('sd-mvp').hidden = picked !== 'mvp'; $('sd-key').hidden = !['key', 'duel', 'versus'].includes(picked); $('sd-one').hidden = picked !== 'timeline' && picked !== 'build'; $('sd-fight').hidden = picked !== 'fight'; $('sd-words').hidden = picked === 'fight' || STRIPS.includes(picked) || BUILDS.includes(picked);
  const story = storyNow();
  const missing = picked === 'live' && sceneShow ? 'The game, with the overlay' : lacks(picked);
  $('sd-game').hidden = !missing; $('sd-game').textContent = missing;
  const again = !STRIPS.includes(picked) && picked === onStream.scene;
  $('sd-put').disabled = putting || !sceneShow || (picked === 'live' ? again : !!missing);
  { const say = !again ? 'Put on stream' : picked === 'live' ? 'On stream' : 'Update on stream'; if ($('sd-put-text').textContent !== say) $('sd-put-text').textContent = say; }
  drawTiles();
  if (!sceneShow) return;
  if (!shown()) return; // names are measured, so nothing is drawn while the tab is away
  for (const id of ['sd-stage', 'sd-over']) toWidth($(id), $('sd-preview'));
  const show = showFor(picked, missing);
  const own = !missing && picked === 'build' ? onePick() : null;
  const duel = !missing && picked === 'duel' ? keyPick() : null;
  drawOver(own ? { kind: 'build', side: own.side, player: builds[own.side][own.player] } : duel && { kind: 'duel', time: pool.time, amber: pool.amber.players[duel.amber], sapphire: pool.sapphire.players[duel.sapphire], kills: { amber: pool.amber.kills, sapphire: pool.sapphire.kills } }, show);
  const min = typedMinutes();
  drawPreview(missing || duel || own ? 'live' : picked, show, min > 0 ? min * 60 : null, versionOf(picked, show));
}

/** What a scene would show if it went on stream now, with what is typed. */
function showFor(scene, missing) {
  const show = { ...sceneShow, lineup, casters: readCasters().filter((c) => c.name), story: storyNow(), event: $('sd-event').value.trim() || null, round: $('sd-round').value.trim() || null };
  if (missing) return show;
  if (scene === 'mvp') show.games = [...show.games.slice(0, -1), { ...mvpGame(), mvp: mvpPick() }];
  if (scene === 'key') { const k = keyPick(); show.key = { time: pool.time, amber: pool.amber.players[k.amber], sapphire: pool.sapphire.players[k.sapphire] }; }
  if (BUILDS.includes(scene)) show.builds = { ...builds, versus: keyPick(), one: onePick() };
  if (scene === 'fight') show.fight = fightPick();
  return show;
}
/** Another version is drawn anew, so only what the scene shows counts. */
const versionOf = (scene, show) => JSON.stringify([show.event, show.round, show.amber, show.sapphire, show.bestOf, show.games, show.brand, { matchup: show.lineup, key: show.key, casters: show.casters, story: show.story, fight: show.fight }[scene] ?? (BUILDS.includes(scene) && show.builds)]) + sceneShow.opened;

/** The picture on each button: what that scene would show, redrawn at most every 20 s and one at a time, since a match goes on beside it. */
const TILES = [...document.querySelectorAll('.tile')].map((b) => {
  const scene = b.dataset.pick; const root = b.querySelector('.tile-stage'); const mark = el('span', 'tile-mark');
  mark.innerHTML = `<svg><use href="#i-${['casters', 'result'].includes(scene) ? 'ask' : 'wait'}"/></svg>`; mark.hidden = true;
  b.querySelector('.tile-pic').append(mark);
  return { b, scene, root, mark, draw: root && sceneStage(root), at: 0, is: '' };
});
const TILE_MS = 20_000; let tileTimer;
function drawTiles() {
  for (const { b, scene, mark, root } of TILES) {
    const why = lacks(scene); const air = scene === onStream.scene;
    b.setAttribute('aria-pressed', String(scene === picked)); b.classList.toggle('on-air', air); b.querySelector('.tile-air').hidden = !air;
    mark.hidden = !why; if (root) root.hidden = !!why; b.classList.toggle('waits', !!why); if (b.title !== why) b.title = why;
  }
  if (tileTimer === undefined && sceneShow && shown() && !showView()) tileTimer = setTimeout(nextTile, 60);
}
function nextTile() {
  tileTimer = undefined;
  if (!sceneShow || !shown() || showView()) return;
  // What the crew typed or confirmed shows at once; the match's own numbers can wait.
  const typed = JSON.stringify([sceneShow.event, sceneShow.round, sceneShow.amber, sceneShow.sapphire, sceneShow.bestOf, sceneShow.games.length, sceneShow.casters, sceneShow.brand]);
  const t = TILES.find((x) => x.draw && !lacks(x.scene) && (x.is !== typed || Date.now() - x.at > TILE_MS));
  if (!t) return;
  toWidth(t.root, t.root.parentElement);
  const show = showFor(t.scene, ''); t.draw(t.scene, show, minutes[t.scene] ? Number(minutes[t.scene]) * 60 : null, versionOf(t.scene, show));
  t.at = Date.now(); t.is = typed;
  tileTimer = setTimeout(nextTile, 60);
}

/** The screen on the left: over a live match the pieces to press, else the scene as viewers see it. */
const drawStage = sceneStage($('now-stage')); let nowShow = null;
function drawNow() {
  const live = onStream.scene === 'live'; const name = SCENES[onStream.scene] ?? onStream.scene;
  if ($('now-name').textContent !== name) $('now-name').textContent = name;
  $('now-left').textContent = $('st-left').textContent;
  $('now-screen').dataset.scene = live ? 'live' : 'full'; $('now-screen').dataset.strip = onStream.strip ?? '';
  $('now-strip').hidden = !live || !onStream.strip; $('now-strip').textContent = { ...NEXT, lead: 'Souls lead' }[onStream.strip] ?? '';
  $('now-none').hidden = !live || onStream.match;
  if (!shown()) return;
  toWidth($('now-stage'), $('now-screen'));
  drawStage(live || !nowShow ? 'live' : onStream.scene, nowShow, streamLeft(), nowShow && JSON.stringify(nowShow));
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
  // The match goes on; what the person typed stays.
  nowShow = { ...r.show, lineup: r.lineup };
  sceneShow = { ...r.show, opened: sceneShow?.opened ?? Date.now() }; lineup = r.lineup; seen = r.seen; pool = r.pool; builds = r.builds ?? null; fights = r.fights ?? [];
  renderGames(); renderPlayers(); fillWords(r.show); preview(); drawNow();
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
/** The event, the round and the casters follow what is saved until the person types; putting a scene on saves them. */
let typedWords = false; let typedCasters = false;
function fillWords(show) {
  if (!typedWords) { $('sd-event').value = show.event ?? ''; $('sd-round').value = show.round ?? ''; }
  if (!typedCasters) fillCasters(show.casters);
}
async function askGames() {
  if (!shown()) return;
  const was = sceneShow;
  // Not over a change made while this was on its way.
  try { const r = await setupCall({}, '/api/game'); if (sceneShow === was) takeGames(r); if (!was) $('sd-error').textContent = ''; }
  catch (e) { if (!sceneShow) $('sd-error').textContent = e.message; }
}
setInterval(askGames, 2000);
/** Minutes to start from, for each scene; the last typed ones after that. */
const minutes = { live: '', soon: '10', casters: '', matchup: '', key: '', break: '5', result: '', story: '', fight: '', builds: '', versus: '', timeline: '', mvp: '', winner: '', duel: '', build: '' };
function pick(scene) {
  if (scene === picked) return;
  minutes[picked] = $('sd-minutes').value; picked = scene; $('sd-minutes').value = minutes[scene]; $('sd-error').textContent = '';
  // The list of players starts on the hero on camera at this moment.
  if (['timeline', 'build'].includes(scene)) delete $('sd-one-who').dataset.is;
  if (scene === 'result') typedTime = typedStats = false;
  if (sceneShow) { renderGames(); renderPlayers(); }
  preview();
}
for (const { b, scene } of TILES) b.addEventListener('click', () => pick(scene));
for (const id of ['sd-minutes', 'sd-event', 'sd-round', 'sd-mvp-who', 'sd-one-who', 'sd-key-amber', 'sd-key-sapphire']) $(id).addEventListener('input', preview);
$('sd-casters').addEventListener('input', preview);
for (const id of ['sd-event', 'sd-round']) $(id).addEventListener('input', () => { typedWords = true; });
$('sd-casters').addEventListener('input', () => { typedCasters = true; });
$('st-names').addEventListener('click', (e) => {
  if (e.currentTarget.dataset.casters === '0') { pick('casters'); $('sd-casters').querySelector('input').focus(); return; }
  putOn({ names: e.currentTarget.getAttribute('aria-pressed') !== 'true' }).catch((err) => addLog(`not changed: ${err.message}`, 'bad'));
});
/** Pressed again, it goes. */
const strip = (body) => putOn(body).catch((err) => addLog(`not changed: ${err.message}`, 'bad'));
$('st-lead').addEventListener('click', (e) => strip({ strip: e.currentTarget.getAttribute('aria-pressed') === 'true' ? null : 'lead' }));
for (const kind of STRIPS) $(`st-${kind}`).addEventListener('click', (e) => { if (e.currentTarget.getAttribute('aria-pressed') === 'true') strip({ strip: null }); else pick(kind); });
new ResizeObserver(() => { preview(); drawNow(); for (const t of TILES) if (t.root) toWidth(t.root, t.root.parentElement); }).observe($('stream-bar'));
// Enter in a field must not put a scene on stream.
$('scene-form').addEventListener('submit', (e) => e.preventDefault());
$('sd-put').addEventListener('click', async () => {
  $('sd-error').textContent = ''; putting = true; $('sd-put').disabled = true;
  const min = typedMinutes(); const sent = picked;
  try {
    await putOn(picked === 'duel' ? { strip: 'duel', key: keyPick() } : picked === 'build' ? { strip: 'build', one: onePick() } : picked === 'live' ? { scene: 'live' } : { scene: picked, seconds: min === null || !TIMED.includes(picked) ? null : min * 60, event: $('sd-event').value, round: $('sd-round').value,
      ...(picked === 'mvp' ? { mvp: mvpPick() } : picked === 'key' ? { key: keyPick() } : picked === 'versus' ? { versus: keyPick() } : picked === 'timeline' ? { one: onePick() } : picked === 'fight' ? { fight: fightPick()?.t } : picked === 'casters' ? { casters: readCasters() } : {}) });
    // What was typed is saved with a scene now. An answer asked for before that would bring the old words back.
    if (sent !== 'live' && !STRIPS.includes(sent)) { typedWords = false; if (sent === 'casters') typedCasters = false; }
    sceneShow = { ...sceneShow };
    void askGames();
  } catch (err) { $('sd-error').textContent = err.message; say(err.message, 'bad'); } finally { putting = false; preview(); }
});
$('st-back').addEventListener('click', () => { putOn({ scene: 'live' }).then(preview).catch((e) => addLog(`not changed: ${e.message}`, 'bad')); });
for (const b of document.querySelectorAll('button[data-view="stream"]')) b.addEventListener('click', () => { preview(); drawNow(); void askGames(); });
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
  if (kind === 'bad') say(line, 'bad');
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
  // Auto camera: the director drives freely again, so the lock goes too (on the terminal they're separate commands).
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
  if (e.target.closest('input, textarea, select, dialog') || $('room').hidden || !token) return;
  if (e.key === '/') { e.preventDefault(); setView('log'); return; }
  if (state?.idle || guide.on) return;
  const b = document.querySelector(`button[data-key="${CSS.escape(e.key.toLowerCase())}"]`);
  if (b && !b.hidden && !b.disabled) { e.preventDefault(); press(b); }
});

connect();
