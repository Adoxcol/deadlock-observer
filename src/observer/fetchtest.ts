import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readRecordingLines } from '../live/recording.js';

/**
 * `observer fetchtest`: times downloads of a live broadcast's fragments from this PC. live-events downloads them one at a
 * time; this compares that with several at once, and with how fast live-events itself got them (from the spectator's
 * recording), to tell what keeps telemetry behind: the round trip to Valve's relay, this PC's connection, or live-events'
 * side. It reads only the public broadcast, the files a Watch-tab viewer downloads, and nothing else.
 */

export interface SyncInfo { tick: number; maxtick: number; fragment: number; signupFragment: number; tps: number; fragmentSec: number }

/** The fields of a broadcast `/sync` answer this test needs, or null when one is missing. */
export function parseSync(body: unknown): SyncInfo | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const n = (k: string) => (typeof b[k] === 'number' && Number.isFinite(b[k]) ? (b[k] as number) : null);
  const tick = n('tick'); const maxtick = n('maxtick'); const fragment = n('fragment'); const signup = n('signup_fragment');
  const tps = n('tps'); const kf = n('keyframe_interval');
  if (tick === null || maxtick === null || fragment === null || signup === null || tps === null || tps <= 0 || kf === null || kf <= 0) return null;
  // A fragment holds keyframe_interval seconds of the match (3 s on Deadlock's broadcasts so far).
  return { tick, maxtick, fragment, signupFragment: signup, tps, fragmentSec: kf };
}

export interface Download { path: string; status: number | 'error'; bytes: number; ms: number; answerMs: number; error?: string }
export interface Pass { width: number; ms: number; downloads: Download[] }
export interface Round { sync: SyncInfo; syncMs: number; from: number; to: number; passes: Pass[] }
export interface FetchTestResult { url: string; rounds: Round[]; reconnect: Download[] | null; problem: string | null }

export interface FetchTestOptions {
  broadcastUrl: string;
  /** Fragments per pass. */
  count: number;
  /** Downloads at once in the parallel pass. */
  parallel: number;
  rounds: number;
  /** Also time what a new live-events connection downloads first. */
  reconnect: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

const DOWNLOAD_TIMEOUT_MS = 30_000;

async function download(f: typeof fetch, url: string, signal: AbortSignal, now: () => number): Promise<Download> {
  const path = new URL(url).pathname.split('/').slice(-2).join('/');
  const start = now();
  let answerMs = 0;
  try {
    const res = await f(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]) });
    answerMs = now() - start;
    const body = await res.arrayBuffer();
    return { path, status: res.status, bytes: body.byteLength, ms: now() - start, answerMs };
  } catch (e) {
    return { path, status: 'error', bytes: 0, ms: now() - start, answerMs: answerMs || now() - start, error: (e as Error).message };
  }
}

/** Downloads `urls`, at most `width` at once, and times the whole pass. */
async function runPass(f: typeof fetch, urls: string[], width: number, signal: AbortSignal, now: () => number): Promise<Pass> {
  const start = now();
  const out: Download[] = [];
  let next = 0;
  const worker = async () => {
    while (next < urls.length && !signal.aborted) { const i = next++; out[i] = await download(f, urls[i]!, signal, now); }
  };
  await Promise.all(Array.from({ length: Math.min(width, urls.length) }, worker));
  return { width, ms: now() - start, downloads: out.filter(Boolean) };
}

