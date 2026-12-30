import { PLAYCAST_TICK_RE } from './analyze.js';
import { targetCommand, type Targeting } from './camera.js';
import { pinnedHero, type Decision, type DirectorCommand } from './director.js';
import { MatchTime, type WorldFrame } from './frames.js';
import { fightOf, framingCommand, overviewEnds, planOverview, reframeTo, viewFor, wantsOverview, type AirView, type FightAhead, type FightShape, type OverviewPose, type View } from './framing.js';
import { Planner, type PlanSlot, type PlanStep } from './planner.js';
import type { DirectorConfig } from './profiles.js';
import { ShadowRun, type RosterEntry } from './run.js';
import { CLIENT_DELAY_RE, DEFAULT_LEAD_SEC, PlaybackClock, type SyncSource } from './sync.js';

/**
 * The spectator agent: drives one observer client's camera from live telemetry. It runs on the observer PC next to
 * the Deadlock client (a human's or a bot account's, joined as a spectator) and needs no server.
 *
 * The director decides on telemetry as it arrives, which is ahead of the client's picture. Each switch waits in a
 * queue until the picture is `anticipationSec` short of the decision's game time, so the camera gets there just
 * before the action does (sync.ts says where the picture is). Then one camera command (camera.ts: the top bar place or
 * `spec_player`) goes to the console.
 *
 * It sends nothing, and the camera stays with whoever holds the keyboard, while any of these is true:
 * the operator has paused it, the console hasn't answered its check (netcon.ts), the picture delay is unknown (the
 * spectator estimates it when nothing measured it, so it is only unknown with the estimate off),
 * telemetry arrives after the picture (measured, or shown by the broadcast's `/sync`: see `trailingHold`), the client's
 * playback has stalled, or the director has suspended itself.
 * An operator take (`:take`) only needs the first two: it names a hero, so the picture delay doesn't matter.
 *
 * A take or a lock (`:lock`) pins one hero: neither the planner nor the director cuts away while that hero is alive in
 * the picture. After the death (and `switching.deathHoldSec`) they have the camera until the respawn, then it goes back,
 * unless the operator said to stay (`setStay`). Without a usable picture time it stays too.
 *
 * With `plan` on, the lookahead planner (planner.ts) cuts instead whenever telemetry is at least `plan.minLeadSec`
 * ahead of the picture: it already knows the next seconds, so it plans the shots over them rather than reacting to
 * each decision. With less lead, or during an operator take, the director's queue cuts as above.
 *
 * P3 framing (framing.ts), both off by default because no live client has run the commands yet:
 * - `framing`: each cut also sets close or far view by dolly, chosen from the shot kind at the cut, and the director's
 *   reframes change it at most once per shot (never during a pre-kill lock or while the hero is dead in the picture);
 * - `overview`: the director's first cut into a big fight (or an objective fight) opens with a free camera above it
 *   (`spec_goto`), at most one per `camera.overview.cooldownSec`. It stays while the director keeps to that fight, for at
 *   most `camera.overview.maxSec`; then the camera returns to the director's hero with `spec_player` plus close or far view.
 */
export interface AgentLink { readonly verified: boolean; send(command: string): boolean }

/**
 * Where the client's picture comes from. `broadcast`: playcast or the Watch tab, the broadcast telemetry is read from.
 * `lobby`: a spectator slot in the lobby, which plays the match's own server, ahead of the broadcast.
 */
export type Picture = 'broadcast' | 'lobby';

export type HoldReason = 'roster' | 'operator' | 'link' | 'telemetry' | 'sync' | 'late' | 'stalled' | 'director' | 'target';
export interface Hold { reason: HoldReason; note: string }

export type AgentNote =
  /** A cut to a hero (`view`: the framing on the same line, with `framing` on or back from an overview). */
  | { kind: 'sent'; at: number; command: string; controller: number; decision: Decision; lateSec: number | null; view?: View }
  /** A framing line of its own: after the cut (`camera.afterCutMs` > 0), a director reframe or the operator's `:frame`. */
  | { kind: 'framed'; at: number; command: string; controller: number; view: 'close' | 'far'; why: 'cut' | 'reframe' | 'operator' }
  /**
   * An overview of a fight from a free camera; `controller` is the hero the camera returns to, `framed` how many of the
   * fight's heroes are in its picture (null when their positions aren't known).
   */
  | { kind: 'overview'; at: number; command: string; controller: number; fight: number; heroes: number; framed: number | null; why: 'fight' | 'operator' }
  /** A fight's first cut wanted an overview, but there was no clear spot for it or too few heroes would be in it (`why`). */
  | { kind: 'overview-skipped'; at: number; fight: number; why: string }
  /** An overview ended before `camera.overview.maxSec`: the fight left its picture or ended (`why`). */
  | { kind: 'overview-ended'; at: number; fight: number; why: string }
  | { kind: 'hold'; at: number; hold: Hold }
  | { kind: 'driving'; at: number }
  /** Cuts are timed on an estimated picture delay (sync.ts), not a measured one. Sent once each time that starts. */
  | { kind: 'estimate'; at: number; sec: number; basis: string }
  /** The picture delay is measured from the client's playback lines (sync.ts). Sent once each time that starts. */
  | { kind: 'measured'; at: number; sec: number }
  /** The taken or locked hero died (`away`: the director has the camera until the respawn) or is back. */
  | { kind: 'pin'; at: number; controller: number; away: boolean }
  | { kind: 'console'; at: number; line: string; problem: string };

