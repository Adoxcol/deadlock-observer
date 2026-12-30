import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { casterFacts, type FactKind } from '../src/observer/caster.js';
import { ControlServer } from '../src/observer/control.js';
import { noStats, type HeroFrame, type KillEvent } from '../src/observer/frames.js';
import { ObjectiveLog } from '../src/observer/objectives.js';
import { OverlayHistory, matchScore, type MatchScore } from '../src/observer/overlay.js';
import { Room } from '../src/observer/room.js';
import { emptyShow, type Build, type Fight, type Game, type GamePlayer, type Show } from '../src/observer/show.js';
import { StoryLog } from '../src/observer/story.js';

// SYNTHETIC TEST DATA only: made-up players and numbers.

const player = (name: string, p: Partial<GamePlayer> = {}): GamePlayer => ({ name, heroId: 1, hero: 'Hero', kills: 1, deaths: 2, assists: 1, heroDamage: 5000, souls: 10_000, ...p });
const three = (tag: string, over: Array<Partial<GamePlayer>> = []) => [0, 1, 2].map((i) => player(`${tag}${i}`, over[i]));
const score = (o: Partial<MatchScore> = {}, a: GamePlayer[] = three('a'), b: GamePlayer[] = three('b')): MatchScore => ({ time: 1200, ended: false, winner: null, amber: { souls: 30_000, kills: 3, players: a }, sapphire: { souls: 30_000, kills: 3, players: b }, ...o });
const show = (o: Partial<Show> = {}): Show => ({ ...emptyShow(), ...o });
const find = (s: MatchScore, kind: FactKind, w = show(), games: Game[] = []) => casterFacts(s, w, games).filter((f) => f.kind === kind);
const story = (points: Array<[number, number]>, o: object = {}) => { const lead = points.at(-1)![1]; return { time: points.at(-1)![0], winner: null, souls: { amber: 50_000 + lead, sapphire: 50_000 }, points, changes: 0, best: { amber: null, sapphire: null }, rejuv: [], marks: [], ...o } as NonNullable<MatchScore['story']>; };

