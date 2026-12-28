import { afterEach, describe, expect, it } from 'vitest';
import { checkItems, findOverlay, lookAtObs, runCheck, type CheckFacts, type OverlaySource } from '../src/observer/check.js';
import { REPLAY_SCENE } from '../src/observer/instantReplay.js';
import { type ObsStatus } from '../src/observer/obs.js';
import { Room } from '../src/observer/room.js';
import { FakeObs } from './fixtures/fakeObs.js';

const KEY = 'overlay-key-0123456789abcdef'; const URL_ = `http://127.0.0.1:41730/overlay#key=${KEY}`;
const closing: Array<() => unknown> = [];
afterEach(async () => { for (const c of closing.splice(0)) await c(); });

const STATUS: ObsStatus = { state: 'connected', note: '', buffer: 'active', bufferSec: 60, bufferNextSec: null, scene: 'Game', scenes: ['Game', REPLAY_SCENE] };
const facts = (o: Partial<CheckFacts> = {}, status: Partial<ObsStatus> = {}): CheckFacts => ({
  match: true, game: 'ok', delay: { sec: 42.4, from: 'console' }, autoClips: true,
  obs: { status: { ...STATUS, ...status }, address: '127.0.0.1:4455', ask: async () => ({}) }, ...o,
});
const items = (f: CheckFacts, overlay: OverlaySource = { found: 'yes', name: 'Overlay' }, asked: number | null = 1000) =>
  Object.fromEntries(checkItems(f, overlay, asked, 1500).map((i) => [i.id, i]));
const states = (r: ReturnType<typeof items>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.state]));

