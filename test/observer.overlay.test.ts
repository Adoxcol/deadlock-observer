import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_ROOM, ControlServer } from '../src/observer/control.js';
import { noStats, WorldModel, type HeroFrame } from '../src/observer/frames.js';
import { OverlayHistory, overlayHidden, overlayMoment, overlayView, type OverlayCatalog, type OverlayInput, type OverlaySwitches } from '../src/observer/overlay.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { runSpectate } from '../src/observer/spectate.js';
import { Room } from '../src/observer/room.js';
import { emptyShow, liveStage, loadShow, loadStage, MAX_LOGO, parseShow, parseStage, saveShow, saveStage, showVersion, stageLeft, type Show, type Stage } from '../src/observer/show.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only: made-up heroes, and the synthetic match (fixtures) for a whole run.

const hero = (controller: number, team: number, o: Partial<HeroFrame> = {}): HeroFrame => ({
  controller, slot: controller, name: `P${controller}`, team, heroId: null, alive: true, diedAt: null, killedBy: null, position: null, velocity: [0, 0, 0],
  health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: 1000, ultReady: null, ultCastAt: null, stats: noStats(), ...o,
});
const input = (o: Partial<OverlayInput> = {}): OverlayInput => ({ gated: false, lobby: false, clientTime: 100, source: 'playback', unsure: false, coarse: false, stopped: false, stale: false, onAir: null, ...o });
const both = { teamBar: true, card: true, popups: true, feed: true };
const name = (id: number) => `hero ${id}`;
const none: OverlayCatalog = { kit: () => null, itemKind: () => null };

/** Hero 1's net worth is the game second, so a moment says when it is from. */
const seconds = (from: number, to: number, h = new OverlayHistory()) => {
  for (let t = from; t <= to; t++) h.add({ time: t, tick: t * 64, kills: [], heroes: [hero(1, 2, { netWorth: t }), hero(7, 3)] });
  return h;
};

