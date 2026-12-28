import { teamBalance, type Decision, type Why } from './director.js';
import { inPit, type KillEvent, type WorldFrame } from './frames.js';
import { shapeOf, type FightShape } from './framing.js';
import { computeMetrics, emptyMoments, FightLog, objectiveHeroes, type KillCheck, type ReplayMetrics, type Segment } from './metrics.js';
import type { DirectorConfig, PlanConfig } from './profiles.js';
import type { ShotKind } from './scoring.js';

/**
 * The lookahead planner (P2, research report item 10). Telemetry reaches us well before the client's picture shows
 * it, so for the next `lead − marginSec` seconds of the picture we already know who fights, who dies and who kills.
 * Instead of reacting, the planner picks the sequence of shots over that window that scores best:
 *
 *   Σ value × time on camera  +  kill rewards (more with lead-in, less without an aftermath)
 *   − a cost per cut − a shot-length (rhythm) cost − ping-pong, cut-away-before-a-kill and arrive-on-a-death costs
 *
 * by dynamic programming over 0.5 s slots (segments × heroes, exact for this cost). It runs again every slot, commits
 * only a cut due now, and keeps its previous plan unless the new one is better by `replanMargin`, so the camera
 * doesn't wobble as the window slides. Deterministic: the same slots always give the same plan.
 *
 * Anti-spoiler: the reward for a kill is the same on the victim and the killer, so which side gets the camera comes
 * from the build-up (the fight's value and the team balance), not from knowing who will die.
 */

/** A fight at one slot, with where it is (framing.ts places the overview camera from it). */
export interface PlanFight extends FightShape { startedAt: number; shot: ShotKind }

/** What the director saw at one moment, kept so a plan can be made over the slots between the picture and telemetry. */
export interface PlanSlot {
  t: number; tick: number;
  paused: boolean;
  /** The director suspended itself (stale telemetry, nobody to show): no plan runs into it. */
  suspended: boolean;
  /**
   * What showing each hero is worth (score per second, before the team balance): its side of a fight (members other
   * than the side's focus at `memberShare`), or its ambient score, plus `pitBonus` at a Mid-Boss being taken. Only heroes alive with a position.
   */
  values: Record<number, number>;
  teams: Record<number, number>;
  /** Dead heroes and when they died. */
  dead: Record<number, number>;
  fights: PlanFight[];
  /** Kills from this slot to the next. */
  kills: KillEvent[];
  /** Heroes near an objective under attack (`objectiveHeroes`), null with none under attack. Metrics only. */
  objectiveNear: number[] | null;
  /** Heroes whose ultimate cast was seen from this slot to the next. Metrics only. */
  ultCasts: number[];
}

/** How much the Mid-Boss pit matters now, 0 to 1: the boss under attack, or just dead with its Rejuvenator to take. */
function pitHeat(frame: WorldFrame, cfg: DirectorConfig): number {
  const killed = frame.schedule.midBossKills.at(-1);
  if (killed !== undefined && frame.time - killed <= cfg.plan.pitAfterSec) return 1;
  const boss = frame.objectives.find((o) => o.type === 'mid_boss' && o.alive);
  if (!boss || boss.damage <= 0) return 0;
  return boss.maxHealth ? Math.min(1, boss.damage / boss.maxHealth / cfg.score.objectiveDamageScale) : 0.5;
}

/** A slot from a director decision and the frame it was made on. Kills and ultimate casts are added as they arrive. */
export function slotFrom(frame: WorldFrame, d: Decision, cfg: DirectorConfig): PlanSlot {
  const teams: Record<number, number> = {}; const dead: Record<number, number> = {};
  for (const h of frame.heroes) {
    teams[h.controller] = h.team;
    if (!h.alive && h.diedAt !== null) dead[h.controller] = h.diedAt;
  }
  const suspended = d.action === 'suspend';
  const values: Record<number, number> = {};
  if (!suspended) {
    const side = new Map(d.candidates.filter((c) => c.engagementId !== null).map((c) => [c.key, c.score]));
    for (const e of d.engagements) for (const m of e.members) {
      const team = teams[m]; const s = team === undefined ? undefined : side.get(`e:${e.id}:${team}`);
      if (s === undefined) continue;
      values[m] = Math.max(values[m] ?? 0, s * (e.sideFocus[team!]?.controller === m ? 1 : cfg.plan.memberShare));
    }
    for (const c of d.candidates) if (c.engagementId === null) values[c.target] = c.score;
    const bonus = cfg.plan.pitBonus * pitHeat(frame, cfg);
    if (bonus > 0) for (const h of frame.heroes) if (values[h.controller] !== undefined && inPit(h.position, frame.schedule.midBossPit)) values[h.controller]! += bonus;
  }
  return {
    t: frame.time, tick: frame.tick, paused: frame.paused, suspended, values, teams, dead,
    fights: d.engagements.map((e) => ({ ...shapeOf(e), members: [...e.members], startedAt: e.startedAt, shot: e.shot })),
    kills: [], objectiveNear: objectiveHeroes(frame, cfg.score.objectiveRadius), ultCasts: [],
  };
}

