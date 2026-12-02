import { mkdtempSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { constants as zc, createGzip } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyLiveEvent, emptyState, parseEntityEventName } from '../src/live/normalize.js';
import { LiveRecorder, readRecording, type ReadStats, type RecordedLine } from '../src/live/recording.js';
import { readSse } from '../src/live/sse.js';
import { analyzeLines, formatAnalysis, parseAnchor, parseGameClock, parseProbeLog, type ProbeLine } from '../src/observer/analyze.js';
import { isBroadcastHost, runRecord } from '../src/observer/record.js';
import { runProbe } from '../src/observer/probe.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'dbd-observer-'));
const collect = async (path: string, stats?: ReadStats) => { const out: RecordedLine[] = []; for await (const l of readRecording(path, stats)) out.push(l); return out; };
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe('live-events upstream names', () => {
  it('parses both tenses and treats leave as non-destructive', () => {
    expect(parseEntityEventName('player_pawn_entity_update')).toEqual({ type: 'player_pawn', delta: 'updated' });
    expect(parseEntityEventName('player_pawn_entity_updated')).toEqual({ type: 'player_pawn', delta: 'updated' });
    expect(parseEntityEventName('mid_boss_entity_create')).toEqual({ type: 'mid_boss', delta: 'created' });
    expect(parseEntityEventName('trooper_entity_leave')).toEqual({ type: 'trooper', delta: 'left' });
    expect(parseEntityEventName('hero_killed')).toBeNull();
    const s = emptyState('1');
    applyLiveEvent(s, 'destroyable_building_entity_leave', { tick: 7, entity_index: 600, team: 2 });
    expect(s.timeline).toHaveLength(0);
    applyLiveEvent(s, 'destroyable_building_entity_delete', { tick: 8, entity_index: 600, team: 2 });
    expect(s.timeline.map((t) => t.kind)).toEqual(['objective']);
  });

  it('maps pawns by controller and resolves pawn-indexed kills to controller indices', () => {
    const s = emptyState('1');
    applyLiveEvent(s, 'player_controller_entity_create', { tick: 1, entity_index: 3, pawn: 900, steam_name: 'A', team: 2, hero_id: 15 });
    applyLiveEvent(s, 'player_controller_entity_create', { tick: 1, entity_index: 4, pawn: 901, steam_name: 'B', team: 3, hero_id: 7 });
    applyLiveEvent(s, 'player_pawn_entity_update', { tick: 2, entity_index: 950, controller: 4, hero_id: 7, position: [1, 2, 3], health: 500 });
    expect(s.players[4]!.pawnIndex).toBe(950);
    expect(s.players[4]!.position).toEqual([1, 2, 3]);
    expect(s.players[3]!.pawnIndex).toBe(900);
    // A dead hero's controller points at an observer pawn; the hero pawn stays the mapping.
    applyLiveEvent(s, 'player_controller_entity_update', { tick: 3, entity_index: 4, pawn: 1500 });
    expect(s.players[4]!.pawnIndex).toBe(950);
    applyLiveEvent(s, 'hero_killed', { tick: 5, entindex_victim: 950, entindex_attacker: 900, first_blood: true });
    const kill = s.timeline.find((t) => t.kind === 'kill')!;
    expect(kill.detail).toMatchObject({ victim: 4, attacker: 3, entindex_victim: 950, first_blood: true });
    applyLiveEvent(s, 'hero_killed', { tick: 6, entindex_victim: 900, entindex_attacker: 1234 });
    expect(s.timeline.at(-1)!.detail.victim).toBe(3);
    expect(s.timeline.at(-1)!.detail.attacker).toBeUndefined();
  });
});

describe('SSE reader', () => {
  it('handles chunks split mid-line, CRLF, comments and a final event without a blank line', async () => {
    const enc = new TextEncoder();
    async function* chunks(...parts: string[]) { for (const p of parts) yield enc.encode(p); }
    const got: Array<[string, string]> = [];
    await readSse(chunks('event: a\nda', 'ta: {"x":1}\n\n: keep-alive\n\nevent: b\r\ndata: 2\r\n\r\n', 'data: tail'), (e, d) => got.push([e, d]));
    expect(got).toEqual([['a', '{"x":1}'], ['b', '2'], ['message', 'tail']]);
  });
});

