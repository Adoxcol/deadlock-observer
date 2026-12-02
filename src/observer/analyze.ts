import { parseEntityEventName } from '../live/normalize.js';
import type { RecordedLine } from '../live/recording.js';

/**
 * Smart Observer Phase 0: turns a raw live-events recording (and optionally a probe log from the
 * observer PC) into the evidence the feasibility gates need. Everything reported here is computed from
 * the recorded data; nothing is estimated from assumptions. Missing data is reported as missing.
 */

/** One line of a probe log (`probe-*.ndjson`). */
export interface ProbeLine { t: number; k: 'out' | 'cmd' | 'mark' | 'walk' | 'url' | 'info'; v: string; n?: number }
/** "Source `name` showed game clock `gameSec` at wall time `wallMs`." */
export interface Anchor { name: string; wallMs: number; gameSec: number }

export const OBJECTIVE_TYPES = new Set(['trooper_boss', 'destroyable_building', 'boss_tier2', 'boss_tier3', 'mid_boss', 'trooper_barrack_boss', 'base_defense_sentry', 'shielded_sentry']);
/** Engine string: "%.2f, Tick: %d. playcast: Play delta Fragment %d". Printed by the playcast client; may need `tv_debug 1` (unverified). */
export const PLAYCAST_TICK_RE = /Tick:\s*(\d+)\.\s*playcast:/;
/** Hosts live-events accepts as broadcast URLs. */
export const BROADCAST_URL_RE = /https?:\/\/[^\s"'<>]*(?:steamcontent\.com|valve\.net)[^\s"'<>]*/gi;

const CONTROLLER_FIELDS = ['player_slot', 'steam_name', 'steam_id', 'team', 'hero_id', 'assigned_lane', 'pawn', 'kills', 'deaths', 'assists', 'net_worth'] as const;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const vec3 = (v: unknown): [number, number, number] | null => (Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((x) => typeof x === 'number' && Number.isFinite(x)) ? [v[0], v[1], v[2]] as [number, number, number] : null);

export function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q; const lo = Math.floor(i); const hi = Math.ceil(i);
  return s[lo]! + (s[hi]! - s[lo]!) * (i - lo);
}
const median = (xs: number[]) => quantile(xs, 0.5);
const round = (v: number | null, d = 2) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);
/** Least-squares slope of y over x; null with fewer than 3 points or no x spread. */
function slope(points: Array<[number, number]>): number | null {
  if (points.length < 3) return null;
  const mx = points.reduce((a, p) => a + p[0], 0) / points.length; const my = points.reduce((a, p) => a + p[1], 0) / points.length;
  let sxx = 0; let sxy = 0;
  for (const [x, y] of points) { sxx += (x - mx) ** 2; sxy += (x - mx) * (y - my); }
  return sxx === 0 ? null : sxy / sxx;
}
/** First entry with key >= k in a list sorted by key. */
function firstAtOrAfter(list: Array<[number, number]>, k: number): [number, number] | null {
  let lo = 0; let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]![0] < k) lo = mid + 1; else hi = mid; }
  return list[lo] ?? null;
}
/** Last entry with value (index 1) <= v in a list whose values are non-decreasing. */
function lastAtOrBefore(list: Array<[number, number]>, v: number): [number, number] | null {
  let lo = 0; let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]![1] <= v) lo = mid + 1; else hi = mid; }
  return lo > 0 ? list[lo - 1]! : null;
}