/** A planned shot, in game time; the last one runs on past the window. */
export interface PlannedShot { target: number; from: number; to: number }

export interface PlanStep {
  action: 'hold' | 'switch';
  /** The hero on camera after this step. */
  target: number | null;
  why: Why;
  /** The chosen plan's score, null when no plan ran. */
  score: number | null;
  plan: PlannedShot[] | null;
  /** The previous plan was kept: the new one wasn't better by `replanMargin`. */
  kept: boolean;
}

const NEG = -Infinity;

interface Seg { h: number; i: number; j: number }
interface PlanKill { time: number; k: number; victim: number; attacker: number | null; fight: Set<number> }

/** One window, ready to plan over. Hero indices (`h`) index `heroes`; slots are `[i, j)`. */
interface Model {
  p: PlanConfig; n: number; t: number[]; end: number;
  heroes: number[]; show: boolean[][]; cum: number[][];
  kills: PlanKill[];
  /** Index of the hero on camera, -1 with none or one that isn't in the window. */
  cur: number; since: number;
  /** Seconds of game pause in the shot on camera before the window, and up to each slot of it (`pz[k]`, `pz[0]` = 0). */
  pausedCur: number; pz: number[];
  /** Kills before the window in the shot on camera, still in their aftermath: the reward that shot earns by holding. */
  held: Array<{ time: number; reward: number }>;
  leave: number[][]; enter: number[][];
  mode: number; modeNll: number; mu: number;
  /** By hero index: no cut to them at slot 0 (now). Later slots are planned again before they come. */
  avoid: boolean[];
}

/** The kills in `w`, each with the heroes of its fight; `k` is the slot. */
function planKills(w: PlanSlot[]): PlanKill[] {
  const kills: PlanKill[] = [];
  w.forEach((s, k) => {
    for (const x of s.kills) {
      if (x.victim === null) continue;
      const fight = s.fights.find((f) => f.members.includes(x.victim!) || (x.attacker !== null && f.members.includes(x.attacker)));
      kills.push({ time: x.time, k, victim: x.victim, attacker: x.attacker, fight: new Set(fight?.members ?? []) });
    }
  });
  return kills;
}

/** A kill's weight for a shot on hero `c`: the victim or the killer, another hero of the fight, or none. */
const killWeight = (p: PlanConfig, k: PlanKill, c: number) => (k.victim === c || k.attacker === c ? 1 : k.fight.has(c) ? p.fightKillShare : 0);
/** The share of a kill's reward a shot earns with `lead` seconds on camera before it. */
const leadFactor = (p: PlanConfig, lead: number) => (lead >= p.leadInSec ? 1 : 0.25 + (0.75 * Math.max(0, lead)) / p.leadInSec);

