// The launcher window: starts the observer (observer.exe start --app, through the Rust side) and shows it as steps, the
// observer's questions, and while the spectator runs, its state in one big panel with tiles and commands under it (the Now
// tab). What it did is in the Activity tab, every line it printed in the Full log tab. Everything the observer prints is shown as text (textContent), never as markup.
import { Activity, choiceIcon, choiceParts, questionCard } from './activity.js';
import { mountUpdater } from './updater.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const MAX_LINES = 4000; // the full log
const MAX_ROWS = 500;   // the activity list
const STEP_NAME = { 1: 'live-events', 2: 'Deadlock', 3: 'Match', 4: 'Spectate' };
const STEP_SUB = { 1: 'Reads the match broadcast', 2: 'Console check', 3: 'Which one to follow', 4: 'Camera and control room' };
const STEP_BUSY = { 0: 'Starting', 1: 'Starting live-events', 2: 'Checking Deadlock', 3: 'Getting the match', 4: 'Starting the spectator' };
/** A question whose words are only the step's title. */
const STEP_ASKS = { 3: 'Which match should it follow?' };
const CAMERA = {
  checking: ['Checking the roster', 'feed', 'checking the roster'], driving: ['Driving the camera', 'ok', 'driving the camera'],
  holding: ['Holding the camera', 'warn', 'holding the camera'], paused: ['Paused', 'warn', 'paused, the camera is yours'],
};
const HOLD = {
  roster: 'Checking the roster', late: 'Telemetry is late', telemetry: 'No telemetry yet', link: 'Waiting for the console',
  sync: 'No broadcast timing', stalled: 'Telemetry stalled', director: 'The director waits', operator: 'Paused', target: "Hero not found",
};

let run = null;        // the run whose lines are shown
let roomUrl = null;    // the control room's address, once the spectator has one
let roomOpened = null; // the address the room window was last opened at
let asking = null;     // the question waiting for an answer
let quitAt = -1;       // the question's "Quit" choice, shown apart
let step = 0;          // the step the observer is on
let activity = new Activity();
let runningSince = null;
let clockTimer = null;
let camera = null;      // the camera's state in the newest status: driving, holding, paused or checking
let stopAsked = false; // Stop was pressed: how the run ends is then no problem
let statusAt = 0;      // when the newest status came
let following = false;  // it follows this PC's client, so it waits between matches
let lastError = '';    // the newest line on the observer's error output, for the panel when the run fails
const lines = [];                // the full log's lines (for the paragraph a question follows)
const keyed = new Map();         // rows that replace each other, by key
const counts = { all: 0, camera: 0, feed: 0, problems: 0, other: 0 };

const hhmmss = () => new Date().toTimeString().slice(0, 8);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function icon(name) {
  const s = document.createElementNS(SVG, 'svg'); s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVG, 'use'); u.setAttribute('href', `#i-${name}`); s.append(u);
  return s;
}
function show(card) {
  for (const id of ['idle', 'busy', 'ask']) $(id).hidden = id !== card;
  document.body.toggleAttribute('data-asking', card === 'ask');
}
function setPhase(p) { document.body.dataset.phase = p; }
/** A text that comes once a second is written only when it changed, so screen readers don't repeat it. */
function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
function setState(kind, text) { $('state').dataset.state = kind; setText($('state-text'), text); }
/** The start panel: before the first run, or how the last one ended. */
function startPanel(tone, eyebrow, title, text) {
  $('idle').dataset.tone = tone;
  $('idle-eyebrow').textContent = eyebrow;
  $('idle-title').textContent = title;
  $('idle-text').textContent = text;
  $('why-btn').hidden = tone !== 'bad' || !rowsBox.childElementCount;
}

// ---------- Steps ----------