describe('the facts for casters (caster.ts)', () => {
  it('says nothing about an even match, or about numbers that are not known', () => {
    expect(casterFacts(score(), show())).toEqual([]);
    const unknown = three('a', [0, 1, 2].map(() => ({ kills: null, deaths: null, assists: null, heroDamage: null, souls: null })));
    expect(casterFacts(score({ amber: { souls: null, kills: null, players: unknown } }), show())).toEqual([]);
  });

  it('tells how the lead moved, for the team it moved to', () => {
    const [f] = find(score({ story: story([[900, -6000], [1020, -6000], [1200, 2000]]) }), 'swing', show({ amber: { ...emptyShow().amber, name: 'Night Shift' } }));
    expect(f).toMatchObject({ side: 'amber', big: '+8.0k' }); expect(f!.text).toBe('souls for Night Shift in 3 minutes: from 6.0k behind to 2.0k ahead');
    expect(find(score({ story: story([[900, 1000], [1020, 1000], [1200, 2000]]) }), 'swing')).toEqual([]);
    expect(find(score({ story: story([[900, 0], [1020, -5000], [1200, -9500]]) }), 'swing')[0]!.text).toContain('their lead went from 5.0k to 9.5k');
  });

  it('tells of a comeback only once the team is clearly ahead', () => {
    const best = { amber: null, sapphire: { lead: 9000, t: 700 } };
    expect(find(score({ story: story([[600, -5000], [700, -9000], [1200, 1500]], { best }) }), 'comeback')[0]).toMatchObject({ side: 'amber', big: '9.0k', text: 'souls behind at 11:40, and now Amber lead by 1.5k' });
    expect(find(score({ story: story([[600, -5000], [700, -9000], [1200, 500]], { best }) }), 'comeback')).toEqual([]);
  });

  it('picks out who does the damage, and who does it with few souls', () => {
    const a = three('a', [{ heroDamage: 20_000, souls: 30_000 }]);
    expect(find(score({}, a), 'share')[0]).toMatchObject({ big: '67%', who: { name: 'a0' } });
    const six = Array.from({ length: 6 }, (_, i) => player(`a${i}`, { souls: 20_000 - i * 1000, heroDamage: i === 5 ? 9000 : 5000 }));
    expect(find(score({}, six), 'value')[0]!.text).toBe('damage, the most for Amber, with the fewest souls on the team');
  });

  it('knows a purchase, and waits as long as it can be undone', () => {
    const item = { id: 5, name: 'Echo Shard', kind: 'spirit' as const, cost: 6400, at: 1190, known: true, from: null, kills: 0, damage: 0 };
    const at = (o: object) => { const build = (p: GamePlayer, items: Build['items'] = []): Build => ({ ...p, spent: 0, items }); return score({ builds: { time: 1200, versus: null, one: null, amber: three('a').map((p, i) => build(p, i ? [] : [{ ...item, ...o }])), sapphire: three('b').map((p) => build(p)) } }); };
    expect(find(at({}), 'item')[0]).toMatchObject({ big: '6.4k', text: 'souls just spent on Echo Shard', item: { id: 5 } });
    for (const o of [{ at: 1198 }, { at: 1000 }, { known: false }, { cost: 3200 }]) expect(find(at(o), 'item')).toEqual([]);
    expect(find(at({ at: 960, kills: 6 }), 'power')[0]).toMatchObject({ big: '6 kills', text: 'in 4 minutes with Echo Shard' });
  });

  it('tells the last fight while it is news, and what the series needs', () => {
    const fighter = { name: 'a1', heroId: 1, hero: 'Hero', kills: 2, deaths: 0, assists: 1, heroDamage: 3000, ult: null };
    const fight = { t: 1150, winner: 'amber', best: { side: 'amber', player: 0 }, amber: [fighter], sapphire: [{ ...fighter, name: 'b1' }], points: [], lead: null,
      kills: [1, 2, 3].map((t) => ({ t, killer: { side: t === 3 ? 'sapphire' : 'amber', player: 0 }, victim: { side: t === 3 ? 'amber' : 'sapphire', player: 0 } })) } as Fight;
    expect(find(score({ fights: [fight] }), 'fight')[0]).toMatchObject({ big: '2–1', text: 'Amber win the last fight. a1 had 2 kills and 1 assist, with 3.0k damage' });
    expect(find(score({ time: 1300, fights: [fight] }), 'fight')).toEqual([]);
    const series = (a: number, b: number) => show({ bestOf: 3, amber: { ...emptyShow().amber, wins: a }, sapphire: { ...emptyShow().sapphire, wins: b } });
    expect(find(score(), 'series', series(0, 0))).toEqual([]); expect(find(score(), 'series', series(1, 0))[0]!.text).toBe('Amber win the series with this one');
    expect(find(score(), 'series', series(1, 1))[0]).toMatchObject({ big: 'Game 3', side: null }); expect(find(score({ ended: true }), 'series', series(1, 1))).toEqual([]);
  });

  it('remembers the MVP of the game before, by name', () => {
    const g: Game = { winner: 'sapphire', time: 1800, mvp: { side: 'sapphire', player: 0 }, stats: { amber: { souls: 1, kills: 1, players: [] }, sapphire: { souls: 1, kills: 1, players: [player('a2', { hero: 'Other', kills: 12, deaths: 3, assists: 9 })] } } };
    expect(find(score(), 'mvp', show(), [g])[0]).toMatchObject({ side: 'amber', who: { name: 'a2', hero: 'Hero' }, text: 'of the last game, on Other: 12 / 3 / 9' });
  });

  it('keeps to a few facts, no more than two about one player', () => {
    const a = three('a', [{ deaths: 0, kills: 9, assists: 9, heroDamage: 60_000, souls: 60_000 }]);
    const facts = casterFacts(score({ amber: { souls: 80_000, kills: 20, players: a }, form: { amber: a.map((_, i) => ({ alive: true, ult: false, streak: null, victim: i ? null : { player: 0, kills: 5, since: null } })), sapphire: [] } }, a), show());
    expect(facts.filter((f) => f.who?.name === 'a0')).toHaveLength(2); expect(new Set(facts.map((f) => f.id)).size).toBe(facts.length);
  });
});

