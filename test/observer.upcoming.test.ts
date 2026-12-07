import { describe, expect, it } from 'vitest';
import type { KillEvent } from '../src/observer/frames.js';
import type { PlanFight, PlanSlot } from '../src/observer/planner.js';
import { cueHeldAt, cueStep, deadInPicture, focusOf, slotAt, upcomingFights, type Cue } from '../src/observer/upcoming.js';

// SYNTHETIC TEST DATA only: hand-made planner slots, every 0.5 s. Controllers 1 and 2 play for team 2, 3 and 4 for team 3.

const TEAMS = { 1: 2, 2: 2, 3: 3, 4: 3 };
function slot(t: number, o: Partial<PlanSlot> = {}): PlanSlot {
  return { t, tick: Math.round(t * 64), paused: false, suspended: false, values: { 1: 1, 2: 1, 3: 1, 4: 1 }, teams: TEAMS, dead: {}, fights: [], kills: [], objectiveNear: null, ultCasts: [], ...o };
}
function fight(id: number, members: number[], o: Partial<PlanFight> = {}): PlanFight {
  return { id, members, centroid: [0, 0, 0], spread: 400, teamCentroids: {}, objective: false, startedAt: 0, shot: 'chase', ...o };
}
const kill = (time: number, victim: number, attacker: number): KillEvent => ({ time, tick: 0, victim, attacker, assisters: [], firstBlood: false });

/** Slots from `from` to `to` (inclusive) every 0.5 s, each made by `make`. */
function slots(from: number, to: number, make: (t: number) => Partial<PlanSlot>): PlanSlot[] {
  const out: PlanSlot[] = [];
  for (let t = from; t <= to + 1e-9; t += 0.5) out.push(slot(t, make(t)));
  return out;
}