const stepNode = (n) => document.querySelector(`.step[data-step="${n}"]`);
function setStep(n, state, sub) {
  const node = stepNode(n);
  if (!node) return;
  if (state) node.dataset.state = state;
  if (sub !== undefined) node.querySelector('.sub').textContent = sub;
}
function resetSteps() { step = 0; for (const n of [1, 2, 3, 4]) setStep(n, 'pending', STEP_SUB[n]); }
function toStep(n) {
  for (let i = 1; i < n; i++) if (stepNode(i).dataset.state !== 'done') setStep(i, 'done');
  setStep(n, 'current');
  step = n;
}
const stepLabel = () => (step ? `Step ${step} of 4: ${STEP_NAME[step]}` : 'Starting');

// ---------- The full log ----------

const logBox = $('log');
function addLog(text, cls) {
  const atEnd = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
  const line = el('div', cls ? `l ${cls}` : 'l', text);
  logBox.append(line);
  while (logBox.childElementCount > MAX_LINES) logBox.firstElementChild.remove();
  if (atEnd) logBox.scrollTop = logBox.scrollHeight;
  lines.push({ text, cls });
  if (lines.length > MAX_LINES) lines.shift();
}

// ---------- Activity ----------

const rowsBox = $('rows');
function renderRow(node, r) {
  node.className = 'row';
  node.dataset.group = r.group;
  node.dataset.tone = r.tone;
  node.title = r.detail ? `${r.title}\n${r.detail}` : r.title;
  const ico = el('span', 'ico'); ico.append(icon(r.icon));
  const txt = el('div', 'txt'); txt.append(el('div', 't', r.title));
  if (r.detail) txt.append(el('div', 'd', r.detail));
  const parts = [ico, txt];
  if (r.tag) parts.push(el('code', 'tag', r.tag));
  parts.push(el('time', '', r.time));
  node.replaceChildren(...parts);
}
function showCounts() {
  for (const n of document.querySelectorAll('[data-count]')) n.textContent = String(counts[n.dataset.count]);
  const p = counts.problems;
  $('tab-problems').hidden = !p;
  $('tab-activity').setAttribute('aria-label', p ? `Activity, ${p} problem${p === 1 ? '' : 's'}` : 'Activity');
  $('tab-problems').replaceChildren(String(p), el('span', '', ` problem${p === 1 ? '' : 's'}`));
}
/** The newest row, in one line under the Now tab. */
function showNewest(r) {
  const n = $('newest');
  n.hidden = !r;
  if (!r) return;
  n.dataset.tone = r.tone;
  n.querySelector('time').textContent = r.time;
  n.querySelector('.t').textContent = r.detail ? `${r.title}: ${r.detail}` : r.title;
}
function addRow(r) {
  $('empty').hidden = true;
  const old = r.key ? keyed.get(r.key) : null;
  if (old?.isConnected) {
    counts[old.dataset.group]--; counts[r.group]++;
    renderRow(old, r);
  } else {
    const node = el('div');
    renderRow(node, r);
    rowsBox.prepend(node);
    if (r.key) keyed.set(r.key, node);
    counts.all++; counts[r.group]++;
    while (rowsBox.childElementCount > MAX_ROWS) {
      const gone = rowsBox.lastElementChild;
      counts.all--; counts[gone.dataset.group]--;
      gone.remove();
    }
  }
  showCounts();
  showNewest(r);
  if (!$('busy').hidden) busyShows(r);
}
function clearRows() {
  rowsBox.replaceChildren();
  keyed.clear();
  for (const k of Object.keys(counts)) counts[k] = 0;
  showCounts();
  showNewest(null);
  $('empty').hidden = false;
}
const you = (title, detail) => addRow({ icon: 'you', tone: 'plain', group: 'other', title, detail, tag: '', key: '', time: hhmmss() });

/** The busy card: the step at work, and the newest thing it did. */
function busyShows(r) {
  $('busy-step').textContent = stepLabel();
  $('busy-title').textContent = STEP_BUSY[step] ?? 'Working';
  $('busy-text').textContent = r ? (r.detail ? `${r.title}: ${r.detail}` : r.title) : '';
}
function busy() {
  show('busy');
  busyShows(null);
  const newest = rowsBox.firstElementChild;
  if (newest) $('busy-text').textContent = newest.title.replace('\n', ': ');
}