export function gameClock(sec: number | null): string {
  if (sec === null) return '?';
  const neg = sec < 0; const s = Math.floor(Math.abs(sec));
  return `${neg ? '-' : ''}${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
/** Parses "mm:ss", "h:mm:ss" or plain seconds. */
export function parseGameClock(s: string): number | null {
  const t = s.trim(); if (!t) return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  const neg = t.startsWith('-'); const parts = t.replace(/^-/, '').split(':').map(Number);
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !Number.isFinite(p))) return null;
  const v = parts.reduce((a, p) => a * 60 + p, 0);
  return neg ? -v : v;
}
/** Parses `name@<ISO wall time>=<game clock>`, e.g. `lobby@2026-11-26T14:03:10.500+06:00=12:34`. */
export function parseAnchor(s: string): Anchor | null {
  const m = /^([^@]+)@(.+)=([^=]+)$/.exec(s.trim());
  if (!m) return null;
  const wallMs = Date.parse(m[2]!); const gameSec = parseGameClock(m[3]!);
  return Number.isFinite(wallMs) && gameSec !== null ? { name: m[1]!.trim(), wallMs, gameSec } : null;
}

interface ObjectiveAcc { type: string; entityIndex: number; team: number | null; lane: number | null; maxHealth: number | null; position: [number, number, number] | null; firstTick: number | null; lastHealth: number | null; zeroHealthTick: number | null; removedTick: number | null; removedAs: string | null }
interface KillAcc { tick: number | null; gameTime: number | null; t: number; rawVictim: number | null; rawAttacker: number | null; firstBlood: boolean }

export interface Analysis {
  meta: Record<string, unknown> | null;
  span: { firstAt: string | null; lastAt: string | null; durationSec: number | null; events: number; eventsPerSec: number | null };
  counts: Array<{ name: string; count: number }>;
  naming: { presentTense: number; pastTense: number; verdict: string };
  envelope: { total: number; withTick: number; withGameTime: number; withEventType: number };
  stream: { endEvent: boolean; reconnects: number; upstreamErrors: string[]; firstTick: number | null; lastTick: number | null; firstGameTime: number | null; lastGameTime: number | null; ticksPerGameSecond: number | null; wallSecPerGameSec: number | null };
  bursts: { count: number; intervalMedianSec: number | null; intervalP90Sec: number | null; ticksPerBurstMedian: number | null };
  players: Array<{ controller: number; pawn: number | null; slot: number | null; name: string | null; steamId: string | null; team: number | null; heroId: number | null; lane: number | null; kills: number | null; deaths: number | null; assists: number | null; netWorth: number | null }>;
  kills: Array<{ tick: number | null; gameTime: number | null; receivedAt: string; victim: string; attacker: string; firstBlood: boolean }>;
  objectives: ObjectiveAcc[];
  pawnBounds: { min: [number, number, number]; max: [number, number, number]; samples: number } | null;
  combatLog: { entries: number; bulk: number; sampleKeys: string[] | null };
  sync: { samples: number; statuses: Record<string, number>; fields: Record<string, { n: number; min: number; median: number; max: number }>; text: Record<string, string> } | null;
  timing: {
    anchors: Array<{ name: string; gameClock: string; wallAt: string; telemetryAt: string | null; offsetSec: number | null }>;
    marks: Array<{ at: string; label: string; killAt: string | null; killClock: string | null; offsetSec: number | null }>;
    markOffsetMedianSec: number | null;
    playcast: { samples: number; leadMedianSec: number | null; leadP10Sec: number | null; leadP90Sec: number | null; driftSecPerMin: number | null; unmatched: number } | null;
    probeActions: Array<{ at: string; kind: string; text: string; telemetryClock: string | null }>;
    broadcastUrls: string[];
  };
}

/** Streams a recording in once; memory grows with ticks and entities, not with event count. */
export class RecordingAnalyzer {
  private meta: Record<string, unknown> | null = null;
  private firstAt: number | null = null; private lastAt: number | null = null;
  private total = 0;
  private counts = new Map<string, number>();
  private env = { withTick: 0, withGameTime: 0, withEventType: 0 };
  private endEvent = false; private reconnects = 0; private upstreamErrors: string[] = [];
  private tickReceipts: Array<[number, number]> = []; private maxTick = -Infinity; private firstTick: number | null = null;
  private gtReceipts: Array<[number, number]> = []; private maxGt = -Infinity; private firstGt: number | null = null;
  private tickGt: Array<[number, number]> = [];
  private lastT: number | null = null; private burstStarts: number[] = []; private burstTickAdv: number[] = []; private burstMaxTick: number | null = null; private prevBurstMaxTick: number | null = null;
  private players = new Map<number, Record<string, unknown>>();
  private pawnToCtrl = new Map<number, number>();
  private bounds: { min: [number, number, number]; max: [number, number, number]; samples: number } | null = null;
  private kills: KillAcc[] = [];
  private objectives = new Map<string, ObjectiveAcc>();
  private combat = { entries: 0, bulk: 0, sampleKeys: null as string[] | null };
  private syncs: Array<{ status: string; body: Record<string, unknown> }> = [];

  add(l: RecordedLine): void {
    if (l.e.startsWith('_')) { this.note(l); return; }
    const d = obj(l.d);
    this.total++;
    this.counts.set(l.e, (this.counts.get(l.e) ?? 0) + 1);
    this.firstAt ??= l.t; this.lastAt = l.t;
    const tick = num(d.tick); const gt = num(d.game_time);
    if (tick !== null) this.env.withTick++;
    if (gt !== null) this.env.withGameTime++;
    if (typeof d.event_type === 'string') this.env.withEventType++;

    if (this.lastT === null || l.t - this.lastT > 250) {
      if (this.burstMaxTick !== null && this.prevBurstMaxTick !== null) this.burstTickAdv.push(this.burstMaxTick - this.prevBurstMaxTick);
      if (this.burstMaxTick !== null) this.prevBurstMaxTick = this.burstMaxTick;
      this.burstStarts.push(l.t); this.burstMaxTick = null;
    }
    this.lastT = l.t;
    if (tick !== null) {
      this.burstMaxTick = Math.max(this.burstMaxTick ?? tick, tick);
      this.firstTick ??= tick;
      if (tick > this.maxTick) { this.maxTick = tick; this.tickReceipts.push([tick, l.t]); }
    }
    if (gt !== null) {
      this.firstGt ??= gt;
      if (gt > this.maxGt) { this.maxGt = gt; this.gtReceipts.push([gt, l.t]); }
    }
    if (tick !== null && gt !== null) {
      const last = this.tickGt.at(-1);
      if (!last || tick - last[0] >= 64) this.tickGt.push([tick, gt]);
    }

    if (l.e === 'end') this.endEvent = true;
    else if (l.e === 'error') this.upstreamErrors.push(JSON.stringify(l.d).slice(0, 300));
    else if (l.e === 'hero_killed') {
      this.kills.push({ tick, gameTime: gt, t: l.t, rawVictim: num(d.entindex_victim) ?? num(d.victim), rawAttacker: num(d.entindex_attacker) ?? num(d.attacker), firstBlood: d.first_blood === true });
    } else if (l.e === 'combat_log_entry') { this.combat.entries++; this.combat.sampleKeys ??= Object.keys(d); }
    else if (l.e === 'combat_log_bulk_data') this.combat.bulk++;

    const ent = parseEntityEventName(l.e);
    const idx = num(d.entity_index);
    if (!ent || idx === null) return;
    if (ent.type === 'player_controller') {
      const p = this.players.get(idx) ?? {};
      for (const f of CONTROLLER_FIELDS) if (d[f] !== undefined && d[f] !== null) p[f] = d[f];
      this.players.set(idx, p);
    } else if (ent.type === 'player_pawn') {
      const ctrl = num(d.controller);
      if (ctrl !== null) this.pawnToCtrl.set(idx, ctrl);
      const pos = vec3(d.position);
      if (pos) {
        const b = this.bounds ??= { min: [...pos], max: [...pos], samples: 0 };
        for (let i = 0; i < 3; i++) { b.min[i] = Math.min(b.min[i]!, pos[i]!); b.max[i] = Math.max(b.max[i]!, pos[i]!); }
        b.samples++;
      }
    } else if (OBJECTIVE_TYPES.has(ent.type)) {
      const key = `${ent.type}:${idx}`;
      const o = this.objectives.get(key) ?? { type: ent.type, entityIndex: idx, team: null, lane: null, maxHealth: null, position: null, firstTick: tick, lastHealth: null, zeroHealthTick: null, removedTick: null, removedAs: null };
      o.team = num(d.team) ?? o.team; o.lane = num(d.lane) ?? o.lane; o.maxHealth = num(d.max_health) ?? o.maxHealth;
      o.position ??= vec3(d.position);
      const hp = num(d.health);
      if (hp !== null) { o.lastHealth = hp; if (hp <= 0 && o.zeroHealthTick === null) o.zeroHealthTick = tick; }
      if ((ent.delta === 'deleted' || ent.delta === 'left') && o.removedTick === null) { o.removedTick = tick; o.removedAs = ent.delta; }
      this.objectives.set(key, o);
    }
  }

  private note(l: RecordedLine) {
    const d = obj(l.d);
    if (l.e === '_meta') this.meta ??= d;
    else if (l.e === '_reconnect') this.reconnects++;
    else if (l.e === '_sync') this.syncs.push({ status: String(d.status ?? '?'), body: obj(d.body) });
  }

  private receiptForTick(t: number) { return firstAtOrAfter(this.tickReceipts, t)?.[1] ?? null; }
  private receiptForGameTime(g: number) { return firstAtOrAfter(this.gtReceipts, g)?.[1] ?? null; }
  private gameTimeAtWall(w: number) { return lastAtOrBefore(this.gtReceipts, w)?.[0] ?? null; }
  private label(raw: number | null): string {
    if (raw === null) return '?';
    const ctrl = this.pawnToCtrl.get(raw)
      ?? [...this.players.entries()].find(([, p]) => p.pawn === raw)?.[0]
      ?? (this.players.has(raw) ? raw : null);
    if (ctrl === null) return `entity ${raw} (not a known hero)`;
    const p = this.players.get(ctrl) ?? {};
    return `${typeof p.steam_name === 'string' ? p.steam_name : `controller ${ctrl}`} (hero ${String(p.hero_id ?? '?')}, slot ${String(p.player_slot ?? '?')})`;
  }

  finish(opts: { anchors?: Anchor[]; probe?: ProbeLine[]; markWindowSec?: number } = {}): Analysis {
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    const duration = this.firstAt !== null && this.lastAt !== null ? (this.lastAt - this.firstAt) / 1000 : null;
    let present = 0; let past = 0;
    for (const [name, c] of this.counts) {
      if (/_entity_(create|update|delete|leave)$/.test(name)) present += c;
      else if (/_entity_(created|updated|deleted)$/.test(name)) past += c;
    }
    const verdict = present + past === 0 ? 'no entity events recorded'
      : past === 0 ? 'upstream uses present tense (_entity_update); README names are not what is sent'
        : present === 0 ? 'upstream uses past tense (_entity_updated), as its README says' : 'both spellings seen';

    const tickRates: number[] = [];
    for (let i = 1; i < this.tickGt.length; i++) {
      const [t0, g0] = this.tickGt[i - 1]!; const [t1, g1] = this.tickGt[i]!;
      if (g1 - g0 > 0.5) tickRates.push((t1 - t0) / (g1 - g0));
    }
    const wallRates: number[] = [];
    let prev: [number, number] | null = null;
    for (const e of this.gtReceipts) {
      if (!prev) { prev = e; continue; }
      if (e[0] - prev[0] >= 10) { wallRates.push((e[1] - prev[1]) / 1000 / (e[0] - prev[0])); prev = e; }
    }
    const intervals = this.burstStarts.slice(1).map((s, i) => (s - this.burstStarts[i]!) / 1000);

    const players = [...this.players.entries()].map(([controller, p]) => {
      const pawn = [...this.pawnToCtrl.entries()].find(([, c]) => c === controller)?.[0] ?? num(p.pawn);
      return {
        controller, pawn, slot: num(p.player_slot), name: typeof p.steam_name === 'string' ? p.steam_name : null,
        steamId: p.steam_id === undefined ? null : String(p.steam_id), team: num(p.team), heroId: num(p.hero_id), lane: num(p.assigned_lane),
        kills: num(p.kills), deaths: num(p.deaths), assists: num(p.assists), netWorth: num(p.net_worth),
      };
    }).sort((a, b) => (a.team ?? 99) - (b.team ?? 99) || (a.slot ?? 99) - (b.slot ?? 99));

    let sync: Analysis['sync'] = null;
    if (this.syncs.length) {
      const statuses: Record<string, number> = {}; const nums = new Map<string, number[]>(); const text: Record<string, string> = {};
      for (const s of this.syncs) {
        statuses[s.status] = (statuses[s.status] ?? 0) + 1;
        for (const [k, v] of Object.entries(s.body)) {
          if (typeof v === 'number' && Number.isFinite(v)) nums.set(k, [...(nums.get(k) ?? []), v]);
          else if (typeof v === 'string' || typeof v === 'boolean') text[k] = String(v);
        }
      }
      const fields: Record<string, { n: number; min: number; median: number; max: number }> = {};
      for (const [k, xs] of nums) fields[k] = { n: xs.length, min: Math.min(...xs), median: median(xs)!, max: Math.max(...xs) };
      sync = { samples: this.syncs.length, statuses, fields, text };
    }

    // ---- timing (G5) ----
    const anchors = (opts.anchors ?? []).map((a) => {
      const tel = this.receiptForGameTime(a.gameSec);
      return { name: a.name, gameClock: gameClock(a.gameSec), wallAt: new Date(a.wallMs).toISOString(), telemetryAt: iso(tel), offsetSec: tel === null ? null : round((a.wallMs - tel) / 1000) };
    });
    const probe = opts.probe ?? [];
    const windowMs = (opts.markWindowSec ?? 30) * 1000;
    const marks = probe.filter((p) => p.k === 'mark' && (!p.v || /kill/i.test(p.v))).map((m) => {
      let best: KillAcc | null = null;
      for (const k of this.kills) if (Math.abs(m.t - k.t) <= windowMs && (!best || Math.abs(m.t - k.t) < Math.abs(m.t - best.t))) best = k;
      return { at: new Date(m.t).toISOString(), label: m.v, killAt: best ? new Date(best.t).toISOString() : null, killClock: best ? gameClock(best.gameTime) : null, offsetSec: best ? round((m.t - best.t) / 1000) : null };
    });
    const markOffsets = marks.map((m) => m.offsetSec).filter((x): x is number => x !== null);
    const leads: Array<[number, number]> = []; let unmatched = 0;
    for (const p of probe) {
      if (p.k !== 'out') continue;
      const m = PLAYCAST_TICK_RE.exec(p.v); if (!m) continue;
      const tel = this.receiptForTick(Number(m[1]));
      if (tel === null) { unmatched++; continue; }
      leads.push([p.t, (p.t - tel) / 1000]);
    }
    const leadVals = leads.map((x) => x[1]);
    const drift = slope(leads.map(([t, l]) => [t / 60_000, l]));
    const playcast = leads.length || unmatched ? { samples: leads.length, leadMedianSec: round(median(leadVals)), leadP10Sec: round(quantile(leadVals, 0.1)), leadP90Sec: round(quantile(leadVals, 0.9)), driftSecPerMin: round(drift, 3), unmatched } : null;
    const probeActions = probe.filter((p) => p.k === 'mark' || p.k === 'walk' || p.k === 'cmd').map((p) => ({ at: new Date(p.t).toISOString(), kind: p.k, text: p.k === 'walk' ? `spec_player ${String(p.n ?? p.v)}` : p.v, telemetryClock: (() => { const g = this.gameTimeAtWall(p.t); return g === null ? null : gameClock(g); })() }));
    const broadcastUrls = [...new Set(probe.filter((p) => p.k === 'url').map((p) => p.v))];

    return {
      meta: this.meta,
      span: { firstAt: iso(this.firstAt), lastAt: iso(this.lastAt), durationSec: round(duration, 1), events: this.total, eventsPerSec: duration ? round(this.total / duration, 1) : null },
      counts: [...this.counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      naming: { presentTense: present, pastTense: past, verdict },
      envelope: { total: this.total, ...this.env },
      stream: {
        endEvent: this.endEvent, reconnects: this.reconnects, upstreamErrors: this.upstreamErrors.slice(0, 10),
        firstTick: this.firstTick, lastTick: Number.isFinite(this.maxTick) ? this.maxTick : null,
        firstGameTime: this.firstGt, lastGameTime: Number.isFinite(this.maxGt) ? this.maxGt : null,
        ticksPerGameSecond: round(median(tickRates), 1), wallSecPerGameSec: round(median(wallRates), 3),
      },
      bursts: { count: this.burstStarts.length, intervalMedianSec: round(median(intervals)), intervalP90Sec: round(quantile(intervals, 0.9)), ticksPerBurstMedian: round(median(this.burstTickAdv), 0) },
      players,
      kills: this.kills.map((k) => ({ tick: k.tick, gameTime: k.gameTime, receivedAt: new Date(k.t).toISOString(), victim: this.label(k.rawVictim), attacker: this.label(k.rawAttacker), firstBlood: k.firstBlood })),
      objectives: [...this.objectives.values()].sort((a, b) => (a.firstTick ?? 0) - (b.firstTick ?? 0)),
      pawnBounds: this.bounds,
      combatLog: this.combat,
      sync,
      timing: { anchors, marks, markOffsetMedianSec: round(median(markOffsets)), playcast, probeActions, broadcastUrls },
    };
  }
}

export async function analyzeLines(lines: AsyncIterable<RecordedLine> | Iterable<RecordedLine>, opts: Parameters<RecordingAnalyzer['finish']>[0] = {}): Promise<Analysis> {
  const a = new RecordingAnalyzer();
  for await (const l of lines) a.add(l);
  return a.finish(opts);
}

/** Parses a probe log; malformed lines are skipped. */
export function parseProbeLog(text: string): ProbeLine[] {
  const out: ProbeLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as Partial<ProbeLine>;
      if (typeof o.t === 'number' && typeof o.k === 'string' && typeof o.v === 'string') out.push(o as ProbeLine);
    } catch { /* skip */ }
  }
  return out;
}

// ---------------------------------------------------------------- text report

const fmt = (v: unknown) => (v === null || v === undefined ? '—' : String(v));
function table(head: string[], rows: unknown[][]): string {
  const cells = [head, ...rows.map((r) => r.map(fmt))];
  const w = head.map((_, i) => Math.max(...cells.map((r) => String(r[i] ?? '').length)));
  return cells.map((r, ri) => `  ${r.map((c, i) => String(c).padEnd(w[i]!)).join('  ')}${ri === 0 ? `\n  ${w.map((x) => '-'.repeat(x)).join('  ')}` : ''}`).join('\n');
}

export function formatAnalysis(a: Analysis, file?: string): string {
  const out: string[] = [];
  const h = (s: string) => out.push('', `== ${s} ==`);
  out.push(`Observer test kit: recording analysis${file ? ` of ${file}` : ''}`);
  if (a.meta) out.push(`Recorded by ${fmt(a.meta.source ?? a.meta.tool)}; match ${fmt(a.meta.deadlockMatchId ?? a.meta.matchId)}; started ${fmt(a.meta.startedAt)}`);

  h('G1 Did telemetry arrive?');
  out.push(`  Events: ${a.span.events} over ${fmt(a.span.durationSec)} s (${fmt(a.span.eventsPerSec)}/s). First ${fmt(a.span.firstAt)}, last ${fmt(a.span.lastAt)}.`);
  out.push(`  Players seen: ${a.players.length}. Kills: ${a.kills.length}. Stream ended with 'end': ${a.stream.endEvent ? 'yes' : 'no'}. Reconnects: ${a.stream.reconnects}.`);
  if (a.stream.upstreamErrors.length) out.push(`  Upstream 'error' events:`, ...a.stream.upstreamErrors.map((e) => `    ${e}`));
  if (a.span.events === 0) out.push('  NO upstream events were recorded. G1 is not met by this recording.');

  h('Event names and envelope');
  out.push(`  Naming: ${a.naming.verdict} (present ${a.naming.presentTense}, past ${a.naming.pastTense}).`);
  out.push(`  Envelope: tick on ${a.envelope.withTick}/${a.envelope.total}, game_time on ${a.envelope.withGameTime}/${a.envelope.total}, event_type on ${a.envelope.withEventType}/${a.envelope.total}.`);
  out.push(table(['event', 'count'], a.counts.slice(0, 40).map((c) => [c.name, c.count])));
  if (a.counts.length > 40) out.push(`  … ${a.counts.length - 40} more names (use --json for all)`);

  h('Stream timing (G5 inputs)');
  out.push(`  Ticks ${fmt(a.stream.firstTick)} → ${fmt(a.stream.lastTick)}; game time ${gameClock(a.stream.firstGameTime)} → ${gameClock(a.stream.lastGameTime)}.`);
  out.push(`  Ticks per game second (median): ${fmt(a.stream.ticksPerGameSecond)}. Wall seconds per game second (median, 10 s windows): ${fmt(a.stream.wallSecPerGameSec)}.`);
  out.push(`  Delivery bursts (gap > 250 ms): ${a.bursts.count}; interval median ${fmt(a.bursts.intervalMedianSec)} s, p90 ${fmt(a.bursts.intervalP90Sec)} s; ticks per burst median ${fmt(a.bursts.ticksPerBurstMedian)}.`);
  if (a.sync) {
    out.push(`  /sync polls: ${a.sync.samples} (statuses ${JSON.stringify(a.sync.statuses)}). Raw fields, not interpreted:`);
    out.push(table(['field', 'n', 'min', 'median', 'max'], Object.entries(a.sync.fields).map(([k, f]) => [k, f.n, f.min, round(f.median, 3), f.max])));
    if (Object.keys(a.sync.text).length) out.push(`  Text fields (last value): ${JSON.stringify(a.sync.text)}`);
  }

  h('G5 Lead of telemetry over the observer picture');
  const t = a.timing;
  if (t.playcast) {
    out.push(`  From playcast tick lines in the probe log: ${t.playcast.samples} samples (${t.playcast.unmatched} ticks not in the recording).`);
    out.push(`  Lead median ${fmt(t.playcast.leadMedianSec)} s (p10 ${fmt(t.playcast.leadP10Sec)}, p90 ${fmt(t.playcast.leadP90Sec)}); drift ${fmt(t.playcast.driftSecPerMin)} s/min.`);
    out.push('  Positive lead = telemetry for a tick arrived before the observer client played it. Assumes both use the same broadcast tick numbering (unverified).');
  } else out.push('  No playcast tick lines in the probe log (try `tv_debug 1` on the observer client; unverified).');
  if (t.marks.length) {
    out.push(`  Operator kill marks: ${t.marks.length}; median offset mark − telemetry ${fmt(t.markOffsetMedianSec)} s (includes human reaction time, roughly +0.3 to +1 s).`);
    out.push(table(['mark at', 'label', 'nearest kill', 'clock', 'offset s'], t.marks.map((m) => [m.at.slice(11, 23), m.label, m.killAt?.slice(11, 23) ?? null, m.killClock, m.offsetSec])));
  }
  if (t.anchors.length) {
    out.push('  Anchors (offset = anchor wall time − telemetry receipt of the same game clock; ±1 s because the clock shows whole seconds):');
    out.push(table(['source', 'clock', 'wall', 'telemetry', 'offset s'], t.anchors.map((x) => [x.name, x.gameClock, x.wallAt.slice(11, 23), x.telemetryAt?.slice(11, 23) ?? null, x.offsetSec])));
    out.push('  A real-time source (in the lobby) gives offset ≈ −D (telemetry delay). The observer client gives ≈ +L (lead).');
  }
  if (!t.playcast && !t.marks.length && !t.anchors.length) out.push('  No timing inputs given. Pass --probe and/or --anchor to measure the lead.');
  if (t.broadcastUrls.length) out.push('  Broadcast URL candidates seen in the client console:', ...t.broadcastUrls.map((u) => `    ${u}`));

  h('G4 Player slots (compare with spec_player walk)');
  out.push(table(['slot', 'name', 'team', 'hero', 'lane', 'controller', 'pawn', 'K/D/A', 'souls'], a.players.map((p) => [p.slot, p.name, p.team, p.heroId, p.lane, p.controller, p.pawn, `${fmt(p.kills)}/${fmt(p.deaths)}/${fmt(p.assists)}`, p.netWorth])));
  if (t.probeActions.length) {
    out.push('  Probe actions (telemetry clock = newest game time received at that moment, not what the client showed):');
    out.push(table(['wall', 'kind', 'text', 'telemetry clock'], t.probeActions.map((x) => [x.at.slice(11, 23), x.kind, x.text, x.telemetryClock])));
  }

  h('Kills');
  out.push(a.kills.length ? table(['clock', 'tick', 'received', 'attacker', 'victim', 'FB'], a.kills.map((k) => [gameClock(k.gameTime), k.tick, k.receivedAt.slice(11, 23), k.attacker, k.victim, k.firstBlood ? 'yes' : ''])) : '  none recorded');

  h('Objectives (entity, team, lane, position)');
  out.push(a.objectives.length ? table(['type', 'idx', 'team', 'lane', 'max hp', 'last hp', 'hp≤0 tick', 'removed', 'position'], a.objectives.map((o) => [o.type, o.entityIndex, o.team, o.lane, o.maxHealth, o.lastHealth, o.zeroHealthTick, o.removedTick === null ? null : `${o.removedAs}@${o.removedTick}`, o.position ? o.position.map((x) => Math.round(x)).join(',') : null])) : '  none recorded');
  if (a.pawnBounds) out.push(`  Hero pawn position bounds over ${a.pawnBounds.samples} samples: min ${a.pawnBounds.min.map(Math.round).join(',')} max ${a.pawnBounds.max.map(Math.round).join(',')}`);

  h('G6 Combat log');
  out.push(`  combat_log_entry: ${a.combatLog.entries}; combat_log_bulk_data: ${a.combatLog.bulk}.${a.combatLog.sampleKeys ? ` Fields: ${a.combatLog.sampleKeys.join(', ')}` : ''}`);
  if (!a.combatLog.entries && !a.combatLog.bulk) out.push('  No combat log in this recording. G6 is not met by it.');
  return out.join('\n');
}
