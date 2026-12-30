import { TICKS_PER_SECOND, type KillEvent, type WorldFrame } from './frames.js';
import type { ObjectiveLog } from './objectives.js';
import type { Side, Story, StoryKind, StoryMark } from './show.js';

/**
 * How a match went: the souls lead over its whole length, and the fights and objectives the lead moved after. Like the rest of
 * the overlay it is read at the picture's moment (`matchStory`), never at the newest telemetry.
 */

/** Both teams' souls are kept this often, in game seconds, for the whole match. */
const SAMPLE_SEC = 5;
/**
 * Telemetry joined mid-match, or after a hole this long, starts with an old snapshot. The present follows 0.3 s later (four recordings)
 * with everything since at once: up to 29k souls and 10 kills, which would read as one great fight. Those seconds are left out.
 */
const HOLE_SEC = 5;
const SETTLE_SEC = 2;
/** At most this many points go to the page. */
const MAX_POINTS = 240;
/** What a fight or an objective brought is the lead's change over this long after it. */
const SWING_SEC = 120;
/** Sooner after it than this there is nothing to say yet. */
const MIN_SWING_SEC = 30;
/** Kills this close in time and place are one fight, in seconds and world units. */
const FIGHT_GAP_SEC = 15;
const FIGHT_RANGE = 3000;
/** Fewer kills than this are a pick-off, not a fight. */
const FIGHT_KILLS = 3;
/** A team has taken the lead once it's ahead by this much: a lead that flickers around zero doesn't count as changing. */
const LEAD_SOULS = 500;
const MAX_MARKS = 8;
const TURNS = 3;
/** Less than this didn't turn anything: it stays a mark on the graph. */
const TURN_SOULS = 1500;
/** Who gets an objective's picture: the winner's player with the most kills and assists this long before it. */
const CREDIT_SEC = 90;

const KINDS: readonly string[] = ['rejuv', 'steal', 'rift', 'urn', 'walker', 'base', 'shrine'] satisfies StoryKind[];

interface Kill { t: number; team: number; attacker: number; victim: number | null; assisters: number[]; at: readonly number[] | null }
/** Kills close in time and place. */
export interface KillGroup { from: number; last: number; at: readonly number[] | null; kills: Kill[] }
export interface StoryPlayer { controller: number; team: number; name: string | null; heroId: number | null; hero: string | null; souls: number | null }

export const side = (team: number): Side => (team === 2 ? 'amber' : 'sapphire');
/** Shown to a tenth of a thousand, so what is added up is too: the numbers on screen agree. */
export const tenth = (n: number) => Math.round(n / 100) * 100;

export class StoryLog {
  private samples: Array<{ t: number; lead: number }> = [];
  private kills: Kill[] = [];
  private seenT: number | null = null; private from = 0;
  /** Everyone's kills and deaths when watching began, or went on after a hole: what came later was all seen. */
  private base: { t: number; of: Map<number, { kills: number | null; deaths: number | null }> } | null = null;

  add(f: Pick<WorldFrame, 'time' | 'heroes' | 'kills'>) {
    // Time went back: another match on the same stream (as in OverlayHistory).
    while (this.samples.length && this.samples[this.samples.length - 1]!.t > f.time) this.samples.pop();
    while (this.kills.length && this.kills[this.kills.length - 1]!.t > f.time) this.kills.pop();
    if (this.seenT === null || f.time < this.seenT || f.time - this.seenT > HOLE_SEC) { this.from = f.time + SETTLE_SEC; this.base = null; }
    this.seenT = f.time;
    if (f.time < this.from) return;
    this.base ??= { t: f.time, of: new Map(f.heroes.map((h) => [h.controller, { kills: h.stats.kills, deaths: h.stats.deaths }])) };
    for (const k of f.kills) this.addKill(k, f);
    const last = this.samples[this.samples.length - 1];
    if (last && f.time - last.t < SAMPLE_SEC) return;
    let lead = 0; const seen = new Set<number>();
    for (const h of f.heroes) {
      // One unknown hero would make a wrong lead, not an old one.
      if (h.netWorth === null) return;
      seen.add(h.team); lead += h.team === 2 ? h.netWorth : -h.netWorth;
    }
    if (seen.has(2) && seen.has(3)) this.samples.push({ t: f.time, lead });
  }

  private addKill(k: KillEvent, f: Pick<WorldFrame, 'heroes'>) {
    // As on the team bar: a death no player caused isn't a kill.
    const attacker = f.heroes.find((h) => h.controller === k.attacker); const victim = f.heroes.find((h) => h.controller === k.victim);
    if (!attacker || attacker.team === victim?.team) return;
    this.kills.push({ t: k.time, team: attacker.team, attacker: attacker.controller, victim: k.victim, assisters: k.assisters, at: victim?.position ?? attacker.position });
  }

