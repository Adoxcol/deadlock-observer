import { describe, expect, it } from 'vitest';
import { noStats, type HeroFrame, type KillEvent } from '../src/observer/frames.js';
import { ObjectiveLog } from '../src/observer/objectives.js';
import { OverlayHistory, matchScore } from '../src/observer/overlay.js';
import { emptyShow, parseShow, sceneProblem, swapStory } from '../src/observer/show.js';
import { StoryLog } from '../src/observer/story.js';

// SYNTHETIC TEST DATA only: two made-up heroes a team, 1 and 2 Amber, 7 and 8 Sapphire.

type Place = [number, number, number];
const hero = (controller: number, netWorth: number | null, position: Place): HeroFrame => ({
  controller, slot: controller, name: `P${controller}`, team: controller < 7 ? 2 : 3, heroId: controller, alive: true, diedAt: null, killedBy: null, position, velocity: [0, 0, 0],
  health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth, ultReady: null, ultCastAt: null, stats: { ...noStats(), kills: 0 },
});
const kill = (time: number, attacker: number | null, victim: number, assisters: number[] = []): KillEvent => ({ time, tick: time * 64, attacker, victim, assisters, firstBlood: false });

/** A match of `sec` seconds. `lead(t)`: Amber's lead. `places`: where a hero stands, the middle unless said. */
function play(sec: number, lead: (t: number) => number | null, kills: KillEvent[] = [], o: { wins?: ObjectiveLog; places?: Record<number, Place> } = {}) {
  const log = new StoryLog(); const history = new OverlayHistory(); const wins = o.wins ?? new ObjectiveLog();
  for (let t = 0; t <= sec; t++) {
    const l = lead(t); const at = (c: number) => o.places?.[c] ?? [0, 0, 0] as Place;
    const f = { time: t, tick: t * 64, kills: kills.filter((k) => k.time > t - 1 && k.time <= t), heroes: [hero(1, l === null ? null : 50_000 + l, at(1)), hero(2, 10_000, at(2)), hero(7, 50_000, at(7)), hero(8, 10_000, at(8))] };
    log.add(f); history.add(f);
  }
  return { log, history, wins, at: (t: number) => matchScore(history, wins, t, (id) => `hero ${id}`, log)! };
}
/** Level until `t`, then up by `by` over the next 100 s. */
const jump = (t: number, by: number) => (now: number) => (now <= t ? 0 : Math.min(1, (now - t) / 100) * by);

