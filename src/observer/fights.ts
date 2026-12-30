import type { HeroFrame, WorldFrame } from './frames.js';
import { fightGroups, near, side, tenth, type KillGroup, type StoryLog, type StoryPlayer } from './story.js';
import type { Fight, FightPlayer, Pick as Place, Side } from './show.js';

/**
 * What happened in each fight: both teams' damage, kills, ultimates and what it did to the souls lead. A fight is what Turning
 * points calls one (story.ts). Like the rest of the overlay it is read at the picture's moment, never at the newest telemetry.
 */

/** The heroes' state is kept this often, in game seconds, for the whole match. */
const SAMPLE_SEC = 1;
/** As in story.ts: what comes right after joining, or after a hole, is old news all at once. */
const HOLE_SEC = 5;
const SETTLE_SEC = 2;
/** A fight is told from this long before its first kill to this long after its last. */
const BEFORE_SEC = 10;
const AFTER_SEC = 4;
/** An ultimate from this long before that still opened it. */
const OPENED_SEC = 5;
/** The lead is told once more this long after the last kill. */
const LATER_SEC = 120;
const MAX_POINTS = 120;

/**
 * The strip waits this long after the last kill, as another one goes on with the fight, then stays for `RECAP_SEC`. In 2 of 13
 * recorded fights a kill came over 8 s after the one before, both within 12 s.
 */
export const RECAP_WAIT_SEC = 12;
export const RECAP_SEC = 10;

type Fighter = Pick<HeroFrame, 'controller' | 'team' | 'position' | 'alive' | 'netWorth' | 'ultCastAt'> & { stats: { heroDamage: number | null } };
interface Kept { controller: number; team: number; at: readonly number[] | null; souls: number | null; damage: number | null; ult: number | null }
interface Sample { t: number; heroes: Kept[] }
export interface FightNow { time: number; ended: boolean; players: ReadonlyArray<Omit<StoryPlayer, 'souls'>> }

export class FightLog {
  private samples: Sample[] = [];
  /** When nothing was known: before joining, and each hole. */
  private holes: Array<{ from: number; to: number }> = [];
  private seenT: number | null = null;

  /** `story` has the kills; it's given each frame first. */
  constructor(private story: StoryLog) {}

  add(f: Pick<WorldFrame, 'time'> & { heroes: readonly Fighter[] }) {
    // Time went back: another match on the same stream (as in OverlayHistory).
    while (this.samples.length && this.samples[this.samples.length - 1]!.t > f.time) this.samples.pop();
    while (this.holes.length && this.holes[this.holes.length - 1]!.to > f.time + SETTLE_SEC) this.holes.pop();
    if (this.seenT === null || f.time < this.seenT || f.time - this.seenT > HOLE_SEC) this.holes.push({ from: this.seenT === null ? -Infinity : Math.min(this.seenT, f.time), to: f.time + SETTLE_SEC });
    this.seenT = f.time;
    const last = this.samples[this.samples.length - 1];
    if (f.time < this.holes[this.holes.length - 1]!.to || (last && f.time - last.t < SAMPLE_SEC)) return;
    this.samples.push({ t: f.time, heroes: f.heroes.map((h) => ({ controller: h.controller, team: h.team, at: h.alive ? h.position : null, souls: h.netWorth, damage: h.stats.heroDamage, ult: h.ultCastAt })) });
  }

  /** The place of the newest sample at or before `t`; -1 without one. */
  private index(t: number) {
    let lo = 0; let hi = this.samples.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.samples[mid]!.t <= t) lo = mid + 1; else hi = mid; }
    return lo - 1;
  }
  between(from: number, to: number): Sample[] { return this.samples.slice(Math.max(0, this.index(from)), this.index(to) + 1); }

  /** When the fight that isn't over at `time` began; null without one. */
  going({ time, ended }: Pick<FightNow, 'time' | 'ended'>): number | null {
    return ended ? null : fightGroups(this.story.killsUntil(time)).find((g) => time - g.last < RECAP_WAIT_SEC)?.from ?? null;
  }

  /** The fights that are over at `time`: another kill could still go on with one that just ended. */
  over({ time, ended }: FightNow): KillGroup[] {
    return fightGroups(this.story.killsUntil(time)).filter((g) => (ended || time - g.last >= RECAP_WAIT_SEC)
      // Kills in a hole aren't known, so the score of a fight with one in it, or right before it, would be wrong.
      && !this.holes.some((x) => x.to > g.from - BEFORE_SEC && x.from < g.last + RECAP_WAIT_SEC));
  }
}

/** Amber's souls less Sapphire's, to a tenth of a thousand; null while one hero's are unknown. */
const leadOf = (s: Sample | undefined) => (!s || s.heroes.some((h) => h.souls === null) ? null : tenth(s.heroes.reduce((a, h) => a + (h.team === 2 ? h.souls! : -h.souls!), 0)));

