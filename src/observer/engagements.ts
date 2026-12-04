import type { HeroFrame } from './frames.js';

/**
 * Engagement detection: union-find over hero pairs (66 for 12 heroes). Opposing heroes are linked when
 * they're within the engage radius; within the fire radius while either is losing health (Deadlock is a
 * shooter, so fights happen at range); or within the threat radius while closing with a time-to-contact
 * under the limit. Allies within the support radius are linked too, so supporters join their team's fight.
 * Components that contain both teams are engagements. Exact and explainable; no clustering heuristics.
 */

export interface EngageConfig {
  /** Opposing heroes this close (game units) are fighting. */
  engageRadius: number;
  /** Opposing heroes this close are fighting when either has lost `underFireRatio` of its max health over the damage window. */
  fireRadius: number;
  underFireRatio: number;
  /** Opposing heroes this close are a threat when they're closing fast enough. */
  threatRadius: number;
  /** Allies this close to a member join the engagement. */
  supportRadius: number;
  /** Longest time-to-contact (game seconds) that still counts as a threat. */
  ttcMaxSec: number;
  /** Slowest closing speed (units/s) that counts as closing. */
  minClosingSpeed: number;
}

export interface Engagement {
  /** Controller indices, ascending. */
  members: number[];
  /** Members per team, keyed by team number. */
  sides: Record<number, number>;
  /** True when no opposing pair is within the engage radius yet: a fight about to happen. */
  imminent: boolean;
  /** Shortest time-to-contact over the threat links, null when there are none. */
  ttc: number | null;
  centroid: [number, number, number];
  /** Largest member distance from the centroid. */
  spread: number;
  /** Each side's centroid, keyed by team number (the overview camera looks across the line between them). */
  teamCentroids: Record<number, [number, number, number]>;
  /** Each member's team and position, keyed by controller (the overview frames the fight's core from them). */
  heroes: Record<number, { team: number; position: [number, number, number] }>;
}

export const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
const mean = (pts: ReadonlyArray<readonly number[]>): [number, number, number] =>
  [0, 1, 2].map((k) => pts.reduce((s, p) => s + p[k]!, 0) / pts.length) as [number, number, number];

/** Time until two heroes are within `engageRadius`, or null when they aren't closing fast enough. */
export function timeToContact(a: HeroFrame, b: HeroFrame, cfg: EngageConfig): number | null {
  if (!a.position || !b.position) return null;
  const d = dist(a.position, b.position);
  if (d <= cfg.engageRadius) return 0;
  const dir = [(b.position[0] - a.position[0]) / d, (b.position[1] - a.position[1]) / d, (b.position[2] - a.position[2]) / d];
  const rel = [b.velocity[0] - a.velocity[0], b.velocity[1] - a.velocity[1], b.velocity[2] - a.velocity[2]];
  const closing = -(rel[0]! * dir[0]! + rel[1]! * dir[1]! + rel[2]! * dir[2]!);
  if (closing < cfg.minClosingSpeed) return null;
  return (d - cfg.engageRadius) / closing;
}

/** Heroes that can take part: alive, on a playing team, with a known position. */
export const active = (heroes: HeroFrame[]) => heroes.filter((h) => h.alive && h.position !== null);

/** Losing health fast enough to count as being in a fight. The source of the damage isn't known (it may be troopers). */
export const underFire = (h: HeroFrame, cfg: EngageConfig) => !!h.maxHealth && h.damageTaken / h.maxHealth >= cfg.underFireRatio;