export interface AgentOptions {
  profile: DirectorConfig;
  link: AgentLink;
  clock?: PlaybackClock;
  targeting: Targeting;
  /** Switch this long before the action reaches the picture. */
  anticipationSec?: number;
  /** Hold when telemetry arrives more than this long after the picture. */
  maxLateSec?: number;
  /** Where the client's picture comes from; null (the default) when nobody said. */
  picture?: Picture | null;
  /** Never two camera commands closer together than this. */
  minGapMs?: number;
  /** Cut with the lookahead planner when the lead allows (see above). Off when omitted; `spectate` and `start` turn it on. */
  plan?: boolean;
  /** Close and far view by dolly at each cut, and the director's reframes (see above). Off by default: untested live. */
  framing?: boolean;
  /** An overview from a free camera when a cut goes into a big fight (see above). Off by default: untested live. */
  overview?: boolean;
  now?: () => number;
  onNote?: (n: AgentNote) => void;
  /** Each frame the director steps on: the newest telemetry, ahead of the picture. */
  onFrame?: (frame: WorldFrame) => void;
}

/** Console lines that mean the client's broadcast playback broke (feasibility §5: forum reports). */
const PLAYBACK_BROKE_RE = /Playcast cannot retrieve fragment|NETWORK_DISCONNECT_HLTVSTOP/i;
/** After a `playcast` the client first drops the broadcast it was playing. Live, the new one played 6.4 s later; past this, something is wrong. */
const PLAYCAST_LOAD_MS = 30_000;
/** The client doesn't know a camera command (targeting in camera.ts). */
const REFUSED_RE = /unknown command\W+(spec_player|citadel_spectate_topbar_player)\b/i;

/** A cut waits while its hero is dead within this long of the picture's moment (measured delay / one a few seconds off). */
export const DEAD_MARGIN_SEC = 1;
export const DEAD_MARGIN_UNSURE_SEC = 3;
/**
 * With only an estimated delay the picture can be far from where the clock puts it, mostly further behind. So a cut waits
 * while its hero was dead at any moment this long before the estimated picture, or up to this long after it. Over the four
 * recorded runs with measured stretches, 3 s either way let 16 cuts through to a hero who was dead on screen.
 */
export const ESTIMATE_DEAD_BEHIND_SEC = 30;
export const ESTIMATE_DEAD_AHEAD_SEC = 20;
/** The margin while the picture is placed by the client's log file, whose stamps are whole seconds. */
export const DEAD_MARGIN_LOG_SEC = 1.5;
/** The camera stays on a taken or locked hero who is back within this long: leaving would show the next hero for a moment. */
const PIN_RETURN_SOON_SEC = 3;

export class SpectatorAgent {
  readonly run: ShadowRun;
  readonly clock: PlaybackClock;
  /** The director's target for the moment the picture has reached, and the fight it's in. */
  /** `plannedSec`: how long the lookahead planner means to hold the shot (absent for the director's own cuts). */
  wanted: { controller: number; decision: Decision; fight: FightShape | null; plannedSec?: number } | null = null;
  /**
   * What the client was last told to show: a hero in `view` (`hero` with framing off: whatever zoom the client had), or
   * an overview of fight `engagementId` from `pose` until `until` (ms), with `controller` the hero the camera returns to.
   */
  onAir: { controller: number; command: string; at: number; view: AirView; engagementId: number | null; reframed: boolean; until?: number; pose?: OverviewPose; ended?: string } | null = null;
  hold: Hold | null = { reason: 'link', note: 'starting' };
  paused = false;
  /** A hold set from outside that stops everything, operator takes included (spectate's check that this PC isn't playing). */
  gate: Hold | null = null;
  /** Cuts sent to a hero. */
  sent = 0;
  /** P3 lines sent: framing lines of their own, and overviews. */
  /** `playcast` was just sent: the old broadcast stopping isn't a fault, and the hold for it clears when the new one plays. */
  broadcastLoading(at = this.now()) { this.loadingFrom = at; }
  private isLoading(at: number) { return this.loadingFrom !== null && at - this.loadingFrom < PLAYCAST_LOAD_MS; }

  framed = 0;
  overviews = 0;
  picture: Picture | null;
  private queue: Decision[] = [];
  private broke: string | null = null;
  /** When `playcast` was sent; null once the picture plays or a fragment can't be read. */
  private loadingFrom: number | null = null;
  private refused: string | null = null;
  private lastSentAt = -Infinity;
  /** When the last overview went out (ms), for `camera.overview.cooldownSec`. */
  private lastOverviewAt = -Infinity;
  private matchTime = new MatchTime();
  /** While the broadcast check holds: how far telemetry trails the broadcast's start point, in seconds. */
  private trailing: number | null = null;
  private shownGap: number | null = null;
  private estimateNoted = false;
  private measuredNoted = false;
  /** The lookahead planner, with `plan` on. */
  readonly planner: Planner | null;
  /** The planner made the newest cut decision (false: the director's queue did). */
  planning = false;
  private nextPlanAt = -Infinity;
  /** A director reframe the picture has reached, waiting to be sent. */
  private reframe: Decision | null = null;
  /** The hero the operator keeps on camera (a take or the lock). `away`: dead in the picture, so the director has the camera. */
  pin: { target: number; stay: boolean; away: boolean } | null = null;
  /** The director's newest cut the picture reached while the pinned hero was on camera, for when they die. */
  private aside: Decision | null = null;
  /** When the console last passed on a playback line (ms): the log file's copy of it is then skipped. */
  private consolePlaybackAt = -Infinity;
  /** A framing line due after the cut (`camera.afterCutMs`). */
  private followUp: { command: string; due: number; controller: number; view: 'close' | 'far' } | null = null;
  /** Fights a cut has gone into: an overview only opens the first cut into a fight. */
  private shownFights = new Set<number>();
  /** The camera was put in free cam by an overview and hasn't been framed on a hero since. */
  private roaming = false;
  /** The camera is (or may still be) in free cam: the clean feed leaves the HUD alone then (a reported crash). */
  get freeCam() { return this.roaming; }
  /** The client's picture has stopped, so the clock no longer says what it shows (also while the operator has the camera). */
  pictureStopped(now = this.now()): boolean { return this.broke !== null || this.clock.consoleStalled(now); }