function model(w: PlanSlot[], p: PlanConfig, factor: (team: number) => number, shot: { target: number; since: number; paused: number } | null,
  recent: ReadonlyArray<{ target: number; at: number }>, past: readonly PlanKill[], avoid: ReadonlySet<number>): Model {
  const n = w.length; const t = w.map((s) => s.t); const end = t[n - 1]! + p.slotSec;
  const set = new Set<number>();
  for (const s of w) { for (const k of Object.keys(s.values)) set.add(Number(k)); for (const k of Object.keys(s.dead)) set.add(Number(k)); }
  const heroes = [...set].sort((a, b) => a - b);
  const teamOf = (c: number) => w.find((s) => s.teams[c] !== undefined)?.teams[c];
  const show = heroes.map((c) => w.map((s) => s.values[c] !== undefined || (s.dead[c] !== undefined && s.t - s.dead[c]! <= p.aftermathSec)));
  // A hero who just died keeps `deathValueShare` of the value they had alive while the death is shown: with none, a
  // planner that knows who dies would always pick the killer's side of a fight (anti-spoiler).
  const cum = heroes.map((c) => {
    const f = factor(teamOf(c) ?? 0); const out = [0]; let last = 0;
    for (let k = 0; k < n; k++) {
      const v = w[k]!.values[c]; if (v !== undefined) last = v;
      out.push(out[k]! + (v ?? (w[k]!.dead[c] !== undefined ? last * p.deathValueShare : 0)) * f * ((t[k + 1] ?? end) - t[k]!));
    }
    return out;
  });
  const kills = planKills(w);
  const cur = shot ? heroes.indexOf(shot.target) : -1;
  // A kill that has left the window still wants its aftermath shown: without this the planner would cut away the
  // moment a kill passes, since nothing ahead pays for staying.
  const held = cur < 0 ? [] : past.flatMap((x) => {
    const wt = killWeight(p, x, shot!.target);
    return wt && x.time >= shot!.since && x.time + p.aftermathSec > t[0]! ? [{ time: x.time, reward: p.killReward * wt * leadFactor(p, x.time - shot!.since) }] : [];
  });
  // Every cut costs, a forced one too (the viewer sees it all the same); leaving a hero who is still showable just
  // before a kill they're in costs more.
  const leave = heroes.map((c, h) => t.map((at, k) => (!show[h]![k] ? 0
    : kills.some((x) => (x.victim === c || x.attacker === c) && x.time > at && x.time <= at + p.cutAwaySec) ? p.cutAwayCost : 0)));
  const enter = heroes.map((c, h) => t.map((at) => (shot ? p.cutCost : 0)
    + (kills.some((k) => k.victim === c && k.time >= at && k.time <= at + p.arriveDeathSec) ? p.arriveDeathCost : 0)
    + (h === cur || recent.some((r) => r.target === c && at - r.at <= p.pingPongSec) ? p.pingPongCost : 0)));
  const mu = Math.log(p.medianShotSec); const mode = Math.exp(mu - p.shotSigma ** 2);
  const pz = [0];
  for (let k = 0; k < n; k++) pz.push(pz[k]! + (w[k]!.paused ? (t[k + 1] ?? end) - t[k]! : 0));
  const m: Model = { p, n, t, end, heroes, show, cum, kills, cur, since: shot?.since ?? t[0]!, pausedCur: shot?.paused ?? 0, pz, held, leave, enter, mode, modeNll: 0, mu, avoid: heroes.map((c) => avoid.has(c)) };
  m.modeNll = nll(m, mode);
  return m;
}

/** Log-normal shot-length cost (negative log-likelihood up to a constant). */
const nll = (m: Model, d: number) => (Math.log(d) - m.mu) ** 2 / (2 * m.p.shotSigma ** 2) + Math.log(d);

/**
 * One shot on hero `h` over slots [i, j), starting at `start` (earlier than slot i for the shot on camera now).
 * −∞ when it's shorter than `minShotSec` and nothing forces its end (the hero is still showable at slot j).
 */
function segScore(m: Model, h: number, i: number, j: number, start: number): number {
  const p = m.p; const open = j === m.n; const endT = open ? m.end : m.t[j]!; const d = endT - start;
  // The shot's length in play: a game pause counts toward neither the rhythm nor the long-shot cost (as the director's
  // team clocks), or the shot on camera through a long pause would be cut the moment play resumes.
  const play = d - (m.pz[j]! - m.pz[i]!) - (start < m.t[i]! ? m.pausedCur : 0);
  let s = m.cum[h]![j]! - m.cum[h]![i]!;
  if (!open && d < p.minShotSec) {
    if (m.show[h]![j]) return NEG;
    s -= p.shortShotCost;
  }
  // An open shot runs on past the window: it is charged as if it ends at the typical length or later.
  s -= p.rhythmWeight * (nll(m, Math.max(open ? Math.max(play, m.mode) : play, p.slotSec)) - m.modeNll);
  if (play > p.longShotSec) s -= p.longShotCost * (play - p.longShotSec);
  const c = m.heroes[h]!;
  for (const k of m.kills) {
    if (k.k < i || k.k >= j) continue;
    const w = killWeight(p, k, c);
    if (!w) continue;
    const af = open || endT - k.time >= p.aftermathSec ? 1 : p.aftermathShare;
    // The flat part isn't paid for a cut onto the victim just before the death (the viewer can't tell who died).
    const lead = k.time - start; const seen = k.victim === c && lead < p.arriveDeathSec ? 0 : p.killSeenReward;
    s += w * (p.killReward * leadFactor(p, lead) * af + seen);
  }
  return s;
}