  /** The lead at each kept moment up to `t`. */
  leads(t: number) { return this.samples.filter((s) => s.t <= t); }

  /** Where watching without a hole began, for a moment after it. */
  baseAt(t: number) { return this.base && this.base.t <= t ? this.base : null; }

  killsUntil(t: number): readonly Kill[] { return this.kills.filter((k) => k.t <= t); }
}

/**
 * How a player is doing at the moment shown. `streak`: kills since they last died, and `victim` whom they killed most, by place in
 * the other team; both null when a kill or a death of theirs wasn't seen. `since`: null when all of the player's kills were seen, or
 * when counting began (joined late, a hole in telemetry).
 */
export interface PlayerForm { alive: boolean; ult: boolean; streak: number | null; victim: { player: number; kills: number; since: number | null } | null }
export function playerForm(log: StoryLog, time: number, p: { controller: number; alive: boolean; ult: boolean; kills: number | null; deaths: number | null }, foes: readonly number[]): PlayerForm {
  const base = { alive: p.alive, ult: p.ult }; const nothing = { ...base, streak: null, victim: null };
  const from = log.baseAt(time); const had = from?.of.get(p.controller);
  if (!from || !had || p.kills === null || p.deaths === null || had.kills === null || had.deaths === null) return nothing;
  const all = log.killsUntil(time).filter((k) => k.t >= from.t); const own = all.filter((k) => k.attacker === p.controller); const died = all.filter((k) => k.victim === p.controller);
  // A death no player caused isn't in the log, but it's in the player's number.
  if (own.length < p.kills - had.kills || died.length < p.deaths - had.deaths) return nothing;
  const last = died[died.length - 1]?.t;
  const [victim] = foes.map((c, player) => ({ player, kills: own.filter((k) => k.victim === c).length })).sort((a, b) => b.kills - a.kills);
  const streak = last !== undefined ? own.filter((k) => k.t > last).length : p.deaths === 0 ? p.kills : null;
  return { ...base, streak, victim: victim?.kills ? { ...victim, since: had.kills ? from.t : null } : null };
}

export const near = (a: readonly number[] | null, b: readonly number[] | null) => !a || !b || Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!) <= FIGHT_RANGE;
function groups(kills: readonly Kill[]): KillGroup[] {
  const all: KillGroup[] = [];
  for (const k of kills) {
    const f = [...all].reverse().find((x) => k.t - x.last <= FIGHT_GAP_SEC && near(k.at, x.at));
    if (f) { f.kills.push(k); f.last = k.t; f.at = k.at ?? f.at; } else all.push({ from: k.t, last: k.t, at: k.at, kills: [k] });
  }
  return all;
}
/** The groups that are fights and not pick-offs. */
export const fightGroups = (kills: readonly Kill[]) => groups(kills).filter((g) => g.kills.length >= FIGHT_KILLS);

/** The game time of a tick (`PlaybackClock.timeOfTick`): ticks count on through a pause, game time doesn't. */
export type TimeOf = (tick: number) => number | null;