export async function runFetchTest(o: FetchTestOptions): Promise<FetchTestResult> {
  const f = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const signal = o.signal ?? new AbortController().signal;
  const base = o.broadcastUrl.replace(/\/$/, '');
  const result: FetchTestResult = { url: base, rounds: [], reconnect: null, problem: null };
  let last: SyncInfo | null = null;

  for (let r = 0; r < o.rounds && !signal.aborted; r++) {
    const started = now();
    let sync: SyncInfo | null = null;
    try {
      const res = await f(`${base}/sync`, { signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]) });
      const text = await res.text();
      if (res.status === 404) { result.problem = "The broadcast's /sync answered 404: it isn't live (the match ended, or the address is from another match)."; break; }
      if (!res.ok) { result.problem = `The broadcast's /sync answered ${res.status}.`; break; }
      try { sync = parseSync(JSON.parse(text)); } catch { sync = null; }
      if (!sync) { result.problem = `The broadcast's /sync answer isn't the expected JSON: ${text.slice(0, 200)}`; break; }
    } catch (e) {
      if (signal.aborted) break;
      result.problem = `Couldn't reach the broadcast's /sync: ${(e as Error).message}`; break;
    }
    const syncMs = now() - started;
    last = sync;
    // The fragments just behind where Valve starts a viewer: complete, recent, and what live-events downloads when behind.
    const to = sync.fragment - 1;
    const from = Math.max(sync.signupFragment + 1, to - o.count + 1);
    if (to - from + 1 < 2) { result.problem = 'The broadcast has only just started, so there are too few fragments to time. Run this again in a minute.'; break; }
    const urls = Array.from({ length: to - from + 1 }, (_, i) => `${base}/${from + i}/delta`);
    log(`Round ${r + 1} of ${o.rounds}: fragments ${from}–${to} (${urls.length * sync.fragmentSec} s of the match)`);
    // Alternate which pass goes first, so neither always gets the warmer connection.
    const widths = r % 2 === 0 ? [1, o.parallel] : [o.parallel, 1];
    const passes: Pass[] = [];
    for (const width of widths) {
      if (signal.aborted) break;
      log(`  ${width === 1 ? 'one at a time' : `${width} at once`}…`);
      passes.push(await runPass(f, urls, width, signal, now));
    }
    result.rounds.push({ sync, syncMs, from, to, passes });
  }

  if (o.reconnect && last && !result.problem && !signal.aborted) {
    // A new connection downloads the start data, then the full snapshot of the fragment where Valve starts a viewer.
    result.reconnect = [];
    for (const url of [`${base}/${last.signupFragment}/start`, `${base}/${last.fragment}/full`]) {
      if (signal.aborted) break;
      result.reconnect.push(await download(f, url, signal, now));
    }
  }
  return result;
}

// ---------- live-events' own speed, from the spectator's recording ----------

export interface RecordingInfo { path: string; broadcastUrl: string | null; startedAt: string | null; tool: string | null }

/** The newest recording (`*.ndjson.gz`) in `dir`, or null. */
export function newestRecording(dir: string): string | null {
  let best: { path: string; at: number } | null = null;
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.ndjson.gz')) continue;
    const path = join(dir, name);
    try { const at = statSync(path).mtimeMs; if (!best || at > best.at) best = { path, at }; } catch { /* gone meanwhile */ }
  }
  return best?.path ?? null;
}

/** A recording's `_meta` line. */
export async function readRecordingInfo(path: string): Promise<RecordingInfo> {
  for await (const line of readRecordingLines(path)) {
    try {
      const o = JSON.parse(line) as { e?: unknown; d?: Record<string, unknown> };
      if (o.e === '_meta' && o.d) {
        const s = (k: string) => (typeof o.d![k] === 'string' ? (o.d![k] as string) : null);
        return { path, broadcastUrl: s('broadcastUrl'), startedAt: s('startedAt'), tool: s('tool') };
      }
    } catch { /* not a recording line */ }
    break;
  }
  return { path, broadcastUrl: null, startedAt: null, tool: null };
}

export interface LiveEventsSpeed {
  /** Receipt-time span the speed is measured over, seconds. */
  windowSec: number;
  /** Server ticks the telemetry advanced over that span. */
  ticks: number;
  /** The newest broadcast tick minus the telemetry's tick, at the recording's last `/sync` answer. */
  behindTicks: number | null;
  /** Receipt time of the recording's last event, epoch ms. */
  lastAt: number;
}

