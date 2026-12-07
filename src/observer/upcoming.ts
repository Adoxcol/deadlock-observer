// What the control room shows coming: the planner's fights between the picture and the newest telemetry (download-ahead
// keeps telemetry well ahead of the picture), and the operator's cue to follow one of them when it reaches the picture.
// Staff screens only: it is the future of the picture.

import type { PlanSlot } from './planner.js';

export interface UpcomingFight {
  id: number;
  /** Seconds of game time until it reaches the picture; 0 when it is on screen now. */
  startsIn: number;
  onScreen: boolean;
  /** Seconds of game time it runs in telemetry seen so far, from its start (or the picture) to its last slot. */
  runsFor: number;
  /** Still in the newest slot: it may run longer than `runsFor`. */
  ongoing: boolean;
  /** Heroes closing in, not fighting yet, where it first appears. */
  imminent: boolean;
  objective: boolean;
  /** Every hero it held, by team (team number → controllers). */
  sides: Record<number, number[]>;
  /** Its most heroes at once. */
  peak: number;
  /** Kills of its heroes between its start and its last slot, in telemetry already seen. */
  kills: number;
  /** The hero worth showing most where it starts (the planner's values: its build-up, not who dies). */
  focus: number | null;
}

/** The newest slot at or before `t` (slots are in time order), or -1. */
export function slotAt(slots: readonly PlanSlot[], t: number): number {
  let lo = 0, hi = slots.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (slots[mid]!.t <= t) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
}

/** The fight's member worth showing most in a slot, among those alive there. */
export function focusOf(slot: PlanSlot, members: readonly number[]): number | null {
  let best: number | null = null; let bestV = -Infinity;
  for (const m of members) {
    const v = slot.values[m];
    if (v === undefined || m in slot.dead) continue;
    if (v > bestV) { bestV = v; best = m; }
  }
  return best;
}

/**
 * The fights from the picture's moment (`picture`, game time) to the newest slot: those on screen now first, then by
 * when they reach the picture. Without a picture time, nothing (what is "coming" depends on where the picture is).
 */
export function upcomingFights(slots: readonly PlanSlot[], picture: number | null, limit = 8): UpcomingFight[] {
  if (picture === null || !slots.length) return [];
  const from = Math.max(0, slotAt(slots, picture));
  const last = slots[slots.length - 1]!;
  const seen = new Map<number, { first: PlanSlot; lastT: number; teams: Map<number, Set<number>>; members: Set<number>; peak: number; imminent: boolean; objective: boolean; onScreen: boolean }>();
  for (let i = from; i < slots.length; i++) {
    const s = slots[i]!;
    for (const f of s.fights) {
      let e = seen.get(f.id);
      if (!e) {
        e = { first: s, lastT: s.t, teams: new Map(), members: new Set(), peak: 0, imminent: !!f.imminent, objective: f.objective, onScreen: s.t <= picture };
        seen.set(f.id, e);
      }
      e.lastT = s.t; e.peak = Math.max(e.peak, f.members.length); e.objective ||= f.objective;
      for (const m of f.members) {
        e.members.add(m);
        const team = s.teams[m];
        if (team === undefined) continue;
        if (!e.teams.has(team)) e.teams.set(team, new Set());
        e.teams.get(team)!.add(m);
      }
    }
  }
  const out: UpcomingFight[] = [];
  for (const [id, e] of seen) {
    let kills = 0;
    for (let i = from; i < slots.length && slots[i]!.t <= e.lastT; i++) {
      const s = slots[i]!;
      if (s.t < e.first.t) continue;
      for (const k of s.kills) if (k.victim !== null && e.members.has(k.victim)) kills++;
    }
    const first = e.first.fights.find((f) => f.id === id)!;
    const start = Math.max(e.first.t, picture);
    out.push({
      id, startsIn: e.onScreen ? 0 : e.first.t - picture, onScreen: e.onScreen,
      runsFor: Math.max(0, e.lastT - start), ongoing: e.lastT === last.t, imminent: e.imminent, objective: e.objective,
      sides: Object.fromEntries([...e.teams].map(([t, set]) => [t, [...set].sort((a, b) => a - b)])),
      peak: e.peak, kills, focus: focusOf(e.first, first.members),
    });
  }
  out.sort((a, b) => Number(b.onScreen) - Number(a.onScreen) || a.startsIn - b.startsIn || b.peak - a.peak);
  return out.slice(0, limit);
}

