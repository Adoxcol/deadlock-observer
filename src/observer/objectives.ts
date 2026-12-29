import { readSse } from '../live/sse.js';
import { TICKS_PER_SECOND } from './frames.js';
import type { Side } from './show.js';

/**
 * Who won what, for the stream overlay: the Rejuvenator, the Rift, the Soul Urn and the bosses. live-events doesn't say
 * who won the first three, so this reads deadlock-api's live SQL endpoint on the same public broadcast
 * (docs/API_FEASIBILITY.md has the evidence). Its rows carry the broadcast's own ticks, the ones live-events uses, and
 * arrive ahead of the picture too, so nothing here is shown before the picture's tick reaches it. The camera never uses
 * it, and without it the overlay only lacks the pop-ups and the Rejuvenator's marker.
 */

export type ObjectiveKind = 'rejuv' | 'steal' | 'midboss' | 'rift' | 'urn' | 'guardian' | 'walker' | 'base' | 'shrine' | 'patron';
export type ObjectiveSource = 'rules' | 'boss' | 'rejuv' | 'urn';

/** Player controllers are entity `userid` + 1. */
interface ObjectiveEvent { tick: number; kind: ObjectiveKind; team: number | null; controller: number | null }
interface Rules { tick: number; amber: number; sapphire: number; amberEnd: number | null; sapphireEnd: number | null; rift: number | null; riftAt: number | null }

/** `team`: who won it; null for the Mid-Boss, whose Rejuvenator is still to be picked up. `count`: how many at once. */
export interface Popup { id: string; kind: ObjectiveKind; team: number | null; count: number }
interface Won extends Popup { tick: number; last: number; controller: number | null }
/** `left`: seconds until it runs out, when known. */
export interface Rejuv { count: number; left: number | null }

/** `CurrencyChangedEvent.currency_source` of the urn's payout. */
const URN_SOURCE = 33;
const SQL: Record<ObjectiveSource, string> = {
  rules: ['SELECT tick', ...([['m_iAmberRejuvCount', 'amber'], ['m_iSapphireRejuvCount', 'sapphire'], ['m_tAmberRejuvExpireTime', 'amber_end'], ['m_tSapphireRejuvExpireTime', 'sapphire_end'],
    ['m_nKothScoringTeam', 'rift'], ['m_timeKothScoring', 'rift_at'], ['m_flGameStartTime', 'start']].map(([f, as]) => `"m_pGameRules__${f}" AS ${as}`))].join(', ') + ' FROM CCitadelGameRulesProxy',
  boss: 'SELECT tick, objective_team, entity_killed_class, entity_killed FROM BossKilledEvent',
  rejuv: 'SELECT tick, killing_team, user_team, event_type, player_pawn FROM RejuvStatusEvent',
  urn: `SELECT tick, userid, delta FROM CurrencyChangedEvent WHERE currency_source = ${URN_SOURCE}`,
};

/** `BossKilledEvent.entity_killed_class`, matched against three matches' official results. */
const BOSS: Record<number, ObjectiveKind> = { 5: 'guardian', 8: 'midboss', 28: 'shrine', 29: 'walker', 30: 'base', 31: 'patron' };
const REJUV_PICKUP = 4;

/** A pop-up stays this long. */
export const POPUP_SEC = 7;
/** Wins of one kind by one team this close together are one pop-up: rejuv pickups, a lane's two base guardians, the urn's ten payments. */
const GROUP_SEC = 10;
const MAX_POPUPS = 3;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const side = (v: unknown): 2 | 3 | null => (v === 2 || v === 3 ? v : null);

export class ObjectiveLog {
  private rules: Rules[] = [];
  private events: ObjectiveEvent[] = [];
  private seen = new Set<string>();
  /** The next rules row only says how things stand: after a hole nobody knows when a Rift was won. */
  private baseline = true;

  /** A stream (re)started. */
  restart(source: ObjectiveSource) { if (source === 'rules') this.baseline = true; }

