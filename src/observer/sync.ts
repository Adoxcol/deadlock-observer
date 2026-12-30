import { TICKS_PER_SECOND } from './frames.js';

/**
 * Where the observer client's picture is, in telemetry game time (feasibility §5, gate G5).
 *
 * The client plays the broadcast, and live-events parses the same broadcast, so telemetry runs ahead of the picture
 * by a "lead" L that stays steady until the client stalls. The client shows the moment `edge(now) − L`, where `edge` is
 * the newest telemetry, carried forward in real time for a few seconds between bursts. Both are counted in ticks, which go on
 * through a game pause like the picture, and only then turned into game time, which stands still in one.
 *
 * L comes from, best first:
 *  - console: "Tick: N. playcast:" lines the client prints (may need `tv_debug 1`; unverified). Measured all the time.
 *  - playback: the client's own console lines about its broadcast playback (`playbackLine`), checked on four recorded
 *    runs (OBSERVER.md §7). They place the picture at a server tick, which the clock then carries forward in real time.
 *    An operator's mark or `:lead` given after the newest such line counts instead, until the next one.
 *  - the operator: Enter when a kill appears on the observer screen (matched to the newest kill telemetry received),
 *    or a fixed `--lead` / `:lead`. Whichever was given last counts.
 *  - an assumption: a dry run takes 0 (each cut is printed as its telemetry arrives).
 *  - an estimate (with `estimate` on): how far the telemetry runs ahead of the tick where the broadcast starts a viewer
 *    (the `/sync` answers), plus the client's own start delay (its "Compensating for delay of X seconds" console line,
 *    or `CLIENT_DELAY_SEC`). Without a `/sync` answer, `DEFAULT_LEAD_SEC`. It assumes the client started at the join
 *    tick and hasn't stalled since, so it's labelled as an estimate everywhere it's shown.
 * With none of them the clock is unknown, and the agent holds its commands rather than guess.
 *
 * Separately, the broadcast's `/sync` answers say how far the telemetry trails the broadcast itself (`behindBroadcast`),
 * which the agent uses to stop cuts that would come after the action.
 */
export type SyncSource = 'console' | 'playback' | 'marks' | 'fixed' | 'assumed' | 'estimated';

/**
 * How far a Watch-tab client's picture sat behind the tick the broadcast started it at: its "Compensating for delay of
 * X seconds" line said 8.54 s on one match and 9.19 s on another (November 2026). The lower one, so a cut comes early
 * rather than late.
 */
export const CLIENT_DELAY_SEC = 8.5;
/**
 * The lead taken with no `/sync` answer to estimate from: the lowest gap measured with download-ahead (telemetry 19.8 s
 * ahead of the broadcast's join tick, November 2026) plus `CLIENT_DELAY_SEC`, rounded down. The one measured live
 * lead was 33 s.
 */
export const DEFAULT_LEAD_SEC = 28;
/** The client's console line with its start delay. */
export const CLIENT_DELAY_RE = /Compensating for delay of (\d+(?:\.\d+)?) seconds/i;

/**
 * The client's playback lines (Deadlock, December 2026 logs; OBSERVER.md §7 and API_FEASIBILITY.md have the evidence).
 * While its buffer of downloaded broadcast is under about 9 s, the client slows its playback and prints, every few
 * tens of ms, `[F] Stream buffered fragments falling behind, adjusting target playback rate to R. ( buffered: Xs, Y ticks)`.
 * The picture is then at the first tick of fragment F + 2 less Y, the fragments placed by the broadcast's `/sync`
 * answers. The client prints nothing while its buffer is full and it plays at 1x.
 */
export const PLAYBACK_BUFFER_RE = /\[(\d+)\] Stream buffered fragments falling behind, adjusting target playback rate to (\d+(?:\.\d+)?)\. \( buffered: \d+(?:\.\d+)?s, (\d+) ticks\)/;
/**
 * `T. Stream State A -> B, fragment F`: T is the client's tick when its broadcast stream changes state. Entering
 * `Before Delta Frames` or `Delta Frames` it is the picture's tick; `Stop` ends the playback. Leaving `Waiting For
 * Keyframe` it is still the previous map's tick (3491 in one log), so that one says nothing.
 */
