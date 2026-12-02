import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveRecorder } from '../src/live/recording.js';
import {
  formatFetchTest, liveEventsSpeed, newestRecording, parseSync, passSpeed, readRecordingInfo, runFetchTest, verdict,
  type Download, type FetchTestResult, type Pass, type SyncInfo,
} from '../src/observer/fetchtest.js';

const BASE = 'http://dist1-ord1.steamcontent.com/tv/123';
const SYNC = { tick: 9600, endtick: 9792, maxtick: 11136, rtdelay: 23, rcvage: 1, fragment: 50, signup_fragment: 0, tps: 64, keyframe_interval: 3, map: 'x', protocol: 5 };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'observer-fetchtest-')); dirs.push(d); return d; };

/** A fake relay: answers /sync with `sync`, fragments with `bytes` after `delayMs`, and logs each request's start and end. */
function fakeRelay(opts: { sync?: unknown; syncStatus?: number; bytes?: number; delayMs?: number; fail?: (path: string) => number | null } = {}) {
  const log: Array<{ path: string; start: number; end: number }> = [];
  let clock = 0;
  const f = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname.replace('/tv/123/', '');
    if (path === 'sync') return new Response(JSON.stringify(opts.sync ?? SYNC), { status: opts.syncStatus ?? 200 });
    const entry = { path, start: clock++, end: -1 };
    log.push(entry);
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
    entry.end = clock++;
    const status = opts.fail?.(path) ?? 200;
    return new Response(new Uint8Array(status === 200 ? opts.bytes ?? 1000 : 0), { status });
  }) as typeof fetch;
  return { f, log };
}

/** Most requests in flight at once among `entries`. */
const overlap = (entries: Array<{ start: number; end: number }>) => {
  let max = 0;
  for (const e of entries) max = Math.max(max, entries.filter((o) => o.start <= e.start && o.end > e.start).length);
  return max;
};

describe('fetchtest: /sync', () => {
  it('reads the fields the test needs', () => {
    expect(parseSync(SYNC)).toEqual({ tick: 9600, maxtick: 11136, fragment: 50, signupFragment: 0, tps: 64, fragmentSec: 3 });
  });
  it('refuses an answer without the fragment length or tick rate', () => {
    expect(parseSync({ ...SYNC, keyframe_interval: undefined })).toBeNull();
    expect(parseSync({ ...SYNC, tps: 0 })).toBeNull();
    expect(parseSync('nope')).toBeNull();
  });
});

