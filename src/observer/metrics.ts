import { quantile } from './analyze.js';
import type { Mode, Why } from './director.js';
import { dist } from './engagements.js';
import type { KillEvent, WorldFrame } from './frames.js';

/**
 * Offline director metrics, computed from a replay. They measure the camera against what happened in the
 * telemetry; they are not a judgement of broadcast quality, which needs people watching.
 */

/** A stretch of time on one target (or with automation suspended). `team` is the target's team. */
export interface Segment {
  from: number; to: number; target: number | null; team: number | null; why: Why; suspended: boolean;
  /** Game time inside the segment with the game paused (only where the source's game time ran on; the match clock stands still). */
  pausedSec: number;
}

/** A segment's played length: its game time less any pause. */
export const played = (s: Segment) => Math.max(0, s.to - s.from - s.pausedSec);

export interface KillCheck {
  kill: KillEvent;
  /** The hero on camera was the victim or the killer. */
  onTarget: boolean;
  /** …the killer. */
  onKiller: boolean;
  /** …or the victim was in the fight on camera. */
  inShot: boolean;
  /** How long the camera had been on that target when the kill happened (only when `inShot`). */
  leadSec: number | null;
}

export interface Spread { median: number; p10: number; p90: number }

export interface ReplayMetrics {
  durationSec: number;
  kills: number;
  onTarget: number; inShot: number;
  /** Shares of all kills; null without kills. */
  coverageOnTarget: number | null; coverageInShot: number | null;
  switches: number;
  switchesPerMin: number | null;
  /** Time on one target between switches (suspended stretches excluded). */
  holdSec: Spread | null;
  /** For covered kills: time the camera had been there before the kill. */
  anticipationSec: Spread | null;
  suspendedSec: number;
  /** Game time with the game paused; not counted in hold, team or rhythm figures. */
  pausedSec: number;
  modeSec: Partial<Record<Mode, number>>;
  /** Switch counts per reason. */
  switchWhy: Partial<Record<Why, number>>;
  /** Team balance and rhythm (see `TeamMetrics`). */
  team: TeamMetrics;
  moments: MomentMetrics;
  timing: TimingMetrics;
}

/**
 * When the camera cuts, against the kills (P2, the lookahead planner's goals). Measured the same way for the reactive
 * director and the planned camera.
 */
export interface TimingMetrics {
  /** Kills in the shot with the camera there less than `SHORT_LEAD_SEC`, and their share of the kills in the shot. */
  shortLead: number; shortLeadShare: number | null;
  /** Kills with the killer on camera, and their share of the kills with the victim or the killer on camera. */
  onKiller: number; killerShare: number | null;
  /** Cuts away from a hero less than `BAD_CUT_SEC` before a kill they were in (victim or killer). */
  badCuts: number;
  /** Cuts away from a hero less than `AFTERMATH_SEC` after a kill they were in: the aftermath cut short. */
  earlyLeaves: number;
  /** Cuts to a hero who dies less than `ARRIVE_DEATH_SEC` later. */
  arriveDeaths: number;
  /** Fights with a kill; for each, the time from its start until the camera first showed one of its heroes. */
  fights: number; fightArrivalSec: Spread | null;
  /** Fights with a kill the camera never showed. */
  fightsMissed: number;
  /**
   * The same for the fights with a kill that started while the camera wasn't on another fight (`fightsBusy` did):
   * with two fights at once, one of them has to wait.
   */
  freeFights: number; freeArrivalSec: Spread | null; fightsBusy: number;
}

export const SHORT_LEAD_SEC = 3;
export const BAD_CUT_SEC = 1.5;
export const ARRIVE_DEATH_SEC = 2;
export const AFTERMATH_SEC = 2;

/** One fight over its life: whether it had a kill and when the camera first showed one of its heroes. */
export interface FightRecord {
  id: number; startedAt: number; withKill: boolean; firstShownAt: number | null;
  /** When first seen, the camera was on a hero in another fight. */
  busyAtStart: boolean;
}