  constructor(private o: AgentOptions) {
    // Slots between the picture and the newest telemetry; `dropSlotsBefore` trims the ones the picture has passed. Kept
    // without the planner too: an overview on air checks the slot the picture is at for where its fight's heroes are.
    this.run = new ShadowRun(o.profile, { maxLog: 500, slots: PLAN_KEEP_SEC, onFrame: o.onFrame });
    this.clock = o.clock ?? new PlaybackClock();
    this.picture = o.picture ?? null;
    this.planner = o.plan ? new Planner(o.profile) : null;
  }

  private now() { return (this.o.now ?? Date.now)(); }
  private note(n: AgentNote) { this.o.onNote?.(n); }

  /** One live-events payload, received at `at`. */
  event(name: string, data: Record<string, unknown>, at = this.now()) {
    for (const [n, d, r, pausedAt] of this.matchTime.push(name, data, at)) this.apply(n, d, r ?? at, pausedAt);
  }

  private apply(name: string, data: Record<string, unknown>, at: number, pausedAt?: number) {
    if (!name.startsWith('_')) {
      const tick = typeof data.tick === 'number' ? data.tick : null;
      const gt = typeof data.game_time === 'number' ? data.game_time : null;
      this.clock.telemetry(tick, gt, at, pausedAt);
      const killAt = gt ?? (tick === null ? null : this.clock.timeOfTick(tick));
      if (name === 'hero_killed' && killAt !== null) this.clock.kill(killAt, at, tick);
    }
    const d = this.run.event(name, data, at);
    if (d) this.decided(d);
  }

  /**
   * One of the client's playback lines read from its log file (gamelog.ts `PlaybackLog`), or null: it stopped playing the
   * broadcast. The console's own lines are better timed, so one the console already passed on is skipped.
   */
  logLine(line: string | null, at: number) {
    if (at <= this.consolePlaybackAt + 1000) return;
    if (line === null) this.clock.forgetPlayback(); else this.consoleLine(line, at, true);
  }

  /** One line from the client's console (`fromLog`: from its log file, by `logLine`). */
  consoleLine(line: string, at = this.now(), fromLog = false) {
    const tick = PLAYCAST_TICK_RE.exec(line);
    if (tick) { this.clock.consoleTick(Number(tick[1]), at); this.broke = null; this.loadingFrom = null; return; }
    // The client's buffer and stream-state lines place its picture (sync.ts), so they also show it moving again.
    const playback = this.clock.playbackLine(line, at, fromLog);
    if (playback !== null && !fromLog) this.consolePlaybackAt = at;
    if (playback === 'moving') { this.broke = null; this.loadingFrom = null; return; }
    if (playback === 'stopped') { this.broke = line; this.note({ kind: 'console', at, line, problem: this.isLoading(at) ? 'the broadcast it was playing stopped, to load this one' : "the client's broadcast playback stopped" }); return; }
    const delay = CLIENT_DELAY_RE.exec(line);
    if (delay) { this.clock.clientDelay(Number(delay[1])); return; }
    if (PLAYBACK_BROKE_RE.test(line)) {
      if (/cannot retrieve/i.test(line)) this.loadingFrom = null; // the new broadcast itself failed
      this.broke = line; this.clock.forgetPlayback();
      this.note({ kind: 'console', at, line, problem: this.isLoading(at) ? 'it left the broadcast it was playing, to load this one' : "the client's broadcast playback broke" });
    }
    else {
      const refused = REFUSED_RE.exec(line);
      if (refused) { this.refused = `the client refused ${refused[1]}: "${line}"`; this.note({ kind: 'console', at, line, problem: `${refused[1]} is not available in this client` }); }
    }
  }

  private decided(d: Decision) {
    if (!d.shot || (d.action !== 'switch' && !(d.action === 'reframe' && this.o.framing))) return;
    this.queue.push(d);
    if (this.queue.length > 500) this.queue.shift();
  }