// Learn what a row says about the steps and the run.
function learn(r) {
  if (r.title === 'live-events running') setStep(1, null, `Running at ${r.detail}`);
  else if (r.title === "Deadlock's console answers" && step === 2) setStep(2, null, 'Console open');
  else if (r.title === 'Recording the match') $('m-rec').hidden = false;
}

// ---------- Questions ----------

/** What the question follows: the paragraph since the last blank line, answer or step; or only the step's title. */
function paragraph() {
  const said = [];
  for (let i = lines.length - 1; i >= 0 && said.length < 8; i--) {
    const { text, cls } = lines[i];
    const t = text.trim();
    if (cls === 'step') { if (!said.length) return { step: t.replace(/^\d\/3\s+/, ''), text: '' }; break; }
    if (!t || cls === 'you') { if (said.length) break; continue; }
    if (cls === 'stream' || cls === 'err') continue;
    said.unshift(t);
  }
  // A line that only names a folder or file isn't the question.
  return { step: null, text: said.filter((t) => !/^(Deadlock|Settings): /.test(t)).join(' ') };
}

/** `text` with its "quoted" commands and options as code. */
function rich(node, text) {
  node.replaceChildren();
  const parts = text.split(/"([^"]+)"/);
  parts.forEach((p, i) => {
    if (i % 2 === 0) { if (p) node.append(p); return; }
    if (/^[-:!]|^exec |^playcast /.test(p)) node.append(el('code', '', p));
    else node.append(`"${p}"`);
  });
}

function card(title, body, warning) {
  $('q-step').textContent = stepLabel();
  $('q-title').textContent = title;
  // Launch options ("-insecure -netconport 2121 …") get a block of their own, with Copy.
  const opts = /"(-[^"]*\s-[^"]*)"/.exec(body) ?? /\bAdd: (-\w+(?: -?\w+)* -\w+)/.exec(body);
  $('q-code').hidden = !opts;
  if (opts) {
    // Broken between options only, never inside one.
    $('q-code-text').replaceChildren(...opts[1].split(' ').flatMap((o, i) => (i ? [' ', el('span', '', o)] : [el('span', '', o)])));
    body = opts[0].startsWith('Add') ? body.replace(opts[0], 'Add the options below.') : body.replace(/\s*"-[^"]*\s-[^"]*"\s*\.?/, ':');
  }
  rich($('q-body'), body);
  $('q-body').hidden = !body;
  $('q-warn').hidden = !warning;
  rich($('q-warn-text'), warning);
}

function hideQuestion() {
  asking = null; quitAt = -1;
  $('choices').replaceChildren();
  $('answer-form').hidden = true;
  $('quit-choice').hidden = true;
}

function answer(line, label) {
  if (!asking) return;
  const was = asking;
  hideQuestion();
  addLog(`› ${label ?? (line || '(Enter)')}`, 'you');
  const url = /^https?:\/\/\S+$/.test(line) ? line : null;
  if (url) you('A broadcast address', url);
  else you(label ? (was.t === 'choose' ? choiceParts(label).title : label) : line || 'The usual', 'Your answer');
  // What the answer says about the steps.
  if (was.t === 'choose' && step === 2) {
    if (/without the game/.test(label)) setStep(2, null, 'Dry run, no game');
    else if (/^Start Deadlock/.test(label)) setStep(2, null, 'Starting it through Steam');
  }
  if (step === 3) {
    const id = /^\d{6,}$/.test(line) ? line : was.t === 'ask' && !line ? /\[Enter for (\d+)\]/.exec(was.q)?.[1] : null;
    if (id) setStep(3, null, `Match ${id}`);
    else if (url) setStep(3, null, 'From its broadcast address');
    else if (/^Follow this PC/.test(label ?? '')) { following = true; setStep(3, null, "Follows this PC's client"); }
  }
  setState('starting', 'Working');
  busy();
  invoke('send', { line }).catch((e) => addLog(`Couldn't send the answer: ${e}`, 'err'));
}