describe('recording', () => {
  it('round-trips events verbatim and notes', async () => {
    const dir = tmp(); let now = 1000;
    const rec = new LiveRecorder(dir, 'match 42/x', { source: 'test' }, () => now);
    rec.event('player_pawn_entity_update', '{"tick":1,"position":[1.5,2,3]}');
    now = 1100;
    rec.event('weird', 'not json');
    rec.event('multi', '{"a":\n1}');
    rec.note('_reconnect', { attempt: 1 });
    await rec.close({ reason: 'test' });
    await rec.close();
    expect(basename(rec.path)).toMatch(/^match-42-x-\d{8}-\d{6}\.ndjson\.gz$/);
    const stats: ReadStats = { lines: 0, malformed: 0, truncated: false };
    const lines = await collect(rec.path, stats);
    expect(lines.map((l) => l.e)).toEqual(['_meta', 'player_pawn_entity_update', 'weird', 'multi', '_reconnect', '_end']);
    expect(lines[0]!.d).toMatchObject({ format: 'dbd-live-recording/1', source: 'test' });
    expect(lines[1]).toEqual({ t: 1000, e: 'player_pawn_entity_update', d: { tick: 1, position: [1.5, 2, 3] } });
    expect(lines[2]!.d).toBe('not json');
    expect(lines[3]!.d).toEqual({ a: 1 });
    expect(lines[5]!.d).toEqual({ events: 3, reason: 'test' });
    expect(stats).toEqual({ lines: 6, malformed: 0, truncated: false });
  });

  it('reads a cut-off recording up to the last flush and flags it', async () => {
    const dir = tmp(); const path = join(dir, 'cut.ndjson.gz');
    const gz = createGzip(); const parts: Buffer[] = [];
    gz.on('data', (b: Buffer) => parts.push(b));
    for (let i = 0; i < 50; i++) gz.write(`{"t":${i},"e":"x","d":{"i":${i}}}\n`);
    gz.write('garbage line\n');
    await new Promise<void>((r) => gz.flush(zc.Z_SYNC_FLUSH, () => r()));
    gz.write('{"t":99,"e":"lost","d":{}}\n'); // never flushed: lost with the process
    writeFileSync(path, Buffer.concat(parts));
    const stats: ReadStats = { lines: 0, malformed: 0, truncated: false };
    const lines = await collect(path, stats);
    expect(lines).toHaveLength(50);
    expect(stats).toMatchObject({ malformed: 1, truncated: true });
  });
});

