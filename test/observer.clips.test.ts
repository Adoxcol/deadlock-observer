import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipDesk, ClipTracker, clipTitle, topPlays, type ClipPlan } from '../src/observer/clips.js';
import { Room } from '../src/observer/room.js';
import { obsAddress, obsAuth, ObsClient } from '../src/observer/obs.js';
import type { PlanSlot } from '../src/observer/planner.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { type ObsLogin, runSpectate } from '../src/observer/spectate.js';
import { FakeObs } from './fixtures/fakeObs.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only: a made-up OBS (fixtures/fakeObs.ts) and made-up fights. No live OBS was used.

const closing: (() => unknown)[] = [];
afterEach(async () => { for (const f of closing.splice(0).reverse()) await f(); });
const fake = async (set: Partial<FakeObs> = {}) => { const o = Object.assign(new FakeObs(), set); await o.start(); closing.push(() => o.stop()); return o; };
const client = (o: FakeObs, password: string | null = null, saveMs = 2000) => {
  const logs: string[] = [];
  const c = new ObsClient({ address: o.address, password, log: (l) => logs.push(l), retryMs: 30, pollMs: 40, saveMs });
  closing.push(() => c.stop()); c.start();
  return { c, logs };
};

describe('OBS client (obs.ts)', () => {
  it("answers the challenge as obs-websocket's documentation describes", () => {
    // The documentation's example salt and challenge; the answer was worked out separately from its steps.
    expect(obsAuth('supersecretpassword', 'lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=', '+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=')).toBe('1Ct943GAT+6YQUUX47Ia/ncufilbe6+oD6lY+5kaCu4=');
  });

  it('reads addresses', () => {
    expect(obsAddress(' 192.168.1.5 ')).toBe('192.168.1.5:4455');
    expect(obsAddress('ws://obs-pc:4460/')).toBe('obs-pc:4460');
    for (const bad of ['', 'a b', 'http://x', 'x:0', 'x:70000', 'user:pw@x', 'x/path']) expect(obsAddress(bad)).toBeNull();
  });

  it('connects with the password, starts the replay buffer, saves it and switches scenes', async () => {
    const o = await fake({ password: 'hunter2-secret' });
    const { c, logs } = client(o, 'hunter2-secret');
    await vi.waitFor(() => expect(c.status).toMatchObject({ state: 'connected', buffer: 'active', bufferSec: 45, scene: 'Game', scenes: ['Game', 'Break'] }));
    expect(await Promise.all([c.saveReplay(), c.saveReplay()])).toEqual(['C:/Users/Someone/Videos/Replay 1.mkv', 'C:/Users/Someone/Videos/Replay 2.mkv']);
    expect(o.mostAtOnce).toBe(1);
    await c.setScene('Break');
    expect(o.scene).toBe('Break');
    expect(logs.join('\n')).not.toContain('hunter2');
    // Stopped in OBS on purpose: it stays stopped.
    o.buffer = 'stopped'; o.event('ReplayBufferStateChanged', { outputActive: false });
    await vi.waitFor(() => expect(c.status.buffer).toBe('stopped'));
    await new Promise((r) => setTimeout(r, 150));
    expect(o.requests.filter((r) => r === 'StartReplayBuffer')).toHaveLength(1);
    await expect(c.saveReplay()).rejects.toThrow(/isn't running/);
  });

  it('counts on a new buffer length only once the buffer is restarted in OBS', async () => {
    const o = await fake({ bufferSec: '20' });
    const { c, logs } = client(o);
    await vi.waitFor(() => expect(c.status).toMatchObject({ buffer: 'active', bufferSec: 20, bufferNextSec: null }));
    o.bufferSec = '45';
    await vi.waitFor(() => expect(c.status).toMatchObject({ buffer: 'active', bufferSec: 20, bufferNextSec: 45 }));
    await new Promise((r) => setTimeout(r, 120));
    expect(c.status.bufferSec).toBe(20);
    expect(logs.filter((l) => /still holds 20 s.*45 s/.test(l))).toHaveLength(1);
    o.buffer = 'stopped'; o.event('ReplayBufferStateChanged', { outputActive: false });
    await vi.waitFor(() => expect(c.status.buffer).toBe('stopped'));
    o.buffer = 'active'; o.event('ReplayBufferStateChanged', { outputActive: true });
    await vi.waitFor(() => expect(c.status).toMatchObject({ buffer: 'active', bufferSec: 45, bufferNextSec: null }));
  });

  it('reads the length again at a restart too quick for the poll', async () => {
    const o = await fake({ bufferSec: '20' });
    const { c, logs } = client(o);
    await vi.waitFor(() => expect(c.status).toMatchObject({ buffer: 'active', bufferSec: 20 }));
    o.bufferSec = '60';
    o.event('ReplayBufferStateChanged', { outputActive: false }); o.event('ReplayBufferStateChanged', { outputActive: true });
    await vi.waitFor(() => expect(c.status).toMatchObject({ buffer: 'active', bufferSec: 60, bufferNextSec: null }));
    expect(logs.at(-1)).toMatch(/holds up to the last 60 s/);
  });

  it('stops trying after a refused password, and says so once', async () => {
    const o = await fake({ password: 'right' });
    const { c, logs } = client(o, 'wrong');
    await vi.waitFor(() => expect(c.status).toMatchObject({ state: 'refused', note: 'OBS refused the password' }));
    await new Promise((r) => setTimeout(r, 120));
    expect(o.connections).toBe(1);
    expect(logs).toHaveLength(1);
  });

  it('says when the replay buffer is off in OBS, and starts it once it is turned on', async () => {
    const o = await fake({ buffer: 'unavailable' });
    const { c } = client(o);
    await vi.waitFor(() => expect(c.status.buffer).toBe('unavailable'));
    await expect(c.saveReplay()).rejects.toThrow(/Settings > Output > Replay Buffer/);
    o.buffer = 'stopped';
    await vi.waitFor(() => expect(c.status.buffer).toBe('active'));
  });

  it('comes back after OBS drops, fails a save in progress, and gives up on one OBS never writes', async () => {
    const o = await fake({ writes: false });
    const { c } = client(o, null, 80);
    await vi.waitFor(() => expect(c.status.buffer).toBe('active'));
    await expect(c.saveReplay()).rejects.toThrow(/didn't say it saved/);
    const lost = expect(c.saveReplay()).rejects.toThrow(/closed/);
    await vi.waitFor(() => expect(o.saves).toBe(2));
    o.drop(); await lost;
    o.writes = true;
    await vi.waitFor(() => expect(c.status).toMatchObject({ state: 'connected', buffer: 'active' }));
    expect(await c.saveReplay()).toMatch(/Replay 3/);
  });
});

/** Slots every half second from 0: a 2v2 (1, 2 against 3, 4) from `from` to `to`, with kills [time, victim, attacker]. */
function slots(end: number, from: number, to: number, kills: [number, number, number][]): PlanSlot[] {
  return Array.from({ length: end * 2 + 1 }, (_, i) => {
    const t = i / 2;
    return {
      t, tick: t * 64, paused: false, suspended: false, values: {}, teams: { 1: 2, 2: 2, 3: 3, 4: 3, 5: 2, 6: 3 }, dead: {},
      fights: t >= from && t <= to ? [{ id: 7, members: [1, 2, 3, 4], centroid: [0, 0, 0], spread: 0, teamCentroids: {}, objective: false, startedAt: from, shot: 'pov' }] : [],
      kills: kills.filter(([k]) => k >= t && k < t + 0.5).map(([time, victim, attacker]) => ({ time, tick: time * 64, victim, attacker, assisters: [], firstBlood: false })),
      objectiveNear: null, ultCasts: [],
    } as PlanSlot;
  });
}
/** Plays the picture from 0 to `end` in tenths; the wall clock starts at 1,000 s. */
function play(tracker: ClipTracker, all: PlanSlot[], end: number, o: { onAir?: (t: number) => number | null; bufferSec?: number } = {}) {
  const out: { t: number; plan: ClipPlan }[] = [];
  for (let i = 0; i <= end * 10; i++) {
    const t = i / 10;
    const plan = tracker.step({ slots: all, picture: t, now: 1_000_000 + t * 1000, onAir: o.onAir ? o.onAir(t) : 3, afterSec: 3, bufferSec: o.bufferSec ?? 60 });
    if (plan) out.push({ t, plan });
  }
  return out;
}

describe('clip timing (clips.ts)', () => {
  it('saves once the picture, not telemetry, has shown the fight and its aftermath', () => {
    // Everything is known from the start (telemetry is 60 s ahead); the clip still waits for the picture.
    const got = play(new ClipTracker(2), slots(60, 10, 20, [[15, 1, 3], [18.2, 2, 3]]), 55);
    expect(got).toHaveLength(1);
    expect(got[0]!.t).toBeCloseTo(23, 0);
    expect(got[0]!.plan).toMatchObject({ more: false, sides: { 2: [1, 2], 3: [3, 4] }, startWall: 1_010_000 });
    expect(got[0]!.plan.kills.map((k) => [k.victim, k.wall])).toEqual([[1, 1_015_000], [2, 1_018_200]]);
  });

  it('leaves out fights with too few kills, off camera, or while the operator has the camera', () => {
    const two = slots(60, 10, 20, [[15, 1, 3], [18, 2, 3]]);
    expect(play(new ClipTracker(3), two, 55)).toEqual([]);
    expect(play(new ClipTracker(2), two, 55, { onAir: () => 5 })).toEqual([]);
    expect(play(new ClipTracker(2), two, 55, { onAir: () => null })).toEqual([]);
    // Cut away before the second kill: only one was on camera.
    expect(play(new ClipTracker(2), two, 55, { onAir: (t) => (t < 16 ? 3 : 5) })).toEqual([]);
  });

  it('waits for a kill close ahead in the picture', () => {
    // The fight's heroes drift apart at 16 s, and 2 falls at 21 s.
    const all = slots(60, 10, 16, [[14, 1, 3], [15, 4, 2], [21, 2, 3]]);
    const got = play(new ClipTracker(2), all, 55);
    expect(got).toHaveLength(1);
    expect(got[0]!.plan.kills).toHaveLength(3);
    expect(got[0]!.t).toBeCloseTo(24, 0);
  });

  it('saves a long fight in parts, before its first kill drops out of the buffer', () => {
    const got = play(new ClipTracker(2), slots(80, 10, 50, [[15, 1, 3], [18, 2, 3], [40, 3, 1], [44, 4, 1]]), 75, { bufferSec: 20 });
    expect(got.map((g) => [g.plan.more, g.plan.kills.length])).toEqual([[true, 2], [true, 2]]);
    // A 20 s buffer is only sure to give 11.5 s: the file starts on a keyframe.
    for (const g of got) expect(1000 + g.t - g.plan.kills[0]!.wall / 1000).toBeLessThan(11.5);
  });

  it('still clips two kills far apart when the first may just fit', () => {
    const got = play(new ClipTracker(2), slots(80, 10, 50, [[15, 1, 3], [30, 2, 3]]), 75, { bufferSec: 20 });
    expect(got.map((g) => g.plan.kills.length)).toEqual([2]);
    expect(got[0]!.t).toBeGreaterThanOrEqual(32);
    expect(got[0]!.t).toBeLessThan(34.1);
  });

  it("doesn't clip kills again after a clip asked for by hand", () => {
    const tr = new ClipTracker(2); const all = slots(60, 10, 20, [[15, 1, 3], [18, 2, 3]]);
    play(tr, all, 19);
    expect(tr.takeNow(1_019_000, 60).kills).toHaveLength(2);
    const later: unknown[] = [];
    for (let t = 19.1; t < 55; t += 0.1) { const p = tr.step({ slots: all, picture: t, now: 1_000_000 + t * 1000, onAir: 3, afterSec: 3, bufferSec: 60 }); if (p) later.push(p); }
    expect(later).toEqual([]);
  });

  it('suggests titles', () => {
    const name = (c: number) => `P${c}`; const sides = { 2: [1, 2], 3: [3, 4] };
    const f = (ks: [number, number | null][], objective = false) => clipTitle({ kills: ks.map(([victim, attacker]) => ({ time: 0, wall: 0, victim, attacker, teams: {} })), sides, objective, startWall: null }, name);
    expect(f([[1, 3], [2, 3]])).toBe('P3: 2 kills');
    expect(f([[1, 3]], true)).toBe('P3 kills P1 at an objective');
    expect(f([[1, 3], [2, 4], [3, 2]])).toBe('2v2 fight, Sapphire 2–1');
    expect(f([[1, 3], [3, 1]])).toBe('2v2 fight, 1–1');
    expect(f([[1, null]])).toBe('P1 dies');
    expect(f([])).toBe('2v2 fight');
  });

  it("lists a failed save with its reason, and only the file's name", async () => {
    const logs: string[] = []; let fail = true;
    const desk = new ClipDesk({ minKills: 2, name: String, log: (l) => logs.push(l), save: async () => { if (fail) throw new Error('OBS is not connected'); return 'C:\\Users\\Someone\\Videos\\a.mkv'; } });
    const m = { picture: 5, now: 1_000_000, bufferSec: 30 };
    desk.now('', m, false); await desk.finish(m, { auto: false, estimated: false });
    fail = false;
    desk.now('My clip', m, false); await desk.finish(m, { auto: false, estimated: false });
    expect(desk.clips).toMatchObject([{ title: 'My clip', state: 'saved', file: 'a.mkv' }, { title: 'Clip', state: 'failed', note: 'OBS is not connected' }]);
    expect(logs.join('\n')).not.toContain('Someone');
  });
});

describe('top plays', () => {
  const c = (id: number, kills: number, objective = false) => ({ id, kills, objective });
  it("picks the most kills first, then fights at an objective, in the match's order", () => {
    const all = [c(6, 2), c(5, 4), c(4, 2, true), c(3, 0, true), c(2, 3), c(1, 2)];
    expect(topPlays(all, 3).map((x) => x.id)).toEqual([2, 4, 5]);
    expect(topPlays(all, 4).map((x) => x.id)).toEqual([2, 4, 5, 6]); // of two alike, the later one
    expect(topPlays(all).map((x) => x.id)).toEqual([1, 2, 4, 5, 6]);
    expect(topPlays([c(1, 0)])).toEqual([]);
  });

  it('knows whom a clip is about', async () => {
    const desk = new ClipDesk({ minKills: 2, name: String, log: () => {}, save: async () => 'a.mkv' });
    const all = slots(60, 10, 20, [[15, 1, 3], [18.2, 2, 3]]);
    for (let i = 0; i <= 300; i++) desk.tick({ slots: all, picture: i / 10, now: 1e6 + i * 100, onAir: 3, afterSec: 3, bufferSec: 60 }, { auto: true, estimated: false });
    expect(desk.clips[0]).toMatchObject({ kills: 2, objective: false, star: 3, team: 3 });
    desk.now('Mine', { picture: 40, now: 9e9, bufferSec: 30 }, false);
    expect(desk.clips[0]).toMatchObject({ kills: 0, star: null, team: null });
  });
  it('saves a clip all the same when OBS gives no picture of it', async () => {
    for (const still of [undefined, async () => null, async () => { throw new Error('refused'); }]) {
      const desk = new ClipDesk({ minKills: 1, name: String, log: () => {}, save: async () => 'C:/x/Replay 1.mkv', still });
      const c = desk.now('Mine', { picture: 40, now: 9e9, bufferSec: 30 }, false);
      await vi.waitFor(() => expect(c.state).toBe('saved'));
      expect(c.picture).toBe(false); expect(desk.pictureOf(c.id)).toBeNull();
    }
  });
});

describe('clips in the spectator', () => {
  it('connects from the control room, clips the fight on camera as the picture shows it, and keeps the password out of everything', async () => {
    const o = await fake({ password: 'hunter2-secret' });
    // The first 8 s at once, then live: telemetry and the picture (2 s behind it) both move as in a match.
    const lines = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end');
    const text = (l: (typeof lines)[number]) => new TextEncoder().encode(`event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`);
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) {
        const t0 = Date.now() - 9000; // the recording's times start at 1 s
        const timer = setInterval(() => { while (lines.length && lines[0]!.t <= Date.now() - t0) c.enqueue(text(lines.shift()!)); }, 20);
        init?.signal?.addEventListener('abort', () => { clearInterval(timer); c.close(); }, { once: true });
      },
    }), { status: 200 })) as typeof fetch;
    const outDir = mkdtempSync(join(tmpdir(), 'observer-clips-')); closing.push(() => rmSync(outDir, { recursive: true, force: true }));
    const logs: string[] = []; const kept: (ObsLogin | null)[] = [];
    let url = ''; let token = ''; const ac = new AbortController();
    const room = new Room({ port: 0, apiUrl: 'https://api.test', print: (l) => logs.push(l), onOpen: (u, t) => { url = u; token = t; } }); closing.push(() => room.close());
    await room.open();
    const run = runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir, syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 2, anticipationSec: 1.5,
      playcast: false, tvDebug: false, signal: ac.signal, input: new PassThrough(), log: (l) => logs.push(l),
      room, clipKills: 1, onObs: (l) => kept.push(l),
    });
    try {
      await vi.waitFor(() => expect(url).not.toBe(''), { timeout: 5000 });
      const api = async (path: string, body?: unknown) => { const r = await fetch(url + path, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() as any }; };
      const cmd = async (line: string) => (await api('/api/command', { line })).body.replies.join('\n') as string;
      expect((await api('/api/state')).body.obs).toMatchObject({ state: 'off', clips: [] });
      expect(await cmd(':clip')).toMatch(/OBS is not connected/);
      expect((await api('/api/obs', { address: 'not an address', password: 'x' })).status).toBe(400);
      expect((await api('/api/obs', { address: o.address, password: 'hunter2-secret' })).status).toBe(200);
      expect(kept).toEqual([{ address: o.address, password: 'hunter2-secret' }]);
      await cmd(':take Cy');
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs).toMatchObject({ state: 'connected', buffer: 'active', scenes: ['Game', 'Break'] }), { timeout: 5000 });
      expect(await cmd(':scene Nope')).toMatch(/no scene "Nope"\. Scenes: Game, Break/);
      await cmd(':scene Break'); await vi.waitFor(() => expect(o.scene).toBe('Break'));

      // The kill is at 9.7 s and the picture is around 6 s, so nothing is saved at first.
      expect(o.saves).toBe(0);
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.clips).toMatchObject([{ kind: 'auto', state: 'saved', title: 'Cy kills Ana', kills: 1, file: 'Replay 1.mkv' }]), { timeout: 12_000, interval: 100 });
      const clip = (await api('/api/state')).body.obs.clips[0];
      // Its picture is what OBS showed at the kill, for this page only.
      expect(clip).toMatchObject({ picture: true, takes: expect.any(Number) });
      const still = await fetch(`${url}/api/obs/clips/${clip.id}/picture`, { headers: { authorization: `Bearer ${token}` } });
      expect([still.status, still.headers.get('content-type')]).toEqual([200, 'image/jpeg']); expect(Buffer.from(await still.arrayBuffer())).toEqual(o.still);
      expect((await fetch(`${url}/api/obs/clips/${clip.id}/picture`)).status).toBe(401);
      expect((await fetch(`${url}/api/obs/clips/99/picture`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
      expect(clip.time).toBeGreaterThan(9.7 + DEFAULT_PROFILE.plan.aftermathSec);
      await cmd(':clip Nice one');
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.clips[0]).toMatchObject({ kind: 'manual', state: 'saved', title: 'Nice one' }));
      // A replay: its scene is made first, then the clip plays and OBS goes back to the scene before it.
      expect(await cmd(':replay')).toMatch(/usage: :replay/);
      expect((await api('/api/state')).body.obs.replay).toMatchObject({ ready: false, playing: null });
      expect(await cmd(':replay 1 fight')).toMatch(/shows no fight of three kills/); expect(await cmd(':replay last fight')).toMatch(/No saved clip shows a fight/); expect(clip).toMatchObject({ fight: false, killsAt: [expect.any(Number), expect.any(Number)] });
      await cmd(':replay setup');
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.ready).toBe(true), { timeout: 5000 });
      await cmd(':replay last');
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toMatchObject({ id: 2, title: 'Nice one', opening: false }), { timeout: 5000 });
      await vi.waitFor(() => expect(o.scene).toBe('Observer Replay'));
      expect((await api('/api/state')).body.obs.replay).toHaveProperty('quiet');
      expect((await api('/api/state')).body.obs.waiting).toMatch(/replay is on stream/);
      expect(await cmd(':clip')).toMatch(/only show that again/);
      expect(await api('/api/obs', { address: null })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/Go back to live first/) } });
      await cmd(':replay back');
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toBeNull());
      expect(o.scene).toBe('Break');
      await cmd(':replay #1 slow');
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toMatchObject({ id: 1, slow: true, opening: false }), { timeout: 5000 });
      await cmd(':replay back'); await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toBeNull()); expect(o.scene).toBe('Break');
      // A fight replay: the clip to its end, then its fight's scene, then back. Which fight it is, and its scene: observer.fights.test.ts.
      const of = vi.spyOn(room, 'fightOf').mockImplementation((k) => (k ? 100 : null)); const shown: unknown[] = []; const long = o.clipMs; o.clipMs = 500;
      const scene = vi.spyOn(room, 'showFight').mockImplementation(async (t) => { shown.push(t, o.scene); });
      expect((await api('/api/state')).body.obs.clips).toMatchObject([{ id: 2, fight: true }, { id: 1, fight: true }]);
      expect(await cmd(':replay last fight')).toMatch(/clip #2, then its Team fight scene/);
      await vi.waitFor(() => expect(shown).toEqual([100, 'Observer Replay']), { timeout: 5000 });
      await vi.waitFor(() => expect(o.scene).toBe('Break'), { timeout: 5000 });
      of.mockRestore(); scene.mockRestore(); o.clipMs = long;
      // The reel: clips in the order chosen, and still there after the match.
      expect(await cmd(':reel')).toMatch(/empty/); expect(await cmd(':reel play')).toMatch(/empty/);
      expect(await cmd(':reel add 9')).toMatch(/no saved clip #9/); expect(await cmd(':reel all')).toMatch(/reel: #1, #2/);
      expect(await cmd(':reel up 2')).toMatch(/reel: #2, #1/); expect(await cmd(':reel up 2')).toMatch(/reel: #2, #1/); expect(await cmd(':reel add 1')).toMatch(/reel: #2, #1/);
      expect(await cmd(':reel remove 7')).toMatch(/not in the reel/); expect(await cmd(':reel sideways')).toMatch(/usage: :reel/);
      expect((await api('/api/state')).body.obs.reel).toMatchObject({ clips: [{ id: 2, title: 'Nice one' }, { id: 1 }], takes: expect.any(Number) });
      const state = JSON.stringify((await api('/api/state')).body);
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toBeNull());
      await cmd(':quit'); await run;
      const after = (await api('/api/state')).body;
      expect(after).toMatchObject({ idle: true, obs: { state: 'connected', replay: { ready: true, quiet: null }, reel: { clips: [{ id: 2 }, { id: 1 }] } } });
      expect(after.roster.length).toBeGreaterThan(0); expect(JSON.stringify(after)).not.toMatch(/hunter2|Someone/);
      o.clipMs = 500; o.scene = 'Game';
      expect(await cmd(':take 1')).toMatch(/No match/); expect(await cmd(':reel play')).toMatch(/opening 2 clips/);
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toMatchObject({ id: 1, reel: { at: 2, of: 2 } }), { timeout: 5000, interval: 20 });
      await vi.waitFor(async () => expect((await api('/api/state')).body.obs.replay.playing).toBeNull(), { timeout: 5000 });
      expect(o.scene).toBe('Game');
      // Closing the launcher during one puts the stream back.
      await cmd(':reel play'); await vi.waitFor(() => expect(o.scene).toBe('Observer Replay'), { timeout: 5000 });
      await room.close(); expect(o.scene).toBe('Game');
      expect(state).not.toMatch(/hunter2|Someone/);
      expect(logs.join('\n')).not.toContain('hunter2');
      const list = readdirSync(outDir).find((f) => f.includes('-clips-'))!;
      const saved = readFileSync(join(outDir, list), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(saved).toMatchObject([{ title: 'Cy kills Ana', file: 'C:/Users/Someone/Videos/Replay 1.mkv' }, { title: 'Nice one' }]);
      for (const f of readdirSync(outDir)) expect(readFileSync(join(outDir, f)).includes('hunter2')).toBe(false);
    } finally { ac.abort(); await run.catch(() => {}); }
  }, 25_000);
});
