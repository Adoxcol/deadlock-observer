import { describe, expect, it } from 'vitest';
import { NullController, plannedCommands } from '../src/observer/camera.js';
import { initialState, step, teamBalance, type Decision, type DirectorCommand, type DirectorState } from '../src/observer/director.js';
import { detectEngagements, emptyTracker, timeToContact, trackEngagements } from '../src/observer/engagements.js';
import { MatchTime, noStats, StreamStartFix, WorldModel, type HeroFrame, type ObjectiveFrame, type WorldFrame } from '../src/observer/frames.js';
import { computeMetrics, teamMetrics, type Segment } from '../src/observer/metrics.js';
import { DEFAULT_PROFILE, resolveProfile, type DirectorConfig } from '../src/observer/profiles.js';
import { formatReplay, replayRecording } from '../src/observer/replay.js';
import { iterLines, syntheticRecording } from './fixtures/observerSynthetic.js';
import { ambientCandidates, scoreEngagement, shotFor } from '../src/observer/scoring.js';

// SYNTHETIC TEST DATA. Every frame and recording below is hand-made to exercise one rule; none of it comes from a
// real match, and the profile is the untuned default (placeholder radii and thresholds).
const P = DEFAULT_PROFILE;

function hero(controller: number, team: number, x: number, y = 0, o: Partial<HeroFrame> = {}): HeroFrame {
  const h: HeroFrame = {
    controller, slot: controller, name: `p${controller}`, team, heroId: null, alive: true, diedAt: null, killedBy: null,
    position: [x, y, 0], velocity: [0, 0, 0], health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: null, ultReady: null, ultCastAt: null, stats: noStats(), ...o,
  };
  if (o.health !== undefined && o.hpRatio === undefined) h.hpRatio = h.health! / h.maxHealth!;
  return h;
}
const frame = (time: number, heroes: HeroFrame[], extra: Partial<WorldFrame> = {}): WorldFrame =>
  ({ time, tick: Math.round(time * 64), paused: false, heroes, objectives: [], kills: [], stale: false,
    schedule: { midBossKills: [], midBossSpawnAt: null, midBossPit: null, cues: {} }, ...extra });

/** Steps the director through frames built by `at(t)` every 0.1 s from `from` to `to`. Returns every decision. */
function run(at: (t: number) => WorldFrame, from: number, to: number, opts: { state?: DirectorState; cfg?: DirectorConfig; commands?: Record<number, DirectorCommand[]> } = {}) {
  let state = opts.state ?? initialState();
  const decisions: Decision[] = [];
  for (let i = Math.round(from * 10); i <= Math.round(to * 10); i++) {
    const t = i / 10;
    const r = step(state, at(t), opts.cfg ?? P, opts.commands?.[i] ?? []);
    state = r.state; decisions.push(r.decision);
  }
  return { state, decisions, switches: decisions.filter((d) => d.action === 'switch') };
}

// A quiet 1v1 at full health (low score) and a second fight placed far away.
const quiet = (t: number) => [hero(1, 2, 0), hero(2, 3, 600)];
const FAR = 20000;
const hotFight = (hp: number, extra: Partial<HeroFrame> = {}) => [
  hero(3, 2, FAR, 0, { health: hp, damageTaken: 1000 - hp, ...extra }), hero(4, 3, FAR + 500), hero(5, 3, FAR + 700), hero(6, 2, FAR + 300, 400),
];

