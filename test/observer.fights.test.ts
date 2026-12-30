import { afterEach, describe, expect, it, vi } from 'vitest';
import { fightIn, fightRecap, RECAP_SEC, RECAP_WAIT_SEC, FightLog } from '../src/observer/fights.js';
import { noStats, type HeroFrame, type KillEvent } from '../src/observer/frames.js';
import { ObjectiveLog } from '../src/observer/objectives.js';
import { OverlayHistory, matchScore, overlayView, type OverlayCatalog } from '../src/observer/overlay.js';
import { Room } from '../src/observer/room.js';
import { emptyShow, parseShow, sceneProblem, swapFight } from '../src/observer/show.js';
import { StoryLog } from '../src/observer/story.js';

// SYNTHETIC TEST DATA only: three made-up heroes a team, 1 to 3 Amber, 7 to 9 Sapphire. 3 and 9 are far away.

type Place = [number, number, number];
const ALL = [1, 2, 3, 7, 8, 9]; const FAR: Place = [20_000, 0, 0];
interface World { damage?: (c: number, t: number) => number | null; souls?: (c: number, t: number) => number | null; ult?: (c: number, t: number) => number | null; gone?: (c: number, t: number) => boolean; skip?: (t: number) => boolean }
const kill = (time: number, attacker: number | null, victim: number, assisters: number[] = []): KillEvent => ({ time, tick: time * 64, attacker, victim, assisters, firstBlood: false });
const people = ALL.map((c) => ({ controller: c, team: c < 7 ? 2 : 3, name: `P${c}`, heroId: c, hero: `hero ${c}` }));
const nobody: OverlayCatalog = { kit: () => null, itemKind: () => null, itemCost: () => null, itemName: () => null, itemParts: () => [], mapRadius: () => null, mapLanes: () => [] };

function play(sec: number, kills: KillEvent[], w: World = {}) {
  const story = new StoryLog(); const log = new FightLog(story); const history = new OverlayHistory();
  const run = (from: number, to: number, list: KillEvent[]) => {
    for (let t = from; t <= to; t++) {
      if (w.skip?.(t)) continue;
      const heroes = ALL.filter((c) => !w.gone?.(c, t)).map((c): HeroFrame => ({
        controller: c, slot: c, name: `P${c}`, team: c < 7 ? 2 : 3, heroId: c, alive: true, diedAt: null, killedBy: null, position: c === 3 || c === 9 ? FAR : [0, 0, 0], velocity: [0, 0, 0],
        health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: w.souls ? w.souls(c, t) : 10_000, ultReady: null, ultCastAt: w.ult?.(c, t) ?? null,
        stats: { ...noStats(), kills: 0, heroDamage: w.damage ? w.damage(c, t) : 0 },
      }));
      const f = { time: t, tick: t * 64, heroes, kills: list.filter((k) => k.time > t - 1 && k.time <= t) };
      history.add(f); story.add(f); log.add(f);
    }
  };
  run(0, sec, kills);
  const now = (time: number, ended = false) => ({ time, ended, players: people });
  return { log, history, story, run, recap: (t: number) => fightRecap(log, now(t)), all: (t: number) => matchScore(history, new ObjectiveLog(), t, (id) => `hero ${id}`, story, null, log)!.fights! };
}
/** 1 and 2 kill 7, 8 and 7 again, 8 kills 2: 3-1 from 100 to 110. */
const brawl = [kill(100, 1, 7, [2]), kill(103, 2, 8), kill(105, 8, 2), kill(110, 1, 7)];
const over = 110 + RECAP_WAIT_SEC;