/** What the shot on camera earns for the aftermath of kills already past if it ends at slot j (`Model.held`). */
function heldScore(m: Model, j: number): number {
  const open = j === m.n; const endT = open ? m.end : m.t[j]!;
  let s = 0;
  for (const k of m.held) s += k.reward * (open || endT - k.time >= m.p.aftermathSec ? 1 : m.p.aftermathShare);
  return s;
}

/** The best plan over the window: segments in order, the first on the hero on camera (ending at slot 0 to cut now). */
function solve(m: Model): { segs: Seg[]; score: number } | null {
  const H = m.heroes.length; const n = m.n;
  const F = Array.from({ length: n + 1 }, () => new Array<number>(H).fill(NEG));
  const back = Array.from({ length: n + 1 }, () => new Array<{ i: number; prev: number } | null>(H).fill(null));
  if (m.cur >= 0) {
    for (let j = 0; j <= n; j++) {
      if (j > 0 && !m.show[m.cur]![j - 1]) break;
      const s = segScore(m, m.cur, 0, j, m.since);
      if (s > NEG) { F[j]![m.cur] = s + heldScore(m, j); back[j]![m.cur] = { i: -1, prev: -1 }; }
    }
  }
  for (let i = 0; i < n; i++) {
    // The best and second-best way to have cut away from someone at slot i, so "from anyone but h" is O(1).
    let b1 = NEG; let h1 = -1; let b2 = NEG; let h2 = -1;
    if (m.cur < 0 && i === 0) { b1 = 0; h1 = -2; }
    else {
      for (let x = 0; x < H; x++) {
        const v = F[i]![x]! - m.leave[x]![i]!;
        if (v > b1) { b2 = b1; h2 = h1; b1 = v; h1 = x; } else if (v > b2) { b2 = v; h2 = x; }
      }
    }
    if (b1 === NEG) continue;
    for (let h = 0; h < H; h++) {
      if (!m.show[h]![i] || (i === 0 && m.avoid[h])) continue;
      const [b, prev] = h1 !== h ? [b1, h1] : [b2, h2];
      if (b === NEG) continue;
      const g = b - m.enter[h]![i]!;
      for (let j = i + 1; j <= n; j++) {
        if (!m.show[h]![j - 1]) break;
        const s = segScore(m, h, i, j, m.t[i]!);
        if (s === NEG) continue;
        if (g + s > F[j]![h]!) { F[j]![h] = g + s; back[j]![h] = { i, prev }; }
      }
    }
  }
  let best = NEG; let bh = -1;
  for (let h = 0; h < H; h++) if (F[n]![h]! > best) { best = F[n]![h]!; bh = h; }
  if (bh < 0) return null;
  const segs: Seg[] = [];
  for (let j = n, h = bh; ;) {
    const b = back[j]![h]!;
    if (b.i === -1) { segs.unshift({ h, i: 0, j }); break; }
    segs.unshift({ h, i: b.i, j });
    if (b.prev === -2) break;
    j = b.i; h = b.prev;
  }
  return { segs, score: best };
}

/** Scores a given plan the way `solve` does (−∞ when it can't be followed). */
function evaluate(m: Model, segs: Seg[]): number {
  let total = 0;
  for (let x = 0; x < segs.length; x++) {
    const sg = segs[x]!; const first = x === 0 && m.cur >= 0;
    if (first && sg.h !== m.cur) return NEG;
    if (x > 0 && segs[x - 1]!.h === sg.h) return NEG;
    if (!first && sg.i === 0 && m.avoid[sg.h]) return NEG;
    for (let k = sg.i; k < sg.j; k++) if (!m.show[sg.h]![k]) return NEG;
    const s = segScore(m, sg.h, sg.i, sg.j, first ? m.since : m.t[sg.i]!);
    if (s === NEG) return NEG;
    total += s + (first ? heldScore(m, sg.j) : 0);
    if (!first) total -= (x > 0 ? m.leave[segs[x - 1]!.h]![sg.i]! : 0) + m.enter[sg.h]![sg.i]!;
  }
  return total;
}

