import { describe, expect, it } from 'vitest';
import { fadedMargin, type Decision } from '../src/observer/director.js';
import { noStats, WorldModel, type HeroFrame, type KillEvent, type ObjectiveFrame, type WorldFrame } from '../src/observer/frames.js';
import { FightLog, timingMetrics, type KillCheck, type Segment } from '../src/observer/metrics.js';
import { Planner, planReplay, slotFrom, type PlanSlot } from '../src/observer/planner.js';
import { DEFAULT_PROFILE, resolveProfile, type DirectorConfig } from '../src/observer/profiles.js';
import { formatReplay, replayRecording } from '../src/observer/replay.js';
import { ambientCandidates, fightStakes } from '../src/observer/scoring.js';
import { iterLines, syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA. Every slot, frame and event below is hand-made to exercise one P2 rule; none of it comes from
// a real match, and the profile is the untuned default.
const P = DEFAULT_PROFILE;

function hero(controller: number, team: number, x: number, y = 0, o: Partial<HeroFrame> = {}): HeroFrame {
  return {
    controller, slot: controller, name: `p${controller}`, team, heroId: null, alive: true, diedAt: null, killedBy: null,
    position: [x, y, 0], velocity: [0, 0, 0], health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: null,
    ultReady: null, ultCastAt: null, stats: noStats(), ...o,
  };
}
const frame = (time: number, heroes: HeroFrame[], extra: Partial<WorldFrame> = {}): WorldFrame => ({
  time, tick: Math.round(time * 64), paused: false, heroes, objectives: [], kills: [], stale: false,
  schedule: { midBossKills: [], midBossSpawnAt: null, midBossPit: null, cues: {} }, ...extra,
});
const objective = (o: Partial<ObjectiveFrame>): ObjectiveFrame => ({
  key: 'x:1', type: 'trooper_boss', team: 3, lane: null, position: [0, 0, 0], health: 1000, maxHealth: 1000, alive: true, damage: 0, ...o,
});

describe('observer P2: hysteresis that fades with the shot\'s age', () => {
  it('keeps the whole margin up to the minimum hold, then fades it to 0 at 1.5 × the target shot', () => {
    expect(fadedMargin(0.2, 2, 4, 8)).toBe(0.2);
    expect(fadedMargin(0.2, 4, 4, 8)).toBe(0.2);
    expect(fadedMargin(0.2, 8, 4, 8)).toBeCloseTo(0.1, 10);
    expect(fadedMargin(0.2, 12, 4, 8)).toBe(0);
    expect(fadedMargin(0.2, 30, 4, 8)).toBe(0);
    expect(fadedMargin(0.2, 5, 4, 2)).toBe(0); // a target shorter than the minimum hold: no margin past it
  });
});

describe('observer P2: Deadlock moments from telemetry (synthetic events)', () => {
  const ev = (w: WorldModel, name: string, t: number, d: Record<string, unknown>) => w.apply(name, { tick: Math.round(t * 64), game_time: t, ...d }, 1000 + t * 1000);

  it('reads an ultimate as ready and a forward jump of its cooldown end as a cast', () => {
    const w = new WorldModel(P.world);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, pawn: 101 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, position: [0, 0, 0], health: 1000, max_health: 1000 });
    expect(w.frame()!.heroes[0]!).toMatchObject({ ultReady: null, ultCastAt: null });
    ev(w, 'player_controller_entity_update', 10, { entity_index: 1, ultimate_trained: true, ultimate_cooldown_end: 5 });
    expect(w.frame()!.heroes[0]!).toMatchObject({ ultReady: true, ultCastAt: null });
    ev(w, 'player_controller_entity_update', 20, { entity_index: 1, ultimate_cooldown_end: 100 });
    expect(w.frame()!.heroes[0]!).toMatchObject({ ultReady: false, ultCastAt: 20 });
    // On cooldown, a later end is not a new cast; nor is a jump smaller than ULT_CAST_MIN_SEC from a ready state.
    ev(w, 'player_controller_entity_update', 30, { entity_index: 1, ultimate_cooldown_end: 150 });
    expect(w.frame()!.heroes[0]!.ultCastAt).toBe(20);
    ev(w, 'player_controller_entity_update', 160, { entity_index: 1, ultimate_cooldown_end: 155 });
    expect(w.frame()!.heroes[0]!.ultCastAt).toBe(20);
  });

  it('keeps the Mid-Boss kills, pit and respawn time, and the music cues', () => {
    const w = new WorldModel(P.world);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, pawn: 101 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, position: [0, 0, 0] });
    ev(w, 'mid_boss_entity_create', 100, { entity_index: 600, health: 10000, max_health: 10000, position: [1, 2, 3] });
    expect(w.frame()!.schedule).toEqual({ midBossKills: [], midBossSpawnAt: null, midBossPit: [1, 2, 3], cues: {} });
    ev(w, 'mid_boss_entity_update', 200, { entity_index: 600, health: 0 });
    ev(w, 'music_queue', 210, { queue_name: 'idol_announce' });
    expect(w.frame()!.schedule).toEqual({ midBossKills: [200], midBossSpawnAt: 620, midBossPit: [1, 2, 3], cues: { idol_announce: 210 } });
  });

  it('values heroes in the Mid-Boss pit while the boss is taken and just after, not those on the floor above', () => {
    const inside = hero(1, 2, 200, 0, { position: [200, 0, -830] }); const above = hero(2, 2, 200, 0, { position: [200, 0, -96] });
    const d = { action: 'hold', engagements: [], candidates: [1, 2].map((c) => ({ key: `h:${c}`, target: c, engagementId: null, score: 0.4 })) } as unknown as Decision;
    const values = (o: Partial<ObjectiveFrame>, midBossKills: number[] = []) => slotFrom(frame(500, [inside, above], {
      objectives: [objective({ key: 'mid_boss:600', type: 'mid_boss', team: null, position: [0, 0, -823], ...o })],
      schedule: { midBossKills, midBossSpawnAt: null, midBossPit: [0, 0, -823], cues: {} },
    }), d, P).values;
    expect(values({ damage: 0 })).toEqual({ 1: 0.4, 2: 0.4 });
    expect(values({ damage: 1000 })).toEqual({ 1: 0.4 + P.plan.pitBonus, 2: 0.4 });
    expect(values({ damage: 1000 * P.score.objectiveDamageScale / 2 })[1]).toBeCloseTo(0.4 + P.plan.pitBonus / 2, 10);
    expect(values({ alive: false }, [500 - P.plan.pitAfterSec])[1]).toBeCloseTo(0.4 + P.plan.pitBonus, 10);
    expect(values({ alive: false }, [499 - P.plan.pitAfterSec])[1]).toBeCloseTo(0.4, 10);
  });

  it('raises a fight\'s stakes for an ultimate, the Mid-Boss pit and an Urn cue, the biggest counting', () => {
    const sc = P.score;
    const a = hero(1, 2, 0); const b = hero(2, 3, 100);
    const pts = [a.position!, b.position!];
    expect(fightStakes([a, b], pts, frame(50, [a, b]), sc)).toEqual({ value: 0, why: null });
    const cast = hero(1, 2, 0, 0, { ultCastAt: 49 });
    expect(fightStakes([cast, b], pts, frame(50, [cast, b]), sc)).toEqual({ value: 1, why: 'ult-cast' });
    expect(fightStakes([cast, b], pts, frame(49 + sc.stakes.ultCastSec + 1, [cast, b]), sc).why).toBe(null);
    const ready = hero(1, 2, 0, 0, { ultReady: true });
    expect(fightStakes([ready, b], pts, frame(50, [ready, b]), sc)).toEqual({ value: sc.stakes.ultReady / 2, why: 'ult-ready' });
    // The pit: up, then ramping over pitLeadSec before a respawn; far from it, nothing.
    const up = frame(50, [a, b], { objectives: [objective({ key: 'mid_boss:600', type: 'mid_boss', team: null })], schedule: { midBossKills: [], midBossSpawnAt: null, midBossPit: [0, 0, 0], cues: {} } });
    expect(fightStakes([a, b], pts, up, sc)).toEqual({ value: sc.stakes.pitAlive, why: 'mid-boss' });
    const soon = frame(500, [a, b], { schedule: { midBossKills: [100], midBossSpawnAt: 500 + sc.stakes.pitLeadSec / 4, midBossPit: [0, 0, 0], cues: {} } });
    expect(fightStakes([a, b], pts, soon, sc).value).toBeCloseTo(0.75, 10);
    const far = hero(1, 2, 50_000); const far2 = hero(2, 3, 50_100);
    expect(fightStakes([far, far2], [far.position!, far2.position!], soon, sc).why).toBe(null);
    const urn = frame(50, [a, b], { schedule: { midBossKills: [], midBossSpawnAt: null, midBossPit: null, cues: { idol_announce: 40 } } });
    expect(fightStakes([a, b], pts, urn, sc)).toEqual({ value: sc.stakes.cue, why: 'urn' });
    expect(fightStakes([a, b], pts, frame(40 + sc.stakes.cueSec + 1, [a, b], { schedule: urn.schedule }), sc).why).toBe(null);
  });

  it('gives an ambient hero a push term with a numbers advantage at an enemy objective', () => {
    const heroes = [hero(1, 2, 0), hero(3, 2, 20_000), hero(5, 2, 30_000), hero(2, 3, -20_000), hero(4, 3, 0, 0, { alive: false })];
    const tower = objective({ team: 3, position: [100, 0, 0] });
    const push = (f: WorldFrame) => ambientCandidates(f, P.engage, P.score).find((c) => c.controller === 1)!.terms.push;
    // Three alive against one: an advantage of 2 (pushMinAdvantage), scaled by 4.
    expect(push(frame(60, heroes, { objectives: [tower] }))).toBeCloseTo(0.5, 10);
    expect(push(frame(60, heroes, { objectives: [{ ...tower, team: 2 }] }))).toBe(0); // its own objective
    expect(push(frame(60, heroes, { objectives: [{ ...tower, position: [9000, 0, 0] }] }))).toBe(0); // not at it
    const even = heroes.map((h) => (h.controller === 4 ? { ...h, alive: true } : h));
    expect(push(frame(60, even, { objectives: [tower] }))).toBe(0); // 3 against 2
  });
});

