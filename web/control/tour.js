// The first-time tour: a few steps that point at the real screens. Shown once by itself, and from Help afterwards.

/** The steps, by who looks: the host also gets Set up and the scenes. `at` is what a step points at, `do` a button it offers. */
export function tourSteps({ host, obs }) {
  const watch = [
    { view: 'camera', at: '.team[data-team="2"]', title: 'Both teams, live', text: host
      ? 'The camera moves by itself, to the fights that matter. To show someone yourself, press their picture.'
      : 'The camera moves by itself, to the fights that matter. When the host gives you control, press a picture to show that player.' },
    { view: 'camera', at: '#controls', title: 'Take over, or hand back', text: 'Auto camera lets Castlock move the camera again. Stay on player keeps it on one player. Each button also has a key on your keyboard.' },
    { view: 'camera', at: '.coming', title: 'Fights before they happen', text: 'Castlock knows a fight is coming before it is on screen. Press Follow this fight to be there when it starts.' },
    ...(host ? [{ view: 'camera', at: '#clips-card, #tab-clips', title: 'Clips save themselves', text: 'Fights shown on camera come here once they end, the newest on top. Fight replay shows your viewers the clip, then the stats of that fight.' }] : []),
  ];
  if (!host) return [{ title: 'Welcome to the control room', text: 'You help run the camera for a match. Three short steps show you how.' }, ...watch];
  return [
    { title: 'Welcome to Castlock', text: 'It films a Deadlock match for you, and puts the scores and scenes on your stream. This tour takes about a minute.' },
    ...watch,
    obs ? { title: 'OBS is set up', view: 'setup', at: '#rd-obs', text: 'Castlock has added its scenes, the overlay and clip saving to OBS. Next: what your viewers see.' }
      : { do: 'obs', view: 'setup', at: '#rd-obs', title: 'Connect OBS', text: 'Open OBS, then press the button. Castlock adds the scenes, the overlay and clip saving. You can also do this later.' },
    { view: 'stream', at: '.strip', title: 'Choose a scene', text: 'Starting soon, Match-up, Break, the result and more. Pressing one shows it to you first, not to your viewers.' },
    { view: 'stream', at: '.screens', title: 'Then put it on stream', text: 'On stream now is what viewers see. Next is what you chose. Press Put on stream to show it, and Back to live match for the game.' },
    { view: 'setup', at: '#ready', do: 'match', title: 'Before each show: Set up', text: 'Do these from top to bottom, and you are ready. Colours, logos and helpers are beside them. This tour is under Help.' },
  ];
}

/** The card's place: beside what it points at, where there is room, and always inside the window. */
export function placeCard(target, card, win, gap = 18) {
  const inside = (v, size, most) => Math.max(12, Math.min(v, most - size - 12));
  const middle = { left: inside((win.width - card.width) / 2, card.width, win.width), top: inside((win.height - card.height) / 2, card.height, win.height) };
  if (!target) return middle;
  const left = inside(target.left + target.width / 2 - card.width / 2, card.width, win.width);
  if (target.bottom + gap + card.height + 12 <= win.height) return { left, top: Math.max(12, target.bottom + gap) };
  if (target.top - gap - card.height >= 12) return { left, top: Math.min(target.top - gap, win.height - 12) - card.height };
  // As tall as the window: beside it.
  const side = target.left - gap - card.width;
  if (side >= 12) return { left: side, top: inside(target.top + (target.bottom - target.top - card.height) / 2, card.height, win.height) };
  // Too tall for either: over its lower edge, or the upper one when it runs off the window's end.
  return { left, top: inside(target.top > win.height - target.bottom ? 12 : win.height, card.height, win.height) };
}

/** A made-up match for the tour, so the camera screen has something to point at while no match runs. */
export function sampleMatch(at = Date.now()) {
  const people = [[4, 'Lady Geist'], [19, 'Shiv'], [11, 'Dynamo'], [50, 'Pocket'], [15, 'Bebop'], [17, 'Grey Talon'], [64, 'Drifter'], [25, 'Warden'], [67, 'Paige'], [35, 'Viscous'], [2, 'Seven'], [6, 'Abrams']];
  const roster = people.map(([heroId, hero], i) => ({ controller: i + 1, team: i < 6 ? 2 : 3, slot: i + 1, name: `Player ${i + 1}`, hero, heroId }));
  const showing = 1122;
  const fight = (id, startsIn, amber, sapphire, kills) => ({ id, startsIn, onScreen: false, runsFor: 14, ongoing: false, imminent: false, objective: false, sides: { 2: amber, 3: sapphire }, peak: 0, kills, focus: amber[0] });
  const clip = (id, title, time, kills) => ({ id, kind: 'auto', state: 'saved', title, time, kills, sides: { 2: [1, 4], 3: [8, 9] }, objective: false, star: null, team: 2, estimated: false, more: false, file: null, note: null });
  return {
    at, example: true, gate: null, paused: false, hold: null, locked: false, manual: null, cue: null, pin: null, cuts: 9, overviews: 0,
    picture: { showing, telemetry: showing + 20, delaySec: 20, delayFrom: 'measured', delayTrim: 0, dead: [8] }, console: { state: 'example', note: '' },
    director: { wants: 9, why: 'better-shot' }, onAir: { controller: 4, view: 'player', at: at - 12_000 }, roster,
    heroes: roster.map((r, i) => ({ controller: r.controller, health: 900 + (i * 370) % 1100, maxHealth: 2000, alive: r.controller !== 8, diedAt: null, netWorth: 14_200 + (i * 2310) % 7000, ultReady: i % 3 === 0 })),
    upcoming: [fight(12, 9, [4, 2], [9, 10], 2), fight(13, 26, [1, 3, 5], [7, 11, 12], 3)],
    obs: { state: 'connected', note: '', buffer: 'active', bufferSec: 45, bufferNextSec: null, scene: null, scenes: [], autoClips: true, waiting: null, replay: null, reel: null, clips: [clip(2, 'Player 4 wins a fight', 1040, 3), clip(1, 'Player 9 gets a kill', 865, 1)] },
  };
}