export const STREAM_STATE_RE = /^\s*(\d+)\. Stream State (.+?) -> (.+?), fragment (\d+)/;
/** The buffer line's fragment F: the buffered ticks count back from the start of fragment F + this. */
const BUFFER_FRAGMENT_OFFSET = 2;
/** After a buffer line the picture keeps its stated rate this long, then plays at 1x (median error 0.2 s over 64 gaps). */
export const PLAYBACK_RATE_HOLD_SEC = 0.5;
/**
 * After a buffer line at this rate or lower, the client then stood still about `PLAYBACK_STALL_SEC` without printing
 * anything, 7 times of 7 over two runs (3.4–3.6 s each, after rates of 0.20–0.32). Inferred from those 7, not documented.
 */
export const PLAYBACK_STALL_RATE = 0.33;
export const PLAYBACK_STALL_SEC = 3.5;

/** The operator's correction (`nudge`) goes no further than this either way. */
export const NUDGE_MAX_SEC = 15;

/** What one console line said about the client's playback (`PlaybackClock.playbackLine`). */
export type PlaybackLineKind = 'moving' | 'stopped';

export interface SyncOptions {
  fixedLeadSec?: number | null;
  /** A lead taken for granted, not measured (a dry run's 0). Anything measured or set replaces it. */
  assumedLeadSec?: number | null;
  /** Estimate the lead when nothing measured it (see the module comment) instead of leaving it unknown. */
  estimate?: boolean;
  /** A `/sync` answer older than this no longer counts. */
  syncStaleSec?: number;
  /** A mark is matched to a kill received at most this long before it. */
  markWindowSec?: number;
  /** How far `edge` is carried forward between telemetry bursts. */
  maxExtrapolateSec?: number;
  /** Console tick lines older than this no longer count, and the client counts as stalled. */
  consoleStaleSec?: number;
  /** Lead samples kept for the median. */
  samples?: number;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** How far the telemetry trails the broadcast, in seconds (positive: behind). */
export interface BroadcastGap {
  /** Behind the tick where the broadcast starts a new viewer (`/sync` `tick`). */
  joinSec: number;
  /** Behind the newest tick the broadcast holds (`/sync` `maxtick`), when it said. */
  newestSec: number | null;
  samples: number;
}

export class PlaybackClock {
  /** Tick → game-time offsets as telemetry sent them: a new one after each pause. `stands`: the game is paused from this tick, at that time. */
  private offsets: Array<{ tick: number; offset: number; stands: number | null }> = [];
  /** `run`: the newest telemetry in seconds of ticks, which count on through a pause as the picture does. Leads are measured in them. */
  private newest: { run: number; at: number } | null = null;
  private newestTick: { tick: number; at: number } | null = null;
  private syncs: Array<{ joinSec: number; newestSec: number | null; at: number }> = [];
  private assumed: number | null;
  private kills: Array<{ time: number; run: number; at: number }> = [];
  private consoleLeads: number[] = [];
  private markLeads: number[] = [];
  private fixed: number | null;
  private manual: 'marks' | 'fixed' | null;
  /** The client's start delay from its console, when it printed one. */
  private clientDelaySec: number | null = null;
  /** The newest `/sync` gap, kept for the estimate after the answers stop. */
  private lastJoinSec: number | null = null;
  /** Where the broadcast's fragments are, from `/sync`: `fragment` starts at `tick`, each `ticks` long. */
  private fragments: { fragment: number; tick: number; ticks: number; tps: number } | null = null;
  /** A buffer line that came before any `/sync` answer placed the fragments. */
  private unplaced: { fragment: number; buffered: number; rate: number; at: number } | null = null;
  /** The picture's tick as the client's playback lines last placed it, received at `at` (ms), playing at `rate`. */
  private picture: { tick: number; at: number; rate: number } | null = null;
  /** The newest placing line was read from the client's log file, stamped to the second (`playbackLine`'s `coarse`). */
  private coarse = false;
  /** The operator's correction (`nudge`), in seconds added to the lead while it comes from `source`. */
  private trim: { sec: number; source: SyncSource } | null = null;
  private playbackLines = 0;
  /** When the operator last gave a mark or a fixed lead (ms): given after the newest playback line, it counts instead. */
  private manualAt = -Infinity;
  lastConsoleAt: number | null = null;
  lastConsoleTick: number | null = null;