// Planner slots: heroes 1 and 3 on team 2, 2 and 4 on team 3.
const TEAMS = { 1: 2, 2: 3, 3: 2, 4: 3 };
function slots(from: number, to: number, at: (t: number) => Partial<PlanSlot>): PlanSlot[] {
  const out: PlanSlot[] = [];
  for (let i = Math.round(from / P.plan.slotSec); i * P.plan.slotSec < to; i++) {
    const t = i * P.plan.slotSec;
    out.push({ t, tick: Math.round(t * 64), paused: false, suspended: false, values: {}, teams: TEAMS, dead: {}, fights: [], kills: [], objectiveNear: null, ultCasts: [], ...at(t) });
  }
  return out;
}
const kill = (time: number, victim: number, attacker: number | null): KillEvent => ({ time, tick: Math.round(time * 64), victim, attacker, assisters: [], firstBlood: false });
/** Puts `k` in the slot it falls in, and marks the victim dead from then on. */
function withKill(ss: PlanSlot[], k: KillEvent): PlanSlot[] {
  return ss.map((s) => {
    const inSlot = s.t <= k.time && k.time < s.t + P.plan.slotSec;
    const after = s.t >= k.time || inSlot;
    if (!after) return s;
    const values = { ...s.values }; if (s.t > k.time) delete values[k.victim!];
    return { ...s, values, dead: s.t > k.time ? { ...s.dead, [k.victim!]: k.time } : s.dead, kills: inSlot ? [...s.kills, k] : s.kills };
  });
}
/** Hero 1 is worth more than hero 2 throughout; hero 2 dies to hero 4 at 12 s. */
const quietThenKill = () => withKill(slots(0, 40, () => ({ values: { 1: 1.5, 2: 1 } })), kill(12, 2, 4));