/** A match watched from `from` on: hero 1 (Amber) has `kills` so far and 1 death before that. */
function watched(from: number, had: { kills: number; deaths: number }, events: KillEvent[], sec: number, o: { extraDeath?: number } = {}) {
  const log = new StoryLog(); const history = new OverlayHistory(); const wins = new ObjectiveLog();
  for (let t = from; t <= sec; t++) {
    const upTo = events.filter((k) => k.time <= t);
    const hero = (c: number): HeroFrame => ({ controller: c, slot: c, name: `P${c}`, team: c < 7 ? 2 : 3, heroId: c, alive: true, diedAt: null, killedBy: null, position: [0, 0, 0], velocity: [0, 0, 0], health: 1, maxHealth: 1, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: 1000, ultReady: null, ultCastAt: null,
      stats: { ...noStats(), kills: (c === 1 ? had.kills : 0) + upTo.filter((k) => k.attacker === c).length, deaths: (c === 1 ? had.deaths : 0) + upTo.filter((k) => k.victim === c).length + (c === 1 && o.extraDeath && t >= o.extraDeath ? 1 : 0) } });
    const f = { time: t, tick: t * 64, kills: events.filter((k) => k.time > t - 1 && k.time <= t), heroes: [1, 2, 7, 8].map(hero) };
    log.add(f); history.add(f);
  }
  return (t: number) => matchScore(history, wins, t, (id) => `hero ${id}`, log)!.form!.amber[0]!;
}
const kill = (time: number, attacker: number | null, victim: number): KillEvent => ({ time, tick: time * 64, attacker, victim, assisters: [], firstBlood: false });

describe('how a player is doing (story.ts)', () => {
  it('counts a streak and a rival, up to the moment shown', () => {
    const at = watched(0, { kills: 0, deaths: 0 }, [kill(20, 1, 7), kill(30, 1, 8), kill(40, 7, 1), kill(50, 1, 8), kill(60, 1, 8)], 100);
    expect(at(35)).toMatchObject({ streak: 2 }); expect(at(45)).toMatchObject({ streak: 0 });
    expect(at(100)).toMatchObject({ streak: 2, victim: { player: 1, kills: 3, since: null } });
  });
  it("joined late, counts only what was seen, and says since when", () => {
    const at = watched(300, { kills: 5, deaths: 1 }, [kill(320, 1, 7), kill(330, 1, 7), kill(340, 8, 1), kill(350, 1, 7)], 400);
    expect(at(335)).toMatchObject({ streak: null, victim: { player: 0, kills: 2, since: 302 } }); expect(at(400)).toMatchObject({ streak: 1 });
  });
  it('has no streak after a death nobody was named for', () => {
    expect(watched(0, { kills: 0, deaths: 0 }, [kill(20, 7, 1), kill(30, 1, 7)], 100, { extraDeath: 50 })(100)).toMatchObject({ streak: null, victim: null });
  });
});

const servers: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.stop(); });
const TOKEN = 'test-token-0123456789abcdef'; const OVERLAY = 'test-overlay-0123456789abc';
const get = (port: number, path: string, auth: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status: number; body: any }>((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, path, method, headers: { authorization: `Bearer ${auth}`, ...headers } }, (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (c: string) => { b += c; }); res.on('end', () => { let body: any = b; try { body = JSON.parse(b); } catch { /* a page */ } resolve({ status: res.statusCode ?? 0, body }); }); });
  r.on('error', reject); r.end();
});