describe('fights (fights.ts)', () => {
  it('shows a fight once it is over, for a few seconds, and not from newer telemetry', () => {
    const m = play(300, brawl);
    expect(m.recap(105)).toBeNull(); expect(m.recap(over - 1)).toBeNull();
    expect(m.recap(over)).toMatchObject({ t: 100, winner: 'amber', best: { side: 'amber' } });
    expect(m.recap(over + RECAP_SEC - 1)).not.toBeNull(); expect(m.recap(over + RECAP_SEC)).toBeNull();
    // Another kill goes on with it.
    const on = play(300, [...brawl, kill(121, 7, 1)]);
    expect(on.recap(over - 2)).toBeNull(); expect(on.recap(121 + RECAP_WAIT_SEC)!.kills).toHaveLength(5);
  });

  it('is what Turning points calls a fight: three kills by players, close in time and place', () => {
    expect(play(200, brawl.slice(0, 2)).recap(103 + RECAP_WAIT_SEC)).toBeNull();
    expect(play(200, [...brawl.slice(0, 2), kill(104, null, 1)]).recap(104 + RECAP_WAIT_SEC)).toBeNull();
    expect(play(200, [kill(100, 1, 7), kill(120, 1, 7), kill(140, 1, 7)]).all(200)).toEqual([]);
    expect(play(200, [kill(100, 1, 7), kill(102, 2, 8), kill(104, 3, 9)]).all(200)).toEqual([]);
    expect(play(200, [...brawl.slice(0, 3), kill(106, 7, 1)]).all(200)[0]!.winner).toBeNull();
  });

  it("adds up only what those nearby did, from the fight's start", () => {
    // Everyone has 5,000 already; 1 deals 100 a second, 7 half that, and 3 far away 1,000.
    const m = play(300, brawl, { damage: (c, t) => 5000 + t * ({ 1: 100, 7: 50, 3: 1000 } as Record<number, number>)[c]! || 5000 });
    const f = m.recap(over)!;
    expect(f.amber.map((p) => [p.name, p.heroDamage])).toEqual([['P1', 2400], ['P2', 0]]);
    expect(f.sapphire.map((p) => [p.name, p.heroDamage])).toEqual([['P7', 1200], ['P8', 0]]);
    expect(f.points[0]).toEqual([0, 0, 0]); expect(f.points.at(-1)).toEqual([24, 2400, 1200]);
    expect(f.amber[0]).toMatchObject({ kills: 2, deaths: 0, assists: 0 }); expect(f.amber[1]).toMatchObject({ kills: 1, deaths: 1, assists: 1 });
    expect(f.best).toEqual({ side: 'amber', player: 0 });
    expect(f.kills[0]).toEqual({ t: 10, killer: { side: 'amber', player: 0 }, victim: { side: 'sapphire', player: 0 } });
  });

  it('copes with a hero missing at the start, and with numbers that are not known', () => {
    const late = play(300, brawl, { gone: (c, t) => c === 7 && t < 97, damage: (c, t) => (c === 7 ? 8000 + t * 10 : c === 8 ? null : 0) }).recap(over)!;
    expect(late.sapphire.find((p) => p.name === 'P7')!.heroDamage).toBe(170);
    expect(late.points.every((p) => p.every(Number.isFinite))).toBe(true);
    expect(play(300, brawl, { souls: (c) => (c === 9 ? null : 1) }).recap(over)!.lead).toBeNull();
  });

  it('counts the ultimates used in it, one from just before as what opened it', () => {
    const casts: Record<number, number> = { 1: 87, 2: 95, 7: 80, 8: 113, 3: 100 };
    const f = play(300, brawl, { ult: (c, t) => (casts[c] !== undefined && t >= casts[c]! ? casts[c]! : null) }).recap(over)!;
    expect(Object.fromEntries([...f.amber, ...f.sapphire].map((p) => [p.name, p.ult]))).toEqual({ P1: -3, P2: 5, P7: null, P8: 23 });
  });

  it('tells the lead before and after, and two minutes on only once that has been on screen', () => {
    const m = play(400, brawl, { souls: (c, t) => (c !== 1 ? 10_000 : t < 100 ? 7000 : t < 200 ? 12_000 : 19_000) });
    expect(m.recap(over)!.lead).toEqual({ before: -3000, after: 2000, later: null });
    expect(m.all(229)[0]!.lead!.later).toBeNull(); expect(m.all(230)[0]!.lead!.later).toBe(9000);
  });

  it('leaves out a fight with a hole in the telemetry, and what came before joining', () => {
    expect(play(300, brawl, { skip: (t) => t > 111 && t < 119 }).all(300)).toEqual([]);
    expect(play(300, brawl, { skip: (t) => t < 101 }).all(300)).toEqual([]);
    expect(play(300, brawl, { skip: (t) => t > 150 && t < 170 }).all(300)).toHaveLength(1);
  });

  it('forgets the match before when the time goes back', () => {
    const m = play(300, brawl); m.run(0, 300, [kill(200, 7, 1), kill(202, 7, 2), kill(204, 8, 1)]);
    expect(m.all(150)).toEqual([]); expect(m.all(300).map((f) => [f.t, f.winner])).toEqual([[200, 'sapphire']]);
  });

  it('is on the overlay while its switch is on', () => {
    const m = play(130, brawl); const on = { teamBar: false, card: false, popups: false, items: false, fights: true, feed: false, map: false };
    const view = (o: object) => overlayView(m.history.at(over), null, { ...on, ...o }, (id) => `hero ${id}`, nobody, null, null, m.log);
    expect(view({}).fight).toMatchObject({ t: 100, amber: [{ hero: 'hero 1' }, {}] }); expect(view({ fights: false }).fight).toBeNull();
  });
});

describe('the team fight on stream (show.ts)', () => {
  const f = play(300, brawl, { souls: (c, t) => (c === 1 && t > 100 ? 12_000 : 10_000), damage: (c, t) => t * c }).all(300)[0]!;
  it('is kept with the match setup, and anything that cannot be drawn is dropped', () => {
    expect(parseShow({ ...emptyShow(), fight: JSON.parse(JSON.stringify(f)) }).fight).toEqual(f);
    const bad = [{ ...f, points: [] }, { ...f, kills: [] }, { ...f, winner: 'red' }, { ...f, best: { side: 'amber', player: 9 } }, { ...f, amber: null }, { ...f, points: [[0, 0, 0], ['x', 1, 1]] }, 'fight', 7];
    for (const x of bad) expect(parseShow({ ...emptyShow(), fight: x }).fight).toBeNull();
    expect(sceneProblem('fight', emptyShow())).toMatch(/Team fight/); expect(sceneProblem('fight', { ...emptyShow(), fight: f })).toBeNull();
  });
  it('changes sides with the teams', () => {
    const s = swapFight(f)!;
    expect(s).toMatchObject({ winner: 'sapphire', best: { side: 'sapphire' }, lead: { before: 0, after: -2000 } });
    expect(s.points.at(-1)).toEqual([f.points.at(-1)![0], f.points.at(-1)![2], f.points.at(-1)![1]]);
    expect(Object.is(s.lead!.before, 0)).toBe(true); expect(swapFight(s)).toEqual(f); expect(swapFight(null)).toBeNull();
  });
});