describe('observer P2: the lookahead planner (synthetic slots)', () => {
  it('opens on the best hero and is deterministic', () => {
    const run = () => { const pl = new Planner(P); return [0, 1, 2, 3].map((x) => pl.next(quietThenKill().slice(x, x + 35))); };
    const a = run();
    expect(a[0]).toMatchObject({ action: 'switch', target: 1, why: 'initial' });
    expect(run()).toEqual(a);
  });

  it('cuts to a hero about to die with the lead-in, and not onto a death', () => {
    const pl = planReplay(quietThenKill(), P, 20);
    expect(pl.kills).toHaveLength(1);
    expect(pl.kills[0]).toMatchObject({ onTarget: true, inShot: true });
    expect(pl.kills[0]!.leadSec!).toBeGreaterThanOrEqual(P.plan.leadInSec);
    const onVictim = pl.segments.find((s) => s.target === 2)!;
    expect(onVictim.from).toBeGreaterThan(0); // it showed the better hero first
    expect(onVictim.to).toBeGreaterThanOrEqual(12 + P.plan.aftermathSec); // and stayed for the aftermath
    expect(pl.metrics!.timing).toMatchObject({ shortLead: 0, badCuts: 0, earlyLeaves: 0, arriveDeaths: 0 });
  });

  it('does not see past the picture delay: with a short lead it only reacts', () => {
    const pl = planReplay(quietThenKill(), P, P.plan.marginSec + 1); // plans 1 s ahead
    expect(pl.kills[0]!.onTarget).toBe(false);
  });

  it('holds every shot for the minimum unless its hero goes', () => {
    // Heroes 1 and 2 trade the lead every second: a reactive camera would chase it.
    const ss = slots(0, 60, (t) => ({ values: Math.floor(t) % 2 ? { 1: 1, 2: 2 } : { 1: 2, 2: 1 } }));
    const pl = planReplay(ss, P, 20);
    for (const s of pl.segments.slice(0, -1)) expect(s.to - s.from).toBeGreaterThanOrEqual(P.plan.minShotSec);
  });

  it('cuts away from a hero who died, after the aftermath', () => {
    const ss = withKill(slots(0, 20, () => ({ values: { 1: 1, 2: 0.5 } })), kill(5, 1, 2));
    const pl = new Planner(P);
    pl.sync(1, 0);
    const steps = ss.map((_, x) => pl.next(ss.slice(x, x + 35)));
    const cut = steps.findIndex((s) => s.action === 'switch');
    expect(steps[cut]).toMatchObject({ target: 2 });
    expect(ss[cut]!.t).toBeGreaterThan(5);
    expect(ss[cut]!.t).toBeLessThanOrEqual(5 + P.plan.aftermathSec + P.plan.slotSec);
    expect(['target-dead', 'planned']).toContain(steps[cut]!.why);
  });

  it('keeps its plan unless a new one is better by replanMargin', () => {
    // Hero 2's kill only comes into view as the window slides: a large margin keeps the old plan (stay on hero 1).
    const ss = quietThenKill();
    const stepThrough = (margin: number) => {
      const pl = new Planner(resolveProfile({ plan: { replanMargin: margin } }));
      const steps = []; for (let x = 0; x < 30; x++) steps.push(pl.next(ss.slice(x, x + 10)));
      return steps;
    };
    const stiff = stepThrough(1000);
    expect(stiff.filter((s) => s.action === 'switch').map((s) => s.target)).toEqual([1]);
    expect(stiff.slice(1).every((s) => s.kept)).toBe(true);
    const loose = stepThrough(0);
    expect(loose.filter((s) => s.action === 'switch').map((s) => s.target)).toContain(2);
  });

  it('holds on a suspended or paused slot, and plans only up to a suspension', () => {
    const pl = new Planner(P);
    expect(pl.next(slots(0, 1, () => ({ suspended: true })))).toMatchObject({ action: 'hold', target: null, why: 'telemetry-stale' });
    expect(pl.next(slots(0, 1, () => ({ values: { 1: 1 } })))).toMatchObject({ action: 'switch', target: 1 });
    expect(pl.next(slots(0.5, 1.5, () => ({ values: { 1: 1, 2: 5 }, paused: true })))).toMatchObject({ action: 'hold', target: 1, why: 'paused' });
    expect(pl.next([])).toMatchObject({ action: 'hold', why: 'telemetry-stale' });
    // A kill past a suspension is out of reach.
    const ss = withKill(slots(0, 40, (t) => ({ values: { 1: 1.5, 2: 1 }, suspended: t >= 6 && t < 7 })), kill(12, 2, 4));
    const fresh = new Planner(P);
    const r = fresh.next(ss.slice(0, 35));
    expect(r.plan!.every((s) => s.target === 1)).toBe(true);
  });

  it('with two kills a few seconds apart in two fights, shows the first and cuts to catch the second', () => {
    // Heroes 1 and 2 fight, and 2 dies at 12 s; 3 and 4 fight elsewhere, and 4 dies at 15 s.
    const ss = withKill(withKill(slots(0, 40, () => ({ values: { 1: 2, 2: 2, 3: 1.5, 4: 1.5 } })), kill(12, 2, 1)), kill(15, 4, 3));
    const shown = (plan: Partial<DirectorConfig['plan']>) => planReplay(ss, resolveProfile({ plan }), 20).kills.map((k) => k.onTarget);
    // With the faster pacing the planner had until December 2026 (shots of 3 s and up, cheaper cuts and returns), it
    // catches both. Without killSeenReward, cutting the first kill's aftermath short costs about what the second kill
    // earns: it stays (the long-shot cost is off too, since staying to the window's end would also pay it).
    const fast = { minShotSec: 3, medianShotSec: 7.5, cutCost: 1, pingPongCost: 2 };
    expect(shown(fast)).toEqual([true, true]);
    expect(shown({ ...fast, killSeenReward: 0, longShotCost: 0 })).toEqual([true, false]);
    // The default pacing holds every shot at least 5 s, so a kill 3 s after the first is out of reach: it shows the first.
    expect(shown({})).toEqual([true, false]);
  });

  it('rotates off a hero who stays the best past longShotSec, counting play and not a game pause', () => {
    // Hero 1 is worth a little more than hero 2 for two minutes: without the cap the camera stays on hero 1.
    const quiet = slots(0, 120, () => ({ values: { 1: 1.5, 2: 1 } }));
    const play = (s: { from: number; to: number; pausedSec: number }) => s.to - s.from - s.pausedSec;
    const uncapped = planReplay(quiet, resolveProfile({ plan: { longShotCost: 0 } }), 20).segments;
    expect(Math.max(...uncapped.map(play))).toBeGreaterThan(60);
    const capped = planReplay(quiet, P, 20).segments;
    expect(capped.length).toBeGreaterThan(3);
    for (const s of capped.slice(0, -1)) expect(play(s)).toBeLessThanOrEqual(P.plan.longShotSec + 5);
    // A minute's pause 10 s into the first shot: play resumes on it, and it isn't cut the moment it does.
    const paused = planReplay(slots(0, 120, (t) => ({ values: { 1: 1.5, 2: 1 }, paused: t >= 10 && t < 70 })), P, 20).segments;
    expect(paused[0]).toMatchObject({ target: 1 });
    expect(paused[0]!.pausedSec).toBeCloseTo(60, 0);
    expect(paused[0]!.to).toBeGreaterThan(70 + P.plan.minShotSec);
    expect(play(paused[0]!)).toBeLessThanOrEqual(P.plan.longShotSec + 5);
  });
});