describe('observer world model (synthetic events)', () => {
  const cfg = P.world;
  const ev = (w: WorldModel, name: string, t: number, d: Record<string, unknown>, receipt = 1000 + t * 1000) => w.apply(name, { tick: Math.round(t * 64), game_time: t, ...d }, receipt);

  it('maps pawns to controllers, tracks velocity, damage windows, kills and respawns', () => {
    const w = new WorldModel(cfg);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, player_slot: 3, steam_name: 'A', pawn: 101, hero_damage: 0 });
    ev(w, 'player_controller_entity_create', 0, { entity_index: 2, team: 3, player_slot: 7, steam_name: 'B', pawn: 102 });
    ev(w, 'player_controller_entity_create', 0, { entity_index: 9, team: 1, steam_name: 'spectator' });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, controller: 1, position: [0, 0, 0], health: 1000, max_health: 1000 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 102, controller: 2, position: [5000, 0, 0], health: 900, max_health: 900 });
    ev(w, 'player_pawn_entity_update', 1, { entity_index: 101, position: [300, 0, 0], health: 600 });
    let f = w.frame()!;
    expect(f.heroes.map((h) => h.controller)).toEqual([1, 2]); // team 1 is not a playing team
    const a = f.heroes[0]!;
    expect(a.slot).toBe(3);
    expect(a.velocity[0]).toBeCloseTo(300 * (1 - Math.exp(-1 / cfg.velocityTauSec)), 5);
    expect(a.damageTaken).toBeCloseTo(400, 5);
    expect(a.hpRatio).toBeCloseTo(0.6, 5);

    ev(w, 'player_controller_entity_update', 4, { entity_index: 1, hero_damage: 500 });
    f = w.frame()!;
    expect(f.heroes[0]!.damageTaken).toBeCloseTo(400 * 0.5 ** (3 / cfg.damageHalfLifeSec), 5);
    expect(f.heroes[0]!.damageDealt).toBe(500);

    ev(w, 'hero_killed', 5, { entindex_victim: 102, entindex_attacker: 101, entindex_assisters: [101] });
    ev(w, 'hero_killed', 5, { entindex_victim: 102, entindex_attacker: 101 }); // duplicate
    f = w.frame()!;
    expect(f.kills).toEqual([{ time: 5, tick: 320, victim: 2, attacker: 1, assisters: [], firstBlood: false }]);
    expect(f.heroes[1]!).toMatchObject({ alive: false, diedAt: 5, killedBy: 1 });
    expect(w.frame()!.kills).toEqual([]);

    ev(w, 'player_pawn_entity_update', 6, { entity_index: 102, health: 900 }); // inside the respawn guard
    expect(w.frame()!.heroes[1]!.alive).toBe(false);
    ev(w, 'player_pawn_entity_update', 10.5, { entity_index: 102, health: 900, position: [9000, 0, 0] });
    expect(w.frame()!.heroes[1]!).toMatchObject({ alive: true, killedBy: null, velocity: [0, 0, 0] });
  });

  // The shape of two deaths in a real match (December 2026): the dead pawn reported positive health 3.2 s and 6.3 s
  // after the death, the controller moved to an observer pawn at 4.0 s and back at the respawn. Counting the first as
  // a respawn let the director cut to the dead hero.
  it('counts a respawn only when the controller is back on the hero pawn', () => {
    const w = new WorldModel(cfg);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, pawn: 101 });
    ev(w, 'player_controller_entity_create', 0, { entity_index: 2, team: 3, pawn: 102 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, controller: 1, position: [0, 0, 0], health: 1000, max_health: 1000 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 102, controller: 2, position: [500, 0, 0], health: 1000, max_health: 1000 });
    const alive = () => w.frame()!.heroes[1]!.alive;
    ev(w, 'player_pawn_entity_update', 10, { entity_index: 102, health: 0 });
    ev(w, 'hero_killed', 10, { entindex_victim: 102, entindex_attacker: 101 });
    ev(w, 'player_pawn_entity_update', 13.2, { entity_index: 102, health: 582, position: [500, 0, 0] }); // inside the guard
    expect(alive()).toBe(false);
    ev(w, 'player_controller_entity_update', 14, { entity_index: 2, pawn: 3901 }); // the observer pawn
    ev(w, 'player_pawn_entity_update', 16.3, { entity_index: 102, health: 582 }); // past the guard, controller away
    expect(alive()).toBe(false);
    ev(w, 'player_controller_entity_update', 30, { entity_index: 2, pawn: 102 }); // the respawn
    ev(w, 'player_pawn_entity_update', 30, { entity_index: 102, health: 1000, position: [9000, 0, 0] });
    expect(w.frame()!.heroes[1]!).toMatchObject({ alive: true, diedAt: null, position: [9000, 0, 0] });

    // Positive health past the guard before the controller leaves: alive for a moment, dead again when it leaves.
    ev(w, 'hero_killed', 40, { entindex_victim: 102, entindex_attacker: 101 });
    ev(w, 'player_pawn_entity_update', 45.5, { entity_index: 102, health: 300 });
    expect(alive()).toBe(true);
    ev(w, 'player_controller_entity_update', 46, { entity_index: 2, pawn: 3902 });
    expect(w.frame()!.heroes[1]!).toMatchObject({ alive: false, diedAt: 46 });
  });

  it('keeps the plain guard when the controller never points at the hero pawn', () => {
    const w = new WorldModel(cfg);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 2, team: 3, pawn: 77777 }); // not an entity index
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 102, controller: 2, position: [0, 0, 0], health: 1000, max_health: 1000 });
    ev(w, 'hero_killed', 1, { entindex_victim: 102 });
    ev(w, 'player_controller_entity_update', 2, { entity_index: 2, pawn: 88888 });
    expect(w.frame()!.heroes[0]!.alive).toBe(false);
    ev(w, 'player_pawn_entity_update', 1 + cfg.respawnGuardSec, { entity_index: 102, health: 1000 });
    expect(w.frame()!.heroes[0]!.alive).toBe(true);
  });

  it('tracks objective damage and staleness, and ignores teleports for velocity', () => {
    const w = new WorldModel(cfg);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, pawn: 101 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, position: [0, 0, 0] }); // no controller field: uses the controller's pawn
    ev(w, 'player_pawn_entity_update', 0.1, { entity_index: 101, position: [5000, 0, 0] }); // 50 000 u/s: teleport
    ev(w, 'mid_boss_entity_create', 0.1, { entity_index: 600, health: 10000, max_health: 10000, position: [1, 2, 3] });
    ev(w, 'mid_boss_entity_update', 0.2, { entity_index: 600, health: 9000 });
    const f = w.frame(1000 + 0.2 * 1000 + 1)!;
    expect(f.heroes[0]!.velocity).toEqual([0, 0, 0]);
    expect(f.heroes[0]!.position).toEqual([5000, 0, 0]);
    expect(f.objectives).toEqual([{ key: 'mid_boss:600', type: 'mid_boss', team: null, lane: null, position: [1, 2, 3], health: 9000, maxHealth: 10000, alive: true, damage: 1000 }]);
    expect(f.stale).toBe(false);
    expect(w.frame(1000 + 0.2 * 1000 + cfg.staleSec * 1000 + 1)!.stale).toBe(true);
    ev(w, 'mid_boss_entity_delete', 0.3, { entity_index: 600 });
    expect(w.frame()!.objectives[0]!.alive).toBe(false);
  });

  it('falls back to tick time when game_time is missing', () => {
    const w = new WorldModel(cfg);
    w.apply('tick_end', { tick: 640, game_time: 30 });
    w.apply('tick_end', { tick: 704 });
    expect(w.time).toBeCloseTo(31, 5);
  });
});

