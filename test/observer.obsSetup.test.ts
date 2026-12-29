import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPLAY_SCENE } from '../src/observer/instantReplay.js';
import { LIVE_SCENE, ownObsLogin, type Login, type SetupResult } from '../src/observer/obsSetup.js';
import { Room, type RoomSession } from '../src/observer/room.js';
import { FakeObs } from './fixtures/fakeObs.js';

const closing: Array<() => unknown> = [];
afterEach(async () => { for (const c of closing.splice(0).reverse()) await c(); });

const KEY = 'overlay-key-0123456789abcdef'; const PASSWORD = 'made-up-password';

/** A room between matches with a made-up OBS; nothing here reads this PC's own OBS. */
async function start(change: (o: FakeObs) => void = () => {}, logins: { kept?: Login | null; own?: (o: FakeObs) => Login | null } = {}) {
  const obs = new FakeObs(); obs.items.set('Game', []); change(obs); await obs.start(); closing.push(() => obs.stop());
  let kept = logins.kept ?? null; const said: string[] = []; let url = '';
  const room = new Room({
    port: 0, overlayKey: KEY, apiUrl: 'http://127.0.0.1:9', print: (l) => said.push(l), onOpen: (u) => { url = u; }, token: 'made-up-token-0123456789',
    obsLogin: { kept: () => kept, keep: (l) => { kept = l; }, own: () => (logins.own ? logins.own(obs) : { address: obs.address, password: obs.password }) },
  });
  await room.open(); closing.push(() => room.close());
  const press = async (body: object = {}) => {
    const r = await fetch(`${url}/api/obs/setup`, { method: 'POST', headers: { Authorization: 'Bearer made-up-token-0123456789', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await r.json() as SetupResult & { error?: string };
    return { status: r.status, ...answer, by: Object.fromEntries((answer.items ?? []).map((i) => [i.id, i])) };
  };
  return { obs, room, press, said, url, kept: () => kept };
}
const states = (r: { by: Record<string, { state: string }> }) => Object.fromEntries(Object.entries(r.by).map(([k, v]) => [k, v.state]));

describe('Set up OBS (obsSetup.ts)', () => {
  it('makes everything in one press, between matches, and keeps the connection', async () => {
    const t = await start((o) => { o.password = PASSWORD; });
    const r = await t.press();
    expect(states(r)).toEqual({ obs: 'ok', scene: 'ok', replays: 'ok', buffer: 'ok', stage: 'ok' });
    expect(t.obs.scenes).toEqual(['Break', 'Game', LIVE_SCENE, REPLAY_SCENE]); expect(t.obs.scene).toBe(LIVE_SCENE);
    expect(t.obs.items.get(LIVE_SCENE)).toEqual(['Castlock game', 'Castlock overlay']);
    expect(t.obs.inputs.get('Castlock game')).toMatchObject({ kind: 'game_capture', settings: { capture_mode: 'window', window: 'Deadlock:SDL_app:deadlock.exe' } });
    expect(t.obs.inputs.get('Castlock overlay')).toMatchObject({ kind: 'browser_source', settings: { url: `${t.url}/overlay#key=${KEY}`, width: 1920, height: 1080 } });
    expect(t.obs.transforms.filter((x) => x.sceneName === LIVE_SCENE)).toHaveLength(2);
    expect(t.kept()).toEqual({ address: t.obs.address, password: PASSWORD });
    // The overlay's key and the password stay out of the log and the answer.
    const out = t.said.filter((l) => !l.startsWith('Control')).join('\n') + JSON.stringify(r); expect(out).not.toContain(KEY); expect(out).not.toContain(PASSWORD);
  });

  it('adds only what is missing when pressed again', async () => {
    const t = await start(); await t.press();
    const before = [t.obs.scenes.length, t.obs.inputs.size];
    expect(states(await t.press())).toEqual({ obs: 'ok', scene: 'ok', replays: 'ok', buffer: 'ok', stage: 'ok' });
    expect([t.obs.scenes.length, t.obs.inputs.size]).toEqual(before); expect(t.obs.items.get(LIVE_SCENE)).toHaveLength(2);
    t.obs.items.set(LIVE_SCENE, ['Castlock overlay']); await t.press();
    expect(t.obs.items.get(LIVE_SCENE)!.sort()).toEqual(['Castlock game', 'Castlock overlay']);
  });

  it('leaves the scene on while OBS is streaming or recording', async () => {
    for (const busy of ['stream', 'record'] as const) {
      const t = await start((o) => { o.busy = busy; }); const r = await t.press();
      expect(r.by.stage).toMatchObject({ state: 'warn', text: expect.stringContaining(`${busy}ing`) }); expect(t.obs.scene).toBe('Game'); expect(t.obs.scenes).toContain(LIVE_SCENE);
    }
  });

  it("uses the user's own overlay scene and Deadlock source, and puts an old overlay address right", async () => {
    const t = await start();
    t.obs.inputs.set('My overlay', { kind: 'browser_source', settings: { url: 'http://127.0.0.1:41730/overlay#key=an-old-key-0123456' }, muted: false }); t.obs.items.set('Game', ['My overlay']);
    const r = await t.press();
    expect(r.by.scene).toMatchObject({ state: 'ok', text: 'Your scene "Game" has the overlay already, so keep using it. Its old address was put right.' }); expect(r.by.stage).toBeUndefined();
    expect(t.obs.scenes).not.toContain(LIVE_SCENE); expect(t.obs.scene).toBe('Game'); expect(t.obs.inputs.get('My overlay')!.settings.url).toBe(`${t.url}/overlay#key=${KEY}`);

    const u = await start(); u.obs.inputs.set('Their Deadlock', { kind: 'game_capture', settings: { capture_mode: 'window', window: 'Deadlock:SDL_app:deadlock.exe' }, muted: false });
    await u.press(); expect(u.obs.items.get(LIVE_SCENE)).toEqual(['Their Deadlock', 'Castlock overlay']); expect(u.obs.inputs.has('Castlock game')).toBe(false);
  });

  it('turns clip saving on, and says that OBS needs a restart for it', async () => {
    const t = await start((o) => { o.buffer = 'unavailable'; o.bufferSec = '20'; }); const r = await t.press();
    expect(r.by.buffer).toMatchObject({ state: 'warn', fix: expect.stringContaining('Close OBS') }); expect(t.obs.profile).toEqual({ 'AdvOut/RecRBTime': '45', 'AdvOut/RecRB': 'true' });
    // A custom FFmpeg recording has no replay buffer, whatever is set.
    const u = await start((o) => { o.buffer = 'unavailable'; o.profile = { 'AdvOut/RecType': 'FFmpeg' }; });
    expect((await u.press()).by.buffer!.fix).toMatch(/recording type/); expect(u.obs.profile).toEqual({ 'AdvOut/RecType': 'FFmpeg' });
  });

  it('makes a short buffer longer and restarts it, and never makes one shorter', async () => {
    const t = await start((o) => { o.buffer = 'active'; o.bufferSec = '20'; }); expect((await t.press()).by.buffer!.state).toBe('ok');
    expect(t.obs.profile['AdvOut/RecRBTime']).toBe('45'); expect(t.obs.requests.filter((x) => /^(Stop|Start)ReplayBuffer$/.test(x))).toEqual(['StopReplayBuffer', 'StartReplayBuffer']);
    const u = await start((o) => { o.buffer = 'active'; o.bufferSec = '90'; }); expect((await u.press()).by.buffer!.text).toContain('90 s');
    expect(u.obs.profile).toEqual({}); expect(u.obs.requests).not.toContain('StopReplayBuffer');
  });

  it('says what to do when OBS is closed or refuses, and takes a typed password', async () => {
    const t = await start((o) => { o.password = PASSWORD; }, { own: (o) => ({ address: o.address, password: 'wrong' }) });
    expect(await t.press()).toMatchObject({ connected: false, refused: true }); expect(t.kept()).toBeNull(); expect(t.obs.scenes).toHaveLength(2);
    expect(await t.press({ password: PASSWORD })).toMatchObject({ connected: true }); expect(t.kept()!.password).toBe(PASSWORD);
    await t.obs.stop(); closing.splice(0, 1);
    const r = await t.press(); expect(r).toMatchObject({ connected: false, refused: false }); expect(r.by.obs!.fix).toMatch(/Enable WebSocket server/);
    expect(await t.press({ address: 'not an address' })).toMatchObject({ status: 400 });
  });

  it("falls back to this PC's own login when the kept one is out of date", async () => {
    const t = await start((o) => { o.password = PASSWORD; }, { kept: { address: '127.0.0.1:1', password: 'old' } });
    expect(await t.press()).toMatchObject({ connected: true }); expect(t.kept()).toEqual({ address: t.obs.address, password: PASSWORD });
  });

  it('goes on when one part fails, and says which', async () => {
    const t = await start((o) => { o.refuses = ['SetProfileParameter']; o.bufferSec = '20'; }); const r = await t.press();
    expect(states(r)).toEqual({ obs: 'ok', scene: 'ok', replays: 'ok', buffer: 'bad', stage: 'ok' });
  });

  it('waits for the roster check and for a replay to end, and gives a match its connection', async () => {
    const t = await start(); let state: object = { gate: { reason: 'x' } }; const given: unknown[] = [];
    t.room.attach({ state: () => state, command: () => [], overlay: () => ({}), obs: (l) => { given.push(l); } } as RoomSession);
    expect(await t.press()).toMatchObject({ status: 400, error: expect.stringMatching(/roster check/) });
    state = { gate: null, obs: { replay: { playing: { id: 1 } } } }; expect(await t.press()).toMatchObject({ status: 400, error: expect.stringMatching(/Go back to live/) });
    expect(t.obs.connections).toBe(0);
    state = { gate: null }; expect(await t.press()).toMatchObject({ connected: true }); expect(given).toEqual([{ address: t.obs.address, password: null }]);
  });

  it("reads this PC's own OBS settings, only while its server is on", () => {
    const dir = mkdtempSync(join(tmpdir(), 'obs-login-')); closing.push(() => rmSync(dir, { recursive: true, force: true }));
    const at = join(dir, 'obs-studio', 'plugin_config', 'obs-websocket'); mkdirSync(at, { recursive: true });
    const write = (c: unknown) => writeFileSync(join(at, 'config.json'), typeof c === 'string' ? c : JSON.stringify(c));
    expect(ownObsLogin(dir)).toBeNull(); expect(ownObsLogin(undefined)).toBeNull();
    write({ server_enabled: true, server_port: 4466, auth_required: true, server_password: PASSWORD }); expect(ownObsLogin(dir)).toEqual({ address: '127.0.0.1:4466', password: PASSWORD });
    write({ server_enabled: true, server_port: 4455, auth_required: false, server_password: PASSWORD }); expect(ownObsLogin(dir)!.password).toBeNull();
    write({ server_enabled: false, server_password: PASSWORD }); expect(ownObsLogin(dir)).toBeNull();
    write('not json'); expect(ownObsLogin(dir)).toBeNull();
  });
});