  /** Call often (every 100–250 ms): releases due decisions and sends at most one camera command. */
  tick(now = this.now()) {
    // Telemetry stopped: the director suspends on the wall clock, as the live service does.
    if (this.run.world.time !== null && this.run.isStale(now) && this.run.last?.why !== 'telemetry-stale') {
      const d = this.run.step(now);
      if (d) this.decided(d);
    }
    const ct = this.clock.clientTime(now);
    const take = this.run.state.manual;
    const ahead = this.clock.lead(now);
    const plan = this.o.profile.plan;
    const pinned = this.updatePin(ct, now);
    this.planning = !!this.planner && ct !== null && pinned === null && ahead !== null && ahead.sec >= plan.minLeadSec;
    if (ct !== null) {
      const due = ct + (this.o.anticipationSec ?? 1.5);
      let i = 0;
      while (i < this.queue.length && this.queue[i]!.time <= due) i++;
      // While the planner cuts, the director's decisions are only dropped as the picture passes them.
      if (i) {
        const released = this.queue.splice(0, i);
        if (!this.planning) {
          // The newest cut the picture has reached, then the newest reframe after it (only queued with `framing` on).
          const k = released.map((d) => d.action).lastIndexOf('switch');
          const d = released[k];
          if (d && pinned !== null) this.aside = d;
          else if (d) { this.wanted = { controller: d.shot!.target, decision: d, fight: fightOf(d) }; this.reframe = null; this.planner?.sync(d.shot!.target, ct); }
          const r = released.slice(k + 1).reverse().find((x) => x.action === 'reframe');
          if (r) this.reframe = r;
        }
      }
    }
    if (this.planning && ct! >= this.nextPlanAt) this.planStep(ct!, Math.min(ahead!.sec, this.clock.edge(now)! - ct!), now);

    const forced = take !== null && this.wanted?.controller === take.target;
    let hold = this.linkHold() ?? (forced ? null : this.timingHold(now));
    // What is on air once this tick's hold is settled: a hold that clears resets it (setHold), so the hero is sent again.
    const air = this.hold ? null : this.onAir;
    const w0 = this.wanted;
    // An overview stays while the director keeps to its fight, until its time is up or the fight leaves its picture.
    const stay = !!w0 && air?.view === 'overview' && now < air.until! && w0.fight?.id === air.engagementId && !this.overviewEnded(air, ct, now);
    const cut = !!w0 && !stay && (air === null || air.controller !== w0.controller || air.view === 'overview');
    let command: string | null = null;
    if (!hold && this.wanted) {
      const hero = this.hero(this.wanted.controller);
      command = targetCommand(this.o.targeting, hero);
      const who = hero?.name ?? `controller ${this.wanted.controller}`;
      if (!command) {
        hold = this.o.targeting.by === 'topbar' && hero?.slot !== null && hero?.slot !== undefined
          ? { reason: 'target', note: `${who}'s player slot ${hero.slot}${this.o.targeting.offset ? ` with the offset` : ''} has no place on the top bar (1-12)` }
          : { reason: 'target', note: hero ? `telemetry hasn't sent the ${this.o.targeting.by === 'name' ? 'name' : 'player slot'} of ${who}` : `telemetry hasn't sent ${who} yet` };
      } else if (cut) hold = this.deadHold(this.wanted.controller, who, ct, now);
    }
    this.setHold(hold, now);
    if (hold) this.followUp = null;
    const lead = this.clock.lead(now);
    if (lead?.source !== 'estimated') this.estimateNoted = false;
    else if (!hold && !this.estimateNoted) {
      this.estimateNoted = true;
      this.note({ kind: 'estimate', at: now, sec: lead.sec, basis: this.clock.estimated(now)?.basis ?? '' });
    }
    if (lead?.source !== 'playback') this.measuredNoted = false;
    else if (!this.measuredNoted) { this.measuredNoted = true; this.note({ kind: 'measured', at: now, sec: lead.sec }); }
    const w = this.wanted;
    if (hold || !command || !w) return;
    if (stay) { this.onAir!.controller = w.controller; return; }
    if (!cut) { this.frameStep(ct, now); return; }
    this.followUp = null;
    if (now - this.lastSentAt < (this.o.minGapMs ?? 1000)) return;
    const cam = this.o.profile.camera;
    const fight = w.fight;
    const fresh = !!fight && !this.shownFights.has(fight.id);
    if (fight) this.shownFights.add(fight.id);
    // An overview opens the director's first cut into a big fight (never an operator take), at most one per
    // `cooldownSec`, and with the planner only a shot it means to hold `minPlannedSec` or more.
    const ov = cam.overview;
    // When there's no clear spot for it, or too few of the fight's heroes would be in its picture, the cut goes to the hero.
    if (this.o.overview && fresh && w.decision.mode !== 'manual' && wantsOverview(fight, cam) && now - this.lastOverviewAt >= ov.cooldownSec * 1000
      && (w.plannedSec === undefined || w.plannedSec >= ov.minPlannedSec) && this.sendOverview(w, fight, 'fight', ct, now) === true) return;
    const framed = this.o.framing || this.roaming;
    const view = framed ? viewFor(w.decision.shot?.kind ?? 'pov', this.hero(w.controller)?.heroId ?? null, cam) : null;
    const framing = view ? framingCommand(view, cam) : '';
    const together = framing !== '' && cam.afterCutMs <= 0;
    const line = together ? `${command};${framing}` : command;
    if (!this.o.link.send(line)) return;
    this.onAir = { controller: w.controller, command: line, at: now, view: view ?? 'hero', engagementId: fight?.id ?? null, reframed: false };
    this.lastSentAt = now; this.sent++;
    if (view) this.roaming = false;
    if (view && framing && !together) this.followUp = { command: framing, due: now + cam.afterCutMs, controller: w.controller, view };
    this.note({ kind: 'sent', at: now, command: line, controller: w.controller, decision: w.decision, lateSec: ct === null ? null : ct - w.decision.time, ...(view ? { view } : {}) });
  }

