import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipDesk } from '../src/observer/clips.js';
import { ObsClient } from '../src/observer/obs.js';
import { REPLAY_SCENE, ReplayDesk, quietFor, replayStart, replayTakes } from '../src/observer/instantReplay.js';
import { Room } from '../src/observer/room.js';
import { ReplayPage, type ReplayCard } from '../src/observer/replayPage.js';
import { FakeObs } from './fixtures/fakeObs.js';

// SYNTHETIC TEST DATA only: a made-up OBS (fixtures/fakeObs.ts). No live OBS was used.

const closing: (() => unknown)[] = [];
afterEach(async () => { for (const f of closing.splice(0).reverse()) await f(); });

const CLIP = { id: 3, title: 'Cy: 2 kills', path: 'C:/Videos/Replay 3.mp4', fightSec: null, cleanSec: null };
async function desk(set: Partial<FakeObs> = {}, ready = true, page: ReplayPage | null = null) {
  const o = Object.assign(new FakeObs(), set); await o.start(); closing.push(() => o.stop());
  const logs: string[] = [];
  const c = new ObsClient({ address: o.address, password: null, log: () => {}, retryMs: 30, pollMs: 40, onEvent: (t, d) => r.event(t, d) });
  const r: ReplayDesk = new ReplayDesk({ obs: () => c, log: (l) => logs.push(l), openMs: 900, page: () => page });
  closing.push(() => c.stop()); c.start();
  const timer = setInterval(() => r.tick(Date.now()), 20); closing.push(() => clearInterval(timer));
  await vi.waitFor(() => expect(c.status.buffer).toBe('active'));
  if (ready) { await r.setup(); await vi.waitFor(() => expect(r.view(Date.now()).ready).toBe(true)); }
  return { o, c, r, logs };
}
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const live = (r: ReplayDesk) => vi.waitFor(() => expect(r.view(Date.now()).playing).toBeNull(), { timeout: 4000 });

