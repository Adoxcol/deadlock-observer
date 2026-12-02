import { TICKS_PER_SECOND } from './frames.js';

/**
 * Where the observer client's picture is, in telemetry game time (feasibility §5, gate G5).
 *
 * The client plays the broadcast, and live-events parses the same broadcast, so telemetry runs ahead of the picture
 * by a "lead" L that stays steady until the client stalls. The client shows game time `edge(now) − L`, where `edge` is
 * the newest telemetry game time, carried forward in real time for a few seconds between bursts.
 *
 * L comes from, best first:
 *  - console: "Tick: N. playcast:" lines the client prints (may need `tv_debug 1`; unverified). Measured all the time.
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
export type SyncSource = 'console' | 'marks' | 'fixed' | 'assumed' | 'estimated';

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
  /** Tick → game-time offsets as telemetry sent them (they change when the game pauses). */
  private offsets: Array<{ tick: number; offset: number }> = [];
  private newest: { time: number; at: number } | null = null;
  private newestTick: { tick: number; at: number } | null = null;
  private syncs: Array<{ joinSec: number; newestSec: number | null; at: number }> = [];
  private assumed: number | null;
  private kills: Array<{ time: number; at: number }> = [];
  private consoleLeads: number[] = [];
  private markLeads: number[] = [];
  private fixed: number | null;
  private manual: 'marks' | 'fixed' | null;
  /** The client's start delay from its console, when it printed one. */
  private clientDelaySec: number | null = null;
  /** The newest `/sync` gap, kept for the estimate after the answers stop. */
  private lastJoinSec: number | null = null;
  lastConsoleAt: number | null = null;
  lastConsoleTick: number | null = null;

  constructor(private o: SyncOptions = {}) {
    this.fixed = o.fixedLeadSec ?? null;
    this.manual = this.fixed === null ? null : 'fixed';
    this.assumed = o.assumedLeadSec ?? null;
  }

  /** One telemetry payload's tick and game time, received at `at`. */
  telemetry(tick: number | null, time: number | null, at: number) {
    if (tick !== null && time !== null) {
      const offset = time - tick / TICKS_PER_SECOND;
      const last = this.offsets[this.offsets.length - 1];
      if (!last || (tick > last.tick && Math.abs(offset - last.offset) > 0.05)) this.offsets.push({ tick, offset });
      if (this.offsets.length > 5000) this.offsets.splice(0, 1000);
    }
    if (tick !== null && (!this.newestTick || tick >= this.newestTick.tick)) this.newestTick = { tick, at };
    if (time !== null && (!this.newest || time >= this.newest.time)) this.newest = { time, at };
  }

  /**
   * One `/sync` answer of the broadcast, received at `at`. Its `tick` is where the broadcast starts a new viewer and
   * `maxtick` the newest tick it holds. They are server ticks like the telemetry's (both keep counting through a pause),
   * so the gap is measured in ticks, with the telemetry's newest tick carried forward like `edge`.
   */
  broadcastSync(body: Record<string, unknown>, at: number) {
    const join = num(body.tick); const max = num(body.maxtick); const tps = num(body.tps) ?? TICKS_PER_SECOND;
    if (join === null || !this.newestTick || tps <= 0) return;
    const tel = this.newestTick.tick + Math.min(this.o.maxExtrapolateSec ?? 5, Math.max(0, (at - this.newestTick.at) / 1000)) * tps;
    this.syncs.push({ joinSec: (join - tel) / tps, newestSec: max === null ? null : (max - tel) / tps, at });
    if (this.syncs.length > (this.o.samples ?? 5)) this.syncs.shift();
    this.lastJoinSec = (join - tel) / tps;
  }

  /** The client's start delay, from its "Compensating for delay of X seconds" console line. */
  clientDelay(sec: number) { if (Number.isFinite(sec) && sec >= 0) this.clientDelaySec = sec; }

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

  /** A kill telemetry reported, for matching marks. */
  kill(time: number, at: number) {
    this.kills.push({ time, at });
    if (this.kills.length > 200) this.kills.shift();
  }

  /** The newest telemetry game time, carried forward in real time for up to `maxExtrapolateSec`. */
  edge(now: number): number | null {
    if (!this.newest) return null;
    return this.newest.time + Math.min(this.o.maxExtrapolateSec ?? 5, Math.max(0, (now - this.newest.at) / 1000));
  }

  /** Game time of a tick, with the offset in force at that tick (the newest one for ticks past the telemetry). */
  timeOfTick(tick: number): number | null {
    if (!this.offsets.length) return null;
    let lo = 0; let hi = this.offsets.length - 1;
    if (tick < this.offsets[0]!.tick) return tick / TICKS_PER_SECOND + this.offsets[0]!.offset;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.offsets[mid]!.tick <= tick) lo = mid; else hi = mid - 1; }
    return tick / TICKS_PER_SECOND + this.offsets[lo]!.offset;
  }

  /** A "Tick: N. playcast:" line the client printed at `at`. Returns the lead it implies, in seconds. */
  consoleTick(tick: number, at: number): number | null {
    const time = this.timeOfTick(tick); const edge = this.edge(at);
    if (time === null || edge === null) return null;
    const lead = edge - time;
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
    const edge = this.edge(at);
    if (edge === null) return null;
    const windowMs = (this.o.markWindowSec ?? 30) * 1000;
    const near = this.kills.filter((k) => k.at <= at && at - k.at <= windowMs);
    if (!near.length) return null;
    const known = this.lead(at)?.sec;
    const k = known === undefined ? near[near.length - 1]! : near.reduce((a, b) => (Math.abs(edge - b.time - known) < Math.abs(edge - a.time - known) ? b : a));
    const leadSec = edge - k.time;
    this.markLeads.push(leadSec);
    if (this.markLeads.length > (this.o.samples ?? 5)) this.markLeads.shift();
    this.manual = 'marks';
    return { leadSec, killTime: k.time };
  }

  /** A fixed lead from the operator (null clears it). Replaces earlier marks. */
  setFixed(sec: number | null) {
    this.fixed = sec;
    this.markLeads = [];
    this.manual = sec === null ? null : 'fixed';
  }

  /** Drops the console's playback ticks (the operator resumed after a stall); fresh ones count again as they come. */
  forgetConsole() { this.consoleLeads = []; this.lastConsoleAt = null; this.lastConsoleTick = null; }

  consoleFresh(now: number) { return this.lastConsoleAt !== null && now - this.lastConsoleAt <= (this.o.consoleStaleSec ?? 10) * 1000; }

  /** Console tick lines were coming and have stopped: the client's playback has probably stalled. */
  consoleStalled(now: number) { return this.lastConsoleAt !== null && !this.consoleFresh(now); }

  /** The current lead and where it came from, or null when unknown. */
  lead(now: number): { sec: number; source: SyncSource; samples: number } | null {
    if (this.consoleFresh(now) && this.consoleLeads.length) return { sec: median(this.consoleLeads), source: 'console', samples: this.consoleLeads.length };
    if (this.manual === 'fixed' && this.fixed !== null) return { sec: this.fixed, source: 'fixed', samples: 1 };
    if (this.manual === 'marks' && this.markLeads.length) return { sec: median(this.markLeads), source: 'marks', samples: this.markLeads.length };
    if (this.assumed !== null) return { sec: this.assumed, source: 'assumed', samples: 0 };
    const e = this.estimated(now);
    return e && { sec: e.sec, source: 'estimated', samples: e.samples };
  }

  /** The game time the client is showing now, or null when the lead or the telemetry is unknown. */
  clientTime(now: number): number | null {
    const lead = this.lead(now); const edge = this.edge(now);
    return lead === null || edge === null ? null : edge - lead.sec;
  }
}