describe('analysis', () => {
  const T0 = Date.parse('2026-11-26T14:00:00Z');
  const L = (t: number, e: string, d: unknown): RecordedLine => ({ t, e, d });
  function sample(): RecordedLine[] {
    const out: RecordedLine[] = [
      L(T0, '_meta', { source: 'test', deadlockMatchId: '42' }),
      L(T0, 'message', { status: 'connected' }),
      L(T0 + 10, 'player_controller_entity_create', { tick: 3840, game_time: 0, event_type: 'entity_update', entity_index: 3, pawn: 900, player_slot: 1, steam_name: 'Alpha', team: 2, hero_id: 15 }),
      L(T0 + 10, 'player_controller_entity_create', { tick: 3840, game_time: 0, event_type: 'entity_update', entity_index: 4, pawn: 901, player_slot: 7, steam_name: 'Bravo', team: 3, hero_id: 7 }),
      L(T0 + 20, 'player_pawn_entity_update', { tick: 3841, game_time: 0.01, entity_index: 950, controller: 4, position: [-100, 200, 30] }),
    ];
    for (let i = 1; i <= 60; i++) out.push(L(T0 + i * 1000, 'player_pawn_entity_update', { tick: 3840 + i * 64, game_time: i, event_type: 'entity_update', entity_index: 950, controller: 4, position: [i, -i, 0] }));
    out.push(L(T0 + 30_005, 'hero_killed', { tick: 3840 + 30 * 64, game_time: 30, event_type: 'hero_killed', entindex_victim: 950, entindex_attacker: 900, first_blood: true }));
    out.push(L(T0 + 45_001, 'destroyable_building_entity_create', { tick: 3840 + 45 * 64, game_time: 45, entity_index: 600, team: 2, max_health: 5000, health: 5000, position: [10, 20, 0] }));
    out.push(L(T0 + 45_002, 'destroyable_building_entity_update', { tick: 3840 + 45 * 64, game_time: 45, entity_index: 600, health: 0 }));
    out.push(L(T0 + 45_003, 'destroyable_building_entity_delete', { tick: 3840 + 45 * 64, game_time: 45, entity_index: 600 }));
    out.push(L(T0 + 50_002, 'combat_log_entry', { tick: 3840 + 50 * 64, game_time: 50, type: 1, value: 10 }));
    out.push(L(T0 + 5000, '_sync', { status: 200, body: { tick: 100, rtdelay: 1.5, map: 'x' } }));
    out.push(L(T0 + 10_000, '_sync', { status: 200, body: { tick: 200, rtdelay: 2.5, map: 'x' } }));
    out.push(L(T0 + 60_003, 'end', { tick: 3840 + 60 * 64, game_time: 60 }));
    return out.sort((a, b) => a.t - b.t);
  }
  const probe: ProbeLine[] = [
    { t: T0 + 23_000, k: 'out', v: '123.45, Tick: 5120. playcast: Play delta Fragment 77' },
    { t: T0 + 34_005, k: 'mark', v: 'kill' },
    { t: T0 + 40_000, k: 'walk', v: 'spec_player 1', n: 1 },
    { t: T0 + 41_000, k: 'mark', v: 'slot1=Alpha' },
    { t: T0 + 42_000, k: 'url', v: 'https://dist1.steamcontent.com/tv/1' },
  ];

  it('computes gate evidence from a recording and a probe log', async () => {
    const a = await analyzeLines(sample(), { probe, anchors: [{ name: 'lobby', wallMs: T0 + 20_000 - 60_000, gameSec: 20 }] });
    expect(a.span.events).toBe(70);
    expect(a.naming).toMatchObject({ pastTense: 0 });
    expect(a.naming.verdict).toMatch(/present tense/);
    expect(a.stream).toMatchObject({ endEvent: true, ticksPerGameSecond: 64, firstTick: 3840, lastTick: 3840 + 60 * 64 });
    expect(a.stream.wallSecPerGameSec).toBeCloseTo(1, 2);
    expect(a.bursts).toMatchObject({ intervalMedianSec: 1, ticksPerBurstMedian: 64 });
    expect(a.players.map((p) => [p.slot, p.name, p.controller, p.pawn])).toEqual([[1, 'Alpha', 3, 900], [7, 'Bravo', 4, 950]]);
    expect(a.kills).toHaveLength(1);
    expect(a.kills[0]!.attacker).toMatch(/^Alpha/);
    expect(a.kills[0]!.victim).toMatch(/^Bravo/);
    expect(a.objectives).toEqual([expect.objectContaining({ type: 'destroyable_building', entityIndex: 600, team: 2, maxHealth: 5000, lastHealth: 0, removedAs: 'deleted', position: [10, 20, 0] })]);
    expect(a.pawnBounds).toMatchObject({ min: [-100, -60, 0], max: [60, 200, 30] });
    expect(a.combatLog).toMatchObject({ entries: 1, bulk: 0, sampleKeys: ['tick', 'game_time', 'type', 'value'] });
    expect(a.sync!.fields.rtdelay).toEqual({ n: 2, min: 1.5, median: 2, max: 2.5 });
    expect(a.timing.playcast).toMatchObject({ samples: 1, leadMedianSec: 3, unmatched: 0 });
    expect(a.timing.marks).toEqual([expect.objectContaining({ label: 'kill', offsetSec: 4, killClock: '0:30' })]);
    expect(a.timing.anchors[0]).toMatchObject({ name: 'lobby', gameClock: '0:20', offsetSec: -60 });
    expect(a.timing.probeActions.find((x) => x.kind === 'walk')).toMatchObject({ text: 'spec_player 1', telemetryClock: '0:40' });
    expect(a.timing.broadcastUrls).toEqual(['https://dist1.steamcontent.com/tv/1']);
    const text = formatAnalysis(a, 'x.ndjson.gz');
    for (const s of ['G1', 'G4', 'G5', 'G6', 'Alpha', 'present tense']) expect(text).toContain(s);
  });

  it('says plainly when nothing arrived', async () => {
    const a = await analyzeLines([L(T0, '_meta', {}), L(T0 + 5, '_reconnect', { attempt: 1 })]);
    expect(a.span.events).toBe(0);
    expect(a.stream.reconnects).toBe(1);
    expect(formatAnalysis(a)).toContain('NO upstream events were recorded');
    expect(formatAnalysis(a)).toContain('No timing inputs given');
  });

  it('parses clocks, anchors and probe logs', () => {
    expect(parseGameClock('12:34')).toBe(754);
    expect(parseGameClock('1:02:03')).toBe(3723);
    expect(parseGameClock('-0:30')).toBe(-30);
    expect(parseGameClock('nope')).toBeNull();
    expect(parseAnchor('lobby@2026-11-26T20:00:00+06:00=12:34')).toEqual({ name: 'lobby', wallMs: Date.parse('2026-11-26T14:00:00Z'), gameSec: 754 });
    expect(parseAnchor('missing-at=12:34')).toBeNull();
    expect(parseProbeLog('{"t":1,"k":"mark","v":"kill"}\nbroken\n\n{"t":2,"k":"out"}\n')).toEqual([{ t: 1, k: 'mark', v: 'kill' }]);
  });
});