describe('replays (instantReplay.ts)', () => {
  it('starts 3 s before the fight, and never inside an earlier replay', () => {
    expect(replayStart(45, { fightSec: 30, cleanSec: null })).toBe(12);
    expect(replayStart(45, { fightSec: 44, cleanSec: null })).toBe(0);
    expect(replayStart(45, { fightSec: null, cleanSec: null })).toBe(0);
    expect(replayStart(45, { fightSec: null, cleanSec: 20 })).toBe(33.5);
    expect(replayStart(45, { fightSec: 19, cleanSec: 20 })).toBe(33.5);
  });

  it('makes one scene, once, and leaves the others alone', async () => {
    const { o, r } = await desk({}, false);
    await expect(r.play(CLIP)).rejects.toThrow(/Set up replays first/);
    await r.setup();
    expect(o.scenes).toEqual(['Break', 'Game', REPLAY_SCENE]); expect(o.scene).toBe('Game');
    expect([...o.items.keys()]).toEqual([REPLAY_SCENE]);
    expect(o.inputs.get('Observer Replay clip')).toMatchObject({ kind: 'ffmpeg_source', muted: true });
    expect(o.inputs.get('Observer Replay label')).toMatchObject({ kind: 'text_gdiplus_v3', settings: { text: ' REPLAY ' } });
    const n = o.requests.filter((x) => /^(Create|SetSceneItem)/.test(x)).length;
    await r.setup();
    expect(o.requests.filter((x) => /^(Create|SetSceneItem)/.test(x))).toHaveLength(n);
  });

  it("won't take over a source of the user's with the same name", async () => {
    const { r } = await desk({ inputs: new Map([['Observer Replay clip', { kind: 'image_source', settings: {}, muted: false }]]) }, false);
    await expect(r.setup()).rejects.toThrow(/Rename it/);
  });

  it('plays a clip without sound and goes back to the scene before it, ten times in a row', async () => {
    const { o, r, logs } = await desk({ clipMs: 1000 });
    for (let i = 0; i < 10; i++) {
      const from = i % 2 ? 'Break' : 'Game';
      o.switchTo(from);
      // The same file every other time: OBS may not start that again by itself.
      await r.play({ ...CLIP, id: i, path: `C:/Videos/${i >> 1}.mp4`, fightSec: 0 - 2.2 });
      expect(o.scene).toBe(REPLAY_SCENE); expect(o.inputs.get('Observer Replay clip')!.muted).toBe(true); expect(o.cursor).toBe(200);
      await expect(r.play(CLIP)).rejects.toThrow(/Go back to live first/);
      await live(r);
      expect(o.scene).toBe(from);
    }
    expect(logs.filter((l) => /over, back to/.test(l))).toHaveLength(10);
  }, 30_000);

  it('goes to the game first when someone chose the replay scene by hand, and back there after', async () => {
    const { o, r, logs } = await desk({ clipMs: 1000 });
    o.switchTo('Break'); await wait(60); o.switchTo(REPLAY_SCENE); await wait(60);
    const at: string[] = [];
    await r.play({ ...CLIP, fightSec: -2.2 }, async () => { at.push(o.scene); }); // on Break while the clip opens
    expect(at).toEqual(['Break']); expect(o.scene).toBe(REPLAY_SCENE);
    await live(r); expect(o.scene).toBe('Break'); expect(logs.join()).toContain('then back to "Break"');
  });

  it('asks for the game scene when OBS showed nothing but the replay scene', async () => {
    const { o, r } = await desk(); o.switchTo(REPLAY_SCENE); await wait(60); r.forget(); // as after a new connection
    await expect(r.play(CLIP)).rejects.toThrow(/Choose the scene with your game/);
    expect(o.scene).toBe(REPLAY_SCENE); expect(r.view(Date.now()).playing).toBeNull();
  });

  it('plays to the end from the keyframe OBS picks, and starts the next one where it should', async () => {
    const { o, r } = await desk({ clipMs: 9000, keyframeMs: 7000 });
    const t0 = Date.now();
    await r.play({ ...CLIP, fightSec: -2.5 }); // asked for 8.5 s, plays from 7 s
    expect(r.view(Date.now()).playing!.left).toBe(2);
    await live(r); expect(Date.now() - t0).toBeGreaterThan(1900);
    // Cut off while it plays: the next one, the same file, is still a fresh one.
    await r.play({ ...CLIP, fightSec: 1 }); await r.back();
    await r.play({ ...CLIP, fightSec: -2.5 });
    expect(r.view(Date.now()).playing!.left).toBe(2); expect(o.scene).toBe(REPLAY_SCENE);
  }, 10_000);

  it('plays at half speed when asked, to the end, and the next one at full speed again', async () => {
    const { o, r, logs } = await desk({ clipMs: 1000 });
    const t0 = Date.now();
    await r.play({ ...CLIP, slow: true });
    expect(o.speed).toBe(0.5); expect(r.view(Date.now()).playing).toMatchObject({ slow: true, left: 2 });
    await live(r); expect(Date.now() - t0).toBeGreaterThan(1900); expect(o.scene).toBe('Game');
    expect(logs.join()).toMatch(/2 s at half speed, then back/);
    await r.play(CLIP); expect(o.speed).toBe(1); expect(r.view(Date.now()).playing).toMatchObject({ slow: false, left: 1 });
  });

  it('says how long it stays quiet, and nothing when the delay is unknown', () => {
    const f = (...at: number[]) => at.map((startsIn) => ({ startsIn }));
    expect(quietFor(f(), 100, 122.6, 'measured')).toEqual({ sec: 22, fight: false, estimated: false });
    expect(quietFor(f(14, 6.9), 100, 122, 'estimated')).toEqual({ sec: 6, fight: true, estimated: true });
    expect(quietFor(f(0), 100, 122, 'measured')).toMatchObject({ sec: 0, fight: true });
    for (const [a, b, from] of [[100, 122, 'assumed'], [100, 122, null], [null, 122, 'measured'], [100, null, 'measured'], [100, 101, 'measured'], [100, 90, 'measured']] as const) expect(quietFor(f(), a, b, from)).toBeNull();
    expect(quietFor(f(0), 122, 122, 'measured')).toBeNull();
    expect(replayTakes({ fightSec: 10, cleanSec: null }, 45)).toBe(22);
    expect(replayTakes({ fightSec: 40, cleanSec: null }, 45)).toBe(45);
    expect(replayTakes({ fightSec: null, cleanSec: 12 }, 45)).toBe(12);
  });

  it('goes back early when asked, and also before the clip is on stream', async () => {
    const { o, r } = await desk();
    await r.play(CLIP); expect(r.onAir).toBe(true);
    await r.back(); expect(o.scene).toBe('Game'); expect(r.onAir).toBe(false);
    const p = r.play({ ...CLIP, path: 'C:/Videos/other.mp4' });
    await vi.waitFor(() => expect(o.inputs.get('Observer Replay clip')!.settings.local_file).toBe('C:/Videos/other.mp4'));
    await r.back(); await p;
    expect(o.scene).toBe('Game'); expect(r.view(Date.now()).playing).toBeNull();
    await expect(r.back()).rejects.toThrow(/No replay/);
  });

  it('leaves a scene someone chose meanwhile', async () => {
    const { o, r, logs } = await desk({ clipMs: 600 });
    await r.play(CLIP); o.switchTo('Break'); await live(r);
    await new Promise((x) => setTimeout(x, 800));
    expect(o.scene).toBe('Break'); expect(logs.at(-1)).toMatch(/"Break"\), which stays/);
  });

  it('goes back when OBS never says the clip ended', async () => {
    const { o, r } = await desk({ clipMs: 500, saysEnded: false });
    await r.play(CLIP); await live(r); expect(o.scene).toBe('Game');
  });

  it("stays on the game when the clip can't be opened or the scene can't be shown", async () => {
    const { o, r } = await desk({ missing: [CLIP.path] });
    await expect(r.play(CLIP)).rejects.toThrow(/moved or deleted/);
    expect(o.scene).toBe('Game'); expect(r.view(Date.now()).playing).toBeNull();
    o.refuses = ['SetCurrentProgramScene'];
    await expect(r.play({ ...CLIP, path: 'C:/Videos/good.mp4' })).rejects.toThrow(/made up to fail/);
    await live(r); expect(o.scene).toBe('Game');
  });

  it('goes back once OBS answers again', async () => {
    const { o, r, logs, c } = await desk();
    await r.play(CLIP); o.refuses = ['SetCurrentProgramScene'];
    await r.back(); expect(r.onAir).toBe(true); expect(logs.at(-1)).toMatch(/Trying again/);
    o.refuses = []; o.drop();
    await vi.waitFor(() => expect(c.status.state).toBe('connected'));
    await live(r); expect(o.scene).toBe('Game');
  }, 10_000);

  const REEL = [3, 5, 8].map((id) => ({ ...CLIP, id, path: `C:/Videos/Replay ${id}.mp4` }));
  it('plays several clips in a row, with a picture on stream all the time, then goes back once', async () => {
    const { o, r, logs } = await desk({ clipMs: 400 }); const seen: string[] = [];
    const timer = setInterval(() => { const p = r.view(Date.now()).playing; const s = p?.reel ? `${p.id}:${p.reel.at}/${p.reel.of}` : ''; if (s && seen.at(-1) !== s) seen.push(s); }, 10); closing.push(() => clearInterval(timer));
    await r.play(REEL); await live(r);
    expect(seen).toEqual(['3:1/3', '5:2/3', '8:3/3']); expect(o.scene).toBe('Game');
    expect(o.requests.filter((q) => q === 'SetCurrentProgramScene')).toHaveLength(2);
    // The next clip shows only once it plays from its place, and until then the one before it stays.
    expect(o.shown.every((s) => s !== '')).toBe(true);
    expect(o.shown.filter((s) => !s.includes(' + ')).slice(-2)).toEqual(['C:/Videos/Replay 5.mp4 PLAYING', 'C:/Videos/Replay 8.mp4 PLAYING']);
    expect(o.inputs.get('Observer Replay clip 2')!.muted).toBe(true); expect(o.items.get(REPLAY_SCENE)).toHaveLength(3);
    expect(logs.join('\n')).toMatch(/2 of 3 in the reel/);
    // A single replay afterwards is on the first player again.
    await r.play(CLIP); expect([...o.off]).toEqual(['Observer Replay clip 2']); expect(o.inputs.get('Observer Replay clip')!.settings.local_file).toBe('C:/Videos/Replay 3.mp4'); await live(r);
  });

  it('leaves out clips that no longer open, and goes back when none is left', async () => {
    const { o, r, logs } = await desk({ clipMs: 300, missing: ['C:/Videos/Replay 3.mp4', 'C:/Videos/Replay 8.mp4'] });
    await r.play(REEL); expect(r.view(Date.now()).playing).toMatchObject({ id: 5, reel: { at: 2, of: 3 } });
    await live(r); expect(o.scene).toBe('Game');
    expect(logs.filter((l) => l.includes('left out of the reel'))).toHaveLength(2);
    o.missing.push('C:/Videos/Replay 5.mp4');
    await expect(r.play(REEL)).rejects.toThrow(/couldn't open/); expect(o.scene).toBe('Game'); expect(r.onAir).toBe(false);
    await expect(r.play([])).rejects.toThrow(/no clips/);
  }, 15_000);

  it('ends the whole reel when asked or when someone chooses a scene, also between two clips', async () => {
    const { o, r } = await desk({ clipMs: 300, missing: ['C:/Videos/Replay 5.mp4'] });
    await r.play(REEL); await new Promise((f) => setTimeout(f, 600)); // the second one is being opened
    expect(r.onAir).toBe(true); await r.back(); expect(o.scene).toBe('Game');
    await new Promise((f) => setTimeout(f, 1200)); expect(o.scene).toBe('Game'); expect(r.onAir).toBe(false);
    await r.play(REEL); await new Promise((f) => setTimeout(f, 600)); o.switchTo('Break');
    await vi.waitFor(() => expect(r.onAir).toBe(false)); await new Promise((f) => setTimeout(f, 1200)); expect(o.scene).toBe('Break');
  }, 15_000);

  it('puts the stream back when the match ends', async () => {
    const { o, r } = await desk();
    await r.play(CLIP); await r.close(); expect(o.scene).toBe('Game');
  });

  it('readies what comes after a clip while the clip still hides the game, and only after its end', async () => {
    const { o, r, logs } = await desk({ clipMs: 600 }); const at: string[] = [];
    const after = async () => { at.push(o.scene); await new Promise((f) => setTimeout(f, 200)); at.push(o.scene); };
    await r.play(CLIP, undefined, after); expect(r.view(Date.now()).playing!.fight).toBe(true); expect(at).toEqual([]);
    await live(r); expect(at).toEqual([REPLAY_SCENE, REPLAY_SCENE]); expect(o.scene).toBe('Game');
    // Ended early, or by another scene chosen in OBS: straight to that.
    await r.play(CLIP, undefined, after); await r.back(); expect(o.scene).toBe('Game');
    await r.play(CLIP, undefined, after); o.switchTo('Break'); await live(r); await new Promise((f) => setTimeout(f, 800));
    expect(at).toHaveLength(2); o.switchTo('Game');
    // What can't be shown doesn't keep the stream on the clip.
    await r.play(CLIP, undefined, async () => { throw new Error('that fight is gone'); }); await live(r);
    expect(o.scene).toBe('Game'); expect(logs.join()).toMatch(/straight back to live: that fight is gone/);
  }, 10_000);

  it('says from when on the replay buffer holds no replay', async () => {
    const { r } = await desk();
    expect(r.cleanAt(Date.now(), 45)).toBeNull();
    await r.play(CLIP); expect(r.cleanAt(Date.now(), 45)).toBe(Infinity);
    await r.back();
    const at = r.cleanAt(Date.now(), 45)!; expect(at - Date.now()).toBeGreaterThan(44_000); expect(at - Date.now()).toBeLessThan(46_500);
    expect(r.cleanAt(at + 1, 45)).toBeNull();
  });
});