function showChoose(m) {
  asking = m;
  view('now'); // the run waits for this answer
  setPhase('setup');
  show('ask');
  const p = paragraph();
  const q = p.text ? questionCard(p.text) : { title: STEP_ASKS[step] ?? p.step ?? 'Choose one', body: '', warning: '' };
  card(q.title, q.body, q.warning);
  $('answer-form').hidden = true;
  quitAt = m.options.findIndex((o) => /^quit$/i.test(o));
  $('quit-choice').hidden = quitAt < 0;
  $('q-hint').textContent = 'Click an answer, or press its number';
  const box = $('choices');
  box.replaceChildren(...m.options.flatMap((text, i) => {
    if (i === quitAt) return [];
    const { title, desc } = choiceParts(text);
    const b = el('button', `choice${i === m.def ? ' def' : ''}`);
    b.type = 'button';
    const ct = el('span', 'ct');
    const t = el('span', 't', title);
    if (i === m.def) t.append(' ', el('span', 'usual', 'Usual'));
    ct.append(t);
    if (desc) ct.append(el('span', 'd', desc));
    b.append(icon(choiceIcon(text)), ct, el('kbd', '', String(i + 1)));
    b.addEventListener('click', () => answer(String(i + 1), text));
    return [b];
  }));
  setState('asking', 'Needs your answer');
  (box.children[Math.min(m.def, box.children.length - 1)] ?? box.firstElementChild)?.focus();
}

function showAsk(m) {
  asking = m;
  view('now');
  setPhase('setup');
  show('ask');
  const p = paragraph();
  const q = p.text ? questionCard(p.text) : null;
  const title = m.q.replace(/\s*\[Enter for [^\]]+\]/, '').replace(/[\s:]+$/, '').trim();
  const said = p.text.replace(/\s+/g, ' ');
  card(title, q && q.title !== title ? (q.warning ? said.slice(0, said.indexOf(q.warning)).trim() : said) : '', q?.warning ?? '');
  $('choices').replaceChildren();
  $('quit-choice').hidden = true;
  $('answer-form').hidden = false;
  const input = $('answer');
  input.value = '';
  const def = /\[Enter for ([^\]]+)\]/.exec(m.q);
  input.placeholder = def ? `Leave it empty for ${def[1]}` : '';
  $('q-hint').textContent = 'Press Enter to continue';
  setState('asking', 'Needs your answer');
  // "Press Enter once …" has nothing to type: only the button.
  input.hidden = /^Press Enter\b/.test(title);
  (input.hidden ? $('answer-btn') : input).focus();
}

$('answer-form').addEventListener('submit', (e) => { e.preventDefault(); const v = $('answer').value.trim(); answer(v, v || undefined); });
$('quit-choice').addEventListener('click', () => { if (quitAt >= 0) answer(String(quitAt + 1), 'Quit'); });
document.addEventListener('keydown', (e) => {
  // 1-9 pick a choice, as typing the number did on the terminal.
  if (asking?.t !== 'choose' || e.ctrlKey || e.altKey || e.metaKey || e.target instanceof HTMLInputElement || document.querySelector('dialog[open]')) return;
  const n = Number(e.key);
  if (Number.isInteger(n) && n >= 1 && n <= asking.options.length) { e.preventDefault(); answer(String(n), asking.options[n - 1]); }
});