describe('how a match went (story.ts)', () => {
  it('ends on the score at the picture, and says nothing of what comes after it', () => {
    const m = play(400, (t) => t * 10, [kill(300, 1, 7), kill(301, 1, 8), kill(302, 2, 7)]);
    const s = m.at(200).story!;
    expect(s.time).toBe(200); expect(s.points.at(-1)).toEqual([200, 2000]); expect(s.souls).toEqual({ amber: 62_000, sapphire: 60_000 });
    expect(Math.max(...s.points.map(([t]) => t))).toBe(200); expect(s.marks).toEqual([]);
    expect(s.best).toEqual({ amber: { lead: 2000, t: 200 }, sapphire: null });
    expect(m.at(400).story!.marks).toHaveLength(1);
  });

  it('keeps the whole match, in few enough points, with each largest lead among them', () => {
    const s = play(3000, (t) => (t < 1000 ? -t : t === 1002 ? 9000 : 100)).at(3000).story!;
    expect(s.points[0]![0]).toBe(2); expect(s.points.length).toBeLessThan(250);
    expect(s.best.sapphire).toEqual({ lead: 1000, t: 997 }); expect(s.points).toContainEqual([997, -997]);
  });

  it("doesn't guess a lead while a hero's souls are unknown", () => {
    const m = play(200, (t) => (t > 50 && t < 100 ? null : 1000));
    expect(m.at(80).story).toBeNull();
    expect(m.at(200).story!.points.some(([t]) => t > 50 && t < 100)).toBe(false);
    expect(play(200, () => 0).at(5).story).toBeNull(); // too soon
  });

  it('counts a change of the lead only once the other team is clearly ahead', () => {
    const s = play(500, (t) => (t < 100 ? 3000 : t < 200 ? -200 : t < 300 ? 900 : t < 400 ? -4000 : 600)).at(500).story!;
    expect(s.changes).toBe(2);
  });

  it('puts kills close in time and place in one fight, and says what it brought', () => {
    const kills = [kill(100, 1, 7, [2]), kill(108, 2, 8), kill(110, 7, 2), kill(115, 2, 7), kill(116, null, 1)];
    const s = play(400, jump(98, 3000), kills).at(400).story!;
    expect(s.marks).toEqual([{ t: 100, side: 'amber', kind: 'fight', count: 1, kills: { amber: 3, sapphire: 1 }, player: { name: 'P2', heroId: 2, hero: 'hero 2' }, playerKills: 2,
      sec: 120, before: 0, after: 3000, gain: 3000, top: true, last: false }]);
    // On two sides of the map they are two pick-offs.
    expect(play(400, jump(98, 3000), kills.slice(0, 3), { places: { 8: [9000, 9000, 0] } }).at(400).story!.marks).toEqual([]);
  });

  it('waits before it says what a fight brought, and then says how long it has been', () => {
    const m = play(400, jump(98, 3000), [kill(100, 1, 7), kill(101, 1, 8), kill(102, 1, 7)]);
    expect(m.at(125).story!.marks).toEqual([]);
    expect(m.at(150).story!.marks).toMatchObject([{ sec: 50, before: 0, after: 1600, gain: 1600 }]);
  });

  it('tells one swing once, by what moved the lead most, and three at most as turning points', () => {
    const wins = new ObjectiveLog();
    for (const [t, loser] of [[160, 3], [400, 3], [700, 2], [1000, 3], [1300, 3]] as const) wins.add('boss', { tick: t * 64, objective_team: loser, entity_killed_class: 29, entity_killed: t });
    const s = play(1500, (t) => jump(100, 4000)(t) + jump(400, 1000)(t) - jump(700, 6000)(t) + jump(1000, 500)(t) + jump(1300, 2000)(t),
      [kill(101, 1, 7), kill(102, 1, 8), kill(103, 1, 7)], { wins }).at(1500).story!;
    expect(s.marks.map((m) => [m.t, m.kind, m.side, m.gain, m.top])).toEqual([
      [101, 'fight', 'amber', 4000, true], [400, 'walker', 'amber', 1000, false], [700, 'walker', 'sapphire', 6000, true], [1000, 'walker', 'amber', 500, false], [1300, 'walker', 'amber', 2000, true]]);
  });

  it("doesn't call a small gain a turning point, but marks it", () => {
    const s = play(400, jump(98, 1000), [kill(100, 1, 7), kill(101, 1, 8), kill(102, 1, 7)]).at(400).story!;
    expect(s.marks).toMatchObject([{ gain: 1000, top: false }]); expect(sceneProblem('story', { ...emptyShow(), story: s })).toMatch(/Turning points/);
  });

  it('keeps the fight that ended the match, and stops at the end', () => {
    const wins = new ObjectiveLog(); wins.add('boss', { tick: 480 * 64, objective_team: 3, entity_killed_class: 31, entity_killed: 1 });
    const s = play(500, () => 1000, [kill(460, 1, 7), kill(461, 2, 8), kill(463, 1, 7)], { wins }).at(500);
    expect(s).toMatchObject({ time: 480, winner: 'amber', story: { time: 480, winner: 'amber', marks: [{ t: 460, gain: 0, sec: 20, top: true, last: true }] } });
    expect(s.story!.points.at(-1)![0]).toBe(480);
  });

  it('marks how long a team had the Rejuvenator, up to the picture', () => {
    const wins = new ObjectiveLog(); const row = (t: number, o: object) => wins.add('rules', { tick: t * 64, amber: 0, sapphire: 0, amber_end: 0, sapphire_end: 0, rift: -1, rift_at: 0, start: 50, ...o });
    row(0, {}); row(100, { amber: 3, amber_end: 330 }); row(150, { amber: 2, amber_end: 330 }); row(310, { sapphire: 1, sapphire_end: 600 });
    const m = play(400, () => 0, [], { wins });
    expect(m.at(200).story!.rejuv).toEqual([{ side: 'amber', from: 100, to: 200 }]);
    expect(m.at(400).story!.rejuv).toEqual([{ side: 'amber', from: 100, to: 280 }, { side: 'sapphire', from: 310, to: 400 }]);
  });

  it('leaves out the old snapshot telemetry starts with, and what catches up with it', () => {
    const log = new StoryLog(); const add = (time: number, lead: number, kills: KillEvent[] = []) => log.add({ time, kills, heroes: [hero(1, 50_000 + lead, [0, 0, 0]), hero(7, 50_000, [0, 0, 0])] });
    add(900, 19_000); add(900.3, -2000, [kill(900.3, 7, 1), kill(900.3, 7, 1)]); for (let t = 901; t < 950; t++) add(t, -2000);
    add(990, 5000); add(990.3, -3000, [kill(990.3, 7, 1)]); for (let t = 991; t < 1000; t++) add(t, -3000);
    expect(new Set(log.leads(1e6).map((s) => s.lead))).toEqual(new Set([-2000, -3000])); expect(log.killsUntil(1e6)).toEqual([]);
  });

  it('starts over when the clock goes back', () => {
    const m = play(400, () => 5000, [kill(300, 1, 7), kill(301, 1, 8), kill(302, 1, 7)]);
    for (let t = 1; t <= 60; t++) m.log.add({ time: t, kills: [], heroes: [hero(1, 100, [0, 0, 0]), hero(7, 200, [0, 0, 0])] });
    expect(m.log.leads(1e6).at(-1)).toEqual({ t: 58, lead: -100 }); expect(m.log.killsUntil(1e6)).toEqual([]);
  });

  it('goes to the setup file and back, and turns round with the sides', () => {
    const story = play(400, jump(98, 3000), [kill(100, 1, 7), kill(101, 1, 8), kill(102, 7, 1)]).at(400).story!;
    const show = { ...emptyShow(), story };
    expect(parseShow(JSON.parse(JSON.stringify(show))).story).toEqual(story);
    expect(sceneProblem('story', show)).toBeNull(); expect(sceneProblem('story', emptyShow())).toMatch(/Turning points/);
    const other = swapStory(story)!;
    expect(other).toMatchObject({ souls: { amber: 60_000, sapphire: 63_000 }, best: { amber: null, sapphire: { lead: 3000 } }, marks: [{ side: 'sapphire', before: 0, after: -3000, gain: 3000, kills: { amber: 1, sapphire: 2 } }] });
    expect(swapStory(other)).toEqual(story);
    // One that can't be read costs the scene, not the setup.
    for (const bad of [{}, { ...story, points: [] }, { ...story, marks: [{ ...story.marks[0], kind: 'x' }] }, 5]) expect(parseShow({ ...show, story: bad }).story).toBeNull();
  });
});