  constructor(private o: SyncOptions = {}) {
    this.fixed = o.fixedLeadSec ?? null;
    this.manual = this.fixed === null ? null : 'fixed';
    this.assumed = o.assumedLeadSec ?? null;
  }

  /** One telemetry payload's tick and game time (`MatchTime`'s), received at `at`. `pausedAt`: the game is paused, since that tick. */
  telemetry(tick: number | null, time: number | null, at: number, pausedAt?: number) {
    if (tick !== null && time !== null) {
      const offset = time - tick / TICKS_PER_SECOND;
      const last = this.offsets[this.offsets.length - 1];
      if (pausedAt !== undefined) {
        if (!last || (last.stands === null && tick > last.tick)) this.offsets.push({ tick: Math.max(pausedAt, last?.tick ?? pausedAt), offset, stands: time });
      } else if (!last || (tick > last.tick && (last.stands !== null || Math.abs(offset - last.offset) > 0.05))) this.offsets.push({ tick, offset, stands: null });
      if (this.offsets.length > 5000) this.offsets.splice(0, 1000);
    }
    if (tick !== null && (!this.newestTick || tick >= this.newestTick.tick)) this.newestTick = { tick, at };
    if (time === null) return;
    const run = this.runOf(time, tick);
    if (!this.newest || run >= this.newest.run) this.newest = { run, at };
  }

  /**
   * One `/sync` answer of the broadcast, received at `at`. Its `tick` is where the broadcast starts a new viewer and
   * `maxtick` the newest tick it holds. They are server ticks like the telemetry's (both keep counting through a pause),
   * so the gap is measured in ticks, with the telemetry's newest tick carried forward like `edge`.
   */
  broadcastSync(body: Record<string, unknown>, at: number) {
    const join = num(body.tick); const max = num(body.maxtick); const tps = num(body.tps) ?? TICKS_PER_SECOND;
    // `fragment` is the one starting at `tick`, each `keyframe_interval` seconds long: checked on 1,148 answers over six
    // recordings, every one on the same line of fragments.
    const fragment = num(body.fragment); const interval = num(body.keyframe_interval);
    if (join !== null && fragment !== null && interval !== null && interval > 0 && tps > 0) {
      this.fragments = { fragment, tick: join, ticks: interval * tps, tps };
      const u = this.unplaced;
      if (u) { this.unplaced = null; this.bufferLine(u.fragment, u.buffered, u.rate, u.at); }
    }
    if (join === null || !this.newestTick || tps <= 0) return;
    const tel = this.newestTick.tick + Math.min(this.o.maxExtrapolateSec ?? 5, Math.max(0, (at - this.newestTick.at) / 1000)) * tps;
    this.syncs.push({ joinSec: (join - tel) / tps, newestSec: max === null ? null : (max - tel) / tps, at });
    if (this.syncs.length > (this.o.samples ?? 5)) this.syncs.shift();
    this.lastJoinSec = (join - tel) / tps;
  }

  /** The client's start delay, from its "Compensating for delay of X seconds" console line. */
  clientDelay(sec: number) { if (Number.isFinite(sec) && sec >= 0) this.clientDelaySec = sec; }