  /**
   * The hero the operator keeps on camera now, or null: no take or lock, or that hero is dead in the picture and the
   * director has the camera meanwhile.
   */
  private updatePin(ct: number | null, now: number): number | null {
    const s = this.run.state; const target = pinnedHero(s);
    if (target === null) { this.pin = null; this.aside = null; return null; }
    if (this.pin?.target !== target) { this.pin = { target, stay: this.pin?.stay ?? false, away: false }; this.aside = null; }
    const pin = this.pin!;
    const away = this.pinAway(pin, ct, now);
    if (away !== pin.away) {
      pin.away = away;
      this.planner?.sync(away ? this.onAir?.controller ?? target : target, ct ?? s.time ?? 0); this.nextPlanAt = -Infinity;
      const d = this.aside;
      if (away && d && d.shot!.target !== target) this.wanted = { controller: d.shot!.target, decision: d, fight: fightOf(d) };
      this.aside = null;
      this.note({ kind: 'pin', at: now, controller: target, away });
    }
    if (away) return null;
    if (this.wanted?.controller !== target) this.wanted = this.pinWanted(target, ct);
    return target;
  }

  private pinAway(pin: { target: number; stay: boolean; away: boolean }, ct: number | null, now: number): boolean {
    if (pin.stay || ct === null || this.timingHold(now)) return false;
    const deadAt = (t: number) => this.run.world.deadBetween(pin.target, t, t);
    if (pin.away) return this.deadInPicture(pin.target, ct, now);
    // Not on them yet, and a cut there would have to wait (`deadHold`): the director carries on until it needn't.
    if (this.onAir?.controller !== pin.target) return this.deadInPicture(pin.target, ct, now);
    if (!deadAt(ct)) return false;
    // Already on them: the death is shown first, and a respawn a moment away is waited for.
    return (deadAt(ct - this.o.profile.switching.deathHoldSec) && deadAt(ct + PIN_RETURN_SOON_SEC));
  }

  private pinWanted(target: number, ct: number | null): NonNullable<SpectatorAgent['wanted']> {
    const last = this.run.last!; const why = this.run.state.manual ? 'manual' : 'locked';
    const slot = ct === null ? undefined : this.run.slots.filter((x) => x.t <= ct).pop();
    const fight = last.shot?.target === target ? fightOf(last) : slot?.fights.find((f) => f.members.includes(target)) ?? null;
    const t = ct ?? last.time;
    return {
      controller: target, fight,
      decision: { ...last, time: t, mode: 'manual', action: 'switch', why, shot: { target, engagementId: fight?.id ?? null, kind: last.shot?.target === target ? last.shot.kind : 'pov', since: t, kindSince: t, why } },
    };
  }

  /** The operator keeps the camera on the taken or locked hero through a death too, or (false) lets the director step in. */
  setStay(stay: boolean, now = this.now()): boolean {
    if (!this.pin) return false;
    this.pin.stay = stay; this.tick(now);
    return true;
  }

  /** With the hero on air: the framing line due after the cut, or a director reframe. */
  private frameStep(ct: number | null, now: number) {
    const a = this.onAir;
    if (!a) return;
    const f = this.followUp;
    if (f) {
      if (f.controller !== a.controller) { this.followUp = null; return; }
      if (now < f.due || !this.o.link.send(f.command)) return;
      this.followUp = null; this.framed++;
      this.note({ kind: 'framed', at: now, command: f.command, controller: a.controller, view: f.view, why: 'cut' });
      return;
    }
    const d = this.reframe;
    const p = this.o.profile;
    // A reframe waits until the shot has run `camera.reframeMinSec` (or a cut replaces it).
    if (!d || !this.o.framing || now - this.lastSentAt < (this.o.minGapMs ?? 1000) || (now - a.at) / 1000 < p.camera.reframeMinSec) return;
    this.reframe = null;
    const view = reframeTo(a, d, this.hero(a.controller)?.heroId ?? null, (now - a.at) / 1000, p);
    if (!view || this.deadInPicture(a.controller, ct, now)) return;
    const command = framingCommand(view, p.camera);
    if (!command || !this.o.link.send(command)) return;
    a.view = view; a.reframed = true; this.lastSentAt = now; this.framed++;
    this.note({ kind: 'framed', at: now, command, controller: a.controller, view, why: 'reframe' });
  }

  /**
   * True once sent; otherwise why not (no clear spot, too few heroes in the picture, the fight about to leave it, or the
   * console refused). `ct`: the picture's game time, from which the slots telemetry already has show where the fight goes.
   */
  private sendOverview(w: { controller: number; decision: Decision }, fight: FightShape, why: 'fight' | 'operator', ct: number | null, now: number): true | string {
    const cam = this.o.profile.camera;
    const ahead: FightAhead[] | null = ct === null ? null
      : this.run.slots.filter((s) => s.t > ct).map((s) => ({ sec: s.t - ct, fight: s.fights.find((x) => x.id === fight.id) ?? null }));
    const plan = planOverview(fight, cam, this.run.ground, ahead);
    if ('skip' in plan) {
      if (why === 'fight') this.note({ kind: 'overview-skipped', at: now, fight: fight.id, why: plan.skip });
      return plan.skip;
    }
    if (!this.o.link.send(plan.command)) return 'the console did not take the command';
    this.lastOverviewAt = now;
    this.onAir = { controller: w.controller, command: plan.command, at: now, view: 'overview', engagementId: fight.id, reframed: false, until: now + plan.holdSec * 1000, pose: plan.pose };
    this.lastSentAt = now; this.overviews++; this.roaming = true; this.followUp = null;
    this.note({ kind: 'overview', at: now, command: plan.command, controller: w.controller, fight: fight.id, heroes: fight.members.length, framed: plan.framed, why });
    return true;
  }