async function copy(text, label) {
  try { await navigator.clipboard.writeText(text); } catch {
    const t = el('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  label.textContent = 'Copied';
  setTimeout(() => { label.textContent = 'Copy'; }, 1500);
}
$('q-copy').addEventListener('click', () => copy($('q-code-text').textContent, $('q-copy').querySelector('span')));

// ---------- The running spectator ----------

function running() {
  hideQuestion();
  toStep(4);
  setStep(4, null, 'Running');
  show(null);
  setPhase('running');
  setState('running', 'Live');
  // Nothing from the run before this one: the first summary is up to a second away.
  noStatus();
  runningSince = Date.now();
  clearInterval(clockTimer);
  clockTimer = setInterval(tickClock, 1000);
  tickClock();
  $('command').focus();
}

/** No summary for a while (between two matches, say): the panel must not go on saying the camera is driven. */
function noStatus() {
  camera = null;
  if (following) tile('t-camera', 'feed', 'Waiting for a match', "Starts when this PC's client spectates one");
  else tile('t-camera', 'feed', statusAt ? 'No news from the spectator' : 'Starting', statusAt ? `The last came ${ago(statusAt)} ago` : 'Waiting for the spectator');
  $('t-camera').querySelector('use').setAttribute('href', '#i-clock');
  // Old numbers would read as current ones.
  for (const id of ['t-telemetry', 't-download', 't-cuts']) tile(id, 'plain', '–', '');
  if (following) setText($('m-match'), "Following this PC's client");
  setState('starting', following ? 'Waiting for a match' : 'Waiting');
}

function tickClock() {
  if (runningSince === null) return;
  if (!stopAsked && Date.now() - Math.max(statusAt, runningSince) > 5000) noStatus();
  const s = Math.floor((Date.now() - runningSince) / 1000);
  const h = Math.floor(s / 3600); const m = Math.floor(s / 60) % 60; const ss = String(s % 60).padStart(2, '0');
  $('m-time').textContent = `Running ${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${ss}`;
}

function tile(id, tone, value, sub, title = '') {
  const t = $(id);
  t.dataset.tone = tone;
  setText(t.querySelector('.value'), value);
  setText(t.querySelector('.sub'), sub || '\u00a0');
  t.title = title;
}
const cap = (t) => (t ? t[0].toUpperCase() + t.slice(1) : t);
const ago = (at) => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`; };
const sec = (x) => (Math.abs(x) < 10 ? Math.abs(x).toFixed(1) : String(Math.round(Math.abs(x))));

const CAMERA_ICON = { driving: '#i-camera', holding: '#i-hold', paused: '#i-pause', checking: '#i-shield' };

/** The spectator's summary, once a second: the tiles, the strip and the status. */
function onStatus(s) {
  if (stopAsked) return; // on its way out: the panel says so
  statusAt = Date.now();
  const [word, tone, pill] = CAMERA[s.camera] ?? ['–', 'plain', ''];
  setState(s.camera === 'driving' ? 'running' : 'holding', cap(pill));
  const onAir = s.onAir ? `On air: ${s.onAir.hero}${s.onAir.slot !== null ? `, slot ${s.onAir.slot}` : ''}` : 'Nothing on air yet';
  const held = s.hold ? HOLD[s.hold.reason] ?? s.hold.note : '';
  // Yellow and red only when something is up; otherwise the big panel carries the colour.
  tile('t-camera', tone, word, s.camera === 'holding' || s.camera === 'checking' ? held : onAir, s.hold?.note ?? '');
  $('t-camera').querySelector('use').setAttribute('href', CAMERA_ICON[s.camera] ?? '#i-camera');
  camera = s.camera;
  if (s.aheadSec === null) tile('t-telemetry', 'plain', '–', 'No broadcast timing yet');
  else if (s.aheadSec >= 0) tile('t-telemetry', 'plain', `${sec(s.aheadSec)} s ahead`, 'Cuts land on time', 'Telemetry ahead of where the broadcast starts a viewer');
  else tile('t-telemetry', 'warn', `${sec(s.aheadSec)} s behind`, 'Cuts wait for it', 'Telemetry behind where the broadcast starts a viewer');
  if (!s.download) tile('t-download', 'plain', 'Off', 'Not used this run');
  else if (!s.download.asked) tile('t-download', 'plain', 'Waiting', "live-events hasn't asked yet");
  else tile('t-download', 'plain', `${s.download.ahead} of ${s.download.asked}`, 'Fetched early, last minute');
  tile('t-cuts', 'plain', String(s.cuts), s.onAir ? `Last one ${ago(s.onAir.at)} ago` : 'None yet');
  // No match ID: the match was given as its broadcast address (following the client always has one).
  $('m-match').textContent = s.match ? `Match ${s.match}` : 'Match from its broadcast address';
  $('m-picture').hidden = !s.picture;
  $('m-picture').textContent = s.picture === 'lobby' ? 'Lobby slot' : 'Broadcast';
  $('m-dry').hidden = !s.dry;
  const pause = $('pause-btn');
  const paused = s.camera === 'paused';
  pause.dataset.cmd = paused ? ':resume' : ':pause';
  pause.querySelector('span').textContent = paused ? 'Resume' : 'Pause';
  pause.querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
}

function send(line) {
  addLog(`› ${line}`, 'you');
  you(line, 'You sent');
  invoke('send', { line }).catch((err) => addLog(`Couldn't send it: ${err}`, 'err'));
}
$('command-bar').addEventListener('submit', (e) => {
  e.preventDefault();
  const line = $('command').value.trim();
  if (!line) return;
  $('command').value = '';
  send(line);
});
$('pause-btn').addEventListener('click', () => send($('pause-btn').dataset.cmd));
// Back to the director: the take ends, and a pause with it, or the camera would stay yours.
$('release-btn').addEventListener('click', () => {
  send(':release');
  if (camera === 'paused') send(':resume');
});
$('take-btn').addEventListener('click', () => {
  const input = $('command');
  input.value = ':take ';
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
});

function openRoom() {
  if (!roomUrl) return;
  roomOpened = roomUrl;
  invoke('open_room', { url: roomUrl }).catch((e) => addLog(`The control room didn't open: ${e}`, 'err'));
}
$('room-btn').addEventListener('click', openRoom);

function onMessage(m) {
  switch (m.t) {
    case 'choose': showChoose(m); break;
    case 'ask': showAsk(m); break;
    case 'questions-done': running(); break;
    case 'status': onStatus(m); break;
    case 'control':
      roomUrl = m.url;
      $('room-btn').disabled = false;
      // Opened by itself the first time; afterwards the room reconnects by itself (same port and token for the start).
      if (roomOpened !== roomUrl) openRoom();
      break;
    case 'open':
      addRow({ icon: 'play', tone: 'feed', group: 'other', title: 'Asking Steam to start Deadlock', detail: 'With the console options', tag: '', key: '', time: hhmmss() });
      break;
    default: break;
  }
}

// ---------- Tabs and filters ----------

const VIEWS = ['now', 'activity', 'log'];
function view(which) {
  document.body.dataset.view = which;
  for (const v of VIEWS) {
    $(`view-${v}`).hidden = v !== which;
    $(`tab-${v}`).setAttribute('aria-selected', String(v === which));
    $(`tab-${v}`).tabIndex = v === which ? 0 : -1;
  }
  if (which === 'log') logBox.scrollTop = logBox.scrollHeight;
}
VIEWS.forEach((v, i) => {
  $(`tab-${v}`).addEventListener('click', () => view(v));
  $(`tab-${v}`).addEventListener('keydown', (e) => {
    const by = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!by) return;
    e.preventDefault();
    const to = VIEWS[(i + by + VIEWS.length) % VIEWS.length];
    view(to);
    $(`tab-${to}`).focus();
  });
});
$('newest').addEventListener('click', () => { view('activity'); $('tab-activity').focus(); });
$('why-btn').addEventListener('click', () => { view('activity'); $('tab-activity').focus(); });
$('clear-btn').addEventListener('click', () => { logBox.replaceChildren(); lines.length = 0; });
for (const b of document.querySelectorAll('[data-filter]')) {
  if (b.id === 'rows') continue;
  b.addEventListener('click', () => {
    rowsBox.dataset.filter = b.dataset.filter;
    for (const x of document.querySelectorAll('#filters [data-filter]')) x.setAttribute('aria-pressed', String(x === b));
  });
}