describe('titles and the cover (replayPage.ts)', () => {
  const URL = 'http://127.0.0.1:41730/overlay/replay#key=made-up-key'; const TITLE = 'Observer Replay title'; const LABEL = 'Observer Replay label';
  const ABOUT = { ...CLIP, about: { time: 1512, team: 3, heroId: 15 } };
  /** A made-up browser source: loads when OBS is told to, then asks for ever. `drew`: each card with the scene on stream then. */
  const page = (o: () => FakeObs) => {
    const p = new ReplayPage(); p.url = URL; const drew: { card: ReplayCard | null; scene: string }[] = []; let on = false; let gone = false;
    closing.push(() => { gone = true; p.show(null); });
    const load = async () => {
      if (on) return;
      on = true;
      for (let v = ''; !gone;) { const a = (await p.next(v, 500))!; if (a.version !== v && !gone) drew.push({ card: a.card, scene: o().scene }); v = a.version; }
    };
    return { p, drew, load: () => void load() };
  };
  const setup = async (loads = true, set: Partial<FakeObs> = {}) => {
    let obs!: FakeObs; const pg = page(() => obs);
    const d = await desk({ ...set, onPage(this: FakeObs) { if (loads) { obs = this; pg.load(); } } } as Partial<FakeObs>, true, pg.p); obs = d.o;
    return { ...d, ...pg };
  };
  const names = (o: FakeObs) => o.items.get(REPLAY_SCENE)!.filter((n) => !o.off.has(n));

  it('covers the change to the replay, shows its title, and covers the way back', async () => {
    const { o, r, drew } = await setup(true, { clipMs: 1500 });
    expect(o.inputs.get(TITLE)).toMatchObject({ kind: 'browser_source', settings: { url: URL, width: 1920, height: 1080, shutdown: false } });
    expect(names(o)).toEqual(['Observer Replay clip', TITLE]); // it takes the label's place
    await r.play(ABOUT); await live(r);
    expect(drew.slice(-3)).toMatchObject([
      { scene: 'Game', card: { title: 'Cy: 2 kills', time: 1512, team: 3, heroId: 15, reel: null, slow: false, cover: true } },
      { scene: REPLAY_SCENE, card: { title: 'Cy: 2 kills', cover: false } },
      { scene: REPLAY_SCENE, card: { cover: true } },
    ]);
    expect(o.scene).toBe('Game'); expect(o.pressed).toEqual([]);
    await vi.waitFor(() => expect(drew.at(-1)!.card).toBeNull(), { timeout: 2000 }); // waits with its cover on
  }, 10_000);

  it("names each clip of a reel, without a cover between them, also after one that doesn't open", async () => {
    const { r, drew } = await setup(true, { clipMs: 700, missing: ['a'] });
    await r.play(['a', 'b', 'c'].map((path, id) => ({ ...ABOUT, id, path, title: path }))); await live(r);
    const open = drew.filter((d) => d.card && !d.card.cover).map((d) => [d.card!.title, d.card!.reel!.at]);
    expect(open).toEqual([['b', 2], ['c', 3]]);
    expect(drew.find((d) => d.card?.title === 'b')!.card!.cover).toBe(true);
  }, 10_000);

  it('loads a page that does not answer again, and plays with the plain label when it stays away', async () => {
    const { o, r, logs } = await setup(false);
    await r.play(ABOUT);
    expect(o.pressed).toEqual([`${TITLE} refreshnocache`]); expect(o.scene).toBe(REPLAY_SCENE);
    expect(names(o)).toEqual(['Observer Replay clip', LABEL]); expect(logs.join()).toMatch(/plain REPLAY label/);
    const t0 = Date.now(); await r.back(); expect(Date.now() - t0).toBeLessThan(300); expect(o.scene).toBe('Game');
    await vi.waitFor(() => expect(names(o)).toEqual(['Observer Replay clip', TITLE]), { timeout: 2000 }); // tried again next time
  }, 10_000);

  it('goes back at once when the page dies during the replay', async () => {
    const { o, r, p } = await setup();
    await r.play(ABOUT); await new Promise((f) => setTimeout(f, 400));
    p.next = async () => { await new Promise(() => {}); return null; }; p.reached = async () => false;
    const t0 = Date.now(); await r.back(); expect(Date.now() - t0).toBeLessThan(300); expect(o.scene).toBe('Game');
  });

  it('leaves a title someone switched off alone, and puts a changed address right', async () => {
    const { o, r, p, drew } = await setup();
    o.off.add(TITLE); const n = drew.length;
    await r.play(ABOUT); expect(names(o)).toEqual(['Observer Replay clip']); expect(o.scene).toBe(REPLAY_SCENE);
    await r.back(); expect(drew.slice(n).filter((d) => d.card)).toEqual([]);
    p.url = URL.replace('41730', '41999'); await r.setup(); expect(o.inputs.get(TITLE)!.settings.url).toBe(p.url);
  });

  it('does without where OBS has no browser source', async () => {
    const { o, r } = await setup(true, { kinds: ['ffmpeg_source', 'text_gdiplus_v3'] });
    expect(names(o)).toEqual(['Observer Replay clip', LABEL]);
    await r.play(ABOUT); expect(o.scene).toBe(REPLAY_SCENE);
  });

  it("answers only the overlay's key, and holds the answer until there is something new", async () => {
    let url = ''; let token = '';
    const room = new Room({ port: 0, overlayKey: 'overlay-key-0123456789abcdef', apiUrl: 'https://api.test', print: () => {}, onOpen: (u, t) => { url = u; token = t; } }); closing.push(() => room.close());
    await room.open();
    expect(room.replayPage.url).toBe(`${url}/overlay/replay#key=overlay-key-0123456789abcdef`);
    const get = (after: string, auth = 'overlay-key-0123456789abcdef') => fetch(`${url}/api/overlay/replay?after=${after}`, { headers: { authorization: `Bearer ${auth}` } });
    expect((await get('', token)).status).toBe(401);
    const first = await (await get('')).json() as { version: string; card: unknown }; expect(first.card).toBeNull();
    let done = false; const held = get(first.version).then(async (x) => { done = true; return await x.json() as { card: ReplayCard }; });
    await new Promise((f) => setTimeout(f, 100)); expect(done).toBe(false);
    expect(await room.replayPage.reached(0)).toBe(true);
    room.replayPage.show({ title: 'x', time: null, slow: false, reel: null, team: null, heroId: null, cover: true });
    expect((await held).card.title).toBe('x'); expect(await room.replayPage.reached(20)).toBe(false);
    for (const [path, type] of [['/overlay/replay', 'text/html'], ['/overlay/replay.js', 'text/javascript'], ['/overlay/replay.css', 'text/css']] as const) expect((await fetch(url + path)).headers.get('content-type')).toContain(type);
  });
});