/** Follows fights step by step for the fight-arrival figures. */
export class FightLog {
  private fights = new Map<number, { rec: FightRecord; members: Set<number> }>();
  private active: number[] = [];

  /**
   * `fights` are the fights now, `shown` the hero on camera from now, `kills` those since the last call. A kill
   * belongs to a fight, now or at the last call, that has had its victim or killer in it.
   */
  note(t: number, fights: ReadonlyArray<{ id: number; startedAt: number; members: readonly number[] }>, shown: number | null, kills: readonly KillEvent[]) {
    for (const f of fights) {
      let e = this.fights.get(f.id);
      if (!e) {
        const busy = shown !== null && !f.members.includes(shown) && fights.some((g) => g.id !== f.id && g.members.includes(shown));
        e = { rec: { id: f.id, startedAt: f.startedAt, withKill: false, firstShownAt: null, busyAtStart: busy }, members: new Set() };
        this.fights.set(f.id, e);
      }
      for (const m of f.members) e.members.add(m);
      if (shown !== null && e.rec.firstShownAt === null && f.members.includes(shown)) e.rec.firstShownAt = t;
    }
    const ids = new Set([...this.active, ...fights.map((f) => f.id)]);
    for (const k of kills) for (const id of ids) {
      const e = this.fights.get(id)!;
      if ((k.victim !== null && e.members.has(k.victim)) || (k.attacker !== null && e.members.has(k.attacker))) e.rec.withKill = true;
    }
    this.active = fights.map((f) => f.id);
  }

  records(): FightRecord[] { return [...this.fights.values()].map((e) => ({ ...e.rec })); }
}

/**
 * Heroes near an objective under attack: one that lost `OBJECTIVE_ATTACK_SHARE` of its health over the damage window
 * with a live hero within `radius`. Null when no objective is under attack.
 */
export function objectiveHeroes(frame: WorldFrame, radius: number): number[] | null {
  const near = (a: readonly number[], b: readonly number[]) => dist(a, b) <= radius;
  const attacked = frame.objectives.filter((o) => o.alive && o.position && o.maxHealth && o.damage / o.maxHealth >= OBJECTIVE_ATTACK_SHARE
    && frame.heroes.some((h) => h.alive && h.position && near(h.position, o.position!)));
  if (!attacked.length) return null;
  return frame.heroes.filter((h) => h.position && attacked.some((o) => near(o.position!, h.position!))).map((h) => h.controller);
}

export function timingMetrics(segments: Segment[], kills: KillCheck[], fights: FightRecord[]): TimingMetrics {
  const inShot = kills.filter((x) => x.inShot); const onTarget = kills.filter((x) => x.onTarget);
  const shortLead = inShot.filter((x) => x.leadSec !== null && x.leadSec < SHORT_LEAD_SEC).length;
  const onKiller = kills.filter((x) => x.onKiller).length;
  let badCuts = 0; let arriveDeaths = 0; let earlyLeaves = 0;
  for (let i = 1; i < segments.length; i++) {
    const a = segments[i - 1]!; const b = segments[i]!;
    if (a.suspended || b.suspended || a.target === null || b.target === null || a.target === b.target) continue;
    const at = b.from;
    if (kills.some(({ kill: k }) => (k.victim === a.target || k.attacker === a.target) && k.time > at && k.time <= at + BAD_CUT_SEC)) badCuts++;
    if (kills.some(({ kill: k }) => (k.victim === a.target || k.attacker === a.target) && k.time >= a.from && k.time <= at && at - k.time < AFTERMATH_SEC)) earlyLeaves++;
    if (kills.some(({ kill: k }) => k.victim === b.target && k.time >= at && k.time <= at + ARRIVE_DEATH_SEC)) arriveDeaths++;
  }
  const withKill = fights.filter((f) => f.withKill);
  const arrival = (fs: FightRecord[]) => fs.filter((f) => f.firstShownAt !== null).map((f) => f.firstShownAt! - f.startedAt);
  const arrived = arrival(withKill); const free = withKill.filter((f) => !f.busyAtStart);
  return {
    shortLead, shortLeadShare: inShot.length ? shortLead / inShot.length : null,
    onKiller, killerShare: onTarget.length ? onKiller / onTarget.length : null,
    badCuts, earlyLeaves, arriveDeaths,
    fights: withKill.length, fightArrivalSec: spread(arrived), fightsMissed: withKill.length - arrived.length,
    freeFights: free.length, freeArrivalSec: spread(arrival(free)), fightsBusy: withKill.length - free.length,
  };
}