describe('fetchtest: downloads', () => {
  it('times the fragments behind the viewer start, one at a time and several at once, then a reconnect', async () => {
    const { f, log } = fakeRelay();
    const lines: string[] = [];
    const r = await runFetchTest({ broadcastUrl: `${BASE}/`, count: 6, parallel: 3, rounds: 2, reconnect: true, fetchImpl: f, log: (s) => lines.push(s) });
    expect(r.problem).toBeNull();
    expect(r.rounds).toHaveLength(2);
    expect(r.rounds.map((x) => [x.from, x.to])).toEqual([[44, 49], [44, 49]]);
    // Round 1 goes one at a time first; round 2 starts with the parallel pass.
    expect(r.rounds[0]!.passes.map((p) => p.width)).toEqual([1, 3]);
    expect(r.rounds[1]!.passes.map((p) => p.width)).toEqual([3, 1]);
    const deltas = log.filter((e) => e.path.endsWith('/delta'));
    expect(deltas).toHaveLength(24);
    expect(deltas.slice(0, 6).map((e) => e.path)).toEqual(['44/delta', '45/delta', '46/delta', '47/delta', '48/delta', '49/delta']);
    expect(overlap(deltas.slice(0, 6))).toBe(1);
    expect(overlap(deltas.slice(6, 12))).toBe(3);
    expect(overlap(deltas.slice(12, 18))).toBe(3);
    expect(overlap(deltas.slice(18, 24))).toBe(1);
    expect(r.reconnect?.map((d) => d.path)).toEqual(['0/start', '50/full']);
    expect(r.rounds[0]!.passes[0]!.downloads.every((d) => d.status === 200 && d.bytes === 1000)).toBe(true);
    expect(lines[0]).toBe('Round 1 of 2: fragments 44–49 (18 s of the match)');
  });

  it('starts after the signup fragment when the match is young', async () => {
    const { f } = fakeRelay({ sync: { ...SYNC, fragment: 5, signup_fragment: 1 } });
    const r = await runFetchTest({ broadcastUrl: BASE, count: 6, parallel: 3, rounds: 1, reconnect: false, fetchImpl: f });
    expect([r.rounds[0]!.from, r.rounds[0]!.to]).toEqual([2, 4]);
    expect(r.reconnect).toBeNull();
  });

  it('says so when the broadcast is not live, or has barely started', async () => {
    const gone = await runFetchTest({ broadcastUrl: BASE, count: 6, parallel: 3, rounds: 2, reconnect: true, fetchImpl: fakeRelay({ syncStatus: 404 }).f });
    expect(gone.problem).toMatch(/isn't live/);
    expect(gone.rounds).toHaveLength(0);
    const young = await runFetchTest({ broadcastUrl: BASE, count: 6, parallel: 3, rounds: 2, reconnect: true, fetchImpl: fakeRelay({ sync: { ...SYNC, fragment: 2, signup_fragment: 0 } }).f });
    expect(young.problem).toMatch(/only just started/);
    const odd = await runFetchTest({ broadcastUrl: BASE, count: 6, parallel: 3, rounds: 1, reconnect: true, fetchImpl: fakeRelay({ sync: { hello: 1 } }).f });
    expect(odd.problem).toMatch(/expected JSON/);
  });

  it('keeps a failed fragment in the pass, and then gives no verdict', async () => {
    const { f } = fakeRelay({ fail: (p) => (p === '46/delta' ? 404 : null) });
    const r = await runFetchTest({ broadcastUrl: BASE, count: 6, parallel: 3, rounds: 1, reconnect: false, fetchImpl: f });
    expect(r.rounds[0]!.passes[0]!.downloads.find((d) => d.path === '46/delta')?.status).toBe(404);
    expect(passSpeed(r.rounds[0]!.passes[0]!, 3)).toBeNull();
    const text = formatFetchTest(r, { parallel: 3, liveEvents: null, recording: null, now: 0 });
    expect(text).toContain('failed: 46/delta answered 404');
    expect(text).toContain('Verdict: Some downloads failed');
  });
});

const sync: SyncInfo = { tick: 9600, maxtick: 11136, fragment: 50, signupFragment: 0, tps: 64, fragmentSec: 3 };
const pass = (width: number, secPerFrag: number, status: Download['status'] = 200): Pass => ({
  width, ms: secPerFrag * 6 * 1000,
  downloads: Array.from({ length: 6 }, (_, i) => ({ path: `${44 + i}/delta`, status, bytes: 200 * 1024, ms: secPerFrag * 1000 * width, answerMs: 300 })),
});
const result = (...rounds: Array<[one: number, par: number]>): FetchTestResult => ({
  url: BASE, problem: null, reconnect: null,
  rounds: rounds.map(([one, par]) => ({ sync, syncMs: 500, from: 44, to: 49, passes: [pass(1, one), pass(3, par)] })),
});
const ctx = (liveEventsX: number | null = null) => ({
  parallel: 3, recording: liveEventsX === null ? null : 'rec.ndjson.gz', now: 200_000,
  liveEvents: liveEventsX === null ? null : { windowSec: 120, ticks: Math.round(120 * 64 * liveEventsX), behindTicks: 64 * 90, lastAt: 195_000 },
});

describe('fetchtest: verdict', () => {
  it('measures a pass against real time', () => {
    const s = passSpeed(pass(1, 6), 3)!;
    expect(s.perFragSec).toBeCloseTo(6);
    expect(s.x).toBeCloseTo(0.5);
    expect(s.kBps).toBeCloseTo((6 * 200) / 36);
    expect(s.answerSec).toBeCloseTo(0.3);
  });

  it('one at a time keeps up: the route is fine', () => {
    expect(verdict(result([1.5, 0.6]), ctx())).toMatch(/^One at a time keeps up from this PC right now \(one 3 s fragment every 1\.5 s \(2\.00× real time\)\)\. It has fallen behind/);
    expect(verdict(result([1.5, 0.6]), ctx(1))).toContain('and live-events kept up in the minutes before this test too');
  });

  it('one at a time keeps up but live-events did not: its own side is the limit', () => {
    const v = verdict(result([1.5, 0.6]), ctx(0.5));
    expect(v).toContain('live-events managed only 0.50× real time');
    expect(v).toContain("the limit is on live-events' side");
  });

  it('only several at once keep up: a prefetching proxy would help', () => {
    const v = verdict(result([5, 1.5]), ctx());
    expect(v).toMatch(/^One at a time is too slow from this PC \(one 3 s fragment every 5\.0 s/);
    expect(v).toContain('so downloading 3 ahead lets live-events keep up: "observer start" does that');
    expect(verdict(result([2.8, 1.5]), ctx())).toMatch(/^One at a time is only just fast enough/);
  });

  it('neither keeps up: the connection is the limit', () => {
    const v = verdict(result([6, 4]), ctx());
    expect(v).toMatch(/^Even 3 at once is too slow from this PC/);
    expect(v).toContain("downloading ahead won't fix it");
    expect(v).toContain('dist1-ord1.steamcontent.com');
  });

  it('judges by the slowest round', () => {
    expect(verdict(result([1, 0.5], [5, 1.5]), ctx())).toContain('downloading 3 ahead lets live-events keep up');
  });

  it('prints the rounds, the reconnect and live-events beside them', () => {
    const r = result([5, 1.5]);
    r.reconnect = [
      { path: '0/start', status: 200, bytes: 50 * 1024, ms: 800, answerMs: 300 },
      { path: '50/full', status: 200, bytes: 3 * 1024 * 1024, ms: 4200, answerMs: 300 },
    ];
    const text = formatFetchTest(r, ctx(0.5));
    expect(text).toContain('/sync answered in 0.50 s. Fragments are 3 s of the match; the newest tick is 24 s ahead of where Valve starts a viewer.');
    expect(text).toContain('live-events, from rec.ndjson.gz (still being written):');
    expect(text).toContain('60 s of the match in the last 120 s: one 3 s fragment every 6.0 s (0.50× real time); telemetry 90 s behind the newest tick.');
    expect(text).toContain('one at a time (like live-events): 30.0 s for 1.2 MB: one 3 s fragment every 5.0 s (0.60× real time); the relay answered after 0.30 s (median)');
    expect(text).toContain('A new live-events connection downloads start data 50 KB in 0.8 s, then full snapshot 3.0 MB in 4.2 s: 5.0 s before its first events.');
    expect(text).toContain('Verdict: One at a time is too slow');
  });
});

describe('fetchtest: the spectator recording', () => {
  const META = { tool: 'observer spectate', broadcastUrl: `${BASE}` };

  it('finds the newest recording and reads which broadcast it is', async () => {
    const dir = tempDir();
    let now = 1_000_000;
    const old = new LiveRecorder(dir, 'match-1', META, () => now); await old.close();
    now += 5000;
    const fresh = new LiveRecorder(dir, 'match-2', { ...META, broadcastUrl: 'http://dist1-ord1.steamcontent.com/tv/456' }, () => now); await fresh.close();
    writeFileSync(join(dir, 'match-2-console-x.ndjson'), '');
    utimesSync(old.path, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
    expect(newestRecording(dir)).toBe(old.path);
    utimesSync(fresh.path, new Date(2_000_000_100_000), new Date(2_000_000_100_000));
    expect(newestRecording(dir)).toBe(fresh.path);
    expect(newestRecording(join(dir, 'missing'))).toBeNull();
    const info = await readRecordingInfo(fresh.path);
    expect(info.broadcastUrl).toBe('http://dist1-ord1.steamcontent.com/tv/456');
    expect(info.tool).toBe('observer spectate');
  });

  it("measures live-events' speed over the recording's last two minutes", async () => {
    const dir = tempDir();
    let now = 0;
    const rec = new LiveRecorder(dir, 'match-1', META, () => now);
    // 300 s of telemetry: full speed for 100 s, then half speed; /sync every 5 s.
    let tick = 6000;
    for (let s = 0; s <= 300; s++) {
      now = s * 1000;
      tick += s <= 100 ? 64 : 32;
      rec.event('player_pawn_entity_update', `{"tick":${tick},"entity_index":3}`);
      rec.event('tick_end', `{"tick":${tick},"game_time":${s}}`);
      if (s % 5 === 0) rec.note('_sync', { status: 200, ms: 500, body: { tick: 6000 + s * 64, maxtick: 7536 + s * 64 } });
    }
    await rec.close();
    const speed = (await liveEventsSpeed(rec.path))!;
    expect(speed.windowSec).toBe(120);
    expect(speed.ticks).toBe(120 * 32);
    expect(speed.lastAt).toBe(300_000);
    expect(speed.behindTicks).toBe(7536 + 300 * 64 - tick);
  });

  it('has nothing to say about under 30 s of telemetry', async () => {
    const dir = tempDir();
    let now = 0;
    const rec = new LiveRecorder(dir, 'match-1', META, () => now);
    for (let s = 0; s < 20; s++) { now = s * 1000; rec.event('tick_end', `{"tick":${s * 64}}`); }
    await rec.close();
    expect(await liveEventsSpeed(rec.path)).toBeNull();
  });
});
