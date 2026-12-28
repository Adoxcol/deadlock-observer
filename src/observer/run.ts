import { initialState, step, type Decision, type DirectorCommand, type DirectorState, type Mode, type Why } from './director.js';
import { WorldModel, type HeroFrame, type WorldFrame } from './frames.js';
import { computeMetrics, emptyMoments, FightLog, objectiveHeroes, type KillCheck, type MomentMetrics, type ReplayMetrics, type Segment } from './metrics.js';
import { slotFrom, type PlanSlot } from './planner.js';
import { GroundMap } from './framing.js';
import type { DirectorConfig } from './profiles.js';

/**
 * One director run over a stream of live-events payloads, fed one event at a time. Replay (recording) and the
 * live shadow service both use it, so the live director makes the same decisions a replay of the same events
 * would, apart from operator commands and the wall-clock staleness check, which replay can't reproduce.
 */

export interface RosterEntry { controller: number; slot: number | null; name: string | null; team: number; heroId: number | null; framesWithPosition: number }

export interface RunResult {
  profile: DirectorConfig;
  events: number;
  frames: number;
  start: number | null;
  end: number | null;
  roster: RosterEntry[];
  /** Switches, reframes, and the start and end of each suspension (the newest `maxLog` when bounded). */
  log: Decision[];
  /** Log entries dropped by the `maxLog` bound. */
  logDropped: number;
  segments: Segment[];
  kills: KillCheck[];
  /** Kills whose victim isn't a known hero (not counted in coverage). */
  unresolvedKills: number;
  metrics: ReplayMetrics | null;
}

export class ShadowRun {
  readonly world: WorldModel;
  /** Where heroes have stood this match: the overview looks down open streets (framing.ts). */
  readonly ground = new GroundMap();
  state: DirectorState = initialState();
  /** The newest decision, and the heroes of the frame it was made on. */
  last: Decision | null = null;
  lastHeroes: HeroFrame[] = [];
  events = 0;
  frames = 0;
  private nextStep = -Infinity;
  private start: number | null = null;
  private end: number | null = null;
  private unresolvedKills = 0;
  private log: Decision[] = [];
  private logDropped = 0;
  private segments: Segment[] = [];
  private kills: KillCheck[] = [];
  private modeSec: Partial<Record<Mode, number>> = {};
  private switchWhy: Partial<Record<Why, number>> = {};
  private roster = new Map<number, RosterEntry>();
  private seg: { s: Segment; key: string } | null = null;
  private pending: DirectorCommand[] = [];
  private moments: MomentMetrics = emptyMoments();
  private ultSeen = new Map<number, number>();
  private fights = new FightLog();
  /** Slots for the lookahead planner (planner.ts), when `opts.slots` asks for them. */
  readonly slots: PlanSlot[] = [];
  private nextSlot = -Infinity;
  private ultCasts: number[] = [];

  /**
   * `slots`: keep planner slots, every `plan.slotSec` of game time: `'all'` (replay), or the newest this many seconds
   * of them (live; `dropSlotsBefore` trims them too). `onFrame`: gets the frame of each step, before the decision is returned.
   */
  constructor(readonly profile: DirectorConfig, private opts: { maxLog?: number; slots?: 'all' | number; onFrame?: (frame: WorldFrame) => void } = {}) {
    this.world = new WorldModel(profile.world);
  }

  /** Forgets planner slots before game time `t` (the picture has passed them). */
  dropSlotsBefore(t: number) {
    const i = this.slots.findIndex((s) => s.t >= t);
    this.slots.splice(0, i < 0 ? this.slots.length : i);
  }

  /**
   * Feeds one payload. The director steps once all events of a tick are in (before the first event of a newer
   * tick), at most `stepHz` times per game second. Returns the decision when this event caused a step.
   */
  event(name: string, data: Record<string, unknown>, receiptMs?: number): Decision | null {
    if (name.startsWith('_')) return null;
    this.events++;
    const tick = typeof data.tick === 'number' ? data.tick : null;
    let d: Decision | null = null;
    if (tick !== null && tick > this.world.tick && this.world.time !== null && this.world.time >= this.nextStep) d = this.step(receiptMs);
    this.world.apply(name, data, receiptMs);
    return d;
  }

  /** Queues an operator command for the next step. */
  command(c: DirectorCommand) { this.pending.push(c); }

  /** True when the newest event is older than `staleSec` at `nowMs`. */
  isStale(nowMs: number) { return this.world.lastReceiptMs === null || nowMs - this.world.lastReceiptMs > this.profile.world.staleSec * 1000; }