  /**
   * The overview on air ends early when the picture's slot (`ct`) shows its fight over, or too few of its heroes left in
   * its picture (`overviewEnds`). Noted once; the caller then cuts back to the director's hero.
   */
  private overviewEnded(a: NonNullable<SpectatorAgent['onAir']>, ct: number | null, now: number): boolean {
    if (a.ended) return true;
    if (!a.pose || a.engagementId === null || ct === null) return false;
    const slots = this.run.slots;
    let slot: (typeof slots)[number] | undefined;
    for (let i = slots.length - 1; i >= 0; i--) if (slots[i]!.t <= ct) { slot = slots[i]; break; }
    // No slot at the picture yet (or the picture is past the newest): unknown, so it stays.
    if (!slot || ct - slot.t > this.o.profile.plan.slotSec * 2) return false;
    const why = overviewEnds(slot.fights.find((f) => f.id === a.engagementId) ?? null, a.pose, this.o.profile.camera);
    if (!why) return false;
    a.ended = why;
    this.note({ kind: 'overview-ended', at: now, fight: a.engagementId, why });
    return true;
  }

  /** Plans over the slots from the picture (`ct`) to what telemetry already says (`leadSec` of game time), and takes a cut due now. */
  private planStep(ct: number, leadSec: number, now: number) {
    const p = this.o.profile.plan;
    this.nextPlanAt = ct + p.slotSec;
    this.run.dropSlotsBefore(ct - p.slotSec);
    const end = ct + Math.min(leadSec - p.marginSec, p.horizonSec);
    const window = this.run.slots.filter((s) => s.t <= end);
    if (!window.length) return;
    // The planner picks among the heroes a cut may go to now, rather than choosing one and waiting for them.
    const avoid = new Set(this.run.world.deadHeroes(...this.deadWindow(ct, now)));
    const r = this.planner!.next(window, avoid);
    if (r.action === 'switch' && r.target !== null) {
      const fight = window[0]!.fights.find((f) => f.members.includes(r.target!)) ?? null;
      const shot = r.plan?.find((s) => s.target === r.target);
      this.wanted = { controller: r.target, decision: plannedDecision(window[0]!, r, r.target), fight, ...(shot ? { plannedSec: shot.to - shot.from } : {}) };
    }
  }

  /**
   * Deadlock crashed both times a camera command named a hero who was dead in the picture (OBSERVER.md §7: 2 of 39
   * commands over two live runs, the game exiting 43 ms after each). Such a cut, an operator take included, waits until
   * the hero is alive around the moment the picture shows (`deadWindow`: much wider while the picture delay is an
   * estimate); with no picture time yet, they must have been alive since well before where the picture can be.
   */
  private deadHold(c: number, who: string, ct: number | null, now: number): Hold | null {
    const unsure = ct === null || (this.clock.lead(now)?.source === 'estimated' && this.clock.trimmed(now) === 0);
    return this.deadInPicture(c, ct, now) ? { reason: 'target', note: `${who} ${unsure ? 'may be' : 'is'} dead in the picture: the cut waits for the respawn (cuts to dead heroes crashed Deadlock)` } : null;
  }

  private deadInPicture(c: number, ct: number | null, now: number): boolean {
    const w = this.run.world;
    // No picture time at all: anywhere from a typical delay back, with the estimate's margin, to the newest telemetry.
    return ct === null ? w.deadBetween(c, (w.time ?? -Infinity) - DEFAULT_LEAD_SEC - ESTIMATE_DEAD_BEHIND_SEC, Infinity) : w.deadBetween(c, ...this.deadWindow(ct, now));
  }

  /** The game times the picture may be at (`from`, `to`), given how sure its clock is: nobody dead in them is cut to. */
  private deadWindow(ct: number, now: number): [number, number] {
    const source = this.clock.lead(now)?.source;
    // An operator's correction to the estimate is as close as their eye: back to a few seconds either way.
    if (source === 'estimated' && this.clock.trimmed(now) === 0) return [ct - ESTIMATE_DEAD_BEHIND_SEC, ct + ESTIMATE_DEAD_AHEAD_SEC];
    const margin = source === 'estimated' || this.clock.pictureUnsure(now) || this.clock.trimmed(now) !== 0 ? DEAD_MARGIN_UNSURE_SEC
      : source === 'playback' && this.clock.pictureCoarse ? DEAD_MARGIN_LOG_SEC : DEAD_MARGIN_SEC;
    return [ct - margin, ct + margin];
  }

  /** Holds that stop every command, an operator take included. */
  private linkHold(): Hold | null {
    if (this.gate) return this.gate;
    if (this.paused) return { reason: 'operator', note: 'you have the camera (:resume hands it back)' };
    if (!this.o.link.verified) return { reason: 'link', note: "the client's console hasn't answered its check" };
    if (this.refused) return { reason: 'link', note: this.refused };
    return null;
  }