describe('observer engagements (synthetic frames)', () => {
  const E = P.engage;
  it('links opposing heroes in range and their supporting allies, not lone groups', () => {
    const es = detectEngagements([hero(1, 2, 0), hero(2, 3, 1000), hero(3, 2, -700), hero(4, 2, -5000), hero(5, 3, 9000), hero(6, 3, 9400)], E);
    expect(es).toHaveLength(1);
    expect(es[0]).toMatchObject({ members: [1, 2, 3], sides: { 2: 2, 3: 1 }, imminent: false, ttc: null });
  });

  it('links heroes at range when either is losing health (a shooter fight), not otherwise', () => {
    const apart = (taken: number) => [hero(1, 2, 0, 0, { health: 1000 - taken, damageTaken: taken }), hero(2, 3, 1800)];
    expect(detectEngagements(apart(0), E)).toEqual([]);
    expect(detectEngagements(apart(200), E)[0]).toMatchObject({ members: [1, 2], imminent: false });
    expect(detectEngagements([hero(1, 2, 0, 0, { damageTaken: 200 }), hero(2, 3, E.fireRadius + 100)], E)).toEqual([]);
  });

  it('flags closing heroes inside the threat radius as an imminent fight', () => {
    const closing = [hero(1, 2, 0, 0, { velocity: [400, 0, 0] }), hero(2, 3, 2500, 0, { velocity: [-400, 0, 0] })];
    expect(timeToContact(closing[0]!, closing[1]!, E)).toBeCloseTo((2500 - E.engageRadius) / 800, 5);
    const es = detectEngagements(closing, E);
    expect(es[0]).toMatchObject({ members: [1, 2], imminent: true });
    expect(es[0]!.ttc).toBeCloseTo(1.625, 5);
    expect(detectEngagements([hero(1, 2, 0, 0, { velocity: [-400, 0, 0] }), hero(2, 3, 2500, 0, { velocity: [400, 0, 0] })], E)).toEqual([]);
    expect(detectEngagements([hero(1, 2, 0), hero(2, 3, 1000, 0, { alive: false })], E)).toEqual([]);
  });

  it('keeps engagement identities across frames by membership overlap', () => {
    const a = { members: [1, 2], sides: { 2: 1, 3: 1 }, imminent: false, ttc: null, centroid: [0, 0, 0] as [number, number, number], spread: 0, teamCentroids: {}, heroes: {} };
    let r = trackEngagements(emptyTracker(), [a], 0, 1.5);
    expect(r.tracked[0]).toMatchObject({ id: 1, startedAt: 0 });
    r = trackEngagements(r.tracker, [{ ...a, members: [1, 2, 3] }], 1, 1.5);
    expect(r.tracked[0]).toMatchObject({ id: 1, startedAt: 0 });
    // Split: the larger overlap keeps the id.
    r = trackEngagements(r.tracker, [{ ...a, members: [1, 2] }, { ...a, members: [3, 7] }], 2, 1.5);
    expect(r.tracked.map((x) => x.id)).toEqual([1, 2]);
    // Flicker within the grace period keeps the id; past it the engagement ends.
    r = trackEngagements(r.tracker, [{ ...a, members: [3, 7] }], 3, 1.5);
    r = trackEngagements(r.tracker, [{ ...a, members: [1, 2] }, { ...a, members: [3, 7] }], 4, 1.5);
    expect(r.tracked.map((x) => x.id)).toEqual([1, 2]);
    r = trackEngagements(r.tracker, [], 10, 1.5);
    expect(r.ended.map((x) => x.id)).toEqual([1, 2]);
    expect(r.tracker.active).toEqual([]);
  });
});

describe('observer scoring (synthetic frames)', () => {
  const score = (f: WorldFrame) => detectEngagements(f.heroes, P.engage).map((e, i) => scoreEngagement({ ...e, id: i + 1, startedAt: 0 }, f, [], P.engage, P.score));

  it('puts the focus on the hero closest to dying and explains every term', () => {
    const [e] = score(frame(60, [hero(1, 2, 0, 0, { health: 200, damageTaken: 300 }), hero(2, 3, 500), hero(3, 3, -500)]));
    expect(e!.focus).toMatchObject({ controller: 1, why: 'kill-threat', enemiesNear: 2 });
    expect(e!.terms.killThreat).toBeCloseTo(0.8, 5);
    expect(e!.terms.intensity).toBeCloseTo(1 - Math.exp(-0.3 / P.score.intensityScale), 5);
    expect(e!.total).toBeCloseTo(Object.values(e!.weighted).reduce((a, b) => a + b, 0), 9);
    expect(e!.shot).toBe('pov');
  });

  it('scales size logarithmically and picks the shot kind from the fight size', () => {
    const [small] = score(frame(60, [hero(1, 2, 0), hero(2, 3, 500)]));
    const big = score(frame(60, [0, 1, 2, 3, 4, 5].flatMap((i) => [hero(i + 1, 2, i * 150), hero(i + 11, 3, i * 150 + 400)])))[0]!;
    expect(big.terms.size).toBe(1);
    expect(big.terms.size / small!.terms.size).toBeLessThan(3);
    expect(big.shot).toBe('overhead');
    expect(shotFor({ members: [1, 2, 3, 4, 5], sides: { 2: 3, 3: 2 }, spread: 100 }, P.score)).toBe('chase');
  });

  it('adds objective pressure only for a damaged objective near the fight', () => {
    const boss = (x: number): ObjectiveFrame => ({ key: 'mid_boss:600', type: 'mid_boss', team: null, lane: null, position: [x, 0, 0], health: 9000, maxHealth: 10000, alive: true, damage: 1000 });
    const near = score(frame(60, [hero(1, 2, 0), hero(2, 3, 500)], { objectives: [boss(300)] }))[0]!;
    expect(near.objective).toBe('mid_boss:600');
    expect(near.terms.objective).toBe(1);
    expect(score(frame(60, [hero(1, 2, 0), hero(2, 3, 500)], { objectives: [boss(9000)] }))[0]!.terms.objective).toBe(0);
  });

  it('detects a gank: two enemies converging on a hero with no ally near', () => {
    const f = frame(60, [hero(1, 2, 0), hero(2, 3, 2000, 0, { velocity: [-500, 0, 0] }), hero(3, 3, -2000, 0, { velocity: [500, 0, 0] })]);
    const [e] = score(f);
    expect(e).toMatchObject({ gank: true, imminent: true, focus: { controller: 1, why: 'gank-target' } });
    expect(e!.terms.anticipation).toBeGreaterThanOrEqual(0.8);
  });

  it('ranks ambient candidates by enemy proximity, low health and souls', () => {
    const ranked = ambientCandidates(frame(60, [hero(1, 2, 0, 0, { netWorth: 9000 }), hero(2, 2, 9000, 0, { netWorth: 1000 }), hero(3, 3, 11500, 0, { netWorth: 2000 })]), P.engage, P.score);
    // 3: an enemy in threat range and mid souls; 2: enemy near but poorest; 1: richest but alone (souls count for little).
    expect(ranked.map((a) => a.controller)).toEqual([3, 2, 1]);
    expect(ranked.find((a) => a.controller === 1)!.terms).toMatchObject({ proximity: 0, carry: 1 });
    expect(ranked.find((a) => a.controller === 2)!.terms).toMatchObject({ proximity: 0.5, carry: 0 });
  });
});