  /**
   * One line from the client's console, if it is one of its playback lines (`PLAYBACK_BUFFER_RE`, `STREAM_STATE_RE`):
   * 'moving' when it placed the picture, 'stopped' when the stream stopped (the picture is then forgotten). Null for any
   * other line. The `CSVCMsg_UserCommands_t: command N` lines are not used: N is each player's own command count,
   * which restarts at 1 when they reconnect (OBSERVER.md §7). `coarse`: read from the client's log file, whose stamps
   * are whole seconds, so `at` is up to half a second off.
   */
  playbackLine(line: string, at: number, coarse = false): PlaybackLineKind | null {
    const b = PLAYBACK_BUFFER_RE.exec(line);
    if (b) { this.coarse = coarse; this.bufferLine(Number(b[1]), Number(b[3]), Number(b[2]), at); return 'moving'; }
    const s = STREAM_STATE_RE.exec(line);
    if (!s) return null;
    if (s[3] === 'Stop') { this.forgetPlayback(); return 'stopped'; }
    if (s[3] !== 'Delta Frames' && s[3] !== 'Before Delta Frames') return null;
    this.coarse = coarse; this.unplaced = null;
    this.picture = { tick: Number(s[1]), at, rate: 1 };
    this.playbackLines++;
    return 'moving';
  }

  /** A buffer line: fragment F, Y ticks buffered, playing at `rate`. Placed once a `/sync` answer says where F is. */
  private bufferLine(fragment: number, buffered: number, rate: number, at: number) {
    const f = this.fragments;
    if (!f) { this.unplaced = { fragment, buffered, rate, at }; return; }
    this.picture = { tick: f.tick + (fragment + BUFFER_FRAGMENT_OFFSET - f.fragment) * f.ticks - buffered, at, rate };
    this.playbackLines++;
  }

  /** Drops the picture the playback lines placed (the playback broke or stopped); the next line places it again. */
  forgetPlayback() { this.picture = null; this.unplaced = null; }

  /**
   * The picture's tick by the newest playback line, carried forward: at the line's rate for `PLAYBACK_RATE_HOLD_SEC`,
   * then at 1x, or after a rate of `PLAYBACK_STALL_RATE` or less, standing still `PLAYBACK_STALL_SEC` first.
   */
  pictureTick(now: number): number | null {
    const p = this.picture;
    if (!p) return null;
    const dt = Math.max(0, (now - p.at) / 1000);
    const played = p.rate <= PLAYBACK_STALL_RATE ? Math.max(0, dt - PLAYBACK_STALL_SEC)
      : p.rate * Math.min(dt, PLAYBACK_RATE_HOLD_SEC) + Math.max(0, dt - PLAYBACK_RATE_HOLD_SEC);
    return p.tick + played * (this.fragments?.tps ?? TICKS_PER_SECOND);
  }

  /**
   * True while the clock takes the client to be standing still after a slow buffer line, or just after: that pause is
   * inferred (`PLAYBACK_STALL_SEC`), so the picture may be a few seconds off either way.
   */
  pictureUnsure(now: number): boolean {
    const p = this.picture;
    return !!p && p.rate <= PLAYBACK_STALL_RATE && now - p.at <= (PLAYBACK_STALL_SEC + 2) * 1000;
  }

  /** True while the picture is placed by a line from the client's log file: up to about half a second off. */
  get pictureCoarse(): boolean { return this.picture !== null && this.coarse; }

  /** The lead by the client's playback lines, or null without one (or without telemetry to compare it with). */
  private playbackLead(now: number): number | null {
    const tick = this.pictureTick(now); const edge = this.edgeRun(now);
    return tick === null || edge === null || !this.offsets.length ? null : edge - tick / TICKS_PER_SECOND;
  }

  /** The estimated lead and what it rests on, or null with `estimate` off (see the module comment). */
  estimated(now: number): { sec: number; samples: number; basis: string } | null {
    if (!this.o.estimate) return null;
    const delay = this.clientDelaySec ?? CLIENT_DELAY_SEC;
    const delayText = `${delay.toFixed(1)} s the client ${this.clientDelaySec === null ? 'typically adds' : 'said it adds'}`;
    const gap = this.behindBroadcast(now);
    const join = gap?.joinSec ?? this.lastJoinSec;
    if (join === null) return { sec: DEFAULT_LEAD_SEC, samples: 0, basis: 'no /sync answer yet, so a typical delay' };
    return {
      sec: delay - join, samples: gap?.samples ?? 0,
      basis: `telemetry ${Math.abs(join).toFixed(1)} s ${join <= 0 ? 'ahead of' : 'behind'} where the broadcast starts a viewer${gap ? '' : ' (last /sync answer)'}, ${join <= 0 ? 'plus' : 'and'} the ${delayText}`,
    };
  }