  /** Holds that stop the director's own cuts, which must be timed to the picture. */
  private timingHold(now: number): Hold | null {
    if (this.clock.edge(now) === null) return { reason: 'telemetry', note: 'waiting for telemetry' };
    if (this.broke && this.isLoading(now)) return { reason: 'stalled', note: 'Deadlock is loading the broadcast; the camera starts by itself once it plays' };
    if (this.broke) return { reason: 'stalled', note: `${this.broke} (:resume once the picture moves again)` };
    if (this.clock.consoleStalled(now)) return { reason: 'stalled', note: 'the client stopped printing playback ticks (:resume once the picture moves again)' };
    const lead = this.clock.lead(now);
    const trailing = this.trailingHold(now, lead?.source ?? null);
    if (trailing) return trailing;
    if (!lead) return { reason: 'sync', note: 'the picture delay is unknown: press Enter when a kill appears on the observer screen, or type :lead <seconds>' };
    if (lead.sec < -(this.o.maxLateSec ?? 3)) return { reason: 'late', note: `telemetry arrives ${(-lead.sec).toFixed(1)} s after the picture, so it can't direct this client (a real-time lobby spectator?)` };
    const last = this.run.last;
    if (last?.action === 'suspend') return { reason: 'director', note: last.why === 'telemetry-stale' ? 'telemetry stopped arriving' : 'no heroes to show' };
    return null;
  }

  /**
   * Holds the director's cuts when the telemetry trails the picture, so that each one would come after the action.
   * The broadcast's `/sync` says how far the telemetry trails the broadcast (sync.ts): behind the tick where it starts a
   * new viewer, it's probably behind a broadcast viewer's picture too (held past `maxLateSec`, released under half of
   * it). A lobby spectator slot plays the match's own server, which on the one match measured ran 33 s ahead of the
   * broadcast's newest tick (OBSERVER.md), so it's always held. Console and playback lines and a lead the operator set
   * measure the picture itself and override this; an Enter mark doesn't, since it can only match a kill telemetry already sent.
   */
  private trailingHold(now: number, source: SyncSource | null): Hold | null {
    const gap = this.updateTrailing(now);
    if (source === 'console' || source === 'playback' || source === 'fixed') return null;
    if (this.picture === 'lobby') {
      const behind = gap?.newestSec ?? null;
      return {
        reason: 'late',
        note: `this client watches from a lobby spectator slot, which plays the match's own server ahead of Valve's broadcast, and telemetry comes from the broadcast${behind !== null && behind >= 1 ? ` (it's also ${this.shown(behind)} s behind the broadcast's newest tick)` : ''}. Each cut would come after the action. Watch through the broadcast instead (:playcast, or the Watch tab), then type :watch broadcast; :take still works`,
      };
    }
    if (this.trailing === null) return null;
    return {
      reason: 'late',
      note: `telemetry is ${this.shown(this.trailing)} s behind where Valve's broadcast starts a viewer, so it's probably behind the picture too and each cut would come late (live-events downloads the broadcast one 3 s fragment at a time, and falls behind while each takes longer than that to arrive). Cuts wait until it does; :take still works`,
    };
  }

  private updateTrailing(now: number) {
    const gap = this.clock.behindBroadcast(now);
    const max = this.o.maxLateSec ?? 3;
    // With no recent /sync answer, whatever was last seen stands.
    if (gap) this.trailing = gap.joinSec > max || (this.trailing !== null && gap.joinSec >= max / 2) ? gap.joinSec : null;
    return gap;
  }

  /** The gap as a note shows it: rounded, and changed only by a real move, so the hold isn't logged again every few seconds. */
  private shown(sec: number): number {
    if (this.shownGap === null || Math.abs(sec - this.shownGap) >= Math.max(10, this.shownGap * 0.25)) this.shownGap = Math.round(sec);
    return this.shownGap;
  }

  /** Why an Enter mark would be wrong now, or null: telemetry trails the picture, so the kill on screen hasn't arrived. */
  private markProblem(now: number): string | null {
    this.updateTrailing(now);
    if (this.picture === 'lobby') return "a lobby spectator slot is ahead of the telemetry, so the kill on screen hasn't arrived yet and a mark would match an earlier one";
    if (this.trailing !== null) return `telemetry is ${Math.round(this.trailing)} s behind the broadcast, so the kill on screen probably hasn't arrived yet and a mark would match an earlier one`;
    return null;
  }

  private setHold(hold: Hold | null, now: number) {
    if (hold?.reason === this.hold?.reason && hold?.note === this.hold?.note) return;
    // Whoever had the camera during the hold may have moved it, so the current target is sent again.
    if (!hold) this.onAir = null;
    this.hold = hold;
    this.note(hold ? { kind: 'hold', at: now, hold } : { kind: 'driving', at: now });
  }

  hero(controller: number): RosterEntry | undefined { return this.run.rosterEntries().find((r) => r.controller === controller); }

  /** Changes how the camera command names a hero (gate G4 corrections). The current target is sent again. */
  setTargeting(t: Targeting, now = this.now()) { this.o.targeting = t; this.onAir = null; this.tick(now); }

  get targeting(): Targeting { return this.o.targeting; }