describe('observer director (synthetic scenarios)', () => {
  it('opens on the best fight and holds it for the minimum hold even when a better one starts', () => {
    const { decisions, switches } = run((t) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(500)]), 0, 8);
    expect(switches[0]).toMatchObject({ time: 0, why: 'initial', mode: 'engaged' });
    expect(decisions.find((d) => d.time === 2)).toMatchObject({ action: 'hold', why: 'min-hold' });
    // Better fight, but not dying (kill threat below emergency): it waits out the hold, then the confirmation.
    const better = switches.find((d) => d.why === 'better-shot')!;
    expect(better.time).toBeCloseTo(P.switching.minHoldSec + P.switching.confirmSec, 5);
    // The first 5 s were all on team 2's hero, so the balance favours team 3's side of the new fight (its focus is 4).
    expect(better.shot).toMatchObject({ target: 4, kind: 'pov' });
    expect(better.balance!.factor).toEqual({ 2: P.switching.teamBalanceMin, 3: P.switching.teamBalanceMax });
    expect(decisions.find((d) => d.time === P.switching.minHoldSec)).toMatchObject({ why: 'confirming' });
  });

  it('does not switch for a challenger inside the hysteresis band', () => {
    // Two identical quiet 1v1s: the second never beats the first by 30 %.
    const { switches } = run((t) => frame(t, [...quiet(t), hero(7, 2, FAR), hero(8, 3, FAR + 600)]), 0, 30);
    expect(switches.map((d) => d.why)).toEqual(['initial']);
  });

  it('cuts in early (emergency) when a kill is imminent elsewhere and the current shot is calm', () => {
    const { switches } = run((t) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(100)]), 0, 3);
    expect(switches[1]).toMatchObject({ why: 'emergency', time: 2 });
  });

  it('with two fights at once, cuts to the one about to produce a kill when the shot on camera is busy but calm', () => {
    // A trade at full health: intensity and size keep its score above calmScore, but no one is close to dying.
    const busy = [hero(1, 2, 0, 0, { damageTaken: 400 }), hero(2, 3, 600, 0, { damageTaken: 400 })];
    const scene = (t: number) => frame(t, t < 2 ? busy : [...busy, ...hotFight(100)]);
    const { switches, decisions } = run(scene, 0, 3);
    expect(decisions.find((d) => d.time === 1)!.engagements[0]!.base).toBeGreaterThan(P.switching.calmScore);
    expect(switches.map((d) => [d.why, d.time])).toEqual([['initial', 0], ['emergency', 2]]);
    expect(switches[1]!.shot!.engagementId).not.toBe(switches[0]!.shot!.engagementId);
    // Without the gap rule (the score alone decides calm) it waited out the minimum hold.
    const old = run(scene, 0, 3, { cfg: { ...P, switching: { ...P.switching, emergencyGap: 2 } } });
    expect(old.switches.map((d) => d.why)).toEqual(['initial']);
    expect(old.decisions.at(-1)).toMatchObject({ why: 'min-hold' });
  });

  it('keeps the pre-kill lock when the other fight\'s kill threat is higher still', () => {
    const locked = [hero(1, 2, 0, 0, { health: 350, damageTaken: 650 }), hero(2, 3, 600)];
    const cfg = { ...P, switching: { ...P.switching, emergencyGap: 0.1 } };
    const { switches, decisions } = run((t) => frame(t, t < 1 ? locked : [...locked, ...hotFight(10)]), 0, 3.5, { cfg });
    expect(switches.map((d) => d.why)).toEqual(['initial']);
    expect(decisions.at(-1)).toMatchObject({ why: 'pre-kill-lock' });
  });

  it('never leaves a fight with a high kill threat (pre-kill lock), but may swap to its other side', () => {
    const lockedFight = [hero(1, 2, 0, 0, { health: 300, damageTaken: 700 }), hero(2, 3, 600)];
    const { decisions, switches } = run((t) => frame(t, t < 1 ? lockedFight : [...lockedFight, ...hotFight(50), hero(9, 3, FAR - 400), hero(10, 3, FAR + 900)]), 0, 15);
    // The lock holds the fight, not the hero: after the side-swap hold, the balance takes the camera to team 3's side.
    expect(switches.map((d) => [d.why, d.shot!.target])).toEqual([['initial', 1], ['side-swap', 2]]);
    expect(switches[1]!.time).toBeGreaterThanOrEqual(P.switching.sideSwapMinHoldSec);
    expect(decisions.at(-1)).toMatchObject({ why: 'pre-kill-lock' });
    // Without the balance (gain 0), nothing beats the side under threat by the side-swap hysteresis: it stays on 1.
    const flat = run((t) => frame(t, t < 1 ? lockedFight : [...lockedFight, ...hotFight(50)]), 0, 15, { cfg: resolveProfile({ switching: { teamBalanceGain: 0 } }) });
    expect(flat.switches.map((d) => d.why)).toEqual(['initial']);
  });

  it('holds on a death, then follows the killer; never stays on a dead hero', () => {
    const before = [hero(1, 2, 0, 0, { health: 200, damageTaken: 800 }), hero(2, 3, 500)];
    const after = (t: number) => [hero(1, 2, 0, 0, { alive: false, diedAt: 5, killedBy: 2, health: 0 }), hero(2, 3, 500), hero(3, 2, 8000)];
    const kill = { time: 5, tick: 320, victim: 1, attacker: 2, assisters: [], firstBlood: false };
    const { decisions, switches } = run((t) => frame(t, t < 5 ? before : after(t), t === 5 ? { kills: [kill] } : {}), 0, 9);
    expect(switches[0]!.shot!.target).toBe(1);
    expect(decisions.find((d) => d.time === 5.5)).toMatchObject({ action: 'hold', why: 'death-hold', mode: 'aftermath' });
    expect(switches[1]).toMatchObject({ why: 'kill-followup', shot: { target: 2 } });
    expect(switches[1]!.time).toBeCloseTo(5 + P.switching.deathHoldSec, 1);

    // No killer known (health reached 0 without a kill event) and no teammate near: hold, then the best shot elsewhere.
    const noKiller = (t: number) => [hero(1, 2, 0, 0, { alive: false, diedAt: 5, health: 0 }), hero(2, 3, 500), hero(3, 2, 8000)];
    const r2 = run((t) => frame(t, t < 5 ? before : noKiller(t)), 0, 9);
    expect(r2.switches[1]).toMatchObject({ why: 'kill-next' });
    expect(r2.switches[1]!.shot!.target).not.toBe(1);
  });

  it('after a death, follows whichever of the killer and the victim\'s teammate is on the less-shown team', () => {
    // 2 (team 3) was on camera and dies to 5 (team 2) at 20 s; 6 is 2's teammate nearby. 1, 7, 8, 9 are far away, so
    // both teams keep at least 3 heroes alive (the balance is on). After the death hold, killer and teammate get the
    // same follow-up bonus and the balance decides.
    const heroes = () => [
      hero(2, 3, 20000, 0, { alive: false, diedAt: 20, killedBy: 5, health: 0 }), hero(5, 2, 20500), hero(6, 3, 20300, 300),
      hero(1, 2, 0), hero(7, 2, 0, 10000), hero(8, 3, -10000), hero(9, 3, -10000, 10000),
    ];
    const kill = { time: 20, tick: 1280, victim: 2, attacker: 5, assisters: [], firstBlood: false };
    const from = (teamTime: Record<number, number>) => {
      const state: DirectorState = {
        ...initialState(), time: 19.9, mode: 'engaged', lastSwitchAt: 0, teamTime, teamRun: { team: 3, since: 0 },
        shot: { target: 2, engagementId: null, kind: 'pov', since: 0, kindSince: 0, why: 'initial' },
      };
      const r = run((t) => frame(t, heroes(), t === 20 ? { kills: [kill] } : {}), 20, 23, { state });
      expect(r.decisions[0]).toMatchObject({ action: 'hold', why: 'death-hold' });
      expect(r.switches[0]!.time).toBeCloseTo(20 + P.switching.deathHoldSec, 5);
      return r.switches[0]!;
    };
    // Team 3 (the victim's) has had the camera: follow the killer.
    expect(from({ 2: 5, 3: 40 })).toMatchObject({ why: 'kill-followup', shot: { target: 5 } });
    // Team 2 (the killer's) has had the camera: stay with the victim's team.
    expect(from({ 2: 40, 3: 5 })).toMatchObject({ why: 'kill-teammate', shot: { target: 6 } });
  });

  it('weights scores by each team\'s share of recent screen time, only while the less-shown team has enough heroes alive', () => {
    const sw = P.switching;
    expect(teamBalance({ 2: 3 }, () => 6, sw)).toBeNull(); // too little screen time to balance on
    const mild = teamBalance({ 2: 22, 3: 18 }, () => 6, sw)!;
    expect(mild.share[2]).toBeCloseTo(0.55, 9);
    expect(mild.factor[2]).toBeCloseTo(1 + sw.teamBalanceGain * (0.5 - 0.55), 9);
    expect(mild.factor[3]).toBeCloseTo(1 + sw.teamBalanceGain * (0.5 - 0.45), 9);
    expect(teamBalance({ 2: 30, 3: 10 }, () => 6, sw)!.factor).toEqual({ 2: sw.teamBalanceMin, 3: sw.teamBalanceMax });
    expect(teamBalance({ 2: 30, 3: 10 }, (tm) => (tm === 3 ? sw.teamBalanceMinAlive - 1 : 6), sw)!.factor).toEqual({ 2: 1, 3: 1 });
  });

  it('balances a long fight: swaps to the other side once the balance favours it, and cuts at the one-team cap', () => {
    // 1 (team 2) is hurt but below the lock threshold; 2 (team 3) is fine. Far heroes keep 3 alive per team.
    const scene = (t: number) => frame(t, [
      hero(1, 2, 0, 0, { health: 500, damageTaken: 500 }), hero(2, 3, 600),
      hero(7, 3, 0, 20000), hero(8, 3, 20000, 20000), hero(9, 2, -20000),
    ]);
    const balanced = run(scene, 0, 12);
    expect(balanced.switches.map((d) => [d.why, d.shot!.target])).toEqual([['initial', 1], ['side-swap', 2]]);
    expect(balanced.switches[1]!.time).toBeGreaterThanOrEqual(P.switching.sideSwapMinHoldSec);
    expect(balanced.switches[1]!.time).toBeLessThan(P.switching.minHoldSec + 2);
    // Without the balance, the focus side wins on score until the one-team cap cuts to the other side.
    const capped = run(scene, 0, 60, { cfg: resolveProfile({ switching: { teamBalanceGain: 0 } }) });
    expect(capped.switches.map((d) => [d.why, d.shot!.target])).toEqual([['initial', 1], ['team-balance', 2]]);
    expect(capped.switches[1]!.time).toBeCloseTo(P.switching.teamRunCapSec, 5);
    // A 20 s game pause stops the one-team clock (and the screen-time count): the cap comes 20 s later.
    const paused = run((t) => ({ ...scene(t), paused: t >= 10 && t < 30 }), 0, 80, { cfg: resolveProfile({ switching: { teamBalanceGain: 0 } }) });
    expect(paused.switches.map((d) => d.why)).toEqual(['initial', 'team-balance']);
    expect(paused.switches[1]!.time).toBeCloseTo(P.switching.teamRunCapSec + 20, 5);
    const at = (t: number) => paused.decisions.find((d) => d.time === t)!;
    expect(at(29.9).why).toBe('paused');
    expect(at(29.9).balance!.share).toEqual(at(10).balance!.share);
  });

  it('on a quiet rotation, prefers the other team\'s best hero when it is close to the best', () => {
    // No fights. Ambient scores from low health only: 1 > 2 (both team 2) > 3 (team 3) > 4.
    const lanes = (t: number) => frame(t, [
      hero(1, 2, 0, 0, { health: 500 }), hero(2, 2, 10000, 0, { health: 550 }), hero(3, 3, 20000, 0, { health: 600 }), hero(4, 3, 30000, 0, { health: 900 }),
    ]);
    const rotate = (o: Record<string, number>) => run(lanes, 0, 13, { cfg: resolveProfile({ switching: { teamBalanceGain: 0, ...o } }) }).switches;
    const pref = rotate({});
    expect(pref.map((d) => [d.why, d.shot!.target])).toEqual([['initial', 1], ['ambient-rotate', 3]]);
    expect(pref[1]!.time).toBeCloseTo(P.switching.ambientMaxHoldSec, 5);
    expect(rotate({ quietTeamPreference: 0 }).map((d) => d.shot!.target)).toEqual([1, 2]);
  });

  it('rotates in ambient mode between the minimum and maximum hold, with a ping-pong penalty', () => {
    const lanes = (t: number) => [hero(1, 2, 0), hero(2, 2, 10000), hero(3, 3, 20000), hero(4, 3, 30000)];
    const { switches, decisions } = run((t) => frame(t, lanes(t)), 0, 40);
    expect(switches[0]).toMatchObject({ why: 'initial', mode: 'ambient' });
    const gaps = switches.slice(1).map((d, i) => d.time - switches[i]!.time);
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(P.switching.ambientMinHoldSec); expect(g).toBeLessThanOrEqual(P.switching.ambientMaxHoldSec + 0.11); }
    expect(new Set(switches.map((d) => d.shot!.target)).size).toBeGreaterThan(1);
    const leftAt = switches[1]!.time; const left = switches[0]!.shot!.target;
    const later = decisions.find((d) => d.time > leftAt && d.challenger?.target === left);
    if (later) expect(later.challenger!.adjusted).toBeCloseTo(later.challenger!.score * (1 - P.switching.pingPongPenalty), 9);
  });

  it('suspends automation on stale telemetry or when no hero can be shown', () => {
    expect(step(initialState(), frame(1, quiet(1), { stale: true }), P).decision).toMatchObject({ action: 'suspend', why: 'telemetry-stale', mode: 'degraded' });
    expect(step(initialState(), frame(1, [hero(1, 2, 0, 0, { position: null })]), P).decision).toMatchObject({ action: 'suspend', why: 'no-heroes' });
  });

  it('obeys manual take, release and lock', () => {
    const scene = (t: number) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(100)]);
    const manual = run(scene, 0, 6, { commands: { 1: [{ kind: 'take', target: 2 }] } });
    expect(manual.switches.map((d) => [d.why, d.shot!.target])).toEqual([['initial', 1], ['manual', 2]]);
    expect(manual.decisions.at(-1)).toMatchObject({ mode: 'manual', why: 'manual' });
    const released = run(scene, 6.1, 9, { state: manual.state, commands: { 61: [{ kind: 'release' }] } });
    expect(released.switches[0]).toMatchObject({ why: 'emergency' });

    const locked = run(scene, 0, 10, { commands: { 1: [{ kind: 'lock' }] } });
    expect(locked.switches.map((d) => d.why)).toEqual(['initial']);
    expect(locked.decisions.at(-1)).toMatchObject({ why: 'locked' });
  });

  it('is deterministic and never mutates the previous state', () => {
    const scene = (t: number) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(400)]);
    const a = run(scene, 0, 20); const b = run(scene, 0, 20);
    expect(a.decisions).toEqual(b.decisions);
    const prev = a.state; const snapshot = structuredClone(prev);
    step(prev, scene(20.1), P);
    expect(prev).toEqual(snapshot);
  });
});