describe('observer record', () => {
  it('looks up the broadcast once, records the stream and keeps the API key out of the file', async () => {
    const dir = tmp();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/live/url')) return new Response(JSON.stringify({ broadcast_url: 'https://dist1-ord1.steamcontent.com/tv/abc' }), { status: 200 });
      if (url.endsWith('/sync')) return new Response(JSON.stringify({ tick: 100, rtdelay: 2 }), { status: 200 });
      if (url.includes('/v1/live/demo/events')) return new Response('event: hero_killed\ndata: {"tick":5,"game_time":1}\n\nevent: end\ndata: {"tick":6,"game_time":2}\n\n', { status: 200 });
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const logs: string[] = [];
    const r = await runRecord({ matchId: '42', liveEventsUrl: 'http://le:3000/', apiUrl: 'https://api.test', apiKey: 'SECRET', outDir: dir, syncPoll: true, maxReconnects: 1, fetchImpl: f, log: (s) => logs.push(s) });
    expect(r).toMatchObject({ ended: true, events: 2, reason: 'end event' });
    expect(calls.filter((c) => c.url.includes('/live/url'))).toHaveLength(1);
    expect((calls[0]!.init!.headers as Record<string, string>)['X-API-Key']).toBe('SECRET');
    expect(calls.some((c) => c.url === 'http://le:3000/v1/live/demo/events?broadcast_url=https%3A%2F%2Fdist1-ord1.steamcontent.com%2Ftv%2Fabc')).toBe(true);
    expect(logs.join('\n')).toContain('playcast "https://dist1-ord1.steamcontent.com/tv/abc"');
    const raw = await collect(r.path);
    expect(raw.filter((l) => !l.e.startsWith('_')).map((l) => l.e)).toEqual(['hero_killed', 'end']);
    expect(JSON.stringify(raw)).not.toContain('SECRET');
  });

  it('hands each /sync answer to onSync, with its receipt time', async () => {
    const ac = new AbortController(); const got: Array<{ body: Record<string, unknown>; at: number }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sync')) return new Response(JSON.stringify({ tick: 6400, maxtick: 7936, tps: 64 }), { status: 200 });
      // A stream that stays open until the run stops.
      return new Response(new ReadableStream({ start(c) { init?.signal?.addEventListener('abort', () => c.close(), { once: true }); } }), { status: 200 });
    }) as typeof fetch;
    const before = Date.now();
    await runRecord({
      broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: tmp(), syncPoll: true, maxReconnects: 0,
      fetchImpl: f, log: () => {}, signal: ac.signal, onSync: (body, at) => { got.push({ body, at }); ac.abort(); },
    });
    expect(got).toHaveLength(1);
    expect(got[0]!.body).toEqual({ tick: 6400, maxtick: 7936, tps: 64 });
    expect(got[0]!.at).toBeGreaterThanOrEqual(before);
  });

  it('only accepts broadcast hosts live-events accepts', () => {
    expect(isBroadcastHost('https://dist1-ord1.steamcontent.com/tv/1')).toBe(true);
    expect(isBroadcastHost('http://x.valve.net/tv')).toBe(true);
    expect(isBroadcastHost('https://evil.example.com/steamcontent.com')).toBe(false);
    expect(isBroadcastHost('not a url')).toBe(false);
  });

  it('gives up after the allowed number of failures and still closes the file', async () => {
    const dir = tmp();
    const f = (async () => new Response('broadcast not found', { status: 404 })) as unknown as typeof fetch;
    const r = await runRecord({ broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: dir, syncPoll: false, maxReconnects: 0, fetchImpl: f, log: () => {} });
    expect(r).toMatchObject({ ended: false, events: 0 });
    expect(r.reason).toMatch(/404/);
    expect((await collect(r.path)).map((l) => l.e)).toEqual(['_meta', '_end']);
  });
});