describe('overlay state at the picture (overlay.ts)', () => {
  it('never gives a moment later than the one asked for', () => {
    const h = seconds(0, 130);
    expect(h.at(100)?.time).toBe(100);
    expect(h.at(100.9)?.time).toBe(100);
    expect(h.at(-1)).toBeNull();
    // Telemetry trails the picture: a few seconds' hole is bridged, a longer one isn't.
    expect(h.at(134)?.time).toBe(130);
    expect(h.at(136)).toBeNull();
  });

  it('forgets what came after when time goes back, and the oldest minutes', () => {
    const h = seconds(0, 1000);
    expect(h.at(699)).toBeNull();
    expect(h.at(700)?.time).toBe(700);
    seconds(5, 20, h);
    expect(h.at(900)).toBeNull();
    expect(h.at(12)?.time).toBe(12);
  });

  it('runs later the less sure the picture\'s clock is', () => {
    const h = seconds(0, 130);
    const time = (o: Partial<OverlayInput>) => overlayMoment(h, input(o))?.time ?? null;
    expect(time({ source: 'playback' })).toBe(100);
    expect(time({ source: 'marks' })).toBe(100);
    expect(time({ source: 'fixed' })).toBe(100);
    expect(time({ coarse: true })).toBe(98);
    expect(time({ unsure: true })).toBe(97);
    expect(time({ source: 'estimated' })).toBe(95);
  });

  it('shows nothing when the picture\'s moment isn\'t known', () => {
    const h = seconds(0, 130);
    expect(overlayHidden(input())).toBeNull();
    for (const o of [{ gated: true }, { lobby: true }, { clientTime: null, source: null }, { source: 'assumed' as const }, { stopped: true }, { stale: true }]) {
      expect(overlayHidden(input(o))).toEqual(expect.any(String));
      expect(overlayView(overlayMoment(h, input(o)), 1, both, name, none)).toEqual({ bar: null, card: null, popups: [], feed: [] });
    }
  });

  it('sums the teams in slot order, and gives no total with a hero\'s souls or kills missing', () => {
    const m = { time: 60, tick: 3840, kills: [], heroes: [hero(3, 2, { slot: 1, netWorth: 500, heroId: 7, alive: false, ultReady: true, stats: { ...noStats(), kills: 4, healthPeak: 1000 } }), hero(2, 2, { slot: 2, netWorth: 700, health: 250, ultReady: true, stats: { ...noStats(), kills: 0, healthPeak: 1000 } }), hero(7, 3, { netWorth: null })] };
    const { bar } = overlayView(m, null, both, name, none);
    expect(bar).toEqual({
      time: 60,
      amber: { souls: 1200, kills: 4, rejuv: null, heroes: [{ controller: 3, heroId: 7, hero: 'hero 7', alive: false, hpRatio: 0, ultReady: false }, { controller: 2, heroId: null, hero: null, alive: true, hpRatio: 0.25, ultReady: true }] },
      sapphire: { souls: null, kills: null, rejuv: null, heroes: [{ controller: 7, heroId: null, hero: null, alive: true, hpRatio: null, ultReady: false }] },
    });
  });

  it('feeds the last kills at the picture, newest first, and loses none between kept moments', () => {
    const h = new OverlayHistory(); const heroes = [hero(1, 2, { heroId: 7 }), hero(2, 2), hero(7, 3)];
    const kill = (time: number, attacker: number | null, victim: number | null, assisters: number[] = []) => ({ time, tick: time * 64, victim, attacker, assisters, firstBlood: time === 10 });
    const add = (time: number, kills: ReturnType<typeof kill>[] = []) => h.add({ time, tick: time * 64, heroes, kills });
    add(9.9); add(10, [kill(10, 1, 7, [2])]); // too soon after the last kept moment: only the kill is kept
    add(10.5); add(12, [kill(12, null, 2)]); add(13, [kill(13, 7, null), kill(13, 7, 7)]); add(19);
    const feed = (t: number, on = both) => overlayView(h.at(t), null, on, name, none).feed;
    expect(feed(9.95)).toEqual([]);
    expect(feed(10.5)).toMatchObject([{ killer: { controller: 1, team: 2, hero: 'hero 7', name: 'P1' }, assists: [{ controller: 2 }], victim: { controller: 7, team: 3 }, firstBlood: true }]);
    expect(feed(13).map((k) => [k.killer?.controller ?? null, k.victim.controller])).toEqual([[null, 7], [null, 2], [1, 7]]);
    expect(feed(19).map((k) => k.victim.controller)).toEqual([7, 2]);
    expect(feed(13, { ...both, feed: false })).toEqual([]);
    add(5); add(11); // another match on the stream: the kills after this never happen
    expect(feed(11)).toEqual([]);
  });

  it('puts the hero on camera on the card, and each piece has its own switch', () => {
    const m = { time: 60, tick: 3840, kills: [], heroes: [hero(1, 2, { health: 400, ultReady: true, stats: { ...noStats(), healthPeak: 1000 } }), hero(7, 3, { alive: false, health: 200, ultReady: true, stats: { ...noStats(), healthPeak: 1000 } })] };
    expect(overlayView(m, 1, both, name, none).card).toMatchObject({ controller: 1, name: 'P1', alive: true, hpRatio: 0.4, souls: 1000, ultReady: true });
    // Dead: a pawn can still report health.
    expect(overlayView(m, 7, both, name, none).card).toMatchObject({ alive: false, hpRatio: 0, health: 0, ultReady: false });
    expect(overlayView(m, null, both, name, none).card).toBeNull();
    expect(overlayView(m, 99, both, name, none).card).toBeNull();
    expect(overlayView(m, 1, { ...both, teamBar: false }, name, none)).toMatchObject({ bar: null, card: { controller: 1 } });
    expect(overlayView(m, 1, { ...both, card: false }, name, none)).toMatchObject({ bar: { time: 60 }, card: null });
  });
});