/** How fast the telemetry advanced over the last `windowMs` of a recording (one pass over the file, a few fields per line). */
export async function liveEventsSpeed(path: string, windowMs = 120_000): Promise<LiveEventsSpeed | null> {
  const points: Array<{ t: number; tick: number }> = [];
  let head = 0;
  let tick: number | null = null;
  let behindTicks: number | null = null;
  let lastAt = 0;
  const lineRe = /^\{"t":(\d+),"e":"([^"]*)"/;
  const tickRe = /"tick":(\d+)/;
  for await (const line of readRecordingLines(path)) {
    const m = lineRe.exec(line);
    if (!m) continue;
    const t = Number(m[1]); const e = m[2];
    if (e === 'tick_end') {
      const k = tickRe.exec(line);
      if (!k) continue;
      tick = Number(k[1]); lastAt = t;
      points.push({ t, tick });
      while (points[head]!.t < t - windowMs) head++;
      if (head > 4096) { points.splice(0, head); head = 0; }
    } else if (e === '_sync' && tick !== null) {
      const max = /"maxtick":(\d+)/.exec(line);
      if (max) behindTicks = Number(max[1]) - tick;
    }
  }
  const first = points[head]; const end = points[points.length - 1];
  if (!first || !end || end.t - first.t < 30_000) return null;
  return { windowSec: (end.t - first.t) / 1000, ticks: end.tick - first.tick, behindTicks, lastAt };
}

// ---------- Report ----------

/** At least this much faster than real time counts as keeping up: busier stretches have bigger fragments. */
export const KEEPS_UP = 1.25;

export interface Speed { perFragSec: number; x: number; bytes: number; kBps: number; answerSec: number }

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? 0; };

/** A pass's speed, or null when any download in it failed. */
export function passSpeed(p: Pass, fragmentSec: number): Speed | null {
  if (!p.downloads.length || p.downloads.some((d) => d.status !== 200)) return null;
  const sec = Math.max(p.ms, 1) / 1000;
  const bytes = p.downloads.reduce((n, d) => n + d.bytes, 0);
  const perFragSec = sec / p.downloads.length;
  return { perFragSec, x: fragmentSec / perFragSec, bytes, kBps: bytes / 1024 / sec, answerSec: median(p.downloads.map((d) => d.answerMs)) / 1000 };
}

const passLabel = (width: number) => (width === 1 ? 'one at a time (like live-events):' : `${width} at once:`.padEnd(33));
const x2 = (x: number) => `${x.toFixed(2)}× real time`;
const kb = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`);
const every = (s: Speed, fragmentSec: number) => `one ${fragmentSec} s fragment every ${s.perFragSec.toFixed(1)} s (${x2(s.x)})`;

function passText(p: Pass, fragmentSec: number): string {
  const s = passSpeed(p, fragmentSec);
  if (!s) {
    const bad = p.downloads.find((d) => d.status !== 200);
    return `failed: ${bad ? `${bad.path} ${bad.status === 'error' ? bad.error ?? 'error' : `answered ${bad.status}`}` : 'nothing downloaded'}`;
  }
  return `${(p.ms / 1000).toFixed(1)} s for ${kb(s.bytes)}: ${every(s, fragmentSec)}; the relay answered after ${s.answerSec.toFixed(2)} s (median)`;
}

/** The slowest round's speed for each pass width (a busy moment is what matters). */
function slowest(r: FetchTestResult, width: number): { speed: Speed | null; failed: boolean } {
  let worst: Speed | null = null; let failed = false;
  for (const round of r.rounds) {
    const p = round.passes.find((q) => q.width === width);
    if (!p) continue;
    const s = passSpeed(p, round.sync.fragmentSec);
    if (!s) { failed = true; continue; }
    if (!worst || s.x < worst.x) worst = s;
  }
  return { speed: worst, failed };
}

export interface ReportContext { parallel: number; liveEvents: LiveEventsSpeed | null; recording: string | null; now: number }

export function verdict(r: FetchTestResult, ctx: ReportContext): string {
  if (r.problem) return r.problem;
  const round = r.rounds[r.rounds.length - 1];
  if (!round) return 'Stopped before anything was timed.';
  const fs = round.sync.fragmentSec;
  const one = slowest(r, 1); const par = slowest(r, ctx.parallel);
  if (one.failed || par.failed || !one.speed || !par.speed) return 'Some downloads failed (above), so there is no verdict. Run it again.';
  const le = ctx.liveEvents ? ctx.liveEvents.ticks / round.sync.tps / ctx.liveEvents.windowSec : null;
  const host = new URL(r.url).host;
  const short = one.speed.x < 1 ? 'too slow' : 'only just fast enough';
  const room = one.speed.x < 1 ? '' : ', with no room for bigger fragments';
  if (one.speed.x >= KEEPS_UP) {
    if (le !== null && le < 0.95) {
      return `One at a time keeps up from this PC (${every(one.speed, fs)}), but live-events managed only ${x2(le)} in the minutes before this test. So the route to the relay isn't what holds it back: the limit is on live-events' side. It runs in Docker, and Docker's networking is the likely cause (unverified). Run this again when the spectator says telemetry is behind, to be sure.`;
    }
    return `One at a time keeps up from this PC right now (${every(one.speed, fs)})${le !== null ? ', and live-events kept up in the minutes before this test too' : ''}. It has fallen behind in busy stretches, when fragments are bigger, so run this again during one (a big fight, or late in the match).`;
  }
  if (par.speed.x >= KEEPS_UP) {
    return `One at a time is ${short} from this PC (${every(one.speed, fs)})${room}, but ${ctx.parallel} at once keeps up (${every(par.speed, fs)}). Each download waits on the long round trip to ${host}, and several at once hide it, so downloading ${ctx.parallel} ahead lets live-events keep up: "observer start" does that ("downloadAhead" in observer-settings.json).`;
  }
  return `Even ${ctx.parallel} at once is ${par.speed.x < 1 ? 'too slow' : 'only just fast enough'} from this PC (${every(par.speed, fs)}, ${Math.round(par.speed.kBps)} KB/s in all), so this PC's connection to ${host} is the limit, and downloading ahead won't fix it. live-events would have to run on a server nearer the relay.`;
}