  /** Steps now (end of a recording, a wall-clock staleness check, an operator command). Null before the first timed event. */
  step(nowMs?: number): Decision | null {
    const frame = this.world.frame(nowMs);
    if (!frame) return null;
    this.frames++; this.start ??= frame.time; this.end = frame.time;
    for (const h of frame.heroes) {
      const r = this.roster.get(h.controller) ?? { controller: h.controller, slot: null, name: null, team: h.team, heroId: null, framesWithPosition: 0 };
      r.slot = h.slot ?? r.slot; r.name = h.name ?? r.name; r.team = h.team; r.heroId = h.heroId ?? r.heroId;
      if (h.position) { r.framesWithPosition++; if (h.alive) this.ground.add(h.position); }
      this.roster.set(h.controller, r);
    }

    // Coverage is judged against what was on camera when the kill happened: the shot before this step.
    const last = this.last;
    const prevShot = last && last.action !== 'suspend' ? this.state.shot : null;
    for (const k of frame.kills) {
      if (k.victim === null) { this.unresolvedKills++; continue; }
      const onTarget = !!prevShot && (prevShot.target === k.victim || prevShot.target === k.attacker);
      const fight = prevShot?.engagementId != null ? last!.engagements.find((e) => e.id === prevShot.engagementId) : undefined;
      const inShot = onTarget || !!fight?.members.includes(k.victim);
      this.kills.push({ kill: k, onTarget, onKiller: !!prevShot && prevShot.target === k.attacker, inShot, leadSec: inShot ? k.time - prevShot!.since : null });
    }
    // Kills and ultimate casts seen now happened since the newest slot.
    const slot = this.slots[this.slots.length - 1];
    if (slot) slot.kills.push(...frame.kills);

    if (last) this.countMoments(frame, last, prevShot?.target ?? null);

    const commands = this.pending; this.pending = [];
    const r = step(this.state, frame, this.profile, commands);
    if (last) this.modeSec[last.mode] = (this.modeSec[last.mode] ?? 0) + (frame.time - last.time);
    this.state = r.state; const d = r.decision;
    if (d.action === 'switch') this.switchWhy[d.why] = (this.switchWhy[d.why] ?? 0) + 1;

    const suspended = d.action === 'suspend';
    const key = suspended ? 'suspend' : d.shot ? `t:${d.shot.target}` : 'none';
    // The time since the last step belongs to the segment it ran in; a paused frame marks it as paused.
    if (this.seg && last && frame.paused) this.seg.s.pausedSec += Math.max(0, frame.time - last.time);
    if (this.seg && this.seg.key === key) this.seg.s.to = frame.time;
    else {
      if (this.seg) this.seg.s.to = frame.time;
      const target = suspended ? null : d.shot?.target ?? null;
      const team = target === null ? null : frame.heroes.find((h) => h.controller === target)?.team ?? this.roster.get(target)?.team ?? null;
      this.seg = { key, s: { from: frame.time, to: frame.time, target, team, why: d.why, suspended, pausedSec: 0 } };
      this.segments.push(this.seg.s);
    }
    const resumed = last?.action === 'suspend' && !suspended;
    if ((d.action !== 'hold' && !(suspended && last?.action === 'suspend')) || resumed) {
      this.log.push(d);
      if (this.opts.maxLog !== undefined && this.log.length > this.opts.maxLog) { this.log.shift(); this.logDropped++; }
    }
    this.fights.note(frame.time, d.engagements, suspended ? null : d.shot?.target ?? null, frame.kills);
    if (slot) slot.ultCasts.push(...this.ultCasts);
    this.ultCasts = [];
    if (this.opts.slots !== undefined && frame.time >= this.nextSlot) {
      this.slots.push(slotFrom(frame, d, this.profile));
      this.nextSlot = frame.time + this.profile.plan.slotSec - 1e-6;
      const keep = this.opts.slots;
      if (keep !== 'all' && this.slots.length > 1 && frame.time - this.slots[0]!.t > keep) this.dropSlotsBefore(frame.time - keep);
    }
    this.last = d; this.lastHeroes = frame.heroes;
    this.nextStep = frame.time + 1 / this.profile.stepHz;
    this.opts.onFrame?.(frame);
    return d;
  }

  /** Objective fights and ultimate casts, against what was on camera before this step. */
  private countMoments(frame: WorldFrame, last: Decision, shown: number | null) {
    const fight = last.shot?.engagementId != null ? last.engagements.find((e) => e.id === last.shot!.engagementId) : undefined;
    for (const h of frame.heroes) {
      if (h.ultCastAt === null || this.ultSeen.get(h.controller) === h.ultCastAt) continue;
      this.ultSeen.set(h.controller, h.ultCastAt);
      this.moments.ultCasts++;
      this.ultCasts.push(h.controller);
      if (shown !== null && (shown === h.controller || !!fight?.members.includes(h.controller))) this.moments.ultCastsShown++;
    }
    if (frame.paused) return;
    const dt = Math.max(0, frame.time - last.time);
    // Every objective type the world model tracks counts, whatever the profile weighs it, so profiles compare fairly.
    const near = objectiveHeroes(frame, this.profile.score.objectiveRadius);
    if (!near) return;
    this.moments.objectiveSec += dt;
    if (shown !== null && near.includes(shown)) this.moments.objectiveShownSec += dt;
  }

  /** A last step when events arrived after the newest decision (end of a recording or stream). */
  finish(): Decision | null {
    return this.world.time !== null && (!this.last || this.world.time > this.last.time) ? this.step() : null;
  }

  /** True when the newest decision is in the log (it changed something). */
  get lastLogged() { return this.last !== null && this.log[this.log.length - 1] === this.last; }

  rosterEntries(): RosterEntry[] {
    return [...this.roster.values()].sort((a, b) => a.team - b.team || (a.slot ?? 99) - (b.slot ?? 99) || a.controller - b.controller);
  }

  result(): RunResult {
    const metrics = this.start !== null && this.end !== null
      ? computeMetrics({
        start: this.start, end: this.end, segments: this.segments, kills: this.kills, modeSec: this.modeSec, switchWhy: this.switchWhy,
        moments: { ...this.moments }, fights: this.fights.records(),
      })
      : null;
    return {
      profile: this.profile, events: this.events, frames: this.frames, start: this.start, end: this.end, roster: this.rosterEntries(),
      log: [...this.log], logDropped: this.logDropped, segments: [...this.segments], kills: [...this.kills], unresolvedKills: this.unresolvedKills, metrics,
    };
  }
}