describe('the pre-show check (check.ts)', () => {
  it('is all green when everything is ready, and says no more than that', () => {
    const r = items(facts());
    expect(new Set(Object.values(states(r)))).toEqual(new Set(['ok'])); expect(Object.values(r).every((i) => !i.fix)).toBe(true);
    expect(r.delay!.text).toBe('42 s, measured.');
  });

  it('gives a way to fix each thing that is missing', () => {
    const bad = (r: ReturnType<typeof items>, id: string, state: string, fix: RegExp) => { expect(r[id]!.state).toBe(state); expect(r[id]!.fix).toMatch(fix); };
    bad(items(facts({ game: 'closed', launchOptions: '-insecure -netconport 1' })), 'game', 'bad', /-netconport 1/);
    bad(items(facts({ game: 'silent' })), 'game', 'bad', /start it from the observer/);
    bad(items(facts({ delay: { sec: 25, from: 'assumed' } })), 'delay', 'warn', /Kill on screen/);
    bad(items(facts({ delay: { sec: null, from: null } })), 'delay', 'warn', /match plays/);
    bad(items(facts({ autoClips: false })), 'clips', 'warn', /Clip fights/);
    bad(items(facts({}, { buffer: 'unavailable' })), 'buffer', 'bad', /Replay Buffer/);
    bad(items(facts({}, { buffer: 'stopped' })), 'buffer', 'bad', /Start Replay Buffer/);
    bad(items(facts({}, { bufferSec: 20 })), 'buffer', 'warn', /45 s/);
    bad(items(facts({}, { bufferNextSec: 90 })), 'buffer', 'warn', /Stop and start/);
    bad(items(facts({}, { scenes: ['Game'] })), 'replays', 'warn', /Set up replays/);
    bad(items(facts(), { found: 'no' }), 'overlay', 'bad', /1920 wide/);
    bad(items(facts(), { found: 'other', name: 'Old one' }), 'overlay', 'bad', /"Old one"/);
    bad(items(facts(), { found: 'hidden', name: 'Overlay' }), 'overlay', 'warn', /"Game"/);
    for (const asked of [null, -20_000]) bad(items(facts(), undefined, asked), 'overlay', 'bad', /Refresh cache/);
  });

  it('says what waits on OBS, and what waits on a match', () => {
    const r = items(facts({}, { state: 'refused', note: 'OBS refused the password', buffer: null, scenes: [] }));
    expect(states(r)).toMatchObject({ obs: 'bad', overlay: 'off', buffer: 'off', replays: 'off', game: 'ok' });
    expect(items(facts({ obs: null })).obs!.fix).toMatch(/Connect OBS/);
    const idle = items(facts({ match: false, delay: null, game: 'playing' }, { buffer: 'stopped' }));
    expect(states(idle)).toMatchObject({ delay: 'off', game: 'off', buffer: 'ok' }); expect(idle.buffer!.text).toMatch(/Starts with the match/);
    const away = facts(); away.obs!.address = '192.168.1.5:4455'; expect(items(away).overlay!.state).toBe('off');
  });

  it("finds the overlay's source in OBS by its address", async () => {
    const at = (list: Array<[string, unknown]>, active: string[]) => findOverlay(async (type, d) => (type === 'GetInputList' ? { inputs: list.map(([inputName]) => ({ inputName })) }
      : type === 'GetInputSettings' ? { inputSettings: { url: list.find(([n]) => n === d!.inputName)![1] } } : { videoActive: active.includes(String(d!.sourceName)) }), URL_);
    const alerts: [string, unknown] = ['Alerts', 'https://example.com/overlay']; const file: [string, unknown] = ['File', undefined];
    expect(await at([alerts, file, ['Replay', URL_.replace('/overlay', '/overlay/replay')]], [])).toEqual({ found: 'no' });
    expect(await at([alerts, ['Mine', URL_]], ['Mine'])).toEqual({ found: 'yes', name: 'Mine' });
    expect(await at([['Mine', URL_.replace('127.0.0.1', 'localhost')]], ['Mine'])).toEqual({ found: 'yes', name: 'Mine' });
    expect(await at([['Old', URL_.replace('41730', '5000')], ['Mine', URL_]], [])).toEqual({ found: 'hidden', name: 'Mine' });
    expect(await at([['Old', URL_.replace(KEY, 'another')]], ['Old'])).toEqual({ found: 'other', name: 'Old' });
  });

  it('looks at OBS between matches without starting or changing anything', async () => {
    const o = new FakeObs(); await o.start(); closing.push(() => o.stop());
    const obs = await lookAtObs({ address: `127.0.0.1:${o.port}`, password: o.password }); closing.push(() => obs.stop());
    const r = await runCheck({ ...facts({ match: false }), obs: { status: obs.status, address: `127.0.0.1:${o.port}`, ask: obs.ask.bind(obs) } }, URL_, () => null);
    expect(r.find((i) => i.id === 'obs')!.state).toBe('ok');
    expect(o.requests.filter((q) => !/^Get/.test(q))).toEqual([]);
  });

  it('answers the host only, during a match and between them, and never gives the key away', async () => {
    let url = ''; let done = 0; let looks = 0;
    const room = new Room({ port: 0, token: 'host-token-0123456789', overlayKey: KEY, apiUrl: 'https://api.test', print: () => {}, onOpen: (u) => { url = u; },
      idleCheck: async () => { looks++; return { facts: facts({ match: false, obs: null }), done: () => { done++; } }; } });
    closing.push(() => room.close()); await room.open();
    const check = (auth: string) => fetch(`${url}/api/check`, { method: 'POST', headers: { authorization: `Bearer ${auth}` } });
    expect((await check(KEY)).status).toBe(401);
    const both = await Promise.all([check('host-token-0123456789'), check('host-token-0123456789')]);
    expect(both.map((x) => x.status)).toEqual([200, 200]); expect([looks, done]).toEqual([done, looks]);
    const ask = async (type: string) => (type === 'GetInputList' ? { inputs: [{ inputName: 'Old' }] } : { inputSettings: { url: `http://127.0.0.1:1/overlay#key=${KEY}` } });
    room.attach({ state: () => ({}), command: () => [], obs: () => {}, overlay: () => ({}), check: () => ({ ...facts(), obs: { ...facts().obs!, ask } }) });
    const text = await (await check('host-token-0123456789')).text();
    expect(text).toContain('has an old address'); expect(text).not.toContain(KEY); expect(looks).toBe(done);
  });
});
