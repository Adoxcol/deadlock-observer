import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutoShow, autoDefaults, loadAuto, parseAuto, saveAuto, type AutoMatch, type AutoRoom, type AutoSettings } from '../src/observer/autoShow.js';
import { Room } from '../src/observer/room.js';
import { bestPlayer, emptyShow, type GamePlayer, type Scene, type Show, type Side, type Stage } from '../src/observer/show.js';
import { autoView } from '../web/control/auto.js';
import { bestPlayer as pageBest } from '../web/control/scenes.js';

/** A room with made-up matches. `at(sec)` moves the clock and lets the show look. */
function make(change: (s: AutoSettings) => void = () => {}) {
  const settings = autoDefaults(); change(settings);
  const w = { match: null as AutoMatch | null, on: 'live' as Scene, counted: false, cannot: new Set<Scene>(), won: false, busy: false, recorded: [] as Array<Side | null>, lines: [] as string[], fail: null as string | null, put: [] as Array<[Scene, number | null]> };
  const room: AutoRoom = {
    match: () => w.match, counted: () => w.counted, can: (s) => !w.cannot.has(s), won: () => w.won, busy: () => w.busy, onStream: () => w.on,
    put: (s, sec) => { if (w.fail) throw new Error(w.fail); w.on = s; w.put.push([s, sec]); },
    record: (side) => { w.recorded.push(side); w.counted = true; }, say: (l) => { w.lines.push(l); },
  };
  const show = new AutoShow(room, settings); let now = 0;
  return {
    w, show, ms: () => now, at: (sec: number) => { now = sec * 1000; show.tick(now); return w.on; }, status: () => show.status(now),
    begin: (id: number, time = 30) => { w.match = { id, time, ready: true, ended: false, winner: null }; w.counted = false; },
    fall: (winner: Side | null = 'amber') => { w.match = { ...w.match!, time: 2285, ended: true, winner }; },
  };
}