  add(source: ObjectiveSource, row: Record<string, unknown>) {
    const tick = num(row.tick);
    if (tick === null) return;
    if (source === 'rules') { this.addRules(tick, row); return; }
    // A stream that starts again can repeat rows.
    const key = `${source}:${JSON.stringify(row)}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const push = (kind: ObjectiveKind, team: number | null, controller: number | null = null) => this.push({ tick, kind, team, controller });
    if (source === 'boss') {
      const kind = BOSS[num(row.entity_killed_class) ?? -1]; const loser = side(row.objective_team);
      if (kind === 'midboss') push(kind, null); else if (kind && loser) push(kind, 5 - loser);
    } else if (source === 'rejuv') {
      const team = side(row.user_team); const killer = side(row.killing_team);
      if (row.event_type === REJUV_PICKUP && team) push(killer !== null && killer !== team ? 'steal' : 'rejuv', team);
    } else {
      const user = num(row.userid);
      if (user !== null && user >= 0 && (num(row.delta) ?? 0) > 0) push('urn', null, user + 1);
    }
  }

  private addRules(tick: number, row: Record<string, unknown>) {
    const last = this.rules[this.rules.length - 1];
    if (last && tick <= last.tick) return;
    const start = num(row.start);
    // On game time, like the heroes: the game's clock less the match's start.
    const end = (v: unknown) => { const t = num(v); return t === null || start === null || t <= 0 ? null : t - start; };
    const next: Rules = { tick, amber: num(row.amber) ?? 0, sapphire: num(row.sapphire) ?? 0, amberEnd: end(row.amber_end), sapphireEnd: end(row.sapphire_end), rift: side(row.rift), riftAt: num(row.rift_at) };
    // The winner stays set until the next Rift, so a win is a new scoring time.
    if (last && !this.baseline && next.rift !== null && next.riftAt !== null && next.riftAt > 0 && next.riftAt !== last.riftAt) this.push({ tick, kind: 'rift', team: next.rift, controller: null });
    this.baseline = false;
    this.rules.push(next);
  }

  private push(e: ObjectiveEvent) {
    let i = this.events.length;
    while (i > 0 && this.events[i - 1]!.tick > e.tick) i--;
    this.events.splice(i, 0, e);
  }

  /** Each team's Rejuvenator charges at the moment `tick`, game time `time`; null for a team without one. */
  rejuv(tick: number, time: number): { amber: Rejuv | null; sapphire: Rejuv | null } {
    let r: Rules | undefined;
    for (let i = this.rules.length - 1; i >= 0 && !r; i--) if (this.rules[i]!.tick <= tick) r = this.rules[i];
    const of = (count: number, end: number | null) => (count > 0 && (end === null || end > time) ? { count, left: end === null ? null : end - time } : null);
    return { amber: r ? of(r.amber, r.amberEnd) : null, sapphire: r ? of(r.sapphire, r.sapphireEnd) : null };
  }

  /** Whose attack brought the Patron down, and when; null before that. */
  patron(tick: number): { tick: number; team: number } | null {
    for (const e of this.events) if (e.kind === 'patron' && e.team !== null && e.tick <= tick) return { tick: e.tick, team: e.team };
    return null;
  }

  /** The wins to show at `tick`, newest first. `teamOf`: the team of a player's controller. */
  popups(tick: number, teamOf: (controller: number) => number | null): Popup[] {
    return this.won(tick, teamOf).filter((g) => tick - g.last <= POPUP_SEC * TICKS_PER_SECOND).sort((a, b) => b.last - a.last).slice(0, MAX_POPUPS)
      .map(({ id, kind, team, count }) => ({ id, kind, team, count }));
  }

  /** Every win up to `tick`, oldest first, those that belong together as one. `tick`: when it began. */
  won(tick: number, teamOf: (controller: number) => number | null): Won[] {
    const groups: Won[] = [];
    for (const e of this.events) {
      if (e.tick > tick) break;
      const team = e.controller === null ? e.team : teamOf(e.controller);
      if (e.controller !== null && team === null) continue;
      const g = groups.filter((x) => x.kind === e.kind && x.team === team).pop();
      if (g && e.tick - g.last <= GROUP_SEC * TICKS_PER_SECOND) { g.last = e.tick; if (e.kind !== 'urn') g.count++; }
      else groups.push({ id: `${e.kind}-${team}-${e.tick}`, kind: e.kind, team, count: 1, tick: e.tick, last: e.tick, controller: e.controller });
    }
    return groups;
  }

  /** When each team had the Rejuvenator, up to `tick`, in ticks. `until`: the game time it ran out at, when known. */
  rejuvSpans(tick: number): Array<{ side: Side; from: number; to: number; until: number | null }> {
    return (['amber', 'sapphire'] as const).flatMap((side) => {
      const spans: Array<{ side: Side; from: number; to: number; until: number | null }> = []; let open = false;
      for (const r of this.rules) {
        if (r.tick > tick) break;
        const has = r[side] > 0;
        if (has && !open) spans.push({ side, from: r.tick, to: tick, until: null });
        const now = spans[spans.length - 1];
        if (has) now!.until = r[`${side}End`]; else if (open) now!.to = r.tick;
        open = has;
      }
      return spans;
    });
  }
}

export interface ObjectiveFeedOptions {
  apiUrl: string; broadcastUrl: string; into: ObjectiveLog; signal: AbortSignal;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** Waits between tries, in ms. The endpoint takes 20 requests a minute, and one try is four. */
  waits?: number[];
}

/** Reads the four streams until the match ends or `signal` aborts. Never throws: the overlay works without it. */
export async function readObjectives(o: ObjectiveFeedOptions): Promise<void> {
  const f = o.fetchImpl ?? fetch; const waits = o.waits ?? [15_000, 30_000, 60_000];
  let told = false;
  const read = async (source: ObjectiveSource) => {
    for (let failures = 0; !o.signal.aborted;) {
      let ended = false; let why = 'the stream closed';
      try {
        const q = new URLSearchParams({ query: SQL[source], broadcast_url: o.broadcastUrl });
        const res = await f(`${o.apiUrl.replace(/\/$/, '')}/v1/matches/demo/live/query?${q.toString()}`, { signal: o.signal, headers: { Accept: 'text/event-stream' } });
        if (!res.ok || !res.body) {
          await res.body?.cancel();
          why = `deadlock-api answered ${res.status}`;
          // It won't take this query later either.
          if (res.status === 400 || res.status === 404) ended = true;
        } else {
          o.into.restart(source);
          await readSse(res.body as unknown as AsyncIterable<Uint8Array>, (name, data) => {
            if (name === 'end') { ended = true; why = ''; return; }
            if (name === 'error') { why = data.slice(0, 200); return; }
            let row: unknown;
            try { row = JSON.parse(data); } catch { return; }
            // Without a tick it's a note, such as "Broadcast relay not ready yet".
            if (row && typeof row === 'object' && 'tick' in row) { failures = 0; o.into.add(source, row as Record<string, unknown>); }
          });
        }
      } catch (e) { why = (e as Error).message; }
      if (o.signal.aborted) return;
      if (why && !told) { told = true; o.log(`overlay: objective wins (${source}) stopped: ${why}. ${ended ? 'They stay off this match.' : 'Trying again; the rest of the overlay goes on.'}`); }
      if (ended) return;
      const wait = waits[Math.min(failures++, waits.length - 1)]!;
      await new Promise<void>((done) => {
        const stop = () => { clearTimeout(t); done(); };
        const t = setTimeout(() => { o.signal.removeEventListener('abort', stop); done(); }, wait);
        o.signal.addEventListener('abort', stop, { once: true });
      });
    }
  };
  await Promise.all((Object.keys(SQL) as ObjectiveSource[]).map(read));
}