describe('observer probe', () => {
  it('logs netcon output, spots broadcast URLs, sends commands and records marks', async () => {
    const sent: string[] = [];
    const server = net.createServer((sock) => {
      sock.write('Welcome\r\n12.00. Set playcast URL https://dist1-ord1.steamcontent.com/tv/123\n');
      sock.write('12.50, Tick: 5120. playcast: Play delta Fragment 9\n');
      sock.on('data', (b) => sent.push(...b.toString().split('\n').filter(Boolean)));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => server.close());
    const input = new PassThrough(); const logs: string[] = [];
    const done = runProbe({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, tail: null, fromStart: false, outDir: tmp(), allowRemote: false, input, log: (s) => logs.push(s), reconnectMs: 50 });
    await vi.waitFor(() => expect(logs.some((l) => l.includes('broadcast URL candidate'))).toBe(true), { timeout: 5000 });
    input.write('status_json\n');
    input.write('\n');
    input.write(':mark slot3=Haze\n');
    await vi.waitFor(() => expect(sent).toContain('status_json'), { timeout: 5000 });
    input.write(':quit\n');
    const { path } = await done;
    const lines = parseProbeLog(readFileSync(path, 'utf8'));
    expect(lines.filter((l) => l.k === 'url').map((l) => l.v)).toEqual(['https://dist1-ord1.steamcontent.com/tv/123']);
    expect(lines.filter((l) => l.k === 'mark').map((l) => l.v)).toEqual(['kill', 'slot3=Haze']);
    expect(lines.some((l) => l.k === 'cmd' && l.v === 'status_json')).toBe(true);
    expect(lines.some((l) => l.k === 'out' && l.v.includes('Tick: 5120'))).toBe(true);
  });

  it('tails a console log read-only', async () => {
    const dir = tmp(); const file = join(dir, 'console.log');
    writeFileSync(file, 'old line\n');
    const input = new PassThrough(); const logs: string[] = [];
    const done = runProbe({ host: '127.0.0.1', port: null, tail: file, fromStart: false, outDir: dir, allowRemote: false, input, log: (s) => logs.push(s) });
    appendFileSync(file, 'new line one\nnew line two\n');
    await vi.waitFor(() => expect(logs.some((l) => l.includes('new line two'))).toBe(true), { timeout: 5000 });
    input.write('spec_player 1\n');
    input.write(':quit\n');
    const lines = parseProbeLog(readFileSync((await done).path, 'utf8'));
    expect(lines.filter((l) => l.k === 'out').map((l) => l.v)).toEqual(['new line one', 'new line two']);
    expect(lines.some((l) => l.k === 'cmd')).toBe(false);
    expect(logs.join('\n')).toContain('read-only');
  });

  it('refuses a non-local netcon host unless allowed', async () => {
    await expect(runProbe({ host: '10.0.0.5', port: 2121, tail: null, fromStart: false, outDir: tmp(), allowRemote: false, log: () => {} })).rejects.toThrow(/Refusing/);
  });
});