// ---------- Starting and stopping ----------

function started(id) {
  run = id;
  stopAsked = false;
  roomUrl = null; roomOpened = null;
  following = false; statusAt = 0;
  lastError = '';
  activity = new Activity();
  clearRows();
  resetSteps();
  hideQuestion();
  $('m-rec').hidden = true;
  $('stop-btn').hidden = false;
  $('stop-btn').disabled = false;
  $('room-btn').disabled = true;
  $('start-btn').disabled = true;
  view('now');
  setPhase('setup');
  setState('starting', 'Starting');
  busy();
}

function ended(code) {
  run = null;
  runningSince = null;
  clearInterval(clockTimer);
  hideQuestion();
  // Stop ends the observer however it can (a question left open ends it with an error): that's still a stop.
  const ok = code === 0 || stopAsked;
  // A run stopped mid-setup leaves its step unfinished, not done.
  // live-events goes with the run: its step mustn't keep saying it runs.
  if (step > 1) setStep(1, null, STEP_SUB[1]);
  if (step === 4 && ok) resetSteps();
  else if (!ok) setStep(step, 'failed', step === 4 ? 'Ended' : undefined);
  else if (step) setStep(step, 'pending', 'Stopped here');
  $('stop-btn').hidden = true;
  $('start-btn').disabled = $('missing').hidden === false;
  show('idle');
  setPhase('ended');
  setState(ok ? 'stopped' : 'failed', ok ? 'Stopped' : `Ended (${code ?? 'killed'})`);
  addRow({
    icon: ok ? 'stop' : 'x', tone: ok ? 'plain' : 'bad', group: ok ? 'other' : 'problems',
    title: ok ? 'The observer stopped' : 'The observer ended', detail: ok ? '' : `Exit code ${code ?? 'none: it was ended'}. The full log says why.`,
    tag: '', key: '', time: hhmmss(),
  });
  if (ok) startPanel('plain', 'Ready', 'The observer stopped', 'Press Start to follow another match.');
  else startPanel('bad', 'Stopped with a problem', 'The observer ended', lastError || `Exit code ${code ?? 'none: it was ended'}. The full log says why.`);
  addLog(ok ? '— the observer stopped —' : `— the observer ended (exit code ${code ?? 'none: it was ended'}) —`, ok ? 'you' : 'err');
}