/** Heroes dead at the picture's moment (the slot at `picture`): hero state shown at telemetry time can be ahead of it. */
export function deadInPicture(slots: readonly PlanSlot[], picture: number | null): number[] {
  if (picture === null) return [];
  const i = slotAt(slots, picture);
  return i < 0 ? [] : Object.keys(slots[i]!.dead).map(Number).sort((a, b) => a - b);
}

/**
 * The operator's cue: show a fight from `leadInSec` before it reaches the picture until it has been out of the picture
 * for `afterSec`, by taking its focus hero and then handing the camera back to the director. `taken` is the hero taken;
 * `heldAt` the newest slot time at or before the picture that held the fight, kept here because the agent drops the
 * slots the picture has passed (`cueHeldAt`).
 */
export interface Cue { fight: number; taken: number | null; heldAt: number | null }

/** `cue.heldAt` brought up to the picture's moment: the caller stores it each tick, before the slots behind it go. */
export function cueHeldAt(cue: Cue, slots: readonly PlanSlot[], picture: number | null): number | null {
  if (picture === null) return cue.heldAt;
  for (let i = slotAt(slots, picture); i >= 0; i--) {
    const s = slots[i]!;
    if (cue.heldAt !== null && s.t <= cue.heldAt) break;
    if (s.fights.some((f) => f.id === cue.fight)) return s.t;
  }
  return cue.heldAt;
}

export type CueStep =
  | { kind: 'wait' }
  | { kind: 'take'; target: number }
  /** The fight is over in the picture (`ended`), or has left it for a while and comes back later (`gone`). */
  | { kind: 'release'; why: 'ended' | 'gone' }
  /** Before it was taken: the fight left the telemetry ahead of the picture, or none of its heroes can be shown. */
  | { kind: 'drop'; why: string };

/** What a cue does at the picture's moment `picture` (game time). Pure: the caller acts on the step and updates the cue. */
export function cueStep(cue: Cue, slots: readonly PlanSlot[], picture: number | null, o: { leadInSec: number; afterSec: number }): CueStep {
  if (picture === null || !slots.length) return { kind: 'wait' };
  const from = Math.max(0, slotAt(slots, picture));
  const has = (s: PlanSlot) => s.fights.some((f) => f.id === cue.fight);
  // Its first slot from the picture on.
  let first: PlanSlot | null = null;
  for (let i = from; i < slots.length; i++) if (has(slots[i]!)) { first = slots[i]!; break; }
  if (cue.taken === null) {
    if (!first) return { kind: 'drop', why: 'that fight is no longer in the telemetry ahead of the picture' };
    if (first.t - picture > o.leadInSec) return { kind: 'wait' };
    const f = first.fights.find((x) => x.id === cue.fight)!;
    const target = focusOf(first, f.members);
    return target === null ? { kind: 'drop', why: 'none of its heroes is alive to show' } : { kind: 'take', target };
  }
  // Taken: it stays while the fight is in the picture or about to be (the lead-in, or a gap shorter than the aftermath)…
  if (first && first.t - picture <= Math.max(o.leadInSec, o.afterSec)) return { kind: 'wait' };
  // …and for `afterSec` after the picture last held it.
  const held = cueHeldAt(cue, slots, picture);
  if (held !== null && picture - held < o.afterSec) return { kind: 'wait' };
  return { kind: 'release', why: first ? 'gone' : 'ended' };
}