/** A previous plan laid over this window's slots (null when it names a hero who isn't in it). */
function rebase(m: Model, plan: PlannedShot[]): Seg[] | null {
  const segs: Seg[] = [];
  for (let k = 0; k < m.n; k++) {
    const at = m.t[k]!;
    const shot = plan.find((s, x) => s.from <= at + 1e-6 && (at < s.to - 1e-6 || x === plan.length - 1)) ?? plan[0]!;
    const h = m.heroes.indexOf(shot.target);
    if (h < 0) return null;
    const last = segs[segs.length - 1];
    if (last && last.h === h) last.j = k + 1; else segs.push({ h, i: k, j: k + 1 });
  }
  if (m.cur >= 0 && segs[0]?.h !== m.cur) segs.unshift({ h: m.cur, i: 0, j: 0 });
  return segs;
}

export class Planner {
  /** The hero on camera, since when, and the seconds of game pause since then. */
  shot: { target: number; since: number; paused: number } | null = null;
  private recent: Array<{ target: number; at: number }> = [];
  private teamTime: Record<number, number> = {};
  private lastT: number | null = null;
  private plan: PlannedShot[] | null = null;
  /** Kills seen in a window, kept through their aftermath (`Model.held`). */
  private seen: PlanKill[] = [];

  constructor(private cfg: DirectorConfig) {}

  /** The camera went to `target` some other way (operator take, the reactive director): plan on from there. */
  sync(target: number | null, at: number) {
    if (target === this.shot?.target) return;
    if (this.shot) this.recent = [...this.recent.filter((r) => r.target !== this.shot!.target), { target: this.shot.target, at }];
    this.shot = target === null ? null : { target, since: at, paused: 0 };
    this.plan = null;
  }

  /**
   * Plans over `window` (slot 0 is now, the rest is what telemetry already says) and returns the step for now. It never
   * cuts to a hero in `avoid` now: they may be dead on screen (agent.ts `deadWindow`). With nobody else to show it holds.
   */
  next(window: PlanSlot[], avoid: ReadonlySet<number> = new Set()): PlanStep {
    const p = this.cfg.plan; const sw = this.cfg.switching;
    const s0 = window[0];
    const hold = (why: Why, score: number | null = null, kept = false): PlanStep => ({ action: 'hold', target: this.shot?.target ?? null, why, score, plan: this.plan, kept });
    if (!s0) return hold('telemetry-stale');
    this.account(s0);
    if (s0.suspended) return hold('telemetry-stale');
    if (s0.paused && this.shot) return hold('paused');
    const stop = window.findIndex((s) => s.suspended);
    const w = stop > 0 ? window.slice(0, stop) : window;

    this.recent = this.recent.filter((r) => s0.t - r.at <= p.pingPongSec);
    this.seen = this.seen.filter((x) => x.time + p.aftermathSec > s0.t);
    for (const x of planKills(w)) if (!this.seen.some((y) => y.time === x.time && y.victim === x.victim)) this.seen.push(x);
    const aliveOn = (team: number) => Object.keys(s0.values).filter((c) => s0.teams[Number(c)] === team).length;
    const bal = teamBalance(this.teamTime, aliveOn, sw);
    const m = model(w, p, (team) => bal?.factor[team] ?? 1, this.shot, this.recent, this.seen.filter((x) => x.time < s0.t), avoid);
    const fresh = solve(m);
    if (!fresh) return hold('no-heroes');
    let chosen = fresh; let kept = false;
    if (this.plan && m.cur >= 0) {
      const old = rebase(m, this.plan);
      const score = old ? evaluate(m, old) : NEG;
      if (score > NEG && score + p.replanMargin > fresh.score) { chosen = { segs: old!, score }; kept = true; }
    }
    const segs = chosen.segs;
    this.plan = segs.filter((sg) => sg.j > sg.i || sg.h !== m.cur).map((sg, x) => ({
      target: m.heroes[sg.h]!, from: x === 0 && sg.h === m.cur ? m.since : m.t[sg.i]!, to: sg.j < m.n ? m.t[sg.j]! : m.end,
    }));

    const gone = (c: number): Why => (s0.dead[c] !== undefined ? 'target-dead' : 'target-lost');
    let target: number | null = null; let why: Why = 'planned';
    if (m.cur < 0) { target = m.heroes[segs[0]!.h]!; why = this.shot ? gone(this.shot.target) : 'initial'; }
    else if (segs[0]!.j === 0) { target = m.heroes[segs[1]!.h]!; if (!m.show[m.cur]![0]) why = gone(this.shot!.target); }
    if (target === null) return hold('hold', chosen.score, kept);
    if (this.shot) this.recent = [...this.recent.filter((r) => r.target !== this.shot!.target), { target: this.shot.target, at: s0.t }];
    this.shot = { target, since: s0.t, paused: 0 };
    return { action: 'switch', target, why, score: chosen.score, plan: this.plan, kept };
  }