describe('the lookahead planner keeps clear of heroes it may not cut to now (synthetic slots)', () => {
  const slots = (values: (k: number) => Record<number, number>): PlanSlot[] => Array.from({ length: 30 }, (_, k) => ({
    t: k / 2, tick: k * 32, paused: false, suspended: false, values: values(k), teams: { 1: 2, 2: 3, 3: 2 }, dead: {}, fights: [], kills: [], objectiveNear: null, ultCasts: [],
  }));

  it('cuts to the best other hero, and holds when there is none', () => {
    const w = slots(() => ({ 1: 0.2, 2: 5, 3: 1 }));
    expect(new Planner(P).next(w)).toMatchObject({ action: 'switch', target: 2 });
    expect(new Planner(P).next(w, new Set([2]))).toMatchObject({ action: 'switch', target: 3 });
    expect(new Planner(P).next(w, new Set([1, 2, 3]))).toMatchObject({ action: 'hold', target: null });
  });

  it('stays on the hero on camera even when they are to be avoided', () => {
    const pl = new Planner(P); pl.sync(2, 0);
    expect(pl.next(slots(() => ({ 1: 0.2, 2: 5 })), new Set([1, 2]))).toMatchObject({ action: 'hold', target: 2 });
  });
});

describe('observer P2: cut-timing metrics (synthetic segments)', () => {
  const seg = (from: number, to: number, target: number, team: number): Segment => ({ from, to, target, team, why: 'planned', suspended: false, pausedSec: 0 });

  it('counts short lead-ins, the killer share, cuts just before and after a kill, and cuts onto a death', () => {
    const segments = [seg(0, 10, 1, 2), seg(10, 13, 2, 3), seg(13, 20, 3, 2)];
    const k1 = kill(10.5, 4, 1); // hero 1's kill, 0.5 s after the camera left them
    const k2 = kill(11.5, 2, 3); // hero 2 dies 1.5 s after the camera got there, and it leaves 1.5 s later
    const k3 = kill(18, 4, 3);
    const kills: KillCheck[] = [
      { kill: k1, onTarget: false, onKiller: false, inShot: true, leadSec: 0.5 },
      { kill: k2, onTarget: true, onKiller: false, inShot: true, leadSec: 1.5 },
      { kill: k3, onTarget: true, onKiller: true, inShot: true, leadSec: 5 },
    ];
    const fights = [
      { id: 1, startedAt: 5, withKill: true, firstShownAt: 6, busyAtStart: false },
      { id: 2, startedAt: 8, withKill: true, firstShownAt: 18, busyAtStart: true },
      { id: 3, startedAt: 9, withKill: true, firstShownAt: null, busyAtStart: false },
      { id: 4, startedAt: 9, withKill: false, firstShownAt: null, busyAtStart: false },
    ];
    const t = timingMetrics(segments, kills, fights);
    expect(t).toMatchObject({
      shortLead: 2, onKiller: 1, killerShare: 0.5, badCuts: 1, earlyLeaves: 1, arriveDeaths: 1,
      fights: 3, fightsMissed: 1, freeFights: 2, fightsBusy: 1,
    });
    expect(t.shortLeadShare).toBeCloseTo(2 / 3, 10);
    expect(t.fightArrivalSec!.median).toBeCloseTo(5.5, 10);
    expect(t.freeArrivalSec).toEqual({ median: 1, p10: 1, p90: 1 });
  });

  it('logs fights: first shown, busy at the start, and a kill credited to a fight that just ended', () => {
    const log = new FightLog();
    log.note(0, [{ id: 1, startedAt: 0, members: [1, 2] }], 1, []);
    log.note(0.5, [{ id: 1, startedAt: 0, members: [1, 2] }, { id: 2, startedAt: 0.5, members: [3, 4] }], 1, []);
    log.note(1, [{ id: 2, startedAt: 0.5, members: [3, 4] }], 3, [kill(0.8, 2, 1)]); // fight 1 ended with this kill
    log.note(1.5, [], null, [kill(1.2, 4, 3)]);
    log.note(9, [], null, [kill(9, 1, 2)]); // no fight now or at the last call
    expect(log.records()).toEqual([
      { id: 1, startedAt: 0, withKill: true, firstShownAt: 0, busyAtStart: false },
      { id: 2, startedAt: 0.5, withKill: true, firstShownAt: 1, busyAtStart: true },
    ]);
  });
});