describe('observer profiles and camera', () => {
  it('validates profile overrides', () => {
    const p = resolveProfile({ name: 'lan', untuned: false, engage: { engageRadius: 900 }, score: { objectiveWeights: { new_type: 0.3 } } });
    expect(p).toMatchObject({ name: 'lan', untuned: false, engage: { engageRadius: 900, threatRadius: 3000 } });
    expect(p.score.objectiveWeights.new_type).toBe(0.3);
    expect(DEFAULT_PROFILE.engage.engageRadius).toBe(1200);
    expect(() => resolveProfile({ engage: { engageRaduis: 900 } })).toThrow(/unknown setting engage.engageRaduis/);
    expect(() => resolveProfile({ switching: { minHoldSec: 'five' } })).toThrow(/must be a number/);
    expect(() => resolveProfile({ engage: { engageRadius: 0 } })).toThrow(/greater than 0/);
    expect(() => resolveProfile({ engage: { threatRadius: 500 } })).toThrow(/threatRadius/);
    expect(() => resolveProfile({ engage: { fireRadius: 500 } })).toThrow(/fireRadius/);
    expect(() => resolveProfile({ switching: { teamBalanceMin: 1.2 } })).toThrow(/teamBalanceMin/);
    expect(() => resolveProfile({ switching: { teamBalanceMax: 0.9 } })).toThrow(/teamBalanceMax/);
    expect(() => resolveProfile({ switching: { teamBalanceGain: -1 } })).toThrow(/teamBalanceGain/);
    expect(() => resolveProfile({ switching: { emergencyGap: -0.1 } })).toThrow(/emergencyGap/);
    expect(() => resolveProfile({ switching: { otherSideShare: 1.5 } })).toThrow(/otherSideShare/);
    expect(() => resolveProfile({ switching: { quietTeamPreference: -0.1 } })).toThrow(/quietTeamPreference/);
    expect(() => resolveProfile({ switching: { teamHalfLifeSec: 0 } })).toThrow(/teamHalfLifeSec/);
  });

  it('plans spec_player <controller entity index> for switches only, and shadow mode sends nothing', async () => {
    const r = run((t) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(100)]), 0, 3);
    const cam = new NullController();
    for (const d of r.decisions) await cam.apply(d);
    expect(cam.sendsCommands).toBe(false);
    expect(cam.log).toEqual([{ time: 0, commands: ['spec_player 1'] }, { time: 2, commands: ['spec_player 3'] }]);
    expect(plannedCommands(r.decisions[1]!)).toEqual([]);
  });
});