export function formatFetchTest(r: FetchTestResult, ctx: ReportContext): string {
  const out: string[] = [];
  const first = r.rounds[0];
  out.push(`Broadcast: ${r.url}`);
  if (first) {
    const ahead = (first.sync.maxtick - first.sync.tick) / first.sync.tps;
    out.push(`/sync answered in ${(first.syncMs / 1000).toFixed(2)} s. Fragments are ${first.sync.fragmentSec} s of the match; the newest tick is ${ahead.toFixed(0)} s ahead of where Valve starts a viewer.`);
  }
  if (ctx.recording) {
    const le = ctx.liveEvents;
    if (!le) out.push(`\nlive-events: ${ctx.recording} has under 30 s of telemetry, so there is nothing to compare with yet.`);
    else {
      const tps = first?.sync.tps ?? 64; const fs = first?.sync.fragmentSec ?? 3;
      const x = le.ticks / tps / le.windowSec;
      const age = (ctx.now - le.lastAt) / 1000;
      const when = age > 30 ? `its last event was ${Math.round(age / 60)} min ago, so this is how it was then` : 'still being written';
      const behind = le.behindTicks !== null ? `; telemetry ${Math.max(0, le.behindTicks / tps).toFixed(0)} s behind the newest tick` : '';
      out.push(`\nlive-events, from ${ctx.recording} (${when}):`);
      out.push(`  ${(le.ticks / tps).toFixed(0)} s of the match in the last ${le.windowSec.toFixed(0)} s: ${x > 0 ? `one ${fs} s fragment every ${(fs / x).toFixed(1)} s` : 'no progress'} (${x2(x)})${behind}.`);
    }
  }
  for (const [i, round] of r.rounds.entries()) {
    out.push(`\nRound ${i + 1}: fragments ${round.from}–${round.to}`);
    for (const p of round.passes) out.push(`  ${passLabel(p.width)} ${passText(p, round.sync.fragmentSec)}`);
  }
  if (r.reconnect?.length) {
    const ok = r.reconnect.every((d) => d.status === 200);
    const parts = r.reconnect.map((d) => `${d.path.endsWith('/start') ? 'start data' : 'full snapshot'} ${d.status === 200 ? `${kb(d.bytes)} in ${(d.ms / 1000).toFixed(1)} s` : d.status === 'error' ? `failed (${d.error ?? 'error'})` : `answered ${d.status}`}`);
    const total = r.reconnect.reduce((n, d) => n + d.ms, 0) / 1000;
    out.push(`\nA new live-events connection downloads ${parts.join(', then ')}${ok ? `: ${total.toFixed(1)} s before its first events` : ''}.`);
  }
  out.push(`\nVerdict: ${verdict(r, ctx)}`);
  return out.join('\n');
}
