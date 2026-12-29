import { describe, expect, it, vi } from 'vitest';
import { noStats, type HeroFrame } from '../src/observer/frames.js';
import { ObjectiveLog, readObjectives } from '../src/observer/objectives.js';
import { overlayView, type OverlayCatalog } from '../src/observer/overlay.js';

// SYNTHETIC TEST DATA, in the shape of deadlock-api's live SQL rows (docs/API_FEASIBILITY.md).

const at = (sec: number) => sec * 64;
/** Controllers 1-6 are Amber, 7-12 Sapphire. */
const teamOf = (c: number) => (c < 1 || c > 12 ? null : c <= 6 ? 2 : 3);
const rules = (sec: number, o: object = {}) => ({ tick: at(sec), amber: 0, sapphire: 0, amber_end: 0, sapphire_end: 0, rift: -1, rift_at: 0, start: 50, ...o });
const boss = (sec: number, cls: number, loser: number, id = 1) => ({ tick: at(sec), objective_team: loser, entity_killed_class: cls, entity_killed: id });
const pickup = (sec: number, killer: number, team: number, pawn: number) => ({ tick: at(sec), killing_team: killer, user_team: team, event_type: 4, player_pawn: pawn });
const shown = (l: ObjectiveLog, sec: number) => l.popups(at(sec), teamOf).map((p) => [p.kind, p.team, p.count]);

describe('objective wins (objectives.ts)', () => {
  it('gives a boss to the other team, only once the picture is there and for a few seconds', () => {
    const l = new ObjectiveLog();
    l.add('boss', boss(100, 29, 2)); l.add('boss', boss(103, 5, 3)); l.add('boss', boss(104, 8, 4)); l.add('boss', boss(104, 99, 2));
    expect(shown(l, 99)).toEqual([]);
    expect(shown(l, 100)).toEqual([['walker', 3, 1]]);
    expect(shown(l, 105)).toEqual([['midboss', null, 1], ['guardian', 2, 1], ['walker', 3, 1]]);
    expect(shown(l, 108)).toEqual([['midboss', null, 1], ['guardian', 2, 1]]);
    expect(shown(l, 112)).toEqual([]);
  });

  it('counts rejuv pickups per team, and tells a stolen one', () => {
    const l = new ObjectiveLog();
    l.add('rejuv', pickup(100, 2, 2, 11)); l.add('rejuv', pickup(100, 2, 2, 12)); l.add('rejuv', pickup(101, 2, 3, 13));
    l.add('rejuv', { tick: at(102), user_team: 2, event_type: 5, player_pawn: 11 }); // a charge used, not a pickup
    const [first] = l.popups(at(100), teamOf); const later = l.popups(at(103), teamOf);
    expect(later).toMatchObject([{ kind: 'steal', team: 3, count: 1 }, { kind: 'rejuv', team: 2, count: 2 }]);
    expect(later[1]!.id).toBe(first!.id); // the same pop-up, so it doesn't come in twice
  });

  it('shows the urn once for its ten payments, for the team of who is paid', () => {
    const l = new ObjectiveLog();
    for (let i = 0; i < 10; i++) l.add('urn', { tick: at(100) + i * 16, userid: 6, delta: 95 });
    l.add('urn', { tick: at(100), userid: -1, delta: 95 }); l.add('urn', { tick: at(100), userid: 40, delta: 95 });
    expect(shown(l, 103)).toEqual([['urn', 3, 1]]);
  });

  it('shows a Rift when its win is new, not one from before it joined or from a hole', () => {
    const l = new ObjectiveLog();
    l.add('rules', rules(100, { rift: 2, rift_at: 90 })); l.add('rules', rules(101, { rift: 2, rift_at: 90 }));
    expect(shown(l, 102)).toEqual([]);
    l.add('rules', rules(110)); l.add('rules', rules(120, { rift: 3, rift_at: 170 })); l.add('rules', rules(121, { rift: 3, rift_at: 170 }));
    expect(shown(l, 122)).toEqual([['rift', 3, 1]]);
    l.restart('rules'); l.add('rules', rules(200, { rift: 2, rift_at: 230 }));
    expect(shown(l, 201)).toEqual([]);
  });

  it('gives the charges and time left at the asked moment', () => {
    const l = new ObjectiveLog();
    l.add('rules', rules(100)); l.add('rules', rules(110, { amber: 2, amber_end: 340 })); l.add('rules', rules(150, { amber: 1, amber_end: 340 })); l.add('rules', rules(160, { amber_end: 340 }));
    expect(l.rejuv(at(50), 50)).toEqual({ amber: null, sapphire: null });
    expect(l.rejuv(at(109), 109).amber).toBeNull();
    // 340 on the game's clock is 290 of match time: the match started at 50.
    expect(l.rejuv(at(110), 110)).toEqual({ amber: { count: 2, left: 180 }, sapphire: null });
    expect(l.rejuv(at(155), 155).amber).toEqual({ count: 1, left: 135 });
    expect(l.rejuv(at(161), 161).amber).toBeNull();
  });

  it('is on the overlay\'s view, and has its own switch', () => {
    const l = new ObjectiveLog(); l.add('rules', rules(100, { sapphire: 3, sapphire_end: 330 })); l.add('urn', { tick: at(100), userid: 0, delta: 95 });
    const hero = (controller: number, team: number): HeroFrame => ({ controller, slot: controller, name: null, team, heroId: null, alive: true, diedAt: null, killedBy: null, position: null, velocity: [0, 0, 0], health: 1, maxHealth: 1, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: 0, ultReady: null, ultCastAt: null, stats: noStats() });
    const m = { time: 100, tick: at(100), kills: [], heroes: [hero(1, 2), hero(7, 3)] }; const none: OverlayCatalog = { kit: () => null, itemKind: () => null, itemCost: () => null, itemName: () => null, itemParts: () => [], mapRadius: () => null, mapLanes: () => [] };
    const view = (popups: boolean) => overlayView(m, null, { teamBar: true, card: true, popups, items: true, fights: true, feed: true, map: true }, String, none, l);
    expect(view(true)).toMatchObject({ bar: { amber: { rejuv: null }, sapphire: { rejuv: { count: 3, left: 180 } } }, popups: [{ kind: 'urn', team: 2 }] });
    expect(view(false)).toMatchObject({ bar: { sapphire: { rejuv: { count: 3 } } }, popups: [] });
  });
});