/** Deadlock moments on camera (P2). Paused time is left out. */
export interface MomentMetrics {
  /** Seconds with an objective under attack (`OBJECTIVE_ATTACK_SHARE`) and a hero within `objectiveRadius` of it… */
  objectiveSec: number;
  /** …and of those, seconds with the hero on camera within `objectiveRadius` of it. */
  objectiveShownSec: number;
  /** Ultimate casts, and those whose caster was on camera or in the fight on camera. */
  ultCasts: number;
  ultCastsShown: number;
}

export const emptyMoments = (): MomentMetrics => ({ objectiveSec: 0, objectiveShownSec: 0, ultCasts: 0, ultCastsShown: 0 });

/**
 * How evenly the camera covers the two teams, and the rhythm of its cuts. Shots are the shown segments in order;
 * suspensions are skipped, so the shots on either side of one count as consecutive. Times are played time: a game
 * pause inside a shot is left out.
 */
export interface TeamMetrics {
  /** Screen time per team, in seconds. */
  teamSec: Record<number, number>;
  /**
   * Fixed `TEAM_WINDOW_SEC` windows of game time with at least half of it on camera; `lopsided` counts those with
   * one team on screen at least `LOPSIDED_SHARE` of the time, `worstShare` is the highest one-team share in any.
   */
  windows: { count: number; lopsided: number; worstShare: number | null };
  /** Unbroken time on one team (consecutive shots of its heroes), with the longest. */
  runSec: (Spread & { max: number }) | null;
  /** Share of cuts (shot to shot) that changed team; null with fewer than two shots. */
  crossTeamShare: number | null;
  /** After each kill-followup cut to the killer: how long the camera stayed on the killer's team. */
  afterKillFollowupSec: Spread | null;
  /** Shot lengths, counted per `SHOT_BUCKETS` bucket (`toSec` null is open-ended). */
  shotLengths: Array<{ fromSec: number; toSec: number | null; shots: number }>;
  /** Shots shorter than `SHORT_SHOT_SEC`. */
  shortShots: number;
  /** Cuts back to the hero shown just before the previous shot, when that shot lasted at most `PING_PONG_SEC` (A → B → A). */
  pingPongs: number;
  /** Share of all kills whose victim was in the shot with the camera there at least `LEAD_IN_SEC` before; null without kills. */
  coverageLeadIn: number | null;
}

export const TEAM_WINDOW_SEC = 120;
export const LOPSIDED_SHARE = 0.65;
export const SHORT_SHOT_SEC = 2;
export const PING_PONG_SEC = 20;
export const LEAD_IN_SEC = 2;
export const SHOT_BUCKETS = [0, 2, 4, 8, 15, 30] as const;
/** An objective is under attack when its damage over the (decayed) damage window is at least this share of its max health. */
export const OBJECTIVE_ATTACK_SHARE = 0.01;

const spread = (xs: number[]): Spread | null => (xs.length ? { median: quantile(xs, 0.5)!, p10: quantile(xs, 0.1)!, p90: quantile(xs, 0.9)! } : null);