describe('clips around a replay', () => {
  const kill = (time: number) => ({ time, victim: 3, attacker: 1 });
  const slots = (kills: number[]) => Array.from({ length: 121 }, (_, i) => ({ t: i / 2, paused: false, teams: { 1: 2, 3: 3 }, kills: kills.filter((k) => k <= i / 2 && k > i / 2 - 0.5).map(kill), fights: kills.some((k) => Math.abs(k - i / 2) < 3) ? [{ id: 1, members: [1, 3], objective: false }] : [] })) as never;
  const setup = () => {
    let saves = 0; const logs: string[] = [];
    const d = new ClipDesk({ minKills: 1, name: String, log: (l) => logs.push(l), save: async () => `C:/Videos/${++saves}.mp4` });
    const run = (all: never, from: number, to: number, hold: boolean, onAir: number | null = 1) => { for (let t = from; t <= to; t += 0.5) d.tick({ slots: all, picture: t, now: 1e6 + t * 1000, onAir, afterSec: 3, bufferSec: 30 }, { auto: true, estimated: false, hold }); };
    return { d, run, logs, saves: () => saves };
  };

  it('saves a fight after a replay only once the buffer holds none of the replay', async () => {
    const { d, run, saves } = setup(); const all = slots([10]);
    run(all, 1, 25, true); expect(saves()).toBe(0);
    run(all, 25.5, 26, false); expect(saves()).toBe(1);
    await vi.waitFor(() => expect(d.pathOf(1)).toBe('C:/Videos/1.mp4'));
    expect(d.clips[0]).toMatchObject({ kills: 1, fightSec: expect.any(Number) }); expect(d.clips[0]!.fightSec!).toBeGreaterThan(14);
    expect(JSON.stringify(d.clips)).not.toContain('Videos');
  });

  it("saves the fight on camera before a replay takes the stream, and doesn't clip what the replay hid", async () => {
    const { d, run, saves } = setup(); const all = slots([10, 14]);
    run(all, 1, 11, false); expect(saves()).toBe(0);
    await d.cut({ picture: 11, now: 1e6 + 11_000, bufferSec: 30 }, { auto: true, estimated: false, hold: false });
    expect(saves()).toBe(1); expect(d.clips[0]).toMatchObject({ kills: 1, more: true, state: 'saved' });
    run(all, 11.5, 60, false, null); expect(saves()).toBe(1);
  });

  it('says so when a fight between two replays gets no clip', async () => {
    const { d, run, saves, logs } = setup();
    run(slots([10]), 1, 11, true);
    await d.cut({ picture: 11, now: 1e6 + 11_000, bufferSec: 30 }, { auto: true, estimated: false, hold: true });
    expect(saves()).toBe(0); expect(logs.join()).toMatch(/not saved: 1 kills 3.*too close together/);
  });
});