describe('reading them (objectives.ts)', () => {
  const sse = (text: string) => new Response(text, { status: 200 });
  const read = (answer: (table: string, n: number) => Response, ac = new AbortController()) => {
    const into = new ObjectiveLog(); const logs: string[] = []; const urls: URL[] = []; const tries = new Map<string, number>();
    const done = readObjectives({
      apiUrl: 'https://api.test/', broadcastUrl: 'https://a.steamcontent.com/tv/1', into, signal: ac.signal, log: (s) => logs.push(s), waits: [1],
      fetchImpl: (async (u: string) => { const url = new URL(u); urls.push(url); const t = /FROM (\w+)/.exec(url.searchParams.get('query')!)![1]!; const n = (tries.get(t) ?? 0) + 1; tries.set(t, n); return answer(t, n); }) as unknown as typeof fetch,
    });
    return { into, logs, urls, tries, done, ac };
  };
  const end = 'event: end\ndata: {}\n\n';

  it('asks for the broadcast it was given, not for a match, and stops at the end', async () => {
    const r = read((t) => sse(t === 'BossKilledEvent' ? `: ping\n\ndata: ${JSON.stringify(boss(100, 29, 2))}\n\ndata: nope\n\ndata: {"message":"Broadcast relay not ready yet"}\n\n${end}` : end));
    await r.done;
    expect(r.urls).toHaveLength(4);
    for (const u of r.urls) { expect(u.origin + u.pathname).toBe('https://api.test/v1/matches/demo/live/query'); expect(u.searchParams.get('broadcast_url')).toBe('https://a.steamcontent.com/tv/1'); expect(u.searchParams.has('match_id')).toBe(false); }
    expect(shown(r.into, 101)).toEqual([['walker', 3, 1]]);
    expect(r.logs).toEqual([]);
  });

  it('comes back after a break without showing a win twice, and says so once', async () => {
    const r = read((t, n) => (n === 1 ? sse(t === 'BossKilledEvent' ? `data: ${JSON.stringify(boss(100, 29, 2))}\n\n` : 'event: error\ndata: busy\n\n') : n === 2 ? new Response('', { status: 429 }) : sse(t === 'BossKilledEvent' ? `data: ${JSON.stringify(boss(100, 29, 2))}\n\n${end}` : end)));
    await r.done;
    expect([...r.tries.values()]).toEqual([3, 3, 3, 3]);
    expect(shown(r.into, 101)).toEqual([['walker', 3, 1]]);
    expect(r.logs).toHaveLength(1);
  });

  it('gives up on a refused query, and stops when the session does', async () => {
    const refused = read(() => new Response('', { status: 400 }));
    await refused.done;
    expect(refused.urls).toHaveLength(4);
    expect(refused.logs.join()).toMatch(/400/);
    const down = read(() => { throw new Error('offline'); });
    await vi.waitFor(() => expect(down.urls.length).toBeGreaterThan(8));
    down.ac.abort(); await down.done;
  });
});