const SEEN_KEY = 'observer-tour-seen';
export const tourSeen = () => { try { return localStorage.getItem(SEEN_KEY) !== null; } catch { return true; } };
const markSeen = () => { try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* shown again next time */ } };

/**
 * The tour over the page: a dialog across the window, so nothing under it can be pressed, with a hole around what a step
 * points at. `go(view)` changes the screen, `act(name)` does a step's own button, `end()` runs when it closes.
 */
export function tour({ go, act, end }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('tour'); const hole = $('tour-hole'); const card = $('tour-card');
  let steps = []; let i = 0; let timer = null;
  const target = () => {
    // The first that shows: on a phone the clips have a tab in place of their column.
    const node = steps[i]?.at ? [...document.querySelectorAll(steps[i].at)].find((x) => x.getBoundingClientRect().height) : null;
    const r = node?.getBoundingClientRect(); if (!r) return null;
    // On a small screen the camera buttons and the tabs lie over the page's lower end: what they cover isn't pointed at.
    const over = ['#controls', '.tabs'].map((q) => document.querySelector(q)).filter((x) => x && x !== node && ['sticky', 'fixed'].includes(getComputedStyle(x).position))
      .map((x) => x.getBoundingClientRect()).filter((x) => x.height && x.top > r.top + 40).map((x) => x.top - 10);
    const bottom = Math.min(r.bottom, ...over);
    return { node, r: { left: r.left, top: r.top, right: r.right, bottom, width: r.width, height: bottom - r.top } };
  };
  const place = () => {
    const t = target(); hole.hidden = !t;
    if (t) {
      const { r } = t; const pad = 6; const left = Math.max(3, r.left - pad); const top = Math.max(3, r.top - pad);
      Object.assign(hole.style, { left: `${left}px`, top: `${top}px`, width: `${Math.min(innerWidth - 3, r.right + pad) - left}px`, height: `${Math.min(innerHeight - 3, r.bottom + pad) - top}px` });
    }
    dialog.classList.toggle('plain', !t);
    const at = placeCard(t?.r, card.getBoundingClientRect(), { width: innerWidth, height: innerHeight });
    card.style.left = `${at.left}px`; card.style.top = `${at.top}px`;
  };
  // A tall one shows its top, with the card over its lower end.
  const look = () => { const t = target(); t?.node.scrollIntoView({ block: t.node.offsetHeight > innerHeight / 2 ? 'start' : 'center' }); place(); };
  const show = (n, first = '') => {
    i = n; const s = steps[i];
    if (s.view) go(s.view);
    $('tour-step').textContent = `Step ${i + 1} of ${steps.length}`;
    $('tour-h').textContent = s.title; $('tour-text').textContent = first + s.text;
    const doing = $('tour-do'); doing.hidden = !s.do; doing.textContent = s.do === 'obs' ? 'Set up OBS' : 'Name the teams';
    const last = i === steps.length - 1;
    $('tour-back').hidden = i === 0; $('tour-skip').hidden = last;
    const next = $('tour-next'); next.textContent = i === 0 ? 'Start' : last ? 'Done' : s.do ? 'Later' : 'Next';
    next.classList.toggle('btn-primary', !s.do);
    look(); $('tour-h').focus();
  };
  const next = (first) => { if (i < steps.length - 1) show(i + 1, first); else dialog.close(); };
  $('tour-next').addEventListener('click', () => next());
  $('tour-back').addEventListener('click', () => show(i - 1));
  $('tour-skip').addEventListener('click', () => dialog.close());
  $('tour-do').addEventListener('click', () => { const what = steps[i].do; if (i === steps.length - 1) dialog.close(); act(what); });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' && i < steps.length - 1) { e.preventDefault(); next(); }
    if (e.key === 'ArrowLeft' && i) { e.preventDefault(); show(i - 1); }
  });
  dialog.addEventListener('close', () => { clearInterval(timer); steps = []; markSeen(); end(); });
  addEventListener('resize', () => { if (dialog.open) look(); });
  return {
    get on() { return dialog.open; },
    start(list) { if (dialog.open) return; steps = list; dialog.showModal(); show(0); timer = setInterval(place, 300); },
    /** Whether the step on screen is the one that offers this. */
    at: (what) => dialog.open && steps[i]?.do === what,
    /** On to the next step, which may start with what just happened. */
    next,
  };
}