// What arrives between asking to start and hearing the run's number, kept for it.
let early = null;

const updates = mountUpdater({ invoke, listen, document,
  isRunning: () => run !== null || early !== null,
  setBusy: (busy) => { $('start-btn').disabled = busy || run !== null || !$('missing').hidden; },
});
setInterval(() => updates.check(), 6 * 60 * 60 * 1000);

$('start-btn').addEventListener('click', async () => {
  $('start-btn').disabled = true;
  early = [];
  updates.refresh();
  try {
    const id = await invoke('start');
    started(id);
    for (const [kind, payload] of early.splice(0)) if (payload.run === id) (kind === 'line' ? onLine : onExit)(payload);
  } catch (e) {
    addLog(String(e), 'err');
    addRow({ icon: 'x', tone: 'bad', group: 'problems', title: "The observer didn't start", detail: String(e), tag: '', key: '', time: hhmmss() });
    setState('failed', "Didn't start");
    resetSteps();
    startPanel('bad', 'Not running', "The observer didn't start", String(e));
    $('start-btn').disabled = false;
  } finally {
    early = null;
    updates.refresh();
  }
});

$('stop-btn').addEventListener('click', () => {
  stopAsked = true;
  $('stop-btn').disabled = true;
  hideQuestion();
  setState('stopping', 'Stopping');
  if (document.body.dataset.phase === 'running') tile('t-camera', 'feed', 'Stopping', "The game's settings go back first");
  else { show('busy'); $('busy-title').textContent = 'Stopping'; $('busy-text').textContent = ''; }
  invoke('stop').catch((e) => addLog(String(e), 'err'));
});