describe('a fight replay', () => {
  const two = () => play(400, [...brawl, kill(200, 7, 1), kill(204, 8, 2), kill(209, 7, 1)]);
  afterEach(() => { vi.useRealTimers(); });

  it("finds a clip's fight by the kills in it", () => {
    const fights = two().all(400); expect(fights.map((f) => f.t)).toEqual([100, 200]);
    expect(fightIn(fights, [100, 110])!.t).toBe(100); expect(fightIn(fights, [204, 209])!.t).toBe(200);
    expect(fightIn(fights, [110, 204])!.t).toBe(200); // most of its kills
    expect(fightIn(fights, [150, 160])).toBeNull(); expect(fightIn([], [100, 110])).toBeNull();
  });

  const setup = async () => {
    vi.useFakeTimers(); const stages: string[] = []; const score = two(); let t = 100;
    const room = new Room({ port: 0, apiUrl: 'https://api.test', print: () => {}, onStage: (s) => stages.push(s.scene), show: emptyShow() });
    room.attach({ state: () => ({}), overlay: () => ({}), obs: () => {}, command: () => ['played'], score: () => matchScore(score.history, new ObjectiveLog(), t, (id) => `hero ${id}`, score.story, null, score.log)! });
    const r = room as any; const at = (to: number) => { t = to; r.look(); };
    const press = (line: string): string => r.server.o.handlers.command(line)[0];
    return { room, r, at, press, stages, scene: () => r.stageAuto() as { scene: string; recap: number | null } };
  };

  it('is offered once the fight is over on stream, and shows its scene for 12 seconds, then the live match', async () => {
    const { room, r, at, stages, scene } = await setup();
    at(over - 1); expect(room.fightOf([100, 110])).toBeNull(); at(300); expect(room.fightOf([100, 110])).toBe(100); expect(room.fightOf(null)).toBeNull();
    const shown = room.showFight(100); expect(scene()).toMatchObject({ scene: 'fight', recap: 13 }); expect(r.show.fight.t).toBe(100); expect(room.recapOn).toBe(true);
    await vi.advanceTimersByTimeAsync(900); await shown;
    await vi.advanceTimersByTimeAsync(11_900); expect(scene().scene).toBe('fight');
    await vi.advanceTimersByTimeAsync(200); expect(scene()).toMatchObject({ scene: 'live', recap: null });
    expect(stages).toEqual([]); // a restart in between has the match on
    await expect(room.showFight(150)).rejects.toThrow(/isn't in the list/); expect(scene().scene).toBe('live');
    await room.close();
  });

  it('waits for the fight in the clip, and never shows an earlier one in its place', async () => {
    const { room, at } = await setup(); // fights at 100 to 110 and at 200 to 209
    at(150); expect(room.fightOf([105, 209])).toBe(100);
    at(212); expect(room.fightOf([105, 209])).toBeNull(); expect(room.fightOf([100, 110])).toBe(100); // that clip has nothing of the one going on
    at(209 + RECAP_WAIT_SEC); expect(room.fightOf([105, 209])).toBe(200);
    await room.close();
  });

  it('goes back early when asked, and leaves another scene someone put on', async () => {
    const { room, r, at, press, scene } = await setup(); at(300);
    void room.showFight(100); expect(press(':replay 2')).toMatch(/Team fight is on stream/);
    expect(press(':replay back')).toMatch(/live match/); expect(scene()).toMatchObject({ scene: 'live', recap: null }); expect(press(':replay back')).toBe('played');
    void room.showFight(100); r.byPerson({ scene: 'break' }); await vi.advanceTimersByTimeAsync(20_000); expect(scene()).toMatchObject({ scene: 'break', recap: null });
    expect(press(':replay last fight')).toMatch(/Break is on stream/); await expect(room.showFight(100)).rejects.toThrow(/Break is on stream/);
    await room.detach(); expect(press(':replay last fight')).toMatch(/Break is on stream/); // also after the match
    await room.close();
  });

  it("doesn't stop the automatic show when it ends early", async () => {
    const { room, r, at, scene } = await setup(); at(300); r.byPerson({ auto: 'start' });
    void room.showFight(100); r.byPerson({ scene: 'live' }); expect(r.stageAuto().auto).toMatchObject({ on: true, mode: 'run' }); expect(scene().scene).toBe('live');
    await room.close();
  });
});
