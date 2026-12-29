import { describe, expect, it } from 'vitest';
import { noStats } from '../src/observer/frames.js';
import { ItemLog, POP_SEC, POP_WAIT_SEC } from '../src/observer/items.js';
import { matchScore, OverlayHistory, overlayView, type OverlayCatalog } from '../src/observer/overlay.js';
import { ObjectiveLog } from '../src/observer/objectives.js';

// SYNTHETIC TEST DATA only. Item 1 is a small one that 10 is made from; 10 and 11 are dear ones; 99 isn't in the list.
const COST: Record<number, number> = { 1: 1600, 2: 800, 10: 6400, 11: 6400 };
const catalog: OverlayCatalog = {
  kit: () => null, itemKind: (id) => (COST[id] ? (id === 2 ? 'spirit' : 'weapon') : null), itemCost: (id) => COST[id] ?? null, itemName: (id) => (COST[id] ? `Item ${id}` : null),
  itemParts: (id) => (id === 10 ? [1] : []), mapRadius: () => null, mapLanes: () => [],
};
const on = { teamBar: true, card: true, popups: true, items: true, fights: true, feed: true, map: true };
const person = (controller: number, items: number[], kills = 0) => ({
  controller, slot: controller, name: `P${controller}`, team: controller < 7 ? 2 : 3, heroId: controller, alive: true, diedAt: null, killedBy: null, position: [0, 0, 0] as [number, number, number], velocity: [0, 0, 0] as [number, number, number],
  health: 1, maxHealth: 1, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: 1, ultReady: null, ultCastAt: null, stats: { ...noStats(), kills, heroDamage: kills * 100, items },
});

/** A match second by second: `holds(t)` is what hero 1 has. */
function run(from: number, to: number, holds: (t: number) => number[], into = { history: new OverlayHistory(), log: new ItemLog() }) {
  for (let t = from; t <= to; t++) { const f = { time: t, tick: t * 64, kills: [], heroes: [person(1, holds(t), Math.floor(t / 10)), person(7, [2])] }; into.history.add(f); into.log.add(f); }
  const { history, log } = into;
  return {
    ...into, pops: (t: number) => overlayView(history.at(t), null, on, String, catalog, null, log).items.map((p) => p.item.name),
    build: (t: number) => matchScore(history, new ObjectiveLog(), t, String, null, { log, catalog })?.builds?.amber[0],
  };
}

describe('purchases (items.ts)', () => {
  it('pops up a dear item a little after it was bought, and never before the picture is there', () => {
    const m = run(0, 100, (t) => [...(t >= 20 ? [1] : []), ...(t >= 50 ? [11] : [])]);
    expect(m.pops(20 + POP_WAIT_SEC)).toEqual([]); // a small one
    expect(m.pops(50 + POP_WAIT_SEC - 1)).toEqual([]);
    expect(m.pops(50 + POP_WAIT_SEC)).toEqual(['Item 11']);
    expect(m.pops(50 + POP_WAIT_SEC + POP_SEC)).toEqual([]);
    expect(overlayView(m.history.at(55), null, { ...on, items: false }, String, catalog, null, m.log).items).toEqual([]);
    expect(overlayView(m.history.at(55), null, on, String, catalog, null, m.log).items[0]).toMatchObject({ who: { controller: 1, team: 2, name: 'P1' }, item: { id: 11, kind: 'weapon', cost: 6400 } });
  });

  it('says nothing of one refunded at once, and keeps the time of what it was made from', () => {
    const m = run(0, 100, (t) => (t < 20 ? [] : t < 50 || t >= 52 ? [1] : [10]));
    for (let t = 50; t < 70; t++) expect(m.pops(t)).toEqual([]);
    expect(m.build(90)!.items).toMatchObject([{ id: 1, at: 20, known: true }]);
  });

  it('tells when each item was bought, what from, and the kills since', () => {
    const m = run(0, 200, (t) => (t < 20 ? [] : t < 100 ? [1] : [10]));
    expect(m.build(99)).toMatchObject({ spent: 1600, items: [{ id: 1, at: 20, kills: 7, damage: 700 }] });
    expect(m.build(150)).toMatchObject({ name: 'P1', kills: 15, spent: 6400, items: [{ id: 10, name: 'Item 10', at: 100, known: true, from: 'Item 1', kills: 5, damage: 500 }] });
  });

  it("doesn't know when an item was bought that was there on joining, or came in a hole", () => {
    const m = run(600, 620, (t) => (t === 600 ? [1] : [1, 11])); // an old snapshot first, then the present
    run(700, 760, (t) => (t < 730 ? [1, 11, 2] : [1, 11, 2, 10]), m);
    for (const t of [606, 706]) expect(m.pops(t)).toEqual([]);
    expect(m.build(750)!.items.map((i) => [i.id, i.known, i.at, i.kills])).toEqual([[1, false, 600, null], [11, false, 601, null], [2, false, 700, null], [10, true, 730, 2]]);
    expect(m.pops(735)).toEqual(['Item 10']);
  });

  it('starts over with another match on the same stream', () => {
    const m = run(0, 300, (t) => (t < 20 ? [] : [11]));
    run(5, 100, (t) => (t < 60 ? [] : [11]), m);
    expect(m.build(90)!.items).toMatchObject([{ id: 11, at: 60, known: true }]);
  });

  it('gives no sum with an item it has no price for, and no builds before the list has loaded', () => {
    const m = run(0, 50, () => [1, 99]);
    expect(m.build(40)).toMatchObject({ spent: null, items: [{ id: 1 }] });
    const unloaded = { ...catalog, itemName: () => null };
    expect(matchScore(m.history, new ObjectiveLog(), 40, String, null, { log: m.log, catalog: unloaded })!.builds).toBeNull();
  });
});