  /** Screen time per team for the balance factor, as the director keeps it (a pause counts for neither). */
  private account(s0: PlanSlot) {
    const dt = this.lastT === null ? 0 : Math.min(Math.max(0, s0.t - this.lastT), 5);
    this.lastT = s0.t;
    if (s0.paused) { if (this.shot) this.shot.paused += dt; return; }
    const half = this.cfg.switching.teamHalfLifeSec;
    for (const k of Object.keys(this.teamTime)) this.teamTime[Number(k)]! *= 0.5 ** (dt / half);
    const team = this.shot ? s0.teams[this.shot.target] : undefined;
    if (team !== undefined) this.teamTime[team] = (this.teamTime[team] ?? 0) + dt;
  }
}

// ---------- Planned replay ----------

export interface PlannedRun {
  leadSec: number;
  segments: Segment[];
  kills: KillCheck[];
  metrics: ReplayMetrics | null;
  /** Times the previous plan was kept over a new one. */
  kept: number;
}

/**
 * The planned camera over a recording: at each slot the planner sees what a client `leadSec` behind telemetry would
 * (the slots up to `leadSec − marginSec` ahead, at most `horizonSec`). Measured like the reactive run.
 */
export function planReplay(slots: PlanSlot[], cfg: DirectorConfig, leadSec: number): PlannedRun {
  const p = cfg.plan;
  const ahead = Math.min(leadSec - p.marginSec, p.horizonSec);
  const planner = new Planner(cfg);
  const segments: Segment[] = []; const kills: KillCheck[] = [];
  const switchWhy: Partial<Record<Why, number>> = {};
  const moments = emptyMoments(); const fights = new FightLog();
  let seg: { s: Segment; key: string } | null = null;
  let q = 0; let kept = 0;
  for (let x = 0; x < slots.length; x++) {
    const sl = slots[x]!; const next = slots[x + 1]?.t ?? sl.t + p.slotSec; const dt = Math.max(0, next - sl.t);
    if (q < x) q = x;
    while (q + 1 < slots.length && slots[q + 1]!.t <= sl.t + ahead) q++;
    const r = planner.next(slots.slice(x, q + 1));
    if (r.kept) kept++;
    if (r.action === 'switch') switchWhy[r.why] = (switchWhy[r.why] ?? 0) + 1;

    const shot = sl.suspended ? null : planner.shot;
    const key = sl.suspended ? 'suspend' : shot ? `t:${shot.target}` : 'none';
    if (!seg || seg.key !== key) {
      const target = shot?.target ?? null;
      seg = { key, s: { from: sl.t, to: sl.t, target, team: target === null ? null : sl.teams[target] ?? null, why: r.why, suspended: sl.suspended, pausedSec: 0 } };
      segments.push(seg.s);
    }
    seg.s.to = next;
    if (sl.paused) seg.s.pausedSec += dt;

    const h = shot?.target ?? null;
    const fight = h === null ? undefined : sl.fights.find((f) => f.members.includes(h));
    for (const k of sl.kills) {
      if (k.victim === null) continue;
      const onTarget = h !== null && (h === k.victim || h === k.attacker);
      const inShot = onTarget || !!fight?.members.includes(k.victim);
      kills.push({ kill: k, onTarget, onKiller: h !== null && h === k.attacker, inShot, leadSec: inShot ? k.time - shot!.since : null });
    }
    for (const c of sl.ultCasts) { moments.ultCasts++; if (h !== null && (h === c || !!fight?.members.includes(c))) moments.ultCastsShown++; }
    if (!sl.paused && sl.objectiveNear) {
      moments.objectiveSec += dt;
      if (h !== null && sl.objectiveNear.includes(h)) moments.objectiveShownSec += dt;
    }
    fights.note(sl.t, sl.fights, h, sl.kills);
  }
  const start = slots[0]?.t; const end = slots.length ? slots[slots.length - 1]!.t + p.slotSec : undefined;
  const metrics = start === undefined || end === undefined ? null
    : computeMetrics({ start, end, segments, kills, modeSec: {}, switchWhy, moments, fights: fights.records() });
  return { leadSec, segments, kills, metrics, kept };
}