$('folder-btn').addEventListener('click', () => { $('menu').hidePopover(); invoke('open_data_folder').catch((e) => addLog(String(e), 'err')); });

// ---------- The crash report ----------

$('report-btn').addEventListener('click', () => { $('menu').hidePopover(); $('report-msg').textContent = ''; $('report-dialog').showModal(); });
$('report-close').addEventListener('click', () => $('report-dialog').close());
$('report-save').addEventListener('click', async () => {
  const msg = (text, cls = '') => { $('report-msg').textContent = text; $('report-msg').className = `msg ${cls}`; };
  $('report-save').disabled = true;
  msg('Collecting the files…');
  try {
    const r = await invoke('save_report');
    if (r.files) msg(`Saved: ${r.path}`, 'good');
    else msg(`Saved, but no logs or crash files were found: ${r.path}`, 'bad');
  } catch (e) { msg(String(e), 'bad'); } finally { $('report-save').disabled = false; }
});

// ---------- The API key ----------

function keyState(set) {
  $('key-state').textContent = set ? 'saved' : 'not set';
  $('key-state').classList.toggle('on', set);
}
function keyMsg(text, cls = '') { $('key-msg').textContent = text; $('key-msg').className = `msg ${cls}`; }
$('key-btn').addEventListener('click', () => { keyMsg(''); $('key').value = ''; $('key-dialog').showModal(); $('key').focus(); });
$('key-close').addEventListener('click', () => $('key-dialog').close());
$('key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = $('key').value.trim();
  if (!key) { keyMsg('Paste the key first.', 'bad'); return; }
  try {
    keyState(await invoke('set_api_key', { key }));
    $('key').value = '';
    keyMsg(run ? "Saved. It's used from the next start." : 'Saved.', 'good');
  } catch (err) { keyMsg(String(err), 'bad'); }
});
$('key-clear').addEventListener('click', async () => {
  try { keyState(await invoke('set_api_key', { key: '' })); keyMsg('Removed.'); } catch (err) { keyMsg(String(err), 'bad'); }
});

// ---------- Lines from the observer ----------

function onLine({ text, err }) {
  if (!err && text.startsWith('@app ')) {
    let m = null;
    try { m = JSON.parse(text.slice(5)); } catch { /* not a message after all: shown below */ }
    if (m) { onMessage(m); return; }
  }
  const s = /^(\d)\/3 {2}/.exec(text);
  addLog(text, err ? 'err' : s ? 'step' : text.startsWith('[stream]') ? 'stream' : '');
  if (s) {
    toStep(Number(s[1]));
    if (!asking) busy();
    return;
  }
  if (err && stopAsked) return; // what it says on its way out after Stop is in the full log
  if (err && text.trim()) lastError = text.trim().replace(/^Error: /, '');
  const r = activity.line(text, err, hhmmss());
  if (r) { addRow(r); learn(r); }
}
const onExit = ({ code }) => { ended(code); updates.refresh(); };

view('now');
startPanel('plain', 'Ready', 'Start spectating', "The observer starts live-events on this PC, checks Deadlock's console, then asks which match to follow. Once it runs, the control room opens in a window of its own.");

listen('observer-line', ({ payload }) => {
  if (early && run === null) { early.push(['line', payload]); return; }
  if (payload.run === run) onLine(payload);
});
listen('observer-exit', ({ payload }) => {
  if (early && run === null) { early.push(['exit', payload]); return; }
  if (payload.run === run) onExit(payload);
});

(async () => {
  const info = await invoke('app_info');
  updates.installed(info.version, info.updated);
  $('version').textContent = `Version ${info.version}`;
  $('folder-btn').title = info.dataDir;
  keyState(info.apiKeySet);
  if (info.missing.length) {
    $('missing').hidden = false;
    $('missing').textContent = `This copy of the app is missing files it needs: ${info.missing.join(', ')}. Unpack the whole folder again.`;
    $('start-btn').disabled = true;
  }
  if (info.running !== null) started(info.running);
})().catch((e) => addLog(`The app didn't load: ${e}`, 'err'));
