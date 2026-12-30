import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_ROOM, ControlServer } from '../src/observer/control.js';
import { noStats, WorldModel, type HeroFrame } from '../src/observer/frames.js';
import { OverlayHistory, matchScore, overlayHidden, overlayMoment, overlayShown, overlayView, pauseStats, PauseWatch, PAUSE_STATS_SEC, type OverlayCatalog, type OverlayInput, type OverlaySwitches } from '../src/observer/overlay.js';
import { ObjectiveLog } from '../src/observer/objectives.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { runSpectate } from '../src/observer/spectate.js';
import { Room } from '../src/observer/room.js';
import { addGame, emptyShow, liveStage, loadShow, loadStage, MAX_LOGO, parseCasters, parseShow, parseStage, removeGame, saveShow, saveStage, sceneProblem, seriesWinner, setMvp, showVersion, stageLeft, swapGame, turnGame, type Game, type Show, type Stage } from '../src/observer/show.js';
// @ts-expect-error a plain page script, without types
import { alike, bestPlayer, breakable, camSpaces, overStage, readable } from '../web/control/scenes.js';
import { reportName, scoreAfter } from '../web/control/report.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only: made-up heroes, and the synthetic match (fixtures) for a whole run.

const hero = (controller: number, team: number, o: Partial<HeroFrame> = {}): HeroFrame => ({
  controller, slot: controller, name: `P${controller}`, team, heroId: null, alive: true, diedAt: null, killedBy: null, position: [0, 0, 0], velocity: [0, 0, 0],
  health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: 1000, ultReady: null, ultCastAt: null, stats: noStats(), ...o,
});
const input = (o: Partial<OverlayInput> = {}): OverlayInput => ({ gated: false, lobby: false, clientTime: 100, source: 'playback', unsure: false, coarse: false, stopped: false, stale: false, onAir: null, ...o });
const both = { teamBar: true, card: true, popups: true, items: true, fights: true, feed: true, map: true };
const name = (id: number) => `hero ${id}`;
const none: OverlayCatalog = { kit: () => null, itemKind: () => null, itemCost: () => null, itemName: () => null, itemParts: () => [], mapRadius: () => null, mapLanes: () => [] };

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

  it('adds up what a hero\'s items cost, by kind', () => {
    const kinds = { 1: 'weapon', 2: 'weapon', 3: 'spirit', 4: 'vitality' } as const;
    const catalog: OverlayCatalog = { ...none, itemKind: (id) => kinds[id as 1] ?? null, itemCost: (id) => (id === 4 ? null : id * 800) };
    const spent = (items: number[]) => {
      const h = new OverlayHistory(); h.add({ time: 1, tick: 64, kills: [], heroes: [hero(1, 2, { stats: { ...noStats(), items } })] });
      return overlayView(h.at(1), 1, both, name, catalog).card!.spent;
    };
    expect(spent([1, 2, 3])).toEqual({ weapon: 2400, vitality: 0, spirit: 2400 });
    expect(spent([])).toEqual({ weapon: 0, vitality: 0, spirit: 0 });
    expect(spent([1, 4])).toBeNull(); // its price isn't known
  });

  it('puts the living heroes on the map', () => {
    const h = new OverlayHistory(); const catalog = { ...none, mapRadius: () => 10_000 };
    h.add({ time: 1, tick: 64, kills: [], heroes: [hero(1, 2, { position: [0, 0, 300], heroId: 5 }), hero(2, 2, { position: [5000, 5000, 0], alive: false }), hero(3, 2, { position: null }), hero(7, 3, { position: [5000, 7500, 0] }), hero(8, 3, { position: [-12_000, -10_000, 0] })] });
    const m = h.at(1);
    // East is right and north is up; not the dead, nor one whose position isn't known.
    expect(overlayView(m, 7, both, name, catalog).map).toEqual([
      { controller: 1, team: 2, heroId: 5, hero: 'hero 5', x: 0.5, y: 0.5, onAir: false },
      { controller: 7, team: 3, heroId: null, hero: null, x: 0.75, y: 0.125, onAir: true },
      { controller: 8, team: 3, heroId: null, hero: null, x: 0, y: 1, onAir: false },
    ]);
    expect(overlayView(m, 7, { ...both, map: false }, name, catalog).map).toBeNull();
    expect(overlayView(m, 7, both, name, none).map).toBeNull(); // the map's size isn't loaded
  });

  it('has a hero without a place yet as dead: they were when the stream began', () => {
    const h = new OverlayHistory();
    h.add({ time: 1, tick: 64, kills: [], heroes: [hero(1, 2, { position: null }), hero(2, 2)] });
    expect(overlayView(h.at(1), null, both, name, none).bar!.amber.heroes.map((x) => x.alive)).toEqual([false, true]);
  });

  it('draws the standing towers, and each lane as far as a team has one standing', () => {
    const lane: Array<[number, number]> = [[0, -10_000], [0, -5000], [0, 0], [0, 5000], [0, 10_000]];
    const far: Array<[number, number]> = [[8000, -10_000], [8000, 10_000]];
    const catalog = { ...none, mapRadius: () => 10_000, mapLanes: () => [lane, far] };
    const tower = (type: string, team: number, y: number, alive = true) => ({ key: `${type}:${y}`, type, team, lane: null, position: [100, y, 0] as [number, number, number], health: 1, maxHealth: 1, alive, damage: 0 });
    const h = new OverlayHistory();
    h.add({ time: 1, tick: 64, kills: [], heroes: [hero(1, 2)], objectives: [tower('trooper_boss', 2, -200, false), tower('boss_tier2', 2, -5000), tower('trooper_boss', 3, 4900), tower('boss_tier3', 3, 8000), tower('mid_boss', 4, 0)] });
    const base = overlayView(h.at(1), null, both, name, catalog).mapBase!;
    // Not the fallen guardian, nor the Midboss; the Patron stands back in the base.
    expect(base.towers).toEqual([{ kind: 'walker', team: 2, x: 0.505, y: 0.75 }, { kind: 'guardian', team: 3, x: 0.505, y: 0.255 }, { kind: 'patron', team: 3, x: 0.505, y: 0.047 }]);
    expect(base.lanes).toEqual([
      { team: null, points: [[0.5, 0.75], [0.5, 0.5], [0.5, 0.25]] },
      { team: 2, points: [[0.5, 1], [0.5, 0.75]] },
      { team: 3, points: [[0.5, 0.25], [0.5, 0]] },
      { team: null, points: [[0.9, 1], [0.9, 0]] },
    ]);
    expect(overlayView(h.at(1), null, { ...both, map: false }, name, catalog).mapBase).toBeNull();
    expect(overlayView(h.at(1), null, both, name, none).mapBase).toBeNull();
  });

  it('lets a long name go on at a second line after an underscore', () => {
    expect(breakable('The_wandering_observer').split('\u200b')).toEqual(['The_', 'wandering_', 'observer']);
    expect(breakable(breakable('a_b'))).toBe('a_\u200bb');
    for (const same of ['Fern', 'two words', 'end_', 'end__']) expect(breakable(same)).toBe(same);
  });

  it('puts the camps that are up and the Mid-Boss on the map', () => {
    const w = new WorldModel(DEFAULT_PROFILE.world);
    const neutral = (delta: string, entity_index: number, health: number, o: object = {}) => w.apply(`trooper_neutral_entity_${delta}`, { tick: 640, game_time: 10, entity_index, health, ...o });
    neutral('create', 1, 150, { max_health: 150, create_time: 5, position: [1000, 1000, 0] });
    neutral('create', 2, 400, { max_health: 400, create_time: 5, position: [1400, 1000, 0] });
    neutral('create', 3, 2000, { max_health: 2000, create_time: 5, position: [1000, 5000, 0] });
    neutral('create', 4, 150, { max_health: 150, create_time: 9, position: [1100, 5000, 0] }); // next to it, from another spawn
    neutral('create', 5, 0, { max_health: 150, create_time: 5, position: [0, 0, 0] });
    w.apply('mid_boss_entity_create', { tick: 640, game_time: 10, entity_index: 9, health: 500, max_health: 500, team: 4, position: [0, 0, -800] });
    const base = () => {
      const h = new OverlayHistory(); h.add({ ...w.frame()!, heroes: [hero(1, 2)] });
      return overlayView(h.at(10), null, both, name, { ...none, mapRadius: () => 10_000 }).mapBase!;
    };
    expect(base().camps).toEqual([{ x: 0.56, y: 0.45, size: 2 }, { x: 0.55, y: 0.25, size: 3 }, { x: 0.555, y: 0.25, size: 1 }]);
    expect(base().midBoss).toEqual({ x: 0.5, y: 0.5 });
    // Hurt isn't down. One falls, one leaves the stream, and the boss dies.
    neutral('update', 1, 20); neutral('update', 2, 0); neutral('leave', 3, 90);
    w.apply('mid_boss_entity_update', { tick: 640, game_time: 10, entity_index: 9, health: 0 });
    expect(base().camps).toEqual([{ x: 0.55, y: 0.45, size: 1 }, { x: 0.555, y: 0.25, size: 1 }]);
    expect(base().midBoss).toBeNull();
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
      expect(overlayView(overlayMoment(h, input(o)), 1, both, name, none)).toEqual({ pause: null, bar: null, card: null, popups: [], items: [], fight: null, feed: [], map: null, mapBase: null });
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

  it('shows a pause with the bar, its numbers once it goes on, and drops the old news', () => {
    const h = new OverlayHistory(); const heroes = [hero(1, 2), hero(7, 3)];
    h.add({ time: 60, tick: 3840, heroes, kills: [{ time: 60, tick: 3840, victim: 7, attacker: 1, assisters: [], firstBlood: true }] });
    let made = 0; const stats = { fight: null, lead: null, damage: { amber: 1, sapphire: 2 }, best: { amber: null, sapphire: null } };
    const at = (sec: number | null, on = both) => overlayView(h.at(60), 1, on, name, none, null, null, null, sec === null ? null : { sec, stats: () => { made++; return stats; } });
    expect(at(null)).toMatchObject({ pause: null, feed: [{}] });
    expect(at(3)).toMatchObject({ pause: { sec: 3, stats: null }, bar: { time: 60 }, card: { controller: 1 }, feed: [{}] });
    expect(at(PAUSE_STATS_SEC - 0.1)).toMatchObject({ pause: { stats: null }, feed: [] }); expect(made).toBe(0);
    expect(at(PAUSE_STATS_SEC).pause).toEqual({ sec: PAUSE_STATS_SEC, stats });
    expect(at(30, { ...both, teamBar: false }).pause).toBeNull();
    // Two seconds of play later, the kill before a minute's pause is no news.
    h.add({ time: 62, tick: 3840 + 62 * 64, heroes, kills: [] });
    expect(overlayView(h.at(62), 1, both, name, none).feed).toEqual([]);
  });

  it('takes the moment to show from the clock, so a margin reaches back over a pause', () => {
    const shown = (back: number) => ({ time: 100, pausedSec: 10 - back });
    expect(overlayShown(input({ shown }))).toEqual({ time: 100, pausedSec: 10 });
    expect(overlayShown(input({ shown, source: 'estimated' }))).toEqual({ time: 100, pausedSec: 5 });
    expect(overlayShown(input({ shown, gated: true }))).toBeNull();
    expect(overlayShown(input())).toEqual({ time: 100, pausedSec: null });
  });

  it('keeps to one pause while the clock steps back and forth', () => {
    const w = new PauseWatch(); const see = (time: number, pausedSec: number | null = null) => { const s = w.see({ time, pausedSec }); return [s.time, s.pausedSec]; };
    expect(see(99)).toEqual([99, null]);
    expect([see(100, 1), see(98.5), see(100, 0.5), see(100, 3)]).toEqual([[100, 1], [100, 1], [100, 1], [100, 3]]);
    // Play went on; the clock steps back into the pause, which is over.
    expect([see(100.5), see(100, 57), see(101)]).toEqual([[100.5, null], [100, null], [101, null]]);
    expect([see(120, 0), see(121)]).toEqual([[120, 0], [121, null]]); // the next one
    expect(see(40, 2)).toEqual([40, 2]); // another match
    expect([see(5), see(40, 1)]).toEqual([[5, null], [40, 1]]);
  });

  it('puts the pause\'s numbers together, and says when a lead isn\'t the whole match\'s', () => {
    const player = (n: string, heroDamage: number | null) => ({ name: n, heroId: 1, hero: 'Hero', kills: 1, deaths: 0, assists: 0, heroDamage, souls: 1000 });
    const team = (...players: ReturnType<typeof player>[]) => ({ souls: 1, kills: 1, players });
    const story = (from: number) => ({ time: 900, winner: null, souls: { amber: 1, sapphire: 1 }, points: [[from, 0], [900, 2]] as Array<[number, number]>, changes: 0, best: { amber: { lead: 2, t: 900 }, sapphire: null }, rejuv: [], marks: [] });
    const score = { time: 900, ended: false, winner: null, amber: team(player('a', 500), player('b', 900)), sapphire: team(player('c', null), player('d', 100)) };
    const kill = (side: 'amber' | 'sapphire') => ({ t: 890, killer: { side, player: 0 }, victim: { side: side === 'amber' ? 'sapphire' as const : 'amber' as const, player: 0 } });
    const last = { t: 880, winner: 'amber' as const, best: { side: 'amber' as const, player: 0 }, kills: [kill('amber'), kill('sapphire'), kill('amber')], points: [], lead: null, amber: [], sapphire: [] };
    expect(pauseStats({ ...score, story: story(5) }, last)).toMatchObject({ fight: { amber: 2, sapphire: 1 }, lead: { amber: 2, sapphire: 0, since: null }, damage: { amber: 1400, sapphire: null }, best: { amber: { name: 'b' }, sapphire: { name: 'd' } } });
    expect(pauseStats({ ...score, story: story(300) }, null)).toMatchObject({ fight: null, lead: { since: 300 } });
    expect(pauseStats(score, null).lead).toBeNull();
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
  const catalog: OverlayCatalog = { kit: (id) => (id === 7 ? [11, 12, 13, 14] : null), itemKind: (id) => (id === 50 ? 'spirit' : null), itemCost: (id) => (id === 50 ? 1600 : null), itemName: () => null, itemParts: () => [], mapRadius: () => null, mapLanes: () => [] };
  const cardOf = (w: WorldModel) => { const f = w.frame()!; return overlayView(f, 1, both, name, catalog).card!; };

  it('shows abilities in key order, with their upgrades and the ultimate\'s countdown', () => {
    const { w, ctl, pawn } = world();
    pawn(10, { level: 12 });
    ctl(10, {
      kills: 7, deaths: 2, assists: 4, last_hits: 83, hero_damage: 14853, net_worth: 16863, ultimate_trained: true, ultimate_cooldown_end: 152,
      upgrades: [50, 999], ability_upgrades: [{ ability_id: 14, unlocked: true, tier: 1 }, { ability_id: 11, unlocked: true, tier: 3 }, { ability_id: 12, unlocked: false, tier: 2 }, { ability_id: 77, unlocked: true, tier: 0 }],
    });
    expect(cardOf(w)).toMatchObject({
      level: 11, kills: 7, deaths: 2, assists: 4, lastHits: 83, heroDamage: 14853, souls: 16863, health: 500, hpRatio: 0.5, ultReady: false, ultIn: 42,
      abilities: [{ id: 11, tier: 3 }, { id: 12, tier: null }, { id: 13, tier: null }, { id: 14, tier: 1 }],
      items: [{ id: 50, kind: 'spirit' }], // one the item list doesn't know is left out
      spent: null, // and a sum without it would be wrong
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
    expect(parseShow(typed())).toEqual({ event: null, round: null, bestOf: 3, amber: { name: 'Night Shift', logo: LOGO, colour: null, wins: 1 }, sapphire: { name: null, logo: null, colour: null, wins: 2 }, games: [], key: null, story: null, builds: null, fight: null, casters: [], brand: { logo: null, sponsors: [], live: true } });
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

  it('takes team colours, a tournament logo and up to four sponsors', () => {
    const amber = (colour: unknown) => parseShow(typed({ amber: { name: 'A', logo: null, wins: 0, colour } })).amber.colour;
    expect(amber('#F07FC0')).toBe('#f07fc0'); expect(amber(null)).toBeNull();
    for (const bad of ['red', '#fff', 'url(x)', 5]) expect(() => amber(bad)).toThrow(/colour/);
    const brand = { logo: LOGO, sponsors: [LOGO, LOGO], live: false };
    expect(parseShow(typed({ brand })).brand).toEqual(brand);
    expect(() => parseShow(typed({ brand: { ...brand, sponsors: Array(5).fill(LOGO) } }))).toThrow(); expect(() => parseShow(typed({ brand: { ...brand, logo: 'https://example.com/a.png' } }))).toThrow();
    expect(showVersion(parseShow(typed({ brand })))).not.toBe(showVersion(parseShow(typed())));
  });

  it('keeps black text readable on a team colour, and notices two that look the same', () => {
    expect(readable('#7fb0f5')).toBe('#7fb0f5'); expect(readable('#101840')).not.toBe('#101840');
    expect(alike('#e8a33a', '#e9a53d')).toBe(true); expect(alike('#e8a33a', '#7fb0f5')).toBe(false);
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

describe('the list of finished games (show.ts)', () => {
  const side = (souls: number) => ({ souls, kills: 1, players: [{ name: `P${souls}`, heroId: 1, hero: 'Infernus', kills: 1, deaths: 2, assists: 3, heroDamage: 4, souls }] });
  const game = (winner: 'amber' | 'sapphire', o: Partial<Game> = {}): Game => ({ winner, time: 1500, stats: null, mvp: null, ...o });
  const none = { name: null, logo: null, wins: 0 };
  const series = (o: Partial<Show> = {}): Show => ({ ...emptyShow(), bestOf: 3, ...o });

  it('counts a game for its winner, takes it back, and gives it to the other team', () => {
    let s = addGame(addGame(series(), game('amber')), game('sapphire'));
    expect([s.amber.wins, s.sapphire.wins, s.games.length, seriesWinner(s)]).toEqual([1, 1, 2, null]);
    s = turnGame(s, 1);
    expect([s.amber.wins, s.sapphire.wins, seriesWinner(s)]).toEqual([2, 0, 'amber']);
    expect(() => addGame(s, game('amber'))).toThrow(/already won/);
    s = removeGame(s, 0);
    expect([s.amber.wins, s.games]).toEqual([1, [game('amber')]]);
    for (const i of [1, -1, 'x', undefined]) { expect(() => removeGame(s, i)).toThrow(/isn't in the list/); expect(() => turnGame(s, i)).toThrow(/isn't in the list/); }
    expect(parseShow(s)).toEqual(s);
  });

  it('keeps only the last game without a series, and no score', () => {
    const s = addGame(addGame(emptyShow(), game('amber')), game('sapphire'));
    expect(s).toMatchObject({ games: [game('sapphire')], amber: { wins: 0 }, sapphire: { wins: 0 } });
    expect(removeGame(turnGame(s, 0), 0)).toMatchObject({ games: [], amber: { wins: 0 }, sapphire: { wins: 0 } });
  });

  it('may list fewer games than were won, never more', () => {
    expect(parseShow({ bestOf: 5, amber: { ...none, wins: 2 }, sapphire: none, games: [game('amber')] }).games).toHaveLength(1);
    expect(() => parseShow({ bestOf: 5, amber: none, sapphire: none, games: [game('amber')] })).toThrow(/list of games has 1 won/);
    expect(() => parseShow({ bestOf: null, amber: none, sapphire: none, games: [game('amber'), game('amber')] })).toThrow(/New series/);
    for (const games of ['x', [{ winner: 'red' }], [game('amber', { time: -1 })], [{ ...game('amber'), stats: {} }]]) expect(() => parseShow({ bestOf: 3, amber: { ...none, wins: 1 }, sapphire: none, games })).toThrow();
  });

  it('keeps each game with its team when the sides are swapped', () => {
    const g = game('amber', { stats: { amber: side(1), sapphire: side(2) } });
    expect(swapGame(g)).toEqual(game('sapphire', { stats: { amber: side(2), sapphire: side(1) } }));
    expect(swapGame(swapGame(g))).toEqual(g);
    expect(swapGame({ ...g, mvp: { side: 'amber', player: 0 } }).mvp).toEqual({ side: 'sapphire', player: 0 });
  });

  it("takes an MVP from the last game's players only", () => {
    const g = game('amber', { stats: { amber: side(1), sapphire: side(2) } }); const s = addGame(series(), g);
    expect(sceneProblem('mvp', s)).toMatch(/choose the player/);
    const m = setMvp(s, { side: 'sapphire', player: 0 });
    expect(m.games[0]!.mvp).toEqual({ side: 'sapphire', player: 0 }); expect(sceneProblem('mvp', m)).toBeNull(); expect(parseShow(m)).toEqual(m);
    for (const bad of [null, {}, { side: 'amber', player: 1 }, { side: 'amber', player: '0' }, { side: 'red', player: 0 }]) expect(() => setMvp(s, bad)).toThrow(/isn't in the last game/);
    expect(() => setMvp(addGame(s, game('sapphire')), { side: 'amber', player: 0 })).toThrow(/no players' stats/);
    expect(() => setMvp(series(), { side: 'amber', player: 0 })).toThrow(/no players' stats/);
  });

  it('suggests the player with the largest part in the team, and copes with no numbers', () => {
    const p = (kills: number | null, deaths: number | null, heroDamage: number | null) => ({ kills, deaths, assists: 2, heroDamage, souls: 100 });
    expect(bestPlayer([p(1, 5, 100), p(9, 2, 900), p(9, 8, 900)])).toBe(1);
    expect(bestPlayer([p(null, null, null), p(1, 0, 5)])).toBe(1);
    expect(bestPlayer([])).toBe(-1);
  });
});

describe('the score at the end of a match (overlay.ts)', () => {
  it('says who won only once the fall has been shown, and stops counting there', () => {
    const h = seconds(0, 130); const wins = new ObjectiveLog();
    wins.add('boss', { tick: 100 * 64, objective_team: 3, entity_killed_class: 31, entity_killed: 9 });
    expect(matchScore(h, wins, 99, name)).toMatchObject({ time: 99, ended: false, winner: null, amber: { souls: 99 } });
    expect(matchScore(h, wins, 100, name)).toMatchObject({ time: 100, ended: true, winner: 'amber' });
    expect(matchScore(h, wins, 130, name)).toMatchObject({ time: 100, ended: true, winner: 'amber', amber: { souls: 100, players: [{ name: 'P1', souls: 100 }] } });
    expect(matchScore(h, wins, 200, name)).toBeNull();
    // A pause between the fall and now: ticks went on, game time didn't.
    expect(matchScore(h, wins, 130, name, null, null, null, (tick) => (tick === 6400 ? 110 : null))).toMatchObject({ time: 110, amber: { souls: 110 } });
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

  it('serves the map', async () => {
    const s = await make({ map: async () => ({ type: 'image/png', body: Buffer.from('PNG') }) });
    const r = await fetch(`${s.url}/map?1`);
    expect([r.status, r.headers.get('content-type'), await r.text()]).toEqual([200, 'image/png', 'PNG']);
    expect((await fetch(`${(await make()).url}/map`)).status).toBe(404);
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
    for (const path of ['/overlay', '/overlay.js', '/api/overlay', '/api/overlay/link', '/api/overlay/show', '/api/show', '/api/game', '/api/report', '/api/renders', '/api/renders/7', '/api/scene', '/api/check', '/overlay/replay', '/api/overlay/replay', '/icon/50', '/map']) for (const auth of [KEY, TOKEN]) expect(await status(path, auth)).toBe(403);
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

  it('reads the casters as typed, and older setups without them', () => {
    expect(parseCasters([{ name: ' Ana ', role: 'Play-by-play' }, { name: '', role: ' ' }, { name: 'Bo', role: '', cam: false }]))
      .toEqual([{ name: 'Ana', role: 'Play-by-play', cam: true }, { name: 'Bo', role: null, cam: false }]);
    expect(() => parseCasters([{ role: 'Analyst' }])).toThrow(/type the name/);
    for (const bad of ['Ana', Array(5).fill({ name: 'x' }), [{ name: 'x'.repeat(41) }], [{ name: 3 }]]) expect(() => parseCasters(bad)).toThrow();
    const { casters: _, ...old } = emptyShow(); expect(parseShow(old).casters).toEqual([]);
    expect(sceneProblem('casters', emptyShow())).toMatch(/at least one name/);
  });

  it("gives every webcam a 16:9 space of its own on the page", () => {
    for (const n of [1, 2, 3, 4]) {
      const spaces: Array<{ x: number; y: number; w: number; h: number }> = camSpaces(Array.from({ length: n }, () => ({ name: 'x', cam: true })));
      expect(spaces).toHaveLength(n);
      spaces.forEach((s, i) => { expect(s.w / s.h).toBeCloseTo(16 / 9, 2); expect(s.x).toBeGreaterThanOrEqual(i ? spaces[i - 1]!.x + spaces[i - 1]!.w + 16 : 0); expect(s.x + s.w).toBeLessThanOrEqual(1920); });
    }
    expect(camSpaces([{ name: 'a', cam: false }, { name: 'b', cam: true }]).map((s: { name: string }) => s.name)).toEqual(['b']);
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

describe('a strip over the live match (scenes.js)', () => {
  /** As much of a page as the strips need. */
  class Node {
    className = ''; textContent = ''; style = { setProperty() {}, removeProperty() {} }; dataset: Record<string, string> = {}; kids: unknown[] = []; scrollWidth = 0; clientWidth = 1; offsetHeight = 0;
    classList = { add: () => {} };
    append(...kids: unknown[]) { this.kids.push(...kids); }
    replaceChildren(...kids: unknown[]) { this.kids = kids; }
    setAttribute() {}
    querySelector(sel: string): Node | null {
      for (const k of this.kids) if (k instanceof Node) { const hit = k.className.split(' ').includes(sel.slice(1)) ? k : k.querySelector(sel); if (hit) return hit; }
      return null;
    }
    get text(): string { return this.textContent + this.kids.map((k) => (k instanceof Node ? k.text : String(k))).join(' '); }
  }
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the souls lead in place while the souls change, so it rises into view once', () => {
    vi.stubGlobal('document', { createElement: () => new Node(), createElementNS: () => new Node() });
    const root = new Node(); const draw = overStage(root as never); const show = emptyShow();
    const lead = (amber: number) => ({ kind: 'lead', story: { points: [[0, 0], [60, amber - 9000]], souls: { amber, sapphire: 9000 }, best: { amber: { t: 60, lead: amber - 9000 }, sapphire: null }, marks: [], rejuv: [], changes: 0 } });
    draw(lead(10_000), show); const first = root.querySelector('.sc-lead');
    expect(first?.text).toContain('+1.0 k');
    draw(lead(12_000), show);
    expect(root.querySelector('.sc-lead')).toBe(first);
    expect(first?.text).toContain('+3.0 k'); expect(first?.text).not.toContain('+1.0 k');
    // Taken off and shown again, it rises anew.
    draw(null, show); expect(root.querySelector('.sc-lead')).toBeNull();
    draw(lead(12_000), show); expect(root.querySelector('.sc-lead')).not.toBe(first);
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
    expect((await call('/api/overlay', undefined, KEY)).body).toMatchObject({ bar: null, card: null, popups: [], items: [], fight: null, feed: [], stage: { scene: 'live' } });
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

  it("puts the casters on stream, and their names over the live match for 12 s", async () => {
    const { call } = await open(); const casters = [{ name: 'Ana', role: 'Play-by-play', cam: true }, { name: 'Bo', role: null, cam: false }];
    const names = async () => (await call('/api/overlay', undefined, KEY)).body.stage.names;
    expect((await call('/api/scene', { scene: 'casters' })).body.error).toMatch(/at least one name/);
    expect((await call('/api/scene', { names: true })).body.error).toMatch(/at least one name/);
    expect((await call('/api/scene', { names: true }, KEY)).status).toBe(401);
    expect((await call('/api/scene', { scene: 'casters', casters })).body).toMatchObject({ scene: 'casters', casters: 2 });
    expect((await call('/api/overlay/show', undefined, KEY)).body.casters).toEqual(casters);
    expect((await call('/api/scene', { scene: 'casters', casters: [] })).status).toBe(400);
    expect((await call('/api/scene', { names: true })).body.error).toMatch(/live match/);
    await call('/api/scene', { scene: 'live' }); expect(await names()).toBe(false);
    await call('/api/show', typed()); // the match setup's form leaves them alone
    expect((await call('/api/scene', { names: true })).body.names).toBe(true); expect(await names()).toBe(true);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 12_001);
    try { expect(await names()).toBe(false); } finally { now.mockRestore(); }
    expect((await call('/api/scene', { names: false })).body.names).toBe(false); expect(await names()).toBe(false);
    await call('/api/scene', { names: true }); await call('/api/scene', { scene: 'break' }); await call('/api/scene', { scene: 'live' });
    expect(await names()).toBe(false); // a scene in between ends it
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

  const score = (o: object = {}) => ({ time: 1500, ended: false, winner: null, amber: { souls: 10, kills: 1, players: [{ name: 'Ana', heroId: 1, hero: 'Infernus', kills: 1, deaths: 0, assists: 0, heroDamage: 5, souls: 10 }] }, sapphire: { souls: 20, kills: 2, players: [] }, ...o }) as any;

  it('shows the match-up of the running match, and never the last one', async () => {
    let s = score(); const { room, call } = await open();
    await call('/api/scene', { scene: 'matchup' });
    const line = async () => (await call('/api/overlay/show', undefined, KEY)).body.lineup; const is = async () => (await call('/api/overlay', undefined, KEY)).body.show;
    expect(await line()).toBeNull(); const empty = await is();
    room.attach(session({ score: () => s }));
    expect(await line()).toEqual({ amber: [{ name: 'Ana', heroId: 1, hero: 'Infernus' }], sapphire: [] });
    const full = await is(); expect(full).not.toBe(empty);
    s = score({ time: 1600 }); expect(await is()).toBe(full); // a new score isn't a new match-up
    await room.detach(); expect(await line()).toBeNull();
    room.attach(session({ score: () => null })); expect(await line()).toBeNull();
    await call('/api/scene', { scene: 'live' }); expect(await line()).toBeNull();
  });

  it('puts key players and an MVP on stream with the numbers they had then', async () => {
    let s = score({ sapphire: { souls: 20, kills: 2, players: [{ name: 'Cy', heroId: 3, hero: 'Vindicta', kills: 2, deaths: 1, assists: 0, heroDamage: 9, souls: 20 }] } });
    const { room, call } = await open(); const shown = async () => (await call('/api/overlay/show', undefined, KEY)).body;
    const key = { amber: 0, sapphire: 0 };
    expect((await call('/api/scene', { scene: 'key', key })).body.error).toMatch(/once a match has been shown/);
    room.attach(session({ score: () => s }));
    expect((await call('/api/scene', { scene: 'key', key: { amber: 0, sapphire: 4 } })).status).toBe(400);
    expect((await call('/api/scene', { scene: 'key', key })).status).toBe(200);
    s = score({ time: 1600 });
    expect((await shown()).key).toMatchObject({ time: 1500, amber: { name: 'Ana' }, sapphire: { name: 'Cy', souls: 20 } });
    expect((await call('/api/scene', { scene: 'mvp', mvp: { side: 'amber', player: 0 } })).status).toBe(400);
    expect((await call('/api/state')).body.stage.scene).toBe('key');
    await call('/api/game', { winner: 'amber', time: 1600, stats: true });
    expect((await call('/api/scene', { scene: 'mvp', mvp: { side: 'amber', player: 0 }, round: 'Final' })).body.scene).toBe('mvp');
    expect(await shown()).toMatchObject({ round: 'Final', games: [{ mvp: { side: 'amber', player: 0 } }] });
    // After a restart the last game's players are still there to choose from.
    const again = await open({ show: parseShow({ ...(await call('/api/show')).body }) });
    expect((await again.call('/api/game')).body).toMatchObject({ seen: null, pool: { time: 1600, amber: { players: [{ name: 'Ana' }] } } });
  });

  it('records a game only when told, and keeps the score it was shown', async () => {
    const shows: Show[] = []; const { room, call } = await open({ onShow: (x) => shows.push(x) });
    expect((await call('/api/game', undefined, KEY)).status).toBe(401);
    expect((await call('/api/game', { winner: 'amber' }, KEY)).status).toBe(401);
    expect((await call('/api/scene', { scene: 'result' })).body.error).toMatch(/confirm who won/);
    expect((await call('/api/scene', { scene: 'winner' })).body.error).toMatch(/series length/);
    expect((await call('/api/game', { winner: 'amber', stats: true })).body.error).toMatch(/No match has been shown/);
    await call('/api/show', typed({ amber: { name: 'Night Shift', logo: null, wins: 0 }, sapphire: { name: null, logo: null, wins: 1 } }));
    room.attach(session({ score: () => score() }));
    expect((await call('/api/game')).body.seen).toMatchObject({ ended: false, recorded: false });
    // The picture plays on after the match's telemetry, then stops at the end.
    let end = false; await room.detach(() => score(end ? { ended: true, winner: 'amber', time: 1510 } : {}));
    expect((await call('/api/game')).body.seen).toMatchObject({ time: 1500, ended: false });
    end = true;
    await vi.waitFor(async () => expect((await call('/api/game')).body.seen).toMatchObject({ time: 1510, ended: true, winner: 'amber' }), { timeout: 3000 });
    expect((await call('/api/show')).body.amber.wins).toBe(0);
    const r = (await call('/api/game', { winner: 'amber', time: 1510, stats: true })).body;
    expect(r).toMatchObject({ show: { amber: { wins: 1 }, sapphire: { wins: 1 }, games: [{ winner: 'amber', time: 1510, stats: { amber: { souls: 10 } } }] }, seen: { recorded: true } });
    expect(shows.at(-1)).toEqual(r.show);
    expect((await call('/api/scene', { scene: 'result' })).body.scene).toBe('result');
    expect((await call('/api/game', { remove: 0 })).body.error).toMatch(/Game result is on stream/);
    // The teams change sides: names come from the form, the games go along.
    await call('/api/show', { ...typed({ amber: { name: null, logo: null, wins: 1 }, sapphire: { name: 'Night Shift', logo: null, wins: 1 } }), swapped: true });
    expect((await call('/api/game')).body).toMatchObject({ show: { games: [{ winner: 'sapphire', stats: { sapphire: { souls: 10 } } }] }, seen: { winner: 'sapphire', sapphire: { souls: 10 } } });
    expect((await call('/api/game', { winner: 'sapphire', time: null })).body.show.sapphire.wins).toBe(2);
    expect((await call('/api/scene', { scene: 'winner' })).body.scene).toBe('winner');
    expect((await call('/api/show', typed({ games: [], sapphire: { name: null, logo: null, wins: 0 } }))).body.error).toMatch(/Series winner is on stream/);
  });

  const story = (o: object = {}) => ({ time: 1500, winner: null, souls: { amber: 30_000, sapphire: 20_000 }, points: [[0, 0], [1500, 10_000]], changes: 0, best: { amber: { lead: 10_000, t: 1500 }, sapphire: null }, rejuv: [],
    marks: [{ t: 900, side: 'amber', kind: 'walker', count: 1, kills: null, player: { name: 'Ana', heroId: 1, hero: 'Infernus' }, playerKills: null, sec: 120, before: 2000, after: 5000, gain: 3000, top: true, last: false }], ...o });

  it('gives a game with its story and builds for the match report, to the host alone', async () => {
    const builds = { time: 1500, amber: [{ name: 'Ana', heroId: 1, hero: 'Infernus', souls: 10, spent: 0, items: [], bought: [] }], sapphire: [] };
    const { room, call } = await open();
    expect(await call('/api/report')).toMatchObject({ status: 404 }); expect((await call('/api/report?game=0')).status).toBe(404);
    room.attach(session({ score: () => score({ story: story(), builds }) }));
    expect((await call('/api/report')).body).toMatchObject({ winner: null, time: 1500, story: { points: [[0, 0], [1500, 10_000]] }, builds: { amber: [{ name: 'Ana' }] } });
    await call('/api/game', { winner: 'amber', time: 1500, stats: true });
    expect((await call('/api/report?game=0')).body).toMatchObject({ winner: 'amber', story: { marks: [{ kind: 'walker' }] }, builds: { amber: [{ name: 'Ana' }] } });
    // Asked for every two seconds, or by the overlay: they go without.
    for (const g of [(await call('/api/game')).body.show.games[0], (await call('/api/show')).body.games[0], (await call('/api/overlay/show', undefined, KEY)).body.games[0]]) { expect(g.stats).toBeTruthy(); expect(g).not.toHaveProperty('story'); expect(g).not.toHaveProperty('builds'); }
    await call('/api/show', (await call('/api/show')).body); // sent back as it was answered
    expect((await call('/api/report?game=0')).body).toMatchObject({ story: { marks: [{ kind: 'walker' }] }, builds: { amber: [{ name: 'Ana' }] } });
    await call('/api/show', { ...typed(), swapped: true });
    expect((await call('/api/report?game=0')).body).toMatchObject({ winner: 'sapphire', story: { marks: [{ side: 'sapphire' }] }, builds: { sapphire: [{ name: 'Ana' }] } });
    expect((await call('/api/report', undefined, KEY)).status).toBe(401);
  });

  it('names the report\'s file, and gives a score only when the list has every game', () => {
    const show = { ...emptyShow(), event: 'Night Cup!', bestOf: 3, amber: { name: 'A/B', logo: null, colour: null, wins: 1 }, sapphire: { name: null, logo: null, colour: null, wins: 1 }, games: [{ winner: 'sapphire' }, { winner: 'amber' }] } as unknown as Show;
    expect(reportName(show, 1)).toBe('night-cup-game-2-a-b-vs-sapphire');
    expect([scoreAfter(show, 0), scoreAfter(show, 1), scoreAfter(show, null)]).toEqual([[0, 1], [1, 1], null]);
    expect(scoreAfter({ ...show, amber: { ...show.amber, wins: 2 } }, 0)).toBeNull();
  });

  it('puts the souls lead or two players over the live match for 20 s, at the picture', async () => {
    const cy = { name: 'Cy', heroId: 3, hero: 'Vindicta', kills: 2, deaths: 1, assists: 0, heroDamage: 9, souls: 20 };
    let s: any = score({ story: null, sapphire: { souls: 20, kills: 2, players: [cy] } }); const { room, call } = await open();
    const strip = async () => (await call('/api/overlay', undefined, KEY)).body.strip; const put = (body: object) => call('/api/scene', body);
    expect((await put({ strip: 'lead' })).body.error).toMatch(/during a match/);
    room.attach(session({ score: () => s }));
    expect(await strip()).toBeNull();
    expect((await put({ strip: 'lead' })).body.error).toMatch(/long enough/);
    expect((await put({ strip: 'duel', key: { amber: 0, sapphire: 3 } })).body.error).toMatch(/one player from each/);
    expect((await put({ strip: 'nope' })).status).toBe(400);
    expect(await strip()).toBeNull(); // a refused press changes nothing
    expect((await put({ strip: 'duel', key: { amber: 0, sapphire: 0 } })).body.strip).toBe('duel');
    expect(await strip()).toMatchObject({ kind: 'duel', amber: { name: 'Ana' }, sapphire: { name: 'Cy' }, kills: { amber: 1, sapphire: 2 } });
    s = { ...s, story: story() };
    expect((await put({ strip: 'lead' })).body.strip).toBe('lead'); expect(await strip()).toMatchObject({ kind: 'lead', story: { changes: 0 } });
    // The picture's moment is lost: nothing. Caster names take its place, and a scene ends it.
    const was = s; s = null; expect(await strip()).toBeNull(); expect((await put({ strip: 'lead' })).body.error).toMatch(/isn't known/); s = was;
    await call('/api/show', typed({ casters: [{ name: 'Mo', role: null, cam: true }] }));
    expect((await put({ names: true })).body).toMatchObject({ names: true, strip: null }); expect((await put({ strip: 'lead' })).body).toMatchObject({ names: false, strip: 'lead' });
    const now = Date.now(); const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 20_100); expect(await strip()).toBeNull(); clock.mockRestore();
    expect((await put({ strip: null })).body.strip).toBeNull(); await put({ strip: 'lead' });
    expect((await put({ scene: 'break' })).body.strip).toBeNull(); expect((await put({ strip: 'lead' })).status).toBe(400);
    await put({ scene: 'live' }); expect(await strip()).toBeNull();
  });

  it('shows builds: a player over the match, everyone, two against each other and one over time', async () => {
    const item = (id: number, o: object = {}) => ({ id, name: `Item ${id}`, kind: 'weapon', cost: 6400, at: 900, known: true, from: null, kills: 1, damage: 500, ...o });
    const p = (n: string, items: object[]) => ({ name: n, heroId: 1, hero: 'Infernus', kills: 1, deaths: 0, assists: 0, heroDamage: 9, souls: 9, spent: 6400, items });
    const builds = (time = 1500): any => ({ time, amber: [p('Ana', [item(1)])], sapphire: [p('Cy', [item(2, { known: false })]), p('Di', [])], versus: null, one: null });
    const { room, call } = await open(); let s: any = score({ builds: null }); const put = (body: object) => call('/api/scene', body);
    const strip = async () => (await call('/api/overlay', undefined, KEY)).body.strip; const shown = async () => (await call('/api/overlay/show', undefined, KEY)).body.builds;
    room.attach(session({ score: () => s }));
    expect((await put({ scene: 'builds' })).body.error).toMatch(/no items/); expect((await put({ strip: 'build', one: { side: 'amber', player: 0 } })).body.error).toMatch(/choose a player/);
    s = score({ builds: builds() });
    expect((await call('/api/game')).body.builds).toMatchObject({ time: 1500, amber: [{ name: 'Ana', items: [{ id: 1 }] }], sapphire: [{ items: [{ id: 2 }] }, { items: [] }] });
    expect((await put({ strip: 'build', one: { side: 'sapphire', player: 5 } })).status).toBe(400);
    expect((await put({ strip: 'build', one: { side: 'sapphire', player: 0 } })).body.strip).toBe('build');
    expect(await strip()).toMatchObject({ kind: 'build', side: 'sapphire', player: { name: 'Cy', items: [{ id: 2 }] } });
    expect((await put({ scene: 'versus' })).body.error).toMatch(/one player from each/);
    expect((await put({ scene: 'versus', versus: { amber: 0, sapphire: 1 } })).body.scene).toBe('versus');
    // What it shows stays as it was, also when it's put on again without a choice.
    s = score({ builds: builds(1600) }); expect((await put({ scene: 'versus' })).status).toBe(200); expect(await shown()).toMatchObject({ time: 1500, versus: { amber: 0, sapphire: 1 } });
    expect((await put({ scene: 'timeline', one: { side: 'sapphire', player: 0 } })).body.error).toMatch(/hasn't bought anything/);
    expect((await put({ scene: 'timeline', one: { side: 'amber', player: 0 } })).status).toBe(200); expect(await shown()).toMatchObject({ time: 1600, one: { side: 'amber', player: 0 }, versus: null });
    // Through a change of sides and a restart.
    await room.detach(); await call('/api/show', { ...typed(), swapped: true });
    const kept = (await call('/api/show')).body; expect(kept.builds).toMatchObject({ one: { side: 'sapphire', player: 0 }, sapphire: [{ name: 'Ana', items: [{ at: 900 }] }] });
    const again = await open({ show: parseShow(kept) }); expect((await again.call('/api/scene', { scene: 'timeline' })).status).toBe(200); expect((await again.call('/api/game')).body.builds.sapphire[0].name).toBe('Ana');
    expect(parseShow({ ...kept, builds: { ...kept.builds, amber: [{ items: [{ id: 'x' }] }] } }).builds).toBeNull();
  });

  it('keeps the turning points it was told to show, through a restart and a change of sides', async () => {
    const { room, call } = await open(); let s: any = score({ story: story({ marks: [] }) });
    expect((await call('/api/scene', { scene: 'story' })).body.error).toMatch(/Turning points/);
    room.attach(session({ score: () => s }));
    expect((await call('/api/scene', { scene: 'story' })).status).toBe(400);
    s = score({ story: story() }); expect((await call('/api/scene', { scene: 'story' })).body.scene).toBe('story');
    s = score({ story: story({ time: 1700 }) }); await call('/api/game');
    expect((await call('/api/overlay/show', undefined, KEY)).body.story).toMatchObject({ time: 1500, marks: [{ side: 'amber' }] });
    await room.detach(); await call('/api/show', { ...typed(), swapped: true });
    const kept = (await call('/api/show')).body; expect(kept.story).toMatchObject({ souls: { sapphire: 30_000 }, marks: [{ side: 'sapphire', after: -5000 }] });
    expect((await call('/api/game')).body.seen.story).toMatchObject({ time: 1700, marks: [{ side: 'sapphire' }] });
    const again = await open({ show: parseShow(kept) }); expect((await again.call('/api/scene', { scene: 'story' })).status).toBe(200);
  });

  it('puts a chosen fight on stream and keeps it, through a restart and a change of sides', async () => {
    const who = (x: string) => ({ name: x, heroId: 1, hero: 'Infernus', kills: 1, deaths: 0, assists: 0, heroDamage: 5, ult: null });
    const fight = (t: number, o: object = {}) => ({ t, winner: 'amber', best: { side: 'amber', player: 0 }, kills: [{ t: 10, killer: { side: 'amber', player: 0 }, victim: { side: 'sapphire', player: 0 } }],
      points: [[0, 0, 0], [14, 5, 2]], lead: { before: 100, after: 900, later: null }, amber: [who('Ana')], sapphire: [who('Cy')], ...o });
    const { room, call } = await open(); let s: any = score({ fights: [] }); const put = (body: object) => call('/api/scene', { scene: 'fight', ...body });
    expect((await put({})).body.error).toMatch(/Team fight/);
    room.attach(session({ score: () => s }));
    expect((await put({})).status).toBe(400);
    s = score({ fights: [fight(300), fight(900)] });
    expect((await call('/api/game')).body).toMatchObject({ fights: [{ t: 300 }, { t: 900 }] }); expect((await call('/api/game')).body.seen.fights).toBeUndefined();
    expect((await put({ fight: 301 })).body.error).toMatch(/isn't in the list/);
    expect((await put({ fight: 300 })).body.scene).toBe('fight');
    const shown = async () => (await call('/api/overlay/show', undefined, KEY)).body.fight;
    expect((await shown()).t).toBe(300); await put({}); expect((await shown()).t).toBe(900);
    await room.detach(); await call('/api/show', { ...typed(), swapped: true });
    const kept = (await call('/api/show')).body; expect(kept.fight).toMatchObject({ winner: 'sapphire', lead: { before: -100 }, sapphire: [{ name: 'Ana' }] });
    expect((await call('/api/game')).body.fights[0]).toMatchObject({ t: 300, winner: 'sapphire' });
    const again = await open({ show: parseShow(kept) }); expect((await again.call('/api/game')).body.fights).toHaveLength(1); expect((await again.call('/api/scene', { scene: 'fight' })).status).toBe(200);
  });

  it('forgets a match this PC turns out to play in', async () => {
    const { room, call } = await open(); room.attach(session({ score: () => score() }));
    expect((await call('/api/game')).body.seen).not.toBeNull();
    await room.detach('forget');
    expect((await call('/api/game')).body.seen).toBeNull();
  });

  it("falls back to a break when a kept scene's setup is gone", async () => {
    const { call } = await open({ stage: { scene: 'winner', endsAt: null, at: 1 } });
    expect((await call('/api/state')).body.stage.scene).toBe('break');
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
      expect(state.overlay).toEqual({ teamBar: true, card: true, popups: true, items: true, fights: true, feed: true, map: true, hidden: null, estimated: false });
      // It dies on the overlay once the picture gets there.
      await vi.waitFor(async () => { const v = await get('/api/overlay', key); expect(alive(v)).toBe(false); expect(v.bar.time).toBeGreaterThanOrEqual(9.3); }, { timeout: 6000, interval: 50 });

      expect(await cmd(':overlay bar off')).toMatch(/overlay: team bar off/);
      expect((await get('/api/overlay', key)).bar).toBeNull();
      expect(await cmd(':overlay nope')).toMatch(/usage: :overlay bar on\|off/);
      expect(kept).toEqual([{ teamBar: false, card: true, popups: true, items: true, fights: true, feed: true, map: true }]);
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
      expect(await get('/api/overlay/show', key)).toEqual({ ...parseShow(typed()), lineup: null });
      expect(logs.join('\n')).toMatch(/match setup: Night Shift \(Amber\) against Sapphire \(Sapphire\), 1-2 in a best of 3/);
      expect(JSON.stringify(await get('/api/state', token)) + logs.join('')).not.toContain(LOGO);
      expect((await get('/api/state', token)).overlay.hidden).toMatch(/lobby/);
      // The key never reaches the log or the staff screens' state, which remote guests see too.
      expect(logs.join('\n') + JSON.stringify(await get('/api/state', token))).not.toContain(key);
    } finally { ac.abort(); await run.catch(() => {}); rmSync(outDir, { recursive: true, force: true }); }
  }, 20_000);

  it('runs in a room: pop-ups start, and the match ends when the picture gets there', async () => {
    const rec = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const enc = new TextEncoder(); const asked: string[] = []; let finish = () => {};
    const fetchImpl = (async (u: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) {
        init?.signal?.addEventListener('abort', () => { try { c.close(); } catch { /* ended */ } }, { once: true });
        if (!u.includes('/live/query')) { c.enqueue(enc.encode(rec)); finish = () => c.enqueue(enc.encode('event: end\ndata: end\n\n')); return; }
        const sql = new URL(u).searchParams.get('query')!; asked.push(sql);
        if (sql.includes('BossKilledEvent')) c.enqueue(enc.encode(`data: ${JSON.stringify({ tick: 14 * 64, objective_team: 3, entity_killed_class: 31, entity_killed: 9 })}\n\n`));
      },
    }), { status: 200 })) as typeof fetch;
    const outDir = mkdtempSync(join(tmpdir(), 'observer-room-run-')); let url = ''; const token = 'test-token-0123456789abcdef';
    const room = new Room({ port: 0, token, overlayKey: 'overlay-key-0123456789abcdef', apiUrl: 'https://api.test', print: () => {}, onOpen: (u) => { url = u; } });
    const ac = new AbortController(); await room.open();
    const run = runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir, syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 4, anticipationSec: 1.5,
      playcast: false, tvDebug: false, signal: ac.signal, input: new PassThrough(), log: () => {}, room, objectives: true,
    });
    const seen = async () => ((await (await fetch(`${url}/api/game`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).seen;
    try {
      await vi.waitFor(async () => { expect(asked.some((q) => q.includes('BossKilledEvent'))).toBe(true); expect(await seen()).not.toBeNull(); }, { timeout: 5000 });
      finish(); await run;
      const first = await seen();
      expect(first).toMatchObject({ ended: false, winner: null }); expect(first.time).toBeLessThan(14);
      await vi.waitFor(async () => expect(await seen()).toMatchObject({ ended: true, winner: 'amber', time: 14, amber: { players: [{ name: 'Ana' }, { name: 'Bo' }] } }), { timeout: 8000, interval: 100 });
    } finally { ac.abort(); await run.catch(() => {}); await room.close(); rmSync(outDir, { recursive: true, force: true }); }
  }, 20_000);
});