describe('the player card\'s stats (frames.ts, overlay.ts)', () => {
  /** One hero's updates through the world model, at game second `t` (server clock 100 s ahead of it). */
  const world = () => {
    const w = new WorldModel(DEFAULT_PROFILE.world);
    const send = (event: string, t: number, d: object) => w.apply(event, { tick: (t + 100) * 64, game_time: t, ...d }, t * 1000);
    return {
      w,
      ctl: (t: number, d: object = {}) => send('player_controller_entity_update', t, { entity_index: 1, team: 2, player_slot: 1, pawn: 101, hero_id: 7, steam_name: 'Ana', ...d }),
      pawn: (t: number, d: object = {}) => send('player_pawn_entity_update', t, { entity_index: 101, controller: 1, health: 500, max_health: 1000, ...d }),
    };
  };
  const catalog: OverlayCatalog = { kit: (id) => (id === 7 ? [11, 12, 13, 14] : null), itemKind: (id) => (id === 50 ? 'spirit' : null) };
  const cardOf = (w: WorldModel) => { const f = w.frame()!; return overlayView(f, 1, both, name, catalog).card!; };

  it('shows abilities in key order, with their upgrades and the ultimate\'s countdown', () => {
    const { w, ctl, pawn } = world();
    pawn(10, { level: 12 });
    ctl(10, {
      kills: 7, deaths: 2, assists: 4, last_hits: 83, hero_damage: 14853, net_worth: 16863, ultimate_trained: true, ultimate_cooldown_end: 152,
      upgrades: [50, 999], ability_upgrades: [{ ability_id: 14, unlocked: true, tier: 1 }, { ability_id: 11, unlocked: true, tier: 3 }, { ability_id: 12, unlocked: false, tier: 2 }, { ability_id: 77, unlocked: true, tier: 0 }],
    });
    expect(cardOf(w)).toMatchObject({
      level: 12, kills: 7, deaths: 2, assists: 4, lastHits: 83, heroDamage: 14853, souls: 16863, health: 500, hpRatio: 0.5, ultReady: false, ultIn: 42,
      abilities: [{ id: 11, tier: 3 }, { id: 12, tier: null }, { id: 13, tier: null }, { id: 14, tier: 1 }],
      items: [{ id: 50, kind: 'spirit' }], // one the item list doesn't know is left out
    });
    pawn(52);
    expect(cardOf(w)).toMatchObject({ ultReady: true, ultIn: 0 });
  });

  it('keeps the health bar right when the reported maximum lags', () => {
    const { w, ctl, pawn } = world();
    ctl(1); pawn(1, { health: 1000 });
    expect(cardOf(w).hpRatio).toBe(1);
    pawn(2, { health: 2000 });
    expect(cardOf(w).hpRatio).toBe(1);
    // Against the reported 1000 this would still be a full bar.
    pawn(3, { health: 1500 });
    expect(cardOf(w)).toMatchObject({ health: 1500, hpRatio: 0.75 });
    pawn(4, { health: 1500, max_health: 3000 });
    expect(cardOf(w).hpRatio).toBe(0.5);
  });

  it('says nothing it has not been told', () => {
    const { w, pawn } = world(); pawn(1, { team: 2, hero_id: 9, health: null, max_health: null });
    expect(cardOf(w)).toMatchObject({ level: null, kills: null, heroDamage: null, health: null, hpRatio: null, ultIn: null, abilities: null, items: [] });
  });
});

const LOGO = 'data:image/png;base64,iVBORw0KGgo=';
const typed = (o: object = {}) => ({ bestOf: 3, amber: { name: '  Night   Shift ', logo: LOGO, wins: 1 }, sapphire: { name: '', logo: null, wins: 2 }, ...o });