describe('observer shadow replay (synthetic recording)', () => {
  // SYNTHETIC RECORDING (test/fixtures/observerSynthetic.ts): heroes 1 and 3 fight, 1 dies at 9.4 s, the kill event arrives at 9.7 s.
  const iter = iterLines;

  it('replays a recording into decisions, kill coverage and a readable report', async () => {
    const r = await replayRecording(iter(syntheticRecording()));
    expect(r.frames).toBeGreaterThan(100);
    expect(r.roster.map((x) => [x.slot, x.name])).toEqual([[1, 'Ana'], [2, 'Bo'], [7, 'Cy'], [8, 'Di']]);
    expect(r.kills).toHaveLength(1);
    expect(r.kills[0]).toMatchObject({ kill: { victim: 1, attacker: 3 }, onTarget: true, inShot: true });
    expect(r.kills[0]!.leadSec).toBeGreaterThan(0);
    const switches = r.log.filter((d) => d.action === 'switch');
    // On the victim when it died: hold on the death, then follow the killer.
    const follow = switches.at(-1)!;
    expect(follow).toMatchObject({ why: 'kill-followup', shot: { target: 3 } });
    expect(follow.time).toBeCloseTo(9.4 + P.switching.deathHoldSec, 0);
    expect(r.log.some((d) => d.why === 'target-dead')).toBe(false);
    expect(r.metrics).toMatchObject({ kills: 1, onTarget: 1, coverageOnTarget: 1, suspendedSec: 0 });
    expect(r.metrics!.switches).toBe(switches.length);

    const text = formatReplay(r, 'synthetic.ndjson.gz');
    expect(text).toContain('SHADOW REPLAY');
    expect(text).toContain('UNTUNED PLACEHOLDERS');
    expect(text).toContain('No camera commands were sent');
    expect(text).toMatch(/Kill coverage: victim or killer on camera 1\/1 \(100%\)/);
    expect(text).toMatch(/would send: spec_player \d/);

    const again = await replayRecording(iter(syntheticRecording()));
    expect(again.log).toEqual(r.log);
  });

  it('stays suspended and says so when the recording has no hero positions', async () => {
    const r = await replayRecording(iter(syntheticRecording({ positions: false })));
    expect(r.log[0]).toMatchObject({ action: 'suspend', why: 'no-heroes' });
    expect(r.metrics!.switches).toBe(0);
    // The kill still resolves (the controllers name their pawns) but nothing was on camera, so it isn't covered.
    expect(r.kills).toEqual([expect.objectContaining({ onTarget: false, inShot: false, leadSec: null })]);
    expect(r.metrics!.coverageInShot).toBe(0);
    expect(formatReplay(r, 'x')).toContain('No hero positions in this recording');
  });

  it('computes metrics from segments and kill checks', () => {
    const k = { time: 10, tick: 640, victim: 1, attacker: 2, assisters: [], firstBlood: false };
    const m = computeMetrics({
      start: 0, end: 120,
      segments: [{ from: 0, to: 10, target: 1, team: 2, why: 'initial', suspended: false, pausedSec: 0 }, { from: 10, to: 20, target: null, team: null, why: 'telemetry-stale', suspended: true, pausedSec: 0 }, { from: 20, to: 120, target: 2, team: 3, why: 'better-shot', suspended: false, pausedSec: 0 }],
      kills: [{ kill: k, onTarget: true, inShot: true, leadSec: 4, onKiller: false }, { kill: k, onTarget: false, inShot: true, leadSec: 1, onKiller: false }, { kill: k, onTarget: false, inShot: false, leadSec: null, onKiller: false }],
      modeSec: { engaged: 100, degraded: 10 }, switchWhy: { initial: 1, 'better-shot': 1 },
    });
    expect(m).toMatchObject({ durationSec: 120, kills: 3, onTarget: 1, inShot: 2, switches: 2, switchesPerMin: 1, suspendedSec: 10 });
    expect(m.coverageInShot).toBeCloseTo(2 / 3, 9);
    expect(m.holdSec).toEqual({ median: 55, p10: 19, p90: 91 });
    expect(m.anticipationSec!.median).toBe(2.5);
    expect(m.team).toMatchObject({ teamSec: { 2: 10, 3: 100 }, crossTeamShare: 1, shortShots: 0, pingPongs: 0 });
    expect(m.team.coverageLeadIn).toBeCloseTo(1 / 3, 9);
  });

  it('measures team balance and cut rhythm', () => {
    const seg = (from: number, to: number, target: number, team: number, why: Segment['why'] = 'better-shot'): Segment => ({ from, to, target, team, why, suspended: false, pausedSec: 0 });
    // 0–100 on team 2 (one hero, then another), a kill-followup to team 3 for 30 s, a 1 s flick back to team 2 and
    // straight back to the same team 3 hero (a ping-pong), then team 3 to the end.
    const t = teamMetrics([
      seg(0, 60, 1, 2, 'initial'), seg(60, 100, 2, 2), seg(100, 130, 7, 3, 'kill-followup'), seg(130, 131, 1, 2), seg(131, 240, 7, 3),
    ], []);
    expect(t.teamSec).toEqual({ 2: 101, 3: 139 });
    // 0–120: team 2 100 of 120 s (lopsided); 120–240: team 3 119 of 120 s (lopsided).
    expect(t.windows).toMatchObject({ count: 2, lopsided: 2 });
    expect(t.windows.worstShare).toBeCloseTo(119 / 120, 9);
    expect(t.runSec).toMatchObject({ max: 109 });
    expect(t.crossTeamShare).toBeCloseTo(3 / 4, 9);
    expect(t.afterKillFollowupSec!.median).toBe(30);
    expect(t.shortShots).toBe(1);
    expect(t.pingPongs).toBe(1);
    expect(t.shotLengths.find((b) => b.fromSec === 30)!.shots).toBe(4);
    expect(t.coverageLeadIn).toBeNull();

    // A game pause inside a shot is left out: 64 s with 50 s paused is a 14 s shot.
    const p = teamMetrics([seg(0, 10, 1, 2, 'initial'), { ...seg(10, 74, 7, 3), pausedSec: 50 }, seg(74, 84, 1, 2)], []);
    expect(p.teamSec).toEqual({ 2: 20, 3: 14 });
    expect(p.runSec!.max).toBe(14);
    expect(p.shotLengths.find((b) => b.fromSec === 8)!.shots).toBe(3);
  });
});