describe('the caster page (control.ts, room.ts)', () => {
  it('has a key of its own, which opens nothing else', async () => {
    let far = 0; const commands: string[] = [];
    const s = new ControlServer({ port: 0, token: TOKEN, overlayKey: OVERLAY, tunnelFactory: async (p) => { far = p; return { url: 'https://test.trycloudflare.com', stop: async () => {} }; },
      handlers: { state: () => ({ ahead: true }), command: (l) => { commands.push(l); return []; }, overlay: () => ({}), caster: () => ({ facts: 1 }) } });
    servers.push(s); await s.start();
    const link = await get(s.port, '/api/caster/link', TOKEN); const key = link.body.url.split('#key=')[1] as string;
    expect(link.body).toEqual({ url: `${s.url}/caster#key=${key}`, internet: null, wifi: [] });
    expect((await get(s.port, '/api/caster', key)).body).toEqual({ facts: 1 });
    for (const other of [TOKEN, OVERLAY, 'x']) expect((await get(s.port, '/api/caster', other)).status).toBe(401);
    for (const path of ['/api/state', '/api/events', '/api/overlay', '/api/caster/link', '/api/remote']) expect((await get(s.port, path, key)).status).toBe(401);
    expect((await get(s.port, '/api/command', key, { 'content-type': 'application/json' }, 'POST')).status).toBe(401); expect(commands).toEqual([]);
    expect((await get(s.port, '/api/caster', key, {}, 'POST')).status).toBe(405);
    // Elsewhere, for as long as the host has the Remote room open.
    expect((await get(s.port, '/api/internet', TOKEN, {}, 'POST')).status).toBe(200);
    const there = { host: 'observer-remote.local' };
    expect((await get(s.port, '/api/caster/link', TOKEN)).body.internet).toBe(`https://test.trycloudflare.com/caster#key=${key}`);
    expect((await get(far, '/api/caster', key, there)).body).toEqual({ facts: 1 });
    for (const path of ['/api/state', '/api/poll', '/api/session']) expect((await get(far, path, key, there)).status).toBe(401);
    expect((await get(far, '/api/caster/link', key, there)).status).toBe(401);
  });

  it('gets the score the picture has reached, never the state that runs ahead', async () => {
    let now: MatchScore | null = null; let url = '';
    const room = new Room({ apiUrl: 'http://127.0.0.1:9', port: 0, token: TOKEN, print: () => {}, onOpen: (u) => { url = u; }, show: { ...emptyShow(), event: 'Cup' } });
    servers.push({ stop: () => room.close() }); expect(await room.open()).toBe(true);
    const port = Number(new URL(url).port); const key = (await get(port, '/api/caster/link', TOKEN)).body.url.split('#key=')[1] as string;
    const ask = async () => (await get(port, '/api/caster', key)).body;
    expect(await ask()).toMatchObject({ state: 'none', match: null, event: 'Cup' });
    room.attach({ state: () => ({ picture: { telemetry: 9999 } }), command: () => [], obs: () => {}, overlay: () => ({}), score: () => now });
    expect(await ask()).toMatchObject({ state: 'waiting', match: null });
    now = score({ time: 1200 }); await get(port, '/api/game', TOKEN); // reads the picture
    const live = await ask(); expect(live).toMatchObject({ state: 'live', match: { time: 1200 } }); expect(JSON.stringify(live)).not.toContain('9999');
    expect(live.match.paused).toBeNull();
    now = { ...now, pausedSec: 48 }; await get(port, '/api/game', TOKEN);
    const still = (await ask()).match; expect(still.paused).toBeGreaterThanOrEqual(48); expect(still.paused).toBeLessThan(50);
    now = { ...now, time: 1500, ended: true, winner: 'amber' }; await get(port, '/api/game', TOKEN);
    expect(await ask()).toMatchObject({ state: 'over', match: { winner: 'amber' } });
    await room.detach(); room.attach({ state: () => ({}), command: () => [], obs: () => {}, overlay: () => ({}), score: () => null });
    expect((await ask()).match).toBeNull();
  });

  it('is in the installer, and asks for nothing but its own data', () => {
    const nsi = readFileSync(new URL('../app/scripts/setup.nsi', import.meta.url), 'utf8'); const js = readFileSync(new URL('../web/control/caster.js', import.meta.url), 'utf8');
    for (const f of ['caster.html', 'caster.js', 'caster.css']) expect(nsi.split(`control\\${f}"`)).toHaveLength(3);
    expect([...js.matchAll(/fetch\('([^']+)'/g)].map((m) => m[1])).toEqual(['/api/caster']);
  });
});