  /** How far the telemetry trails the broadcast (the median of the recent `/sync` answers), or null without a recent one. */
  behindBroadcast(now: number): BroadcastGap | null {
    const fresh = this.syncs.filter((s) => now - s.at <= (this.o.syncStaleSec ?? 20) * 1000);
    if (!fresh.length) return null;
    const newest = fresh.map((s) => s.newestSec).filter((x): x is number => x !== null);
    return { joinSec: median(fresh.map((s) => s.joinSec)), newestSec: newest.length ? median(newest) : null, samples: fresh.length };
  }

  /** Seconds of ticks: a moment's own, or by its game time and the newest offset without one. */
  private runOf(time: number, tick: number | null): number { return tick !== null ? tick / TICKS_PER_SECOND : time - (this.offsets[this.offsets.length - 1]?.offset ?? 0); }
  private timeOfRun(run: number): number { return this.timeOfTick(run * TICKS_PER_SECOND) ?? run; }
  /** Seconds of ticks at the newest telemetry, carried forward in real time for up to `maxExtrapolateSec`. */
  private edgeRun(now: number): number | null {
    return this.newest && this.newest.run + Math.min(this.o.maxExtrapolateSec ?? 5, Math.max(0, (now - this.newest.at) / 1000));
  }

  /** A kill telemetry reported, for matching marks. */
  kill(time: number, at: number, tick: number | null = null) {
    this.kills.push({ time, run: this.runOf(time, tick), at });
    if (this.kills.length > 200) this.kills.shift();
  }

  /** The newest telemetry game time, carried forward in real time for up to `maxExtrapolateSec`. */
  edge(now: number): number | null { const run = this.edgeRun(now); return run === null ? null : this.timeOfRun(run); }