export function teamMetrics(segments: Segment[], kills: KillCheck[]): TeamMetrics {
  const shots = segments.filter((s) => !s.suspended && s.target !== null && played(s) > 0);
  const teamSec: Record<number, number> = {};
  const windows = new Map<number, Map<number, number>>();
  for (const s of shots) {
    if (s.team === null) continue;
    teamSec[s.team] = (teamSec[s.team] ?? 0) + played(s);
    // Split the shot over the fixed windows it spans (a pause in it is spread evenly over its length).
    const playedShare = played(s) / (s.to - s.from);
    for (let w = Math.floor(s.from / TEAM_WINDOW_SEC); w * TEAM_WINDOW_SEC < s.to; w++) {
      const part = (Math.min(s.to, (w + 1) * TEAM_WINDOW_SEC) - Math.max(s.from, w * TEAM_WINDOW_SEC)) * playedShare;
      if (part <= 0) continue;
      const m = windows.get(w) ?? new Map<number, number>();
      m.set(s.team, (m.get(s.team) ?? 0) + part);
      windows.set(w, m);
    }
  }
  const shares = [...windows.values()].map((m) => [...m.values()]).filter((v) => v.reduce((a, b) => a + b, 0) >= TEAM_WINDOW_SEC / 2)
    .map((v) => Math.max(...v) / v.reduce((a, b) => a + b, 0));

  const runs: number[] = [];
  let cross = 0; let pingPongs = 0;
  const afterKill: number[] = [];
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i]!; const prev = shots[i - 1];
    if (prev && prev.team !== s.team) cross++;
    if (!prev || prev.team !== s.team) runs.push(0);
    runs[runs.length - 1]! += played(s);
    const before = shots[i - 2];
    if (before && prev && before.target === s.target && played(prev) <= PING_PONG_SEC) pingPongs++;
    if (s.why === 'kill-followup') {
      let sec = 0;
      for (let j = i; j < shots.length && shots[j]!.team === s.team; j++) sec += played(shots[j]!);
      afterKill.push(sec);
    }
  }
  const lens = shots.map(played);
  return {
    teamSec,
    windows: { count: shares.length, lopsided: shares.filter((x) => x >= LOPSIDED_SHARE).length, worstShare: shares.length ? Math.max(...shares) : null },
    runSec: runs.length ? { ...spread(runs)!, max: Math.max(...runs) } : null,
    crossTeamShare: shots.length > 1 ? cross / (shots.length - 1) : null,
    afterKillFollowupSec: spread(afterKill),
    shotLengths: SHOT_BUCKETS.map((from, i) => {
      const to = SHOT_BUCKETS[i + 1] ?? null;
      return { fromSec: from, toSec: to, shots: lens.filter((l) => l >= from && (to === null || l < to)).length };
    }),
    shortShots: lens.filter((l) => l < SHORT_SHOT_SEC).length,
    pingPongs,
    coverageLeadIn: kills.length ? kills.filter((x) => x.leadSec !== null && x.leadSec >= LEAD_IN_SEC).length / kills.length : null,
  };
}

export function computeMetrics(input: {
  start: number; end: number; segments: Segment[]; kills: KillCheck[]; modeSec: Partial<Record<Mode, number>>; switchWhy: Partial<Record<Why, number>>;
  moments?: MomentMetrics; fights?: FightRecord[];
}): ReplayMetrics {
  const durationSec = Math.max(0, input.end - input.start);
  const k = input.kills;
  const onTarget = k.filter((x) => x.onTarget).length; const inShot = k.filter((x) => x.inShot).length;
  const shown = input.segments.filter((s) => !s.suspended && s.target !== null);
  const switches = Object.values(input.switchWhy).reduce((a, b) => a + (b ?? 0), 0);
  return {
    durationSec, kills: k.length, onTarget, inShot,
    coverageOnTarget: k.length ? onTarget / k.length : null, coverageInShot: k.length ? inShot / k.length : null,
    switches, switchesPerMin: durationSec > 0 ? switches / (durationSec / 60) : null,
    holdSec: spread(shown.map(played).filter((d) => d > 0)),
    anticipationSec: spread(k.filter((x) => x.leadSec !== null).map((x) => x.leadSec!)),
    suspendedSec: input.segments.filter((s) => s.suspended).reduce((a, s) => a + (s.to - s.from), 0),
    pausedSec: input.segments.reduce((a, s) => a + s.pausedSec, 0),
    modeSec: input.modeSec, switchWhy: input.switchWhy,
    team: teamMetrics(input.segments, k),
    moments: input.moments ?? emptyMoments(),
    timing: timingMetrics(input.segments, k, input.fights ?? []),
  };
}