describe('coming fights (upcoming.ts)', () => {
  it('finds the slot at a time and the fight member worth showing', () => {
    const s = slots(100, 102, () => ({}));
    expect(slotAt(s, 99)).toBe(-1);
    expect(slotAt(s, 100)).toBe(0);
    expect(slotAt(s, 101.2)).toBe(2);
    expect(slotAt(s, 500)).toBe(4);
    const one = slot(0, { values: { 1: 2, 3: 5, 4: 9 }, dead: { 4: 0 } });
    expect(focusOf(one, [1, 3, 4])).toBe(3); // 4 is worth more but dead
    expect(focusOf(one, [2])).toBeNull(); // no value: not alive with a position
  });

  it('lists fights from the picture on: on screen first, then by when they reach it', () => {
    // Fight 1 runs 100–103 (on screen at 101); fight 2 starts at 106 at an objective and is still on at the newest slot; fight 3
    // starts at 104 with heroes closing in. A kill of a fight member at 102 counts; one before the picture doesn't.
    const s = slots(98, 110, (t) => ({
      fights: [
        ...(t >= 100 && t <= 103 ? [fight(1, [1, 3])] : []),
        ...(t >= 106 ? [fight(2, [2, 4, 3], { objective: true })] : []),
        ...(t >= 104 && t <= 105 ? [fight(3, [1, 4], { imminent: true })] : []),
      ],
      kills: t === 102 ? [kill(102.2, 3, 1)] : t === 100 ? [kill(100.1, 1, 3)] : [],
      values: { 1: 1, 2: 3, 3: 2, 4: 5 },
    }));
    const got = upcomingFights(s, 101);
    expect(got.map((f) => f.id)).toEqual([1, 3, 2]);
    expect(got[0]).toMatchObject({ id: 1, onScreen: true, startsIn: 0, runsFor: 2, ongoing: false, kills: 1, peak: 2, sides: { 2: [1], 3: [3] } });
    expect(got[1]).toMatchObject({ id: 3, onScreen: false, startsIn: 3, runsFor: 1, imminent: true, focus: 4 });
    expect(got[2]).toMatchObject({ id: 2, startsIn: 5, ongoing: true, objective: true, peak: 3, sides: { 2: [2], 3: [3, 4] }, focus: 4, kills: 0 });
    // Without a picture time or slots nothing is "coming"; the newest slot is what the picture shows once it gets there.
    expect(upcomingFights(s, null)).toEqual([]);
    expect(upcomingFights([], 101)).toEqual([]);
    expect(upcomingFights(s, 110).map((f) => [f.id, f.onScreen])).toEqual([[2, true]]);
    expect(upcomingFights(s, 101, 1)).toHaveLength(1);
  });

  describe('a cue', () => {
    const o = { leadInSec: 3, afterSec: 2 };
    // Fight 7 from 110 to 114 between heroes 1 and 3, then again from 125 (it comes back); hero 3 is worth more.
    const s = slots(100, 130, (t) => ({
      fights: (t >= 110 && t <= 114) || t >= 125 ? [fight(7, [1, 3])] : [],
      values: { 1: 1, 2: 1, 3: 4, 4: 1 },
    }));
    const cue = (taken: number | null = null): Cue => ({ fight: 7, taken, heldAt: null });

    it('waits for its lead-in, then takes the hero worth showing', () => {
      expect(cueStep(cue(), s, null, o)).toEqual({ kind: 'wait' });
      expect(cueStep(cue(), s, 106, o)).toEqual({ kind: 'wait' });
      expect(cueStep(cue(), s, 107, o)).toEqual({ kind: 'take', target: 3 });
      expect(cueStep(cue(), s, 112, o)).toEqual({ kind: 'take', target: 3 }); // cued while on screen: at once
    });

    it('drops a fight that is no longer ahead, or has nobody to show', () => {
      const gone = slots(100, 105, () => ({}));
      expect(cueStep(cue(), gone, 101, o)).toMatchObject({ kind: 'drop' });
      const dead = slots(100, 105, () => ({ fights: [fight(7, [1, 3])], values: {} }));
      expect(cueStep(cue(), dead, 101, o)).toMatchObject({ kind: 'drop', why: expect.stringMatching(/alive/) });
    });

    it('stays through the fight and its aftermath, then hands back', () => {
      expect(cueStep(cue(3), s, 108, o)).toEqual({ kind: 'wait' }); // lead-in
      expect(cueStep(cue(3), s, 113, o)).toEqual({ kind: 'wait' }); // on screen
      expect(cueStep(cue(3), s, 115.5, o)).toEqual({ kind: 'wait' }); // left the picture 1.5 s ago
      // Out of the picture for longer than the aftermath, and back only later: released, and it says it comes back.
      expect(cueStep(cue(3), s, 117, o)).toEqual({ kind: 'release', why: 'gone' });
      const ends = s.filter((x) => x.t < 120);
      expect(cueStep(cue(3), ends, 117, o)).toEqual({ kind: 'release', why: 'ended' });
      // Coming back within the lead-in keeps it: at 122.5 it is 2.5 s away.
      expect(cueStep(cue(3), s, 122.5, o)).toEqual({ kind: 'wait' });
    });

    it('keeps its aftermath when the slots the picture has passed are gone, as the agent drops them', () => {
      // The live loop: every 0.1 s the agent drops slots more than one slot behind the picture, and the cue keeps `heldAt`.
      const live = [...s]; const c = cue();
      const steps: Array<[number, string]> = [];
      for (let i = 1060; i <= 1200; i++) {
        const t = i / 10;
        while (live.length > 1 && live[0]!.t < t - 0.5) live.shift();
        const step = cueStep(c, live, t, o);
        c.heldAt = cueHeldAt(c, live, t);
        if (step.kind === 'take') c.taken = step.target;
        if (step.kind !== 'wait') steps.push([t, step.kind === 'release' ? `release ${step.why}` : step.kind]);
        if (step.kind === 'release') break;
      }
      // Taken 3 s before the fight's first slot (110), let go 2 s after its last (114): not as soon as that slot is dropped.
      expect(steps).toEqual([[107, 'take'], [116, 'release gone']]);
      expect(c.heldAt).toBe(114);
    });
  });

  it("says who is dead at the picture's moment", () => {
    const s = slots(100, 110, (t) => ({ dead: t >= 104 && t < 108 ? { 3: 103.8 } : t >= 106 ? { 1: 105.9 } : {} }));
    expect(deadInPicture(s, 103)).toEqual([]);
    expect(deadInPicture(s, 105)).toEqual([3]);
    expect(deadInPicture(s, 109)).toEqual([1]);
    expect(deadInPicture(s, null)).toEqual([]);
    expect(deadInPicture(s, 99)).toEqual([]);
  });
});