  /** Hands the camera to the operator: nothing is sent until `resume`. */
  pause() { this.paused = true; this.tick(); }
  /** Hands the camera back. Also clears a stall: the operator says the picture moves again. */
  resume() { this.paused = false; this.broke = null; this.clock.forgetConsole(); this.onAir = null; this.tick(); }

  /** An operator command. A take goes out at once, not after the picture delay. */
  command(c: DirectorCommand, now = this.now()): Decision | null {
    if (c.kind === 'take' && !this.hero(c.target)) throw new Error('That hero is not in this match.');
    // The lock keeps the hero on air, which the planner may have chosen: the director's own shot can be another.
    if (c.kind === 'lock') c = { ...c, target: c.target ?? this.onAir?.controller ?? this.wanted?.controller };
    this.run.command(c);
    const d = this.run.step(now);
    if (!d) return null;
    // A take replaces whatever was waiting, even when the director already had that hero (it then holds, not switches).
    if (c.kind === 'take') {
      this.queue = []; this.reframe = null; this.pin = null;
      const ct = this.clock.clientTime(now);
      this.updatePin(ct, now);
      if (!this.pin!.away) { this.wanted = this.pinWanted(c.target, ct); this.planner?.sync(c.target, ct ?? d.time); }
    }
    else this.decided(d);
    this.tick(now);
    return d;
  }

  /**
   * The operator saw a kill appear on the observer screen. Not taken while telemetry trails the picture (`refused`
   * says why): the kill on screen hasn't arrived yet, so it would be matched to an earlier one and give a wrong delay.
   */
  mark(now = this.now()): { leadSec: number; killTime: number } | { refused: string } | null {
    const problem = this.markProblem(now);
    if (problem) return { refused: problem };
    const r = this.clock.mark(now); this.tick(now); return r;
  }
  /** The operator saw the cuts land early (positive seconds) or late (negative); null clears it. Returns the correction now in force. */
  nudge(sec: number | null, now = this.now()): number | null { const r = this.clock.nudge(sec, now); this.tick(now); return r; }
  setLead(sec: number | null, now = this.now()) { this.clock.setFixed(sec, now); this.tick(now); }

  /**
   * The operator's `:frame close|far`: sets the view on the hero on air now. Works with `framing` off too, as the live
   * test of the dolly commands. Refused during an overview, during any hold, or with nothing on air.
   */
  frameNow(view: 'close' | 'far', now = this.now()): { command: string } | { refused: string } {
    const h = this.linkHold() ?? this.hold;
    if (h) return { refused: h.note };
    const a = this.onAir;
    if (!a) return { refused: 'no hero is on air from the spectator yet' };
    if (a.view === 'overview') return { refused: 'the camera is on an overview; it returns to a hero by itself' };
    const command = framingCommand(view, this.o.profile.camera);
    if (!command) return { refused: 'camera.closeSteps and camera.farSteps are 0 in this profile' };
    if (!this.o.link.send(command)) return { refused: 'the console did not take the command' };
    a.view = view; this.followUp = null; this.lastSentAt = now; this.framed++; this.roaming = false;
    this.note({ kind: 'framed', at: now, command, controller: a.controller, view, why: 'operator' });
    return { command };
  }

  /**
   * The operator's `:overview`: an overview of the fight the director's hero is in, now, with `overview` off too (the
   * live test of `spec_goto` and the way back). Refused, with the reason, where an automatic one would be skipped. It
   * returns like any overview: after `camera.overview.maxSec`, when the director leaves the fight, or when the fight
   * leaves its picture.
   */
  overviewNow(now = this.now()): { command: string } | { refused: string } {
    const h = this.linkHold() ?? this.hold;
    if (h) return { refused: h.note };
    const w = this.wanted;
    if (!w?.fight) return { refused: "the director's hero isn't in a fight" };
    const sent = this.sendOverview(w, w.fight, 'operator', this.clock.clientTime(now), now);
    if (sent !== true) return { refused: sent };
    this.shownFights.add(w.fight.id);
    return { command: this.onAir!.command };
  }

  /** Where the client's picture comes from, as the operator says (`:watch`) or the spectator made it (playcast). */
  setPicture(p: Picture | null, now = this.now()) { this.picture = p; this.shownGap = null; this.tick(now); }

  status(now = this.now()) {
    return {
      hold: this.hold, paused: this.paused, onAir: this.onAir, wanted: this.wanted, queued: this.queue.length, sent: this.sent,
      lead: this.clock.lead(now), clientTime: this.clock.clientTime(now), edge: this.clock.edge(now), director: this.run.last,
      picture: this.picture, broadcast: this.clock.behindBroadcast(now), planning: this.planning,
      framed: this.framed, overviews: this.overviews, roaming: this.roaming,
    };
  }
}

/** Planner slots kept, in seconds of game time behind the newest telemetry (more than any picture delay worth planning on). */
const PLAN_KEEP_SEC = 600;

/** A planner cut in the shape of a director decision, for the notes and the console. */
function plannedDecision(slot: PlanSlot, r: PlanStep, target: number): Decision {
  const fight = slot.fights.find((f) => f.members.includes(target));
  return {
    time: slot.t, tick: slot.tick, mode: fight ? 'engaged' : 'ambient', action: 'switch', why: r.why,
    shot: { target, engagementId: fight?.id ?? null, kind: fight?.shot ?? 'pov', since: slot.t, kindSince: slot.t, why: r.why },
    currentScore: r.score, balance: null, challenger: null, candidates: [], engagements: [], kills: [],
  };
}