describe('the automatic show (autoShow.ts)', () => {
  it('runs a whole series: each scene in turn, and the winner at the end', () => {
    const t = make(); t.show.start(0);
    expect(t.w.put).toEqual([['soon', 600]]);
    expect(t.at(900)).toBe('soon'); // the countdown ran out, but no match is on stream
    expect(t.status().next).toMatchObject({ scene: 'matchup', by: 'match', left: null, ready: false });
    t.begin(1); expect(t.at(901)).toBe('matchup');
    expect(t.at(920)).toBe('matchup'); expect(t.status().next).toMatchObject({ scene: 'live', by: 'time', left: 1 });
    expect(t.at(921)).toBe('live'); expect(t.at(3000)).toBe('live');
    t.fall(); expect(t.at(3001)).toBe('live'); expect(t.status().next).toMatchObject({ scene: 'result', by: 'over', left: 6, ready: true });
    expect(t.w.recorded).toEqual([]);
    expect(t.at(3007)).toBe('result'); expect(t.w.recorded).toEqual([null]);
    expect(t.status().order.map((s) => [s.scene, s.is])).toEqual([['soon', 'done'], ['matchup', 'done'], ['live', 'done'], ['result', 'now'], ['mvp', 'next'], ['story', ''], ['break', '']]);
    expect(t.at(3032)).toBe('mvp'); expect(t.at(3047)).toBe('story'); expect(t.at(3067)).toBe('break');
    expect(t.w.put.at(-1)).toEqual(['break', 300]); expect(t.at(9000)).toBe('break');
    expect(t.status().order.map((s) => [s.scene, s.is])).toEqual([['break', 'now'], ['matchup', 'next'], ['live', ''], ['result', ''], ['mvp', ''], ['story', ''], ['break', '']]);
    t.begin(2); expect(t.at(9001)).toBe('matchup'); expect(t.at(9021)).toBe('live');
    t.fall('sapphire'); t.w.won = true; t.at(9100); expect(t.at(9106)).toBe('result');
    expect(t.status().order.at(-1)).toMatchObject({ scene: 'winner', by: 'series' });
    t.at(9131); t.at(9146); expect(t.at(9166)).toBe('winner'); expect(t.status().next).toBeNull(); expect(t.at(99999)).toBe('winner');
  });

  it('goes straight to the live match when the clock is late, and waits for all heroes', () => {
    const t = make(); t.show.start(0);
    t.begin(1, 121); t.w.match!.ready = false; expect(t.at(1)).toBe('soon');
    t.w.match!.ready = true; expect(t.at(2)).toBe('live');
    expect(t.status().order.find((s) => s.scene === 'matchup')!.is).toBe('missed');
    const mid = make(); mid.begin(4, 900); mid.show.start(0); expect(mid.w.put).toEqual([]); expect(mid.status()).toMatchObject({ step: 'live', next: { scene: 'result', by: 'over', ready: false } });
  });

  it('never guesses who won: the live match stays until a person says it', () => {
    const t = make(); t.begin(1, 900); t.show.start(0); t.fall(null);
    t.at(1); expect(t.at(60)).toBe('live'); expect(t.status()).toMatchObject({ question: 'who', next: { ready: false, left: null } });
    expect(() => t.show.goNow('result', t.ms())).toThrow(/who won/);
    expect(() => t.show.won('red', t.ms())).toThrow(/which team/);
    t.show.won('sapphire', t.ms()); expect(t.w.recorded).toEqual(['sapphire']); expect(t.w.on).toBe('result');
    expect(t.status().question).toBeNull(); expect(() => t.show.won('amber', t.ms())).toThrow(/already/);
    // One confirmed by hand is not added again.
    const hand = make(); hand.begin(1, 900); hand.show.start(0); hand.fall(null); hand.at(1); hand.w.counted = true; expect(hand.at(8)).toBe('result'); expect(hand.w.recorded).toEqual([]);
  });

  it('holds, and goes on with the time that was left', () => {
    const t = make(); t.show.start(0); t.begin(1); t.at(1); t.at(11); t.show.hold(t.ms());
    expect(t.at(500)).toBe('matchup'); expect(t.status()).toMatchObject({ mode: 'hold', next: { scene: 'live', left: 10 } });
    t.show.carryOn(t.ms()); expect(t.at(509)).toBe('matchup'); expect(t.at(510)).toBe('live');
    // A game that ends on hold waits too.
    t.show.hold(t.ms()); t.fall(); t.at(590); expect(t.at(600)).toBe('live'); t.show.carryOn(t.ms()); expect(t.at(601)).toBe('result');
  });

  it("lets a person's scene win until they say go on", () => {
    const t = make(); t.begin(1, 900); t.show.start(0); t.fall(); t.at(0); t.at(6);
    t.w.on = 'casters'; t.show.tookOver(t.ms()); expect(t.at(900)).toBe('casters');
    expect(t.status()).toMatchObject({ mode: 'you', resume: 'mvp' });
    t.show.carryOn(t.ms()); expect(t.w.on).toBe('mvp'); expect(t.at(915)).toBe('story');
    // During the match it puts the match back.
    const live = make(); live.begin(1, 900); live.show.start(0); live.w.on = 'fight'; live.show.tookOver(0);
    expect(live.status().resume).toBe('live'); live.show.carryOn(1000); expect(live.w.on).toBe('live'); expect(live.status().mode).toBe('run');
  });

  it('asks before each change when it is told to', () => {
    const t = make((s) => { s.ask = true; }); t.begin(1, 900); t.show.start(0); t.fall(); t.at(1); expect(t.status().question).toBeNull();
    expect(t.at(100)).toBe('live'); expect(t.status()).toMatchObject({ question: 'show', next: { scene: 'result' } }); expect(t.w.recorded).toEqual([]);
    t.show.notNow('result'); expect(t.status().question).toBeNull(); expect(t.at(200)).toBe('live');
    t.show.goNow('result', t.ms()); expect(t.w.on).toBe('result'); expect(t.at(230)).toBe('result'); expect(t.status().question).toBe('show');
    // A second screen that still shows the last question can't answer the next one.
    expect(() => t.show.goNow('result', t.ms())).toThrow(/moved on/);
  });

  it('skips one, leaves out what has nothing to show, and never skips the match', () => {
    const t = make(); t.begin(1, 900); t.show.start(0); t.fall(); t.at(0); t.at(6); t.w.cannot.add('story');
    t.show.skip('mvp'); expect(t.status().next).toMatchObject({ scene: 'break', left: 25 }); expect(t.at(31)).toBe('break');
    t.show.skip('matchup'); expect(t.status()).toMatchObject({ next: { scene: 'live' }, canSkip: false }); expect(() => t.show.skip('live')).toThrow(/can't be skipped/);
    t.begin(2); expect(t.at(40)).toBe('live'); t.fall(); t.w.cannot.clear(); t.at(50); t.at(56); expect(t.at(81)).toBe('mvp'); // skipped once only
  });

  it('keeps the crew\'s order, and scenes that are off stay off', () => {
    const t = make((s) => { s.after = ['story', 'result', 'mvp']; s.steps.mvp.on = false; s.steps.break.on = false; s.steps.key.on = true; });
    t.show.start(0); t.begin(1); expect(t.at(1)).toBe('matchup'); expect(t.at(21)).toBe('key'); expect(t.at(33)).toBe('live');
    t.fall(); t.at(40); expect(t.at(46)).toBe('story'); expect(t.at(66)).toBe('result'); expect(t.at(999)).toBe('result');
    t.begin(2); expect(t.at(1000)).toBe('matchup'); expect(t.status().order[0]).toMatchObject({ scene: 'matchup', is: 'now' });
    // Nothing at all after a game: it still counts, once.
    const none = make((s) => { for (const k of ['result', 'mvp', 'story', 'break'] as const) s.steps[k].on = false; });
    none.begin(1, 900); none.show.start(0); none.fall(); none.at(1); expect(none.at(8)).toBe('live'); none.at(9); expect(none.w.recorded).toEqual([null]); expect(none.w.put).toEqual([]);
    none.begin(2); expect(none.at(20)).toBe('matchup');
  });

  it('waits for a replay, a new match comes first, and a fault puts it on hold', () => {
    const t = make(); t.begin(1, 900); t.show.start(0); t.fall(); t.w.busy = true; t.at(0); expect(t.at(9)).toBe('live'); expect(t.status().busy).toBe(true);
    t.w.busy = false; expect(t.at(10)).toBe('result'); t.begin(2); expect(t.at(11)).toBe('matchup');
    t.w.fail = 'no room'; expect(t.at(99)).toBe('matchup'); expect(t.status()).toMatchObject({ mode: 'hold', problem: 'no room' });
    t.w.fail = null; t.show.carryOn(t.ms()); expect(t.at(100)).toBe('live'); expect(t.status().problem).toBeNull();
    t.show.stop(); expect(t.w.on).toBe('live'); expect(t.status()).toMatchObject({ on: false, next: null, question: null }); expect(() => t.show.hold(0)).toThrow(/not running/);
  });

  it('keeps a countdown that is on stream already when it starts', () => {
    const t = make(); t.w.on = 'break'; t.show.start(0); expect(t.w.put).toEqual([]); expect(t.status()).toMatchObject({ step: 'break', next: { scene: 'matchup' } });
    expect(() => t.show.start(0)).toThrow(/already/);
  });

  it('checks its settings, and keeps them in a file', () => {
    const d = autoDefaults();
    expect(parseAuto({ steps: { mvp: { sec: 30 }, key: { on: true } }, ask: true }, d)).toMatchObject({ ask: true, steps: { mvp: { on: true, sec: 30 }, key: { on: true, sec: 12 } } });
    for (const bad of [{ steps: { mvp: { sec: 4 } } }, { steps: { mvp: { sec: 601 } } }, { steps: { soon: { sec: '9' } } }, { steps: { mvp: { on: 1 } } }, { after: ['mvp', 'mvp', 'result'] }, { after: ['mvp'] }, { ask: 'no' }]) expect(() => parseAuto(bad), JSON.stringify(bad)).toThrow(/Automatic show/);
    const path = join(mkdtempSync(join(tmpdir(), 'auto-')), 'sub', 'observer-auto.json');
    expect(loadAuto(path)).toEqual(d); const next = parseAuto({ after: ['mvp', 'result', 'story'] }); saveAuto(path, next); expect(loadAuto(path)).toEqual(next);
    expect(JSON.parse(readFileSync(path, 'utf8')).after[0]).toBe('mvp'); writeFileSync(path, '{'); expect(loadAuto(path)).toEqual(d);
  });
});

describe('what the control room says about it (auto.js)', () => {
  const names = { live: 'Live match', soon: 'Starting soon', matchup: 'Match-up', result: 'Game result', mvp: 'MVP', break: 'Break', winner: 'Series winner', casters: 'Casters' }; const teams = { amber: 'Night Shift', sapphire: 'Low Tide' };
  const view = (t: ReturnType<typeof make>) => { const v = autoView(t.status(), t.w.on, names, teams); return { ...v, buttons: v.buttons.map(([id]: string[]) => id) }; };
  it('has the words and buttons for each moment', () => {
    const t = make(); t.show.start(0); expect(view(t)).toMatchObject({ look: 'wait', title: 'Next: Match-up', text: 'When the players are on stream', buttons: ['hold', 'skip'] });
    t.begin(1); t.at(1); t.at(11); expect(view(t)).toMatchObject({ look: 'run', title: 'Live match in', num: '10', unit: 'seconds', part: 0.5, buttons: ['hold', 'go'] });
    t.show.hold(t.ms()); expect(view(t)).toMatchObject({ look: 'hold', text: 'Match-up stays on', buttons: ['on', 'go'] });
    t.show.carryOn(t.ms()); t.at(21); t.fall(null); t.at(30); expect(view(t)).toMatchObject({ look: 'ask', title: 'Who won?', buttons: ['amber', 'sapphire'] });
    t.show.won('amber', t.ms()); t.w.on = 'casters'; t.show.tookOver(t.ms()); expect(view(t)).toMatchObject({ look: 'you', buttons: ['on'] });
    const ask = make((s) => { s.ask = true; }); ask.begin(1, 900); ask.show.start(0); ask.fall(); ask.at(0); ask.at(6);
    expect(view(ask)).toMatchObject({ look: 'ask', title: 'The game is over', text: 'Night Shift won in 38:05. Show Game result?', buttons: ['yes', 'no', 'skip'] });
    ask.show.notNow('result'); expect(view(ask)).toMatchObject({ look: 'wait', text: 'When you press Go now', buttons: ['go', 'skip'] });
    t.show.stop(); t.w.won = true; t.w.on = 'live'; t.w.match = null; t.w.counted = false; t.begin(2, 900); t.show.start(0); t.fall(); for (const at of [100, 106, 131, 146, 166]) t.at(at);
    expect(view(t)).toMatchObject({ title: 'The show is over', text: 'Series winner stays on', buttons: [] });
  });
});

describe('the automatic show in the room (room.ts)', () => {
  const TOKEN = 'test-token-0123456789abcdef'; const KEY = 'overlay-key-0123456789abcdef'; const rooms: Room[] = [];
  afterEach(async () => { for (const r of rooms.splice(0)) await r.close(); });
  const p = (heroId: number | null, kills: number, x: Partial<GamePlayer> = {}): GamePlayer => ({ name: `p${heroId}`, heroId, hero: `h${heroId}`, kills, deaths: 1, assists: 2, heroDamage: kills * 1000, souls: 20_000, ...x });
  const amber = { souls: 60_000, kills: 12, players: [p(1, 2), p(2, 9), p(3, 1)] }; const sapphire = { souls: 50_000, kills: 5, players: [p(4, 1), p(5, 4), p(6, 0)] };
  const mark = { t: 100, side: 'amber' as Side, kind: 'fight' as const, count: 3, kills: { amber: 3, sapphire: 0 }, player: null, playerKills: null, sec: 60, before: 0, after: 4000, gain: 4000, top: true, last: false };
  const story = { time: 2285, winner: 'amber' as Side, souls: { amber: 60_000, sapphire: 50_000 }, points: [[0, 0], [2285, 10_000]] as Array<[number, number]>, changes: 1, best: { amber: null, sapphire: null }, rejuv: [], marks: [mark] };
  const session = (score: () => any) => ({ state: () => ({ at: 1, gate: null }), command: () => [], obs: () => {}, overlay: () => ({ bar: { time: 5 }, card: null, popups: [], feed: [] }), score });
  const open = async (o: object = {}) => {
    let url = ''; const stages: Stage[] = []; const shows: Show[] = []; const kept: AutoSettings[] = [];
    const room = new Room({ port: 0, token: TOKEN, overlayKey: KEY, apiUrl: 'https://api.test', print: () => {}, onOpen: (u) => { url = u; }, onStage: (s) => stages.push(s), onShow: (s) => shows.push(s), onAuto: (s) => kept.push(s), show: { ...emptyShow(), bestOf: 3 }, ...o });
    rooms.push(room); expect(await room.open()).toBe(true);
    const call = async (path: string, body?: unknown, auth = TOKEN) => { const r = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() as any }; };
    const tick = (ms: number) => { (room as any).look(); (room as any).auto.tick(Date.now() + ms); };
    return { room, call, tick, stages, shows, kept };
  };

  it('plays a recorded end: counts the game, suggests the MVP and tells the story', async () => {
    const { room, call, tick, shows } = await open(); let score: any = { time: 900, ended: false, winner: null, amber, sapphire, story };
    room.attach(session(() => score));
    expect((await call('/api/scene', { auto: 'start' })).body).toMatchObject({ scene: 'live', auto: { on: true, step: 'live', next: { scene: 'result', by: 'over' } } });
    score = { ...score, time: 2285, ended: true, winner: 'amber' };
    tick(0); expect(shows).toEqual([]); tick(6100);
    expect((await call('/api/state')).body.stage).toMatchObject({ scene: 'result', auto: { next: { scene: 'mvp' } } });
    expect(shows.at(-1)).toMatchObject({ amber: { wins: 1 }, sapphire: { wins: 0 }, games: [{ winner: 'amber', time: 2285 }] });
    tick(40_000); expect(shows.at(-1)!.games[0]!.mvp).toEqual({ side: 'amber', player: 1 });
    expect((await call('/api/state')).body.stage.scene).toBe('mvp');
    tick(90_000); expect((await call('/api/state')).body.stage.scene).toBe('story');
    tick(200_000); expect((await call('/api/state')).body.stage).toMatchObject({ scene: 'break', auto: { step: 'break', next: { scene: 'matchup', ready: false } } });
    expect(shows.at(-1)!.games).toHaveLength(1);
    // The same match, still seen, does not begin the next round; another one does.
    tick(300_000); expect((await call('/api/state')).body.stage.scene).toBe('break');
    room.attach(session(() => ({ time: 20, ended: false, winner: null, amber, sapphire }))); tick(300_001);
    expect((await call('/api/state')).body.stage.scene).toBe('matchup');
  });

  it("stops for a person's scene, but not for a longer countdown or the same scene", async () => {
    const { call } = await open(); await call('/api/scene', { auto: 'start' });
    expect((await call('/api/state')).body.stage).toMatchObject({ scene: 'soon', auto: { mode: 'run' } });
    expect((await call('/api/scene', { scene: 'soon', seconds: 900 })).body.auto.mode).toBe('run');
    expect((await call('/api/scene', { scene: 'break' })).body.auto).toMatchObject({ mode: 'you', resume: 'soon' });
    expect((await call('/api/scene', { auto: 'on' })).body).toMatchObject({ scene: 'soon', auto: { mode: 'run' } });
    expect((await call('/api/scene', { auto: 'go', scene: 'matchup' }))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not on stream yet/) } });
    expect((await call('/api/scene', { auto: 'dance' })).status).toBe(400);
    expect((await call('/api/scene', { auto: 'stop' })).body).toMatchObject({ scene: 'soon', auto: { on: false } });
  });

  it('keeps settings, says nothing of them to the overlay, and does not run after a restart', async () => {
    const { call, kept } = await open({ auto: parseAuto({ ask: true }) });
    expect((await call('/api/state')).body.stage.auto).toMatchObject({ on: false, settings: { ask: true } });
    expect((await call('/api/scene', { auto: 'set', settings: { steps: { mvp: { on: false } } } })).body.auto.settings.steps.mvp.on).toBe(false);
    expect(kept).toHaveLength(1); expect(kept[0]).toMatchObject({ ask: true });
    expect((await call('/api/scene', { auto: 'set', settings: { ask: 3 } })).status).toBe(400); expect(kept).toHaveLength(1);
    expect((await call('/api/overlay', undefined, KEY)).body.stage.auto).toBeUndefined();
  });

  it('sees the series won with the game that just ended', async () => {
    const s = emptyShow(); const { room, call, tick } = await open({ show: { ...s, bestOf: 3, amber: { ...s.amber, wins: 1 } }, auto: parseAuto({ steps: { result: { on: false }, mvp: { on: false }, story: { on: false } } }) });
    let score: any = { time: 900, ended: false, winner: null, amber, sapphire }; room.attach(session(() => score)); await call('/api/scene', { auto: 'start' });
    score = { ...score, ended: true, winner: 'amber' }; tick(0);
    expect((await call('/api/state')).body.stage.auto.next).toMatchObject({ scene: 'winner' });
    tick(7000); expect((await call('/api/state')).body.stage).toMatchObject({ scene: 'winner', auto: { next: null } });
  });

  it('suggests the same best player as the page', () => {
    for (const team of [amber.players, sapphire.players, [p(1, 0, { souls: null, heroDamage: null }), p(2, 0)], []]) expect(bestPlayer(team)).toBe(pageBest(team));
  });
});