function tell(log: FightLog, g: KillGroup, { time, players }: FightNow): Fight | null {
  const samples = log.between(g.from - BEFORE_SEC, Math.min(time, g.last + AFTER_SEC));
  const first = samples[0]; const last = samples[samples.length - 1];
  if (!first || !last || samples.length < 2) return null;
  // Telemetry gives each hero's damage to heroes for the whole match, not where it was done. So only those who came near count.
  const there = new Set(g.kills.flatMap((k) => [k.attacker, k.victim, ...k.assisters]));
  const places = g.kills.flatMap((k) => (k.at ? [k.at] : []));
  for (const s of samples) for (const h of s.heroes) if (h.at && places.some((p) => near(h.at, p))) there.add(h.controller);
  /** Each one's total when they were first seen in it: a hero can be missing from the start. */
  const base = new Map<number, number>();
  for (const s of samples) for (const h of s.heroes) if (h.damage !== null && !base.has(h.controller)) base.set(h.controller, h.damage);
  const done = (h: Kept) => (there.has(h.controller) && h.damage !== null ? Math.max(0, h.damage - base.get(h.controller)!) : 0);
  const since = (t: number) => Math.round((t - first.t) * 10) / 10;

  const player = (p: FightNow['players'][number]): FightPlayer & { controller: number } => {
    const end = last.heroes.find((h) => h.controller === p.controller); const ult = end?.ult ?? null;
    return {
      controller: p.controller, name: p.name, heroId: p.heroId, hero: p.hero,
      kills: g.kills.filter((k) => k.attacker === p.controller).length, deaths: g.kills.filter((k) => k.victim === p.controller).length,
      assists: g.kills.filter((k) => k.assisters.includes(p.controller)).length, heroDamage: end ? done(end) : null,
      ult: ult !== null && ult >= first.t - OPENED_SEC && ult <= last.t ? since(ult) : null,
    };
  };
  const team = (n: number) => players.filter((p) => p.team === n && there.has(p.controller)).map(player).sort((a, b) => (b.heroDamage ?? 0) - (a.heroDamage ?? 0));
  const teams = { amber: team(2), sapphire: team(3) };
  const place = (controller: number | null): Place | null => {
    for (const s of ['amber', 'sapphire'] as const) { const i = teams[s].findIndex((p) => p.controller === controller); if (i >= 0) return { side: s, player: i }; }
    return null;
  };
  const kills = g.kills.flatMap((k) => { const killer = place(k.attacker); const victim = place(k.victim); return killer && victim ? [{ t: since(k.t), killer, victim }] : []; });
  // One without a known player would leave the score short.
  if (kills.length < g.kills.length) return null;
  const won = (s: Side) => g.kills.filter((k) => side(k.team) === s).length;
  const winner: Side | null = won('amber') === won('sapphire') ? null : won('amber') > won('sapphire') ? 'amber' : 'sapphire';
  const best = [...teams.amber, ...teams.sapphire].filter((p) => !winner || teams[winner].includes(p))
    .sort((a, b) => b.kills! - a.kills! || b.assists! - a.assists! || (b.heroDamage ?? 0) - (a.heroDamage ?? 0))[0]!;

  const step = Math.ceil(samples.length / MAX_POINTS); const sum = (s: Sample, n: number) => s.heroes.reduce((a, h) => a + (h.team === n ? done(h) : 0), 0);
  const before = leadOf(first); const after = leadOf(last); const until = g.last + LATER_SEC;
  const later = until <= time ? log.between(until, until)[0] : undefined;
  const bare = ({ controller, ...p }: FightPlayer & { controller: number }): FightPlayer => p;
  return {
    t: g.from, winner, best: place(best.controller)!, kills, amber: teams.amber.map(bare), sapphire: teams.sapphire.map(bare),
    points: samples.filter((s, i) => i % step === 0 || s === last).map((s) => [since(s.t), sum(s, 2), sum(s, 3)]),
    // Not across a hole: the lead would be an old one.
    lead: before === null || after === null ? null : { before, after, later: later && until - later.t <= HOLE_SEC ? leadOf(later) : null },
  };
}

/** Every fight that was over at `time`, oldest first. */
export const fightsAt = (log: FightLog, now: FightNow): Fight[] => log.over(now).flatMap((g) => tell(log, g, now) ?? []);

/** The fight a clip shows, by the clip's first and last kill: the one with the most kills in it. Null when none is known. */
export function fightIn(fights: readonly Fight[], [from, to]: readonly [number, number]): Fight | null {
  // A fight's times count from its start; `t` is its first kill's on the match clock.
  const shown = (f: Fight) => f.kills.filter((k) => { const t = f.t + k.t - f.kills[0]!.t; return t >= from - 0.5 && t <= to + 0.5; }).length;
  return fights.reduce<Fight | null>((best, f) => (shown(f) > (best ? shown(best) : 0) ? f : best), null);
}

/** The fight that has just ended, for the strip over the live match; null without one. */
export function fightRecap(log: FightLog, now: FightNow): Fight | null {
  const g = log.over(now).filter((x) => now.time - x.last < RECAP_WAIT_SEC + RECAP_SEC).sort((a, b) => b.last - a.last)[0];
  return g ? tell(log, g, now) : null;
}