describe('match setup (show.ts)', () => {
  it('tidies what was typed, and drops the score without a series', () => {
    expect(parseShow(typed())).toEqual({ event: null, round: null, bestOf: 3, amber: { name: 'Night Shift', logo: LOGO, wins: 1 }, sapphire: { name: null, logo: null, wins: 2 } });
    expect(parseShow(typed({ bestOf: null }))).toMatchObject({ bestOf: null, amber: { wins: 0 }, sapphire: { wins: 0 } });
    expect(parseShow(typed({ event: ' Night  Cup ', round: ' ' }))).toMatchObject({ event: 'Night Cup', round: null });
    expect(showVersion(parseShow(typed()))).toBe(showVersion(parseShow(typed())));
    expect(showVersion(parseShow(typed()))).not.toBe(showVersion(emptyShow()));
  });

  it('says what is wrong with it', () => {
    const amber = (o: object) => () => parseShow(typed({ amber: { name: 'A', logo: null, wins: 0, ...o } }));
    expect(() => parseShow(null)).toThrow(/Amber side: missing/);
    expect(() => parseShow(typed({ bestOf: 4 }))).toThrow(/Best of/);
    expect(() => parseShow(typed({ event: 'x'.repeat(61) }))).toThrow('Event: at most 60 characters.');
    expect(() => parseShow(typed({ round: 5 }))).toThrow(/Round/);
    expect(amber({ name: 'x'.repeat(41) })).toThrow(/at most 40/);
    expect(amber({ wins: 3 })).toThrow(/Amber side: games won must be 0 to 2/);
    expect(amber({ wins: 0.5 })).toThrow(/games won/);
    expect(amber({ wins: 2 })).toThrow(/Only one team can win 2/);
    for (const logo of ['https://example.com/a.png', 'data:image/svg+xml;base64,AAAA', 'data:text/html;base64,AAAA', 7]) expect(amber({ logo })).toThrow(/isn't a picture/);
    expect(amber({ logo: `data:image/png;base64,${'A'.repeat(MAX_LOGO)}` })).toThrow(/too large/);
  });

  it('is kept in its file, and a broken file is reported', () => {
    const dir = mkdtempSync(join(tmpdir(), 'observer-show-')); const path = join(dir, 'observer-match.json');
    try {
      expect(loadShow(path)).toEqual({ show: emptyShow(), problem: null });
      saveShow(path, parseShow(typed()));
      expect(loadShow(path)).toEqual({ show: parseShow(typed()), problem: null });
      writeFileSync(path, '{ nope');
      expect(loadShow(path)).toMatchObject({ show: emptyShow(), problem: expect.stringContaining('observer-match.json') });
      expect(readFileSync(path, 'utf8')).toBe('{ nope');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the overlay\'s link (control.ts)', () => {
  const servers: ControlServer[] = [];
  afterEach(async () => { for (const s of servers.splice(0)) await s.stop(); });
  const TOKEN = 'test-token-0123456789abcdef'; const KEY = 'overlay-key-0123456789abcdef';
  const make = async (o: Partial<ConstructorParameters<typeof ControlServer>[0]> = {}) => {
    const s = new ControlServer({ port: 0, token: TOKEN, overlayKey: KEY, pages: CONTROL_ROOM, handlers: { state: () => ({ secret: 1 }), command: () => [], overlay: () => ({ bar: null, card: null }) }, ...o });
    servers.push(s); await s.start();
    return s;
  };

  it('reads the overlay and opens nothing else', async () => {
    const s = await make();
    const get = (path: string, auth?: string, init: RequestInit = {}) => fetch(s.url + path, { ...init, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), 'content-type': 'application/json' } });
    expect(await (await get('/api/overlay', KEY)).json()).toEqual({ bar: null, card: null });
    expect((await get('/api/overlay')).status).toBe(401);
    expect((await get('/api/overlay', TOKEN)).status).toBe(401);
    expect((await get('/api/overlay', KEY, { method: 'POST', body: '{}' })).status).toBe(405);
    for (const path of ['/api/state', '/api/events', '/api/remote', '/api/overlay/link']) expect((await get(path, KEY)).status).toBe(401);
    for (const path of ['/api/command', '/api/obs', '/api/internet']) expect((await get(path, KEY, { method: 'POST', body: '{"line":":pause"}' })).status).toBe(401);
    // The room gets the link; the key sits after #, which a browser never sends.
    expect(await (await get('/api/overlay/link', TOKEN)).json()).toEqual({ url: `${s.url}/overlay#key=${KEY}` });
    for (const path of ['/overlay', '/overlay.js', '/overlay.css']) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(await r.text()).not.toContain(KEY);
    }
  });

  it('serves ability and item icons', async () => {
    const s = await make({ icons: async (id) => (id === 50 ? { type: 'image/webp', body: Buffer.from('RIFF') } : null) });
    const r = await fetch(`${s.url}/icon/50`);
    expect([r.status, r.headers.get('content-type'), await r.text()]).toEqual([200, 'image/webp', 'RIFF']);
    expect((await fetch(`${s.url}/icon/51`)).status).toBe(404);
    expect((await fetch(`${(await make()).url}/icon/50`)).status).toBe(404);
  });

  it('lets the control room change the match setup, and the overlay only read it', async () => {
    let show: Show = emptyShow();
    const s = await make({ handlers: { state: () => ({}), command: () => [], overlay: () => ({}), show: { get: () => show, set: (b) => { show = parseShow(b); } } } });
    const call = (path: string, auth: string, body?: unknown) => fetch(s.url + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const auth of [KEY, 'wrong']) for (const body of [undefined, typed()]) expect((await call('/api/show', auth, body)).status).toBe(401);
    expect((await call('/api/overlay/show', KEY, typed())).status).toBe(405);
    expect((await call('/api/overlay/show', TOKEN)).status).toBe(401);
    expect(show).toEqual(emptyShow());
    // Two logos are far more than a command's 4 KB.
    const logo = `data:image/png;base64,${'A'.repeat(300_000)}`;
    const big = typed({ amber: { name: 'A', logo, wins: 0 }, sapphire: { name: 'B', logo, wins: 0 } });
    expect((await call('/api/show', TOKEN, big)).status).toBe(200);
    expect(await (await call('/api/overlay/show', KEY)).json()).toEqual(show);
    expect(show.sapphire).toMatchObject({ name: 'B', logo });
    const bad = await call('/api/show', TOKEN, typed({ bestOf: 2 }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: expect.stringMatching(/Best of/) });
    expect((await call('/api/command', TOKEN, { line: 'x'.repeat(5000) })).status).toBe(413);
  });

  it('is not served to remote guests', async () => {
    let port = 0;
    const s = await make({ tunnelFactory: async (p) => { port = p; return { url: 'https://test.trycloudflare.com', stop: async () => {} }; } });
    await fetch(`${s.url}/api/internet`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    const { request } = await import('node:http');
    const status = (path: string, auth: string) => new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path, headers: { host: 'observer-remote.local', authorization: `Bearer ${auth}` } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on('error', reject); r.end();
    });
    for (const path of ['/overlay', '/overlay.js', '/api/overlay', '/api/overlay/link', '/api/overlay/show', '/api/show', '/api/scene', '/icon/50']) for (const auth of [KEY, TOKEN]) expect(await status(path, auth)).toBe(403);
  });
});

describe('scenes (show.ts)', () => {
  it('counts down to a moment, and never below nothing', () => {
    const s = parseStage({ scene: 'break', seconds: 300 }, 1000);
    expect(s).toEqual({ scene: 'break', endsAt: 301_000, at: 1000 });
    expect([stageLeft(s, 1000), stageLeft(s, 61_000), stageLeft(s, 900_000)]).toEqual([300, 240, 0]);
    expect(parseStage({ scene: 'soon' }, 5)).toEqual({ scene: 'soon', endsAt: null, at: 5 });
    expect(parseStage({ scene: 'live', seconds: 60 }, 5).endsAt).toBeNull();
    for (const bad of [{}, { scene: 'nope' }, { scene: 'break', seconds: 0 }, { scene: 'break', seconds: 14_401 }, { scene: 'break', seconds: '5' }]) expect(() => parseStage(bad)).toThrow();
  });

  it('goes on after a restart, but not on another day or from a broken file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'observer-scene-')); const path = join(dir, 'observer-scene.json');
    try {
      expect(loadStage(path)).toEqual(liveStage());
      const s = parseStage({ scene: 'break', seconds: 300 }, 1000); saveStage(path, s);
      expect(loadStage(path, 61_000)).toEqual(s);
      expect(loadStage(path, 24 * 3600_000)).toEqual(liveStage());
      for (const text of ['{ nope', 'null', '{"scene":"x","endsAt":null,"at":1000}']) { writeFileSync(path, text); expect(loadStage(path, 2000)).toEqual(liveStage()); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the room between matches (room.ts)', () => {
  const TOKEN = 'test-token-0123456789abcdef'; const KEY = 'overlay-key-0123456789abcdef';
  const rooms: Room[] = [];
  afterEach(async () => { for (const r of rooms.splice(0)) await r.close(); });
  const open = async (o: Partial<ConstructorParameters<typeof Room>[0]> = {}) => {
    let url = ''; const printed: string[] = [];
    const room = new Room({ port: 0, token: TOKEN, overlayKey: KEY, apiUrl: 'https://api.test', print: (l) => printed.push(l), onOpen: (u) => { url = u; }, ...o });
    rooms.push(room);
    expect(await room.open()).toBe(true);
    const call = async (path: string, body?: unknown, auth = TOKEN) => {
      const r = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as any };
    };
    return { room, call, printed, url: () => url };
  };
  const session = (o: object = {}) => ({ state: () => ({ at: 1, gate: null, cuts: 3 }), command: (l: string) => [`did ${l}`], obs: () => {}, overlay: () => ({ bar: { time: 5 }, card: null, popups: [], feed: [] }), ...o });

  it('works before, during and after a match on one address', async () => {
    const { room, call, url } = await open(); const first = url();
    const idle = { idle: true, gate: null, stage: { scene: 'live', left: null } };
    expect((await call('/api/state')).body).toMatchObject(idle);
    expect((await call('/api/overlay', undefined, KEY)).body).toMatchObject({ bar: null, card: null, popups: [], feed: [], stage: { scene: 'live' } });
    expect((await call('/api/command', { line: ':take 1' })).body.replies).toEqual(['No match is being observed right now.']);
    expect((await call('/api/obs', { address: null })).status).toBe(400);
    expect((await call('/api/show', typed())).status).toBe(200);
    room.attach(session());
    expect((await call('/api/state')).body).toMatchObject({ cuts: 3, stage: { scene: 'live' } });
    expect((await call('/api/state')).body.idle).toBeUndefined();
    expect((await call('/api/overlay', undefined, KEY)).body.bar).toEqual({ time: 5 });
    expect((await call('/api/command', { line: ':take 1' })).body.replies).toEqual(['did :take 1']);
    await room.detach();
    expect((await call('/api/state')).body).toMatchObject(idle);
    expect((await call('/api/overlay', undefined, KEY)).body.bar).toBeNull();
    expect((await call('/api/show')).body.amber.name).toBe('Night Shift');
    expect(url()).toBe(first);
  });

  it('puts a scene on stream only when told, over the match, and keeps it across matches', async () => {
    const stages: Stage[] = []; const shows: Show[] = [];
    const { room, call } = await open({ onStage: (s) => stages.push(s), onShow: (s) => shows.push(s) });
    expect((await call('/api/scene', { scene: 'break' }, KEY)).status).toBe(401);
    expect((await call('/api/scene')).status).toBe(405);
    await call('/api/show', typed());
    const before = (await call('/api/overlay', undefined, KEY)).body.show;
    const put = await call('/api/scene', { scene: 'break', seconds: 300, event: 'Night Cup', round: 'Final' });
    expect(put.body.scene).toBe('break'); expect(put.body.left).toBeGreaterThan(295);
    // The event joins the setup and leaves the teams alone; the setup's form leaves the event alone.
    expect(shows.at(-1)).toEqual({ ...parseShow(typed()), event: 'Night Cup', round: 'Final' });
    await call('/api/show', typed({ bestOf: 5 }));
    expect((await call('/api/overlay/show', undefined, KEY)).body).toMatchObject({ event: 'Night Cup', round: 'Final', bestOf: 5 });
    room.attach(session());
    const view = (await call('/api/overlay', undefined, KEY)).body;
    expect(view).toMatchObject({ bar: null, stage: { scene: 'break' } }); expect(view.show).not.toBe(before);
    await room.detach();
    expect((await call('/api/state')).body.stage.scene).toBe('break');
    // Nothing changes when any part of it is wrong.
    for (const bad of [{ scene: 'nope' }, { scene: 'soon', seconds: -1 }, { scene: 'soon', event: 'x'.repeat(61) }]) expect((await call('/api/scene', bad)).status).toBe(400);
    expect((await call('/api/state')).body.stage.scene).toBe('break');
    expect(stages).toHaveLength(1);
    room.attach(session());
    await call('/api/scene', { scene: 'live' });
    expect((await call('/api/overlay', undefined, KEY)).body).toMatchObject({ bar: { time: 5 }, stage: { scene: 'live', left: null } });
  });

  it("lets a match's remote guests and log go when it ends", async () => {
    const stop = vi.fn(async () => {});
    const room = new Room({ port: 0, token: TOKEN, overlayKey: KEY, apiUrl: 'https://api.test', print: () => {} });
    const s = (room as any).server as ControlServer; (s as any).o.tunnelFactory = async () => ({ url: 'https://test.trycloudflare.com', stop });
    rooms.push(room); await room.open(); room.attach(session()); room.log('a line');
    const call = async (method: string) => (await fetch(`${s.url}/api/internet`, { method, headers: { authorization: `Bearer ${TOKEN}` } })).json() as Promise<any>;
    expect(await call('POST')).toMatchObject({ internetEnabled: true });
    await room.detach();
    expect(stop).toHaveBeenCalledOnce();
    expect(await call('GET')).toMatchObject({ internetEnabled: false });
    expect((s as any).logs).toEqual([]);
  });

  it('says so when its port is taken, and can try again', async () => {
    const a = await open(); const port = Number(new URL(a.url()).port); const printed: string[] = [];
    const b = new Room({ port, token: TOKEN, apiUrl: 'https://api.test', print: (l) => printed.push(l) }); rooms.push(b);
    expect(await b.open()).toBe(false);
    expect(printed.join()).toMatch(/Control API not started/);
    await a.room.close();
    expect(await b.open()).toBe(true);
  });
});

describe('the overlay on a whole run (spectate.ts)', () => {
  it('shows the picture\'s moment while the control room is ahead of it, and keeps its switches', async () => {
    // The whole match (15 s) arrives at once; the picture is 8 s behind it, where Ana (controller 1) is hurt but alive. She dies at 9.7 s.
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const outDir = mkdtempSync(join(tmpdir(), 'observer-overlay-'));
    const kept: OverlaySwitches[] = []; const shows: Show[] = []; const logs: string[] = [];
    let url = ''; let token = ''; const key = 'overlay-key-0123456789abcdef';
    const ac = new AbortController();
    const run = runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir, syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 8, anticipationSec: 1.5,
      playcast: false, tvDebug: false, signal: ac.signal, input: new PassThrough(), log: (l) => logs.push(l),
      controlPort: 0, onControl: (u, t) => { url = u; token = t; }, overlayKey: key, onOverlay: (s) => kept.push(s), onShow: (s) => shows.push(s),
    });
    try {
      await vi.waitFor(() => expect(url).not.toBe(''), { timeout: 5000 });
      const get = async (path: string, auth: string) => (await fetch(url + path, { headers: { authorization: `Bearer ${auth}` } })).json() as Promise<any>;
      const cmd = async (line: string) => (await (await fetch(`${url}/api/command`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ line }) })).json() as { replies: string[] }).replies.join('\n');
      const alive = (v: any) => v.bar?.amber.heroes.find((h: any) => h.controller === 1)?.alive;
      await vi.waitFor(async () => expect((await get('/api/overlay', key)).bar).not.toBeNull(), { timeout: 5000 });
      await cmd(':take Ana');
      const [view, state] = await Promise.all([get('/api/overlay', key), get('/api/state', token)]);
      expect(state.heroes.find((h: any) => h.controller === 1).alive).toBe(false); // the staff screen knows already
      expect(alive(view)).toBe(true);
      expect(view.bar.time).toBeLessThanOrEqual(state.picture.showing);
      expect(view.card).toMatchObject({ controller: 1, name: 'Ana', alive: true });
      expect(state.overlay).toEqual({ teamBar: true, card: true, popups: true, feed: true, hidden: null, estimated: false });
      // It dies on the overlay once the picture gets there.
      await vi.waitFor(async () => { const v = await get('/api/overlay', key); expect(alive(v)).toBe(false); expect(v.bar.time).toBeGreaterThanOrEqual(9.3); }, { timeout: 6000, interval: 50 });

      expect(await cmd(':overlay bar off')).toMatch(/overlay: team bar off/);
      expect((await get('/api/overlay', key)).bar).toBeNull();
      expect(await cmd(':overlay nope')).toMatch(/usage: :overlay bar on\|off/);
      expect(kept).toEqual([{ teamBar: false, card: true, popups: true, feed: true }]);
      // With a person on the camera nobody knows whose view it is; a lobby slot's picture is ahead of telemetry.
      await cmd(':pause');
      expect((await get('/api/overlay', key)).card).toBeNull();
      await cmd(':overlay bar on'); await cmd(':watch lobby');
      expect(await get('/api/overlay', key)).toMatchObject({ bar: null, card: null });
      // The match setup: kept, told to the overlay by its version, and never in the state, which remote guests see.
      const before = (await get('/api/overlay', key)).show;
      const res = await fetch(`${url}/api/show`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(typed()) });
      expect(res.status).toBe(200);
      expect(shows).toEqual([parseShow(typed())]);
      expect((await get('/api/overlay', key)).show).not.toBe(before);
      expect(await get('/api/overlay/show', key)).toEqual(parseShow(typed()));
      expect(logs.join('\n')).toMatch(/match setup: Night Shift \(Amber\) against Sapphire \(Sapphire\), 1-2 in a best of 3/);
      expect(JSON.stringify(await get('/api/state', token)) + logs.join('')).not.toContain(LOGO);
      expect((await get('/api/state', token)).overlay.hidden).toMatch(/lobby/);
      // The key never reaches the log or the staff screens' state, which remote guests see too.
      expect(logs.join('\n') + JSON.stringify(await get('/api/state', token))).not.toContain(key);
    } finally { ac.abort(); await run.catch(() => {}); rmSync(outDir, { recursive: true, force: true }); }
  }, 20_000);
});