  private offsetAt(tick: number) {
    let lo = 0; let hi = this.offsets.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.offsets[mid]!.tick <= tick) lo = mid; else hi = mid - 1; }
    return this.offsets[lo];
  }

  /** Game time of a tick, with the offset in force at that tick (the newest one for ticks past the telemetry). It stands still in a pause. */
  timeOfTick(tick: number): number | null {
    const o = this.offsetAt(tick);
    if (!o) return null;
    // Before the pause the stream was joined in, too.
    return o.stands !== null && tick >= o.tick ? o.stands : o.stands !== null ? o.stands - (o.tick - tick) / TICKS_PER_SECOND : tick / TICKS_PER_SECOND + o.offset;
  }

  /** How long the game has been paused at a tick, in seconds; null while it's being played. */
  pausedAt(tick: number): number | null {
    const o = this.offsetAt(tick);
    return o && o.stands !== null && tick >= o.tick ? (tick - o.tick) / TICKS_PER_SECOND : null;
  }

  /** A "Tick: N. playcast:" line the client printed at `at`. Returns the lead it implies, in seconds. */
  consoleTick(tick: number, at: number): number | null {
    const edge = this.edgeRun(at);
    if (edge === null || !this.offsets.length) return null;
    const lead = edge - tick / TICKS_PER_SECOND;
    this.consoleLeads.push(lead);
    if (this.consoleLeads.length > (this.o.samples ?? 5)) this.consoleLeads.shift();
    this.lastConsoleAt = at; this.lastConsoleTick = tick;
    return lead;
  }

  /**
   * The operator saw a kill appear on the observer screen at `at`. It is matched to the kill telemetry received in the
   * window before, closest to the current lead when there is one, otherwise the newest. Returns the lead, or null when
   * no kill was received in the window.
   */
  mark(at: number): { leadSec: number; killTime: number } | null {
    const edge = this.edgeRun(at);
    if (edge === null) return null;
    const windowMs = (this.o.markWindowSec ?? 30) * 1000;
    const near = this.kills.filter((k) => k.at <= at && at - k.at <= windowMs);
    if (!near.length) return null;
    const known = this.lead(at)?.sec;
    const k = known === undefined ? near[near.length - 1]! : near.reduce((a, b) => (Math.abs(edge - b.run - known) < Math.abs(edge - a.run - known) ? b : a));
    const leadSec = edge - k.run;
    this.markLeads.push(leadSec);
    if (this.markLeads.length > (this.o.samples ?? 5)) this.markLeads.shift();
    this.manual = 'marks'; this.manualAt = at; this.trim = null;
    return { leadSec, killTime: k.time };
  }

  /** A fixed lead from the operator (null clears it), given at `at`. Replaces earlier marks. */
  setFixed(sec: number | null, at = Date.now()) {
    this.fixed = sec;
    this.markLeads = [];
    this.manual = sec === null ? null : 'fixed';
    this.manualAt = at; this.trim = null;
  }

  /**
   * The operator saw the cuts land `sec` seconds early (positive: the picture is further behind than the clock thinks)
   * or late (negative), and corrects the lead by that; null clears it. Corrections add up. One holds only while the lead
   * comes from the same source: an estimate's correction says nothing about a measurement. A mark or a fixed lead clears it.
   */
  nudge(sec: number | null, now: number): number | null {
    const lead = this.rawLead(now);
    if (sec === null || !lead) { this.trim = null; return null; }
    const total = Math.max(-NUDGE_MAX_SEC, Math.min(NUDGE_MAX_SEC, this.trimFor(lead.source) + sec));
    this.trim = total === 0 ? null : { sec: total, source: lead.source };
    return total;
  }

  private trimFor(source: SyncSource): number { return this.trim?.source === source ? this.trim.sec : 0; }
  /** The operator's correction in force now, in seconds (0: none). */
  trimmed(now: number): number { const l = this.rawLead(now); return l ? this.trimFor(l.source) : 0; }

  /** Drops the console's playback ticks (the operator resumed after a stall); fresh ones count again as they come. */
  forgetConsole() { this.consoleLeads = []; this.lastConsoleAt = null; this.lastConsoleTick = null; }

  consoleFresh(now: number) { return this.lastConsoleAt !== null && now - this.lastConsoleAt <= (this.o.consoleStaleSec ?? 10) * 1000; }

  /** Console tick lines were coming and have stopped: the client's playback has probably stalled. */
  consoleStalled(now: number) { return this.lastConsoleAt !== null && !this.consoleFresh(now); }

  /** The current lead, with the operator's correction, and where it came from; null when unknown. */
  lead(now: number): { sec: number; source: SyncSource; samples: number } | null {
    const l = this.rawLead(now);
    return l && { ...l, sec: l.sec + this.trimFor(l.source) };
  }

  private rawLead(now: number): { sec: number; source: SyncSource; samples: number } | null {
    if (this.consoleFresh(now) && this.consoleLeads.length) return { sec: median(this.consoleLeads), source: 'console', samples: this.consoleLeads.length };
    const playback = this.playbackLead(now);
    const manualNewer = this.manual !== null && this.picture !== null && this.manualAt > this.picture.at;
    if (playback !== null && !manualNewer) return { sec: playback, source: 'playback', samples: this.playbackLines };
    if (this.manual === 'fixed' && this.fixed !== null) return { sec: this.fixed, source: 'fixed', samples: 1 };
    if (this.manual === 'marks' && this.markLeads.length) return { sec: median(this.markLeads), source: 'marks', samples: this.markLeads.length };
    if (this.assumed !== null) return { sec: this.assumed, source: 'assumed', samples: 0 };
    const e = this.estimated(now);
    return e && { sec: e.sec, source: 'estimated', samples: e.samples };
  }

  /** The game time the client is showing now, or null when the lead or the telemetry is unknown. */
  clientTime(now: number): number | null { return this.shown(now)?.time ?? null; }

  /** What the client showed `backSec` ago: its game time, and how long the game had been paused by then (null: it was being played). */
  shown(now: number, backSec = 0): { time: number; pausedSec: number | null } | null {
    const lead = this.lead(now); const edge = this.edgeRun(now);
    if (lead === null || edge === null) return null;
    const run = edge - lead.sec - backSec;
    return { time: this.timeOfRun(run), pausedSec: this.pausedAt(run * TICKS_PER_SECOND) };
  }
}
