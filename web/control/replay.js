// The replay scene's page in OBS (src/observer/replayPage.ts): the replay's title, and the cover that wipes off and on.
// Between replays it waits with its cover on, so the next one starts with that. It goes on stream, so it never shows an
// error, and without the observer it shows nothing: a cover that stays would hide the clip.

import { keepFresh } from '/fresh.js';

const $ = (id) => document.getElementById(id);
const key = /(?:^#|&)key=([\w-]+)/.exec(location.hash)?.[1] ?? '';
/** Longer than the observer holds an answer back. */
const TIMEOUT_MS = 15_000;
const RETRY_MS = 1000;

function fit() { $('stage').style.transform = `scale(${Math.min(innerWidth / 1920, innerHeight / 1080)})`; }
addEventListener('resize', fit);
fit();

const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/** The hero's portrait once it has loaded; none, no box. */
function face(heroId) {
  const box = $('face'); const id = String(heroId ?? '');
  if (box.dataset.hero === id) return;
  box.dataset.hero = id; box.replaceChildren();
  if (!id) return;
  const img = new Image(); img.alt = '';
  img.addEventListener('load', () => { if (box.dataset.hero === id) box.replaceChildren(img); });
  // Asked for again with the next replay.
  img.addEventListener('error', () => { if (box.dataset.hero === id) delete box.dataset.hero; });
  img.src = `/hero/${id}/icon`;
}

let was = '';
function drawStrip(c) {
  const strip = $('strip'); const is = JSON.stringify({ ...c, cover: null });
  if (is === was) return;
  was = is;
  strip.hidden = !c;
  if (!c) return;
  strip.className = `strip ${c.team === 2 ? 'amber' : c.team === 3 ? 'sapphire' : ''}`;
  $('time').textContent = c.time === null ? '' : clock(c.time);
  $('speed').hidden = !c.slow;
  $('reel').textContent = c.reel ? `${c.reel.at} of ${c.reel.of}` : '';
  $('title').textContent = c.title; $('title').className = c.title.length > 26 ? 'long' : '';
  face(c.heroId);
  // The next clip of a reel comes in anew.
  strip.style.animation = 'none'; void strip.offsetWidth; strip.style.animation = '';
}

/** '': no cover; 'rest': on and still; 'on' and 'off': wiping. */
let cover = '';
function drawCover(to) {
  if (to === cover) return;
  cover = to;
  $('cover').hidden = !to; $('cover').className = `cover ${to}`;
}

function draw(card) {
  drawStrip(card);
  if (!card) drawCover('rest');
  else if (!card.cover) { if (cover === 'rest' || cover === 'on') drawCover('off'); }
  // Wiped on over a clip that was showing; before a replay, and on a page just loaded, it is on at once.
  else drawCover(cover === 'off' ? 'on' : cover || 'rest');
}

let version = '';
/** One request after another, without timers: a page that isn't on stream has slow ones. */
async function run() {
  for (;;) {
    try { await next(); } catch {
      version = ''; drawStrip(null); drawCover('');
      await new Promise((r) => { setTimeout(r, RETRY_MS); });
    }
  }
}
async function next() {
  const res = await fetch(`/api/overlay/replay?after=${encodeURIComponent(version)}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  keepFresh(res);
  if (!res.ok) throw new Error(String(res.status));
  const answer = await res.json();
  if (answer.version !== version) { draw(answer.card); version = answer.version; }
}
if (key) run();