/** The match up to game time `time`, which is the broadcast's `tick`. Null until the lead has been known for a while. */
export function matchStory(log: StoryLog, wins: ObjectiveLog, now: { time: number; tick: number; souls: Record<Side, number | null>; winner: Side | null; players: StoryPlayer[]; timeOf?: TimeOf }): Story | null {
  const { time, tick, players } = now; const { amber, sapphire } = now.souls;
  if (amber === null || sapphire === null) return null;
  const kept = log.leads(time);
  // The last point is the score itself, so the graph ends on the number beside it.
  const line = [...kept.filter((s) => s.t < time), { t: time, lead: amber - sapphire }];
  if (line.length < 3) return null;
  const from = line[0]!.t;
  const leadAt = (t: number) => {
    const i = line.findIndex((s) => s.t >= t);
    if (i <= 0) return line[i < 0 ? line.length - 1 : 0]!.lead;
    const a = line[i - 1]!; const b = line[i]!;
    return a.lead + ((b.lead - a.lead) * (t - a.t)) / (b.t - a.t);
  };

  const best = { amber: null, sapphire: null } as Story['best']; const most = { amber: 0, sapphire: 0 }; let holds: Side | null = null; let changes = 0;
  for (const s of line) {
    const ahead: Side = s.lead > 0 ? 'amber' : 'sapphire'; const by = Math.abs(s.lead);
    if (by > most[ahead] && tenth(by) > 0) { most[ahead] = by; best[ahead] = { lead: tenth(by), t: s.t }; }
    if (by >= LEAD_SOULS && ahead !== holds) { if (holds) changes++; holds = ahead; }
  }

  const known = new Map(players.map((p) => [p.controller, p])); const kills = log.killsUntil(time);
  const person = (controller: number | undefined) => { const p = controller === undefined ? undefined : known.get(controller); return p ? { name: p.name, heroId: p.heroId, hero: p.hero } : null; };
  /** Who of `team` did the most in these kills, kills before assists. */
  const star = (team: number, list: readonly Kill[]) => {
    const score = new Map<number, number>(); const add = (c: number, n: number) => { if (known.get(c)?.team === team) score.set(c, (score.get(c) ?? 0) + n); };
    for (const k of list) if (k.team === team) { add(k.attacker, 1); for (const a of k.assisters) add(a, 0.01); }
    return [...score].sort((a, b) => b[1] - a[1])[0]?.[0];
  };
  const mark = (at: number, team: number, rest: Pick<StoryMark, 'kind' | 'count' | 'kills' | 'player' | 'playerKills'>): StoryMark | null => {
    const s = side(team); const until = Math.min(time, at + SWING_SEC);
    // A moment before the first kill or payout, so what it paid counts.
    const before = tenth(leadAt(at - 2)); const after = tenth(leadAt(until));
    return at < from ? null : { t: at, side: s, ...rest, sec: Math.round(until - at), before, after, gain: s === 'amber' ? after - before : before - after, top: false, last: false };
  };

  const marks: StoryMark[] = []; const push = (m: StoryMark | null) => { if (m) marks.push(m); };
  for (const f of fightGroups(kills)) {
    const count = { amber: f.kills.filter((k) => k.team === 2).length, sapphire: f.kills.filter((k) => k.team === 3).length };
    if (count.amber === count.sapphire) continue;
    const team = count.amber > count.sapphire ? 2 : 3; const who = star(team, f.kills);
    push(mark(f.from, team, { kind: 'fight', count: 1, kills: count, player: person(who), playerKills: f.kills.filter((k) => k.attacker === who).length }));
  }
  const timeOf = (at: number) => now.timeOf?.(at) ?? time - (tick - at) / TICKS_PER_SECOND;
  for (const w of wins.won(tick, (c) => known.get(c)?.team ?? null)) {
    if (w.team === null || !KINDS.includes(w.kind)) continue;
    const at = timeOf(w.tick);
    const richest = players.filter((p) => p.team === w.team).sort((a, b) => (b.souls ?? 0) - (a.souls ?? 0))[0]?.controller;
    push(mark(at, w.team, { kind: w.kind as StoryKind, count: w.count, kills: null, playerKills: null,
      player: person(w.controller ?? star(w.team, kills.filter((k) => k.t <= at && at - k.t <= CREDIT_SEC)) ?? richest) }));
  }

  // The fight that ended the match belongs to its story, however few souls were left to win by it.
  const end = now.winner && marks.filter((m) => m.kind === 'fight' && m.side === now.winner && time - m.t <= SWING_SEC).sort((a, b) => b.t - a.t)[0];
  if (end) end.last = true;
  const chosen: StoryMark[] = [];
  // One swing is told once: by what the lead moved most after.
  for (const m of [...marks].sort((a, b) => Number(b.last) - Number(a.last) || b.gain - a.gain)) {
    if (chosen.length < MAX_MARKS && (m.last || (m.gain > 0 && m.sec >= MIN_SWING_SEC)) && !chosen.some((c) => Math.abs(c.t - m.t) < SWING_SEC)) chosen.push({ ...m, top: chosen.length < TURNS && (m.last || m.gain >= TURN_SOULS) });
  }

  const step = Math.ceil(line.length / MAX_POINTS); const peaks = [best.amber?.t, best.sapphire?.t];
  return {
    time, winner: now.winner, souls: { amber, sapphire }, changes, best,
    points: line.filter((s, i) => i % step === 0 || i === line.length - 1 || peaks.includes(s.t)).map((s) => [Math.round(s.t * 10) / 10, Math.round(s.lead)]),
    rejuv: wins.rejuvSpans(tick).map((r) => ({ side: r.side, from: Math.max(from, timeOf(r.from)), to: Math.min(time, r.until ?? time, timeOf(r.to)) })).filter((r) => r.to > r.from),
    marks: chosen.sort((a, b) => a.t - b.t),
  };
}