describe('observer match clock across a pause (synthetic streams)', () => {
  // The shape live-events sent in November and December 2026: game_time runs on through a pause, also in the payload that ends it, and
  // the next one has gone back by the pause's length.
  type In = [tick: number, gameTime: number, rules?: Record<string, unknown>];
  const feed = (m: MatchTime, events: In[]) => events.flatMap(([tick, game_time, rules]) => m.push(rules ? 'game_rules_proxy_entity_update' : 'tick_end', { tick, game_time, ...rules }))
    .map(([, d, , pausedAt]) => [d.tick, d.game_time, pausedAt]);
  const START: In[] = [[0, 0], [6400, 80], [6401, 80 + 1 / 64]]; // 20 s of ticks before the match began
  const MARK = [undefined, undefined, undefined];

  it('stands still from the first paused tick, and goes on where it stood', () => {
    expect(feed(new MatchTime(), [...START, [6464, 81], [6528, 82, { game_paused: true, pause_start_tick: 6528 }], [6592, 83], [7168, 92],
      [7168, 92, { game_paused: false, pause_start_tick: 0 }], [7168, 82], [7169, 82 + 1 / 64], [7232, 83]])).toEqual([
      MARK, [6400, 80, undefined], [6401, 80 + 1 / 64, undefined], [6464, 81, undefined], [6528, 82, 6528], [6592, 82, 6528], [7168, 82, 6528],
      [7168, 82, undefined], [7168, 82, undefined], [7169, 82 + 1 / 64, undefined], [7232, 83, undefined],
    ]);
  });

  it('corrects what still carries the time that ran on right after the resume', () => {
    const got = feed(new MatchTime(), [...START, [6528, 82, { game_paused: true, pause_start_tick: 6528 }], [7168, 92, { game_paused: false }], [7168, 92], [7170, 92 + 2 / 64], [7171, 82 + 3 / 64], [7400, 82 + 232 / 64]]);
    expect(got.slice(-4).map(([, t]) => t)).toEqual([82, 82 + 2 / 64, 82 + 3 / 64, 82 + 232 / 64]);
  });

  it('knows how long it stood when the stream is joined during a pause', () => {
    const m = new MatchTime();
    // The first tick's payloads wait for the one that says so.
    const got = feed(m, [[0, 0], [7000, 89.375], [7000, 89.375], [7000, 89.375, { game_paused: true, pause_start_tick: 6528 }], [7001, 89.375 + 1 / 64]]);
    expect(got).toEqual([MARK, [7000, 82, 6528], [7000, 82, 6528], [7000, 82, 6528], [7001, 82, 6528]]);
  });

  it('forgets a pause when the stream starts again, and holds nothing back for long', () => {
    const m = new MatchTime();
    feed(m, [...START, [6528, 82, { game_paused: true, pause_start_tick: 6528 }]]);
    expect(feed(m, [[0, 0], [7300, 84], [7301, 84 + 1 / 64]])).toEqual([MARK, [7300, 84, undefined], [7301, 84 + 1 / 64, undefined]]);
    const last = new MatchTime(); feed(last, [[0, 0], [6400, 80]]);
    expect(last.flush().map(([, d]) => d.game_time)).toEqual([80]);
  });

  it('counts an ultimate on the clock that stands still in a pause, not on ticks', () => {
    const m = new MatchTime(); const w = new WorldModel(P.world);
    const send = (name: string, tick: number, game_time: number, d: object = {}) => { for (const [n, x, at] of m.push(name, { tick, game_time, ...d }, tick)) w.apply(n, x, at); };
    const ctl = 'player_controller_entity_update'; const rules = 'game_rules_proxy_entity_update'; const cd = () => { const h = w.frame()!.heroes[0]!; return [h.ultReady, h.stats.ultIn]; };
    send('tick_end', 0, 0); send(rules, 6400, 80, { game_start_time: 20, game_paused: false }); send('tick_end', 6401, 80 + 1 / 64);
    // Cast at 81 s, ready 30 s later: at 131 s of the server's clock.
    send(ctl, 6464, 81, { entity_index: 1, team: 2, pawn: 101, ultimate_trained: true, ultimate_cooldown_end: 131 }); send('player_pawn_entity_update', 6464, 81, { entity_index: 101, controller: 1, health: 500 });
    expect(cd()).toEqual([false, 30]);
    send(rules, 6528, 82, { game_paused: true, pause_start_tick: 6528 }); send('tick_end', 12928, 182);
    expect(cd()).toEqual([false, 29]);
    send(rules, 12928, 182, { game_paused: false }); send('tick_end', 12928, 82); send('tick_end', 12992, 83);
    expect(cd()).toEqual([false, 28]);
    send('tick_end', 12928 + 29 * 64, 111);
    expect(cd()).toEqual([true, 0]);
  });
});