describe('observer P2: the planned camera over a recording (synthetic match)', () => {
  it('measures the planned camera beside the reactive one with --plan, and refuses a lead the planner cannot use', async () => {
    const r = await replayRecording(iterLines(syntheticRecording()), P, { planLeadSec: 20 });
    expect(r.planned).toMatchObject({ leadSec: 20 });
    expect(r.planned!.metrics).toMatchObject({ kills: 1 });
    expect(r.planned!.segments.length).toBeGreaterThan(0);
    const text = formatReplay(r, 'synthetic.ndjson.gz');
    expect(text).toContain('Planned camera (lookahead planner, picture 20 s behind telemetry: it plans 17.5 s ahead)');
    expect(text).toContain('Cut timing:');
    expect((await replayRecording(iterLines(syntheticRecording()), P)).planned).toBeUndefined();
    await expect(replayRecording(iterLines(syntheticRecording()), P, { planLeadSec: P.plan.marginSec })).rejects.toThrow(/plan\.marginSec/);
  });

  it('checks the plan settings', () => {
    expect(() => resolveProfile({ plan: { memberShare: 1.5 } })).toThrow();
    expect(() => resolveProfile({ plan: { minLeadSec: 2 } })).toThrow();
    expect(() => resolveProfile({ plan: { slotSec: 0 } })).toThrow();
    expect(() => resolveProfile({ plan: { killSeenReward: -1 } })).toThrow(/killSeenReward/);
    expect(resolveProfile({ plan: { killReward: 4 } }).plan).toMatchObject({ killReward: 4, slotSec: P.plan.slotSec });
  });
});