it("refuses a replay while a full-screen scene is on stream, but still goes back", async () => {
  const lines: string[] = [];
  const room = new Room({ port: 0, apiUrl: 'https://api.test', print: () => {} }); closing.push(() => room.close());
  let url = ''; let token = ''; (room.o as { onOpen: unknown }).onOpen = (u: string, t: string) => { url = u; token = t; };
  await room.open();
  room.attach({ state: () => ({}), overlay: () => ({}), obs: () => {}, command: (l) => { lines.push(l); return ['done']; } });
  const post = async (path: string, body: unknown) => (await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<{ replies: string[] }>;
  await post('/api/command', { line: ':replay last' });
  await post('/api/scene', { scene: 'break' });
  expect((await post('/api/command', { line: ':replay 3' })).replies[0]).toMatch(/Break is on stream/);
  expect((await post('/api/command', { line: ':replay last slow' })).replies[0]).toMatch(/Break is on stream/);
  await post('/api/command', { line: ':replay back' }); await post('/api/command', { line: ':reel play' });
  expect(lines).toEqual([':replay last', ':replay back', ':reel play']);
  // After the match its clips stay, until the next one.
  const close = vi.fn(async () => {}); const state = async () => (await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json();
  await room.detach(null, { state: () => ({ obs: { clips: [1] } }), command: (l) => [`kept ${l}`], close });
  expect(await state()).toMatchObject({ idle: true, obs: { clips: [1] } });
  expect((await post('/api/command', { line: ':replay 3' })).replies).toEqual(['kept :replay 3']);
  room.attach({ state: () => ({ next: true }), overlay: () => ({}), obs: () => {}, command: () => [] });
  expect(close).toHaveBeenCalledOnce(); expect(await state()).toMatchObject({ next: true });
  await room.detach(); expect(await state()).not.toHaveProperty('obs'); expect((await post('/api/command', { line: ':reel' })).replies[0]).toMatch(/No match/);
});