describe('observer stream start fix (synthetic streams)', () => {
  // The shape live-events sent in November 2026: a stream's first ticks carry raw tick / 64, then the real clock.
  const feed = (fix: StreamStartFix, events: Array<[number, number]>) =>
    events.flatMap(([tick, gameTime]) => fix.push('e', { tick, game_time: gameTime }).map(([, d]) => [d.tick, d.game_time]));
  // The bare payload at tick 0 that opens each stream is passed on without its tick and time.
  const MARK = [undefined, undefined];

  it('times the raw first ticks back from the real clock', () => {
    const fix = new StreamStartFix();
    expect(feed(fix, [[0, 0], [64000, 1000], [64000, 1000], [64001, 1000], [64002, 900], [64003, 900 + 1 / 64]])).toEqual([
      MARK, [64000, 900 - 2 / 64], [64000, 900 - 2 / 64], [64001, 900 - 1 / 64], [64002, 900], [64003, 900 + 1 / 64],
    ]);
  });

  it('fixes each stream again after a reconnect (tick 0)', () => {
    const fix = new StreamStartFix();
    expect(feed(fix, [[0, 0], [6400, 100], [6401, 50], [6402, 50 + 1 / 64], [0, 0], [12800, 200], [12801, 150]])).toEqual([
      MARK, [6400, 50 - 1 / 64], [6401, 50], [6402, 50 + 1 / 64], MARK, [12800, 150 - 1 / 64], [12801, 150],
    ]);
  });

  it('passes a consistent stream unchanged, and a real first clock at once', () => {
    const consistent: Array<[number, number]> = [[0, 0], [640, 10], [641, 641 / 64], [642, 642 / 64], [0, 0], [700, 700 / 64], [701, 701 / 64]];
    expect(feed(new StreamStartFix(), consistent)).toEqual(consistent.map(([t, g]) => (t === 0 ? MARK : [t, g])));
    const fix = new StreamStartFix();
    expect(fix.push('e', { tick: 6400, game_time: 37 })).toHaveLength(1);
    expect(fix.flush()).toEqual([]);
  });

  it('keeps the time of a tick-0 payload that carries game data, and the marker\'s other fields', () => {
    const fix = new StreamStartFix();
    const create = { tick: 0, game_time: 0, entity_index: 1, team: 2 };
    expect(fix.push('player_controller_entity_create', create)).toEqual([['player_controller_entity_create', create, undefined]]);
    expect(fix.push('tick_end', { event_type: 'tick_end', tick: 0, game_time: 0 }, 5)).toEqual([['tick_end', { event_type: 'tick_end' }, 5]]);
  });

  it('times a replay of a stream joined mid-match from its first real game time, not 0:00', async () => {
    // The synthetic match moved to 28:54 (with 60 s before its start, so its clock isn't raw ticks), opened like a real stream.
    const at = 1734; const ticks = (at + 60) * 64;
    const moved = syntheticRecording().map((l) => (l.e.startsWith('_') ? l
      : { ...l, d: { ...(l.d as Record<string, unknown>), tick: ((l.d as { tick: number }).tick) + ticks, game_time: ((l.d as { game_time: number }).game_time) + at } }));
    const lines = [moved[0]!, { t: 900, e: 'tick_end', d: { event_type: 'tick_end', tick: 0, game_time: 0 } }, ...moved.slice(1)];
    const r = await replayRecording(iterLines(lines));
    expect(r.start).toBeCloseTo(at, 5);
    expect(r.log[0]).toMatchObject({ action: 'switch', why: 'initial' });
    expect(r.metrics).toMatchObject({ suspendedSec: 0, kills: 1 });
    expect(r.metrics!.durationSec).toBeCloseTo(15, 5);
  });
});