export function detectEngagements(heroes: HeroFrame[], cfg: EngageConfig): Engagement[] {
  const hs = active(heroes);
  const parent = hs.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; } return i; };
  const union = (a: number, b: number) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
  const engaged = new Set<number>(); const ttcs: Array<[number, number]> = [];

  for (let i = 0; i < hs.length; i++) {
    for (let j = i + 1; j < hs.length; j++) {
      const a = hs[i]!; const b = hs[j]!;
      const d = dist(a.position!, b.position!);
      if (a.team === b.team) { if (d <= cfg.supportRadius) union(i, j); continue; }
      if (d <= cfg.engageRadius || (d <= cfg.fireRadius && (underFire(a, cfg) || underFire(b, cfg)))) { union(i, j); engaged.add(i); engaged.add(j); continue; }
      if (d > cfg.threatRadius) continue;
      const ttc = timeToContact(a, b, cfg);
      if (ttc !== null && ttc <= cfg.ttcMaxSec) { union(i, j); ttcs.push([i, ttc]); }
    }
  }

  const groups = new Map<number, number[]>();
  hs.forEach((_, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), i]); });
  const out: Engagement[] = [];
  for (const idxs of groups.values()) {
    const sides: Record<number, number> = {};
    for (const i of idxs) sides[hs[i]!.team] = (sides[hs[i]!.team] ?? 0) + 1;
    if (Object.keys(sides).length < 2) continue;
    const pts = idxs.map((i) => hs[i]!.position!);
    const centroid = mean(pts);
    const teamCentroids: Record<number, [number, number, number]> = {};
    for (const team of Object.keys(sides).map(Number)) teamCentroids[team] = mean(idxs.filter((i) => hs[i]!.team === team).map((i) => hs[i]!.position!));
    const inGroup = new Set(idxs.map((i) => find(i)));
    const groupTtcs = ttcs.filter(([i]) => inGroup.has(find(i))).map(([, t]) => t);
    const heroes: Engagement['heroes'] = {};
    for (const i of idxs) { const h = hs[i]!; const p = h.position!; heroes[h.controller] = { team: h.team, position: [p[0], p[1], p[2]] }; }
    out.push({
      heroes,
      members: idxs.map((i) => hs[i]!.controller).sort((a, b) => a - b),
      sides, imminent: !idxs.some((i) => engaged.has(i)),
      ttc: groupTtcs.length ? Math.min(...groupTtcs) : null,
      centroid, spread: Math.max(...pts.map((p) => dist(p, centroid))), teamCentroids,
    });
  }
  return out.sort((a, b) => a.members[0]! - b.members[0]!);
}

// ---------- Identity tracking ----------

export interface TrackedEngagement extends Engagement { id: number; startedAt: number }
export interface TrackerState {
  nextId: number;
  active: Array<{ id: number; members: number[]; startedAt: number; lastSeen: number; history: Array<[number, number]> }>;
}
export const emptyTracker = (): TrackerState => ({ nextId: 1, active: [] });

const jaccard = (a: number[], b: number[]) => {
  const sb = new Set(b); const inter = a.filter((x) => sb.has(x)).length;
  return inter / (a.length + b.length - inter);
};

/**
 * Gives each engagement a stable id by membership overlap with the previous frame's engagements (greedy, highest
 * overlap first). An engagement that disappears is kept for `graceSec`, so a one-frame flicker keeps its id.
 */
export function trackEngagements(prev: TrackerState, current: Engagement[], t: number, graceSec: number): { tracker: TrackerState; tracked: TrackedEngagement[]; ended: Array<{ id: number; startedAt: number; endedAt: number }> } {
  const pairs: Array<[number, number, number]> = [];
  current.forEach((c, ci) => prev.active.forEach((p, pi) => { const j = jaccard(c.members, p.members); if (j > 0) pairs.push([j, ci, pi]); }));
  pairs.sort((a, b) => b[0] - a[0] || a[1] - b[1] || a[2] - b[2]);
  const byCurrent = new Map<number, number>(); const usedPrev = new Set<number>();
  for (const [, ci, pi] of pairs) if (!byCurrent.has(ci) && !usedPrev.has(pi)) { byCurrent.set(ci, pi); usedPrev.add(pi); }

  let nextId = prev.nextId;
  const active: TrackerState['active'] = []; const tracked: TrackedEngagement[] = [];
  current.forEach((c, ci) => {
    const pi = byCurrent.get(ci);
    const p = pi === undefined ? null : prev.active[pi]!;
    const entry = p ? { ...p, members: c.members, lastSeen: t } : { id: nextId++, members: c.members, startedAt: t, lastSeen: t, history: [] };
    active.push(entry); tracked.push({ ...c, id: entry.id, startedAt: entry.startedAt });
  });
  const ended: Array<{ id: number; startedAt: number; endedAt: number }> = [];
  prev.active.forEach((p, pi) => {
    if (usedPrev.has(pi)) return;
    if (t - p.lastSeen <= graceSec) active.push(p);
    else ended.push({ id: p.id, startedAt: p.startedAt, endedAt: p.lastSeen });
  });
  active.sort((a, b) => a.id - b.id);
  return { tracker: { nextId, active }, tracked, ended };
}

/** Records an engagement's base score so momentum can be computed; keeps `windowSec` of history. */
export function recordScore(tracker: TrackerState, id: number, t: number, score: number, windowSec: number): TrackerState {
  return {
    ...tracker,
    active: tracker.active.map((a) => (a.id === id ? { ...a, history: [...a.history.filter(([ht]) => t - ht <= windowSec), [t, score] as [number, number]] } : a)),
  };
}
