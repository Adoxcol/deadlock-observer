import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CUT_CFG, cfgDir, cutCfg, keybindsCfg, KEYBINDS_CFG, UNBINDS_CFG, unbindsCfg } from '../src/observer/keybinds.js';
import { ClientTracker } from '../src/observer/gamelog.js';
import type { SpectateOptions } from '../src/observer/spectate.js';
import type { RelayProxyStats } from '../src/observer/relayproxy.js';
import {
  DEFAULT_SETTINGS, ensureAheadLiveEvents, ensureConsole, ensureFeed, ensureLiveEvents, loadSettings, maybePlaying, probeConsole, runStart, steamRunUrl,
  type ConsoleProbe, type ExecResult, type StartDeps,
} from '../src/observer/start.js';

// The launcher's outside world (Docker, Steam, the game's console, the keyboard) is faked here; nothing real is started.

const STATS: RelayProxyStats = { ahead: 3, asked: 4, ready: 3, waited: 0, fetched: 1, prefetched: 6, early: 1, failed: 0, bytes: 2_000_000, recent: { asked: 4, ahead: 3 } };
/** `docker inspect` of the download-ahead container: running, made for the default proxy port. */
const AHEAD_RUNNING = 'true ["DEADLOCK_API_KEY=","HTTP_PROXY=http://host.docker.internal:3129","http_proxy=http://host.docker.internal:3129"]';
const isAheadInspect = (a: string[]) => a[0] === 'inspect' && /State\.Running/.test(a[2] ?? '');

function fake(o: { answers?: string[]; http?: (call: number) => boolean; exec?: (args: string[]) => Partial<ExecResult>; probes?: ConsoleProbe[]; files?: Map<string, string>; folders?: string[]; proxyFails?: boolean } = {}) {
  const log: string[] = []; const asked: string[] = []; const execs: string[][] = []; const opened: string[] = [];
  const proxies: { port: number; ahead: number }[] = []; let closed = 0;
  const answers = [...(o.answers ?? [])]; const probes = o.probes ?? ['verified'];
  const files = o.files ?? new Map<string, string>(); const folders = o.folders ?? [];
  let http = 0; let probe = 0; let ended = false;
  const deps: StartDeps = {
    ask: async (q) => { asked.push(q); if (!answers.length) throw new Error(`unexpected question: ${q}`); return answers.shift()!; },
    endQuestions: () => { ended = true; },
    log: (l) => log.push(l),
    httpUp: async () => (o.http ? o.http(http++) : true),
    exec: (cmd, args) => { execs.push([cmd, ...args]); return { code: 0, stdout: isAheadInspect(args) ? AHEAD_RUNNING : '', missing: false, ...o.exec?.(args) }; },
    launch: () => true,
    openUrl: (u) => opened.push(u),
    probeConsole: async () => probes[Math.min(probe++, probes.length - 1)]!,
    sleep: async () => {},
    exists: (p) => folders.includes(p) || files.has(p),
    readText: (p) => files.get(p) ?? null,
    writeText: (p, t) => { files.set(p, t); },
    gameRunning: async () => true,
    relayProxy: async (r) => {
      proxies.push(r);
      if (o.proxyFails) throw new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${r.port}`);
      return { port: r.port, stats: () => STATS, close: async () => { closed++; } };
    },
    platform: 'win32',
  };
  return { deps, log, asked, execs, opened, files, proxies, closed: () => closed, text: () => log.join('\n'), ended: () => ended };
}

const dirs: string[] = [];
const tempSettings = () => { const d = mkdtempSync(join(tmpdir(), 'observer-start-')); dirs.push(d); return join(d, 'observer-settings.json'); };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('observer start: settings', () => {
  it('uses the defaults when there is no file, and keeps valid fields while reporting bad ones', () => {
    const path = tempSettings();
    expect(loadSettings(path)).toEqual({ settings: DEFAULT_SETTINGS, existed: false, problems: [] });
    writeFileSync(path, JSON.stringify({ port: 2200, slotOffset: 1, target: 'nickname', lastMatch: '123' }));
    const r = loadSettings(path);
    expect(r.settings).toMatchObject({ port: 2200, slotOffset: 1, target: 'entity', lastMatch: '123' });
    expect(r.problems).toEqual(['"target" should be "entity", "topbar" or "name", so "entity" is used']);
    // OBS: the address is completed, and a bad password's value isn't repeated.
    writeFileSync(path, JSON.stringify({ obsAddress: 'obs-pc', obsPassword: 12345678, clipKills: 0 }));
    const obs = loadSettings(path);
    expect(obs.settings).toMatchObject({ obsAddress: 'obs-pc:4455', obsPassword: null, autoClips: true, clipKills: 2 });
    expect(obs.problems).toHaveLength(2);
    expect(obs.problems.join()).not.toContain('12345678');
    // "slot" sent the wrong number (spec_player takes the entity index), so it becomes "entity", and its offset is dropped.
    writeFileSync(path, JSON.stringify({ target: 'slot', slotOffset: -1 }));
    expect(loadSettings(path)).toMatchObject({ settings: { target: 'entity', slotOffset: 0 }, problems: [] });
    writeFileSync(path, '{ not json');
    expect(loadSettings(path).problems[0]).toMatch(/isn't valid JSON/);
    // "spectator", from before the broadcast and a lobby slot were told apart, reads as the lobby slot (cuts held).
    writeFileSync(path, JSON.stringify({ watch: 'spectator' }));
    expect(loadSettings(path)).toMatchObject({ settings: { watch: 'lobby' }, problems: [] });
    // Download-ahead is on unless turned off, on ports that leave live-events (3000) and the PUG server (3001) alone.
    expect(DEFAULT_SETTINGS).toMatchObject({ downloadAhead: 3, aheadLiveEventsUrl: 'http://localhost:3002', proxyPort: 3129 });
    writeFileSync(path, JSON.stringify({ downloadAhead: 12, proxyPort: 3200 }));
    expect(loadSettings(path)).toMatchObject({ settings: { downloadAhead: 3, proxyPort: 3200 }, problems: ['"downloadAhead" should be a whole number from 0 (off) to 8, so 3 is used'] });
  });

  it('builds the Steam link that starts Deadlock with the console options (netcon opens only with -insecure)', () => {
    expect(steamRunUrl(2121)).toBe('steam://run/1422450//-insecure -netconport 2121 -condebug/');
  });
});

describe('observer start: live-events', () => {
  it('does nothing when it already answers', async () => {
    const f = fake();
    expect(await ensureLiveEvents('http://localhost:3000', f.deps)).toBe(true);
    expect(f.execs).toEqual([]);
  });

  it('starts an existing container that publishes the same port', async () => {
    const f = fake({
      http: (n) => n >= 2,
      exec: (a) => (a[0] === 'ps' ? { stdout: 'old-one\nlive-1\n' } : a[0] === 'inspect' ? { stdout: a[3] === 'live-1' ? '{"3000/tcp":[{"HostIp":"","HostPort":"3000"}]}' : 'null' } : {}),
    });
    expect(await ensureLiveEvents('http://localhost:3000', f.deps)).toBe(true);
    expect(f.execs.map((e) => e[1])).toEqual(['version', 'info', 'ps', 'inspect', 'inspect', 'start']);
    expect(f.execs.at(-1)).toEqual(['docker', 'start', 'live-1']);
  });

  it('creates a container on this PC only when none fits, passing the API key by name, not value', async () => {
    const f = fake({ http: (n) => n >= 3 });
    expect(await ensureLiveEvents('http://127.0.0.1:3005', f.deps)).toBe(true);
    const run = f.execs.find((e) => e[1] === 'run')!;
    expect(run).toEqual(['docker', 'run', '-d', '--name', 'dbd-observer-live-events-3005', '--restart', 'unless-stopped', '-p', '127.0.0.1:3005:3000', '-e', 'DEADLOCK_API_KEY', 'ghcr.io/deadlock-api/deadlock-api/live-events:latest']);
  });

  it('says what to do when Docker is missing, and never touches a live-events on another machine', async () => {
    const missing = fake({ http: () => false, exec: () => ({ missing: true, code: null }) });
    expect(await ensureLiveEvents('http://localhost:3000', missing.deps)).toBe(false);
    expect(missing.text()).toMatch(/Install Docker Desktop/);
    const remote = fake({ http: () => false });
    expect(await ensureLiveEvents('http://10.0.0.9:3000', remote.deps)).toBe(false);
    expect(remote.execs).toEqual([]);
  });
});

describe('observer start: download-ahead', () => {
  const URL3002 = 'http://localhost:3002';
  it('makes its own live-events container that downloads through the proxy, passing the API key by name', async () => {
    const f = fake({ http: (n) => n >= 2, exec: (a) => (isAheadInspect(a) ? { code: 1, stdout: '' } : {}) });
    expect(await ensureAheadLiveEvents(URL3002, 3129, f.deps)).toBe(true);
    expect(f.execs.find((e) => e[1] === 'run')).toEqual(['docker', 'run', '-d', '--name', 'dbd-observer-live-events-ahead-3002', '-p', '127.0.0.1:3002:3000',
      '-e', 'DEADLOCK_API_KEY', '-e', 'HTTP_PROXY=http://host.docker.internal:3129', '-e', 'http_proxy=http://host.docker.internal:3129',
      'ghcr.io/deadlock-api/deadlock-api/live-events:latest']);
    // No restart policy: without the launcher there's no proxy to download through.
    expect(f.execs.flat()).not.toContain('--restart');
  });

  it('uses the container when it runs, starts it when stopped, and makes it again for another proxy port', async () => {
    const running = fake();
    expect(await ensureAheadLiveEvents(URL3002, 3129, running.deps)).toBe(true);
    expect(running.execs.map((e) => e[1])).toEqual(['version', 'info', 'inspect']);

    const stopped = fake({ exec: (a) => (isAheadInspect(a) ? { stdout: AHEAD_RUNNING.replace('true', 'false') } : {}) });
    expect(await ensureAheadLiveEvents(URL3002, 3129, stopped.deps)).toBe(true);
    expect(stopped.execs.at(-1)).toEqual(['docker', 'start', 'dbd-observer-live-events-ahead-3002']);

    const moved = fake({ http: (n) => n >= 1, exec: (a) => (isAheadInspect(a) ? { stdout: AHEAD_RUNNING } : {}) });
    expect(await ensureAheadLiveEvents(URL3002, 3200, moved.deps)).toBe(true);
    expect(moved.text()).toMatch(/another proxy port, so I'm making it again/);
    expect(moved.execs.map((e) => e.slice(1, 3).join(' '))).toEqual(expect.arrayContaining(['rm -f', 'run -d']));
    expect(moved.execs.find((e) => e[1] === 'run')).toContain('HTTP_PROXY=http://host.docker.internal:3200');
  });

  it('leaves a port that something else answers on, and a live-events on another machine, alone', async () => {
    const taken = fake({ exec: (a) => (isAheadInspect(a) ? { code: 1, stdout: '' } : {}) });
    expect(await ensureAheadLiveEvents(URL3002, 3129, taken.deps)).toBe(false);
    expect(taken.text()).toMatch(/Something else answers at http:\/\/localhost:3002/);
    expect(taken.execs.map((e) => e[1])).not.toContain('run');
    const remote = fake();
    expect(await ensureAheadLiveEvents('http://10.0.0.9:3002', 3129, remote.deps)).toBe(false);
    expect(remote.execs).toEqual([]);
  });

  it('falls back to the plain live-events when the proxy or its container fails, and starts no proxy when off', async () => {
    const busy = fake({ proxyFails: true });
    expect(await ensureFeed(DEFAULT_SETTINGS, busy.deps)).toEqual({ url: 'http://localhost:3000', proxy: null });
    expect(busy.text()).toMatch(/couldn't listen on 127\.0\.0\.1:3129 \(listen EADDRINUSE[\s\S]*Going on without download-ahead/);

    const noBox = fake({ http: (n) => n === 1, exec: (a) => (isAheadInspect(a) ? { code: 1, stdout: '' } : a[0] === 'run' ? { code: 125 } : {}) });
    expect(await ensureFeed(DEFAULT_SETTINGS, noBox.deps)).toEqual({ url: 'http://localhost:3000', proxy: null });
    expect(noBox.closed()).toBe(1);

    const off = fake();
    expect(await ensureFeed({ ...DEFAULT_SETTINGS, downloadAhead: 0 }, off.deps)).toEqual({ url: 'http://localhost:3000', proxy: null });
    expect(off.proxies).toEqual([]);

    // Without Docker it says so once, not again for the plain live-events.
    const noDocker = fake({ http: () => false, exec: () => ({ missing: true, code: null }) });
    expect(await ensureFeed(DEFAULT_SETTINGS, noDocker.deps)).toBeNull();
    expect(noDocker.text().match(/Install Docker Desktop/g)).toHaveLength(1);
  });
});

describe('observer start: Deadlock console', () => {
  it('goes straight on when the console answers', async () => {
    const f = fake();
    expect(await ensureConsole(2121, f.deps)).toBe('ready');
    expect(f.asked).toEqual([]);
  });

  it('starts Deadlock through Steam on Enter and waits for the console', async () => {
    const f = fake({ answers: [''], probes: ['closed', 'closed', 'closed', 'verified'] });
    expect(await ensureConsole(2121, f.deps)).toBe('ready');
    expect(f.opened).toEqual(['steam://run/1422450//-insecure -netconport 2121 -condebug/']);
    // What -insecure costs is said before Steam is asked.
    expect(f.text()).toMatch(/"-insecure" turns VAC off[\s\S]*can't join\s+a match as a player/);
  });

  it('shows the manual steps, offers a dry run, and goes on when only a silent listener is there', async () => {
    const manual = fake({ answers: ['2', ''], probes: ['closed', 'verified'] });
    expect(await ensureConsole(2121, manual.deps)).toBe('ready');
    expect(manual.text()).toMatch(/Launch Options[\s\S]*-insecure -netconport 2121 -condebug[\s\S]*Take "-insecure" out/);
    expect(manual.opened).toEqual([]);
    expect(await ensureConsole(2121, fake({ answers: ['3'], probes: ['closed'] }).deps)).toBe('dry');
    expect(await ensureConsole(2121, fake({ answers: ['x', '2'], probes: ['silent'] }).deps)).toBe('unanswered');
  });
});

describe('the pre-show check between matches', () => {
  it("leaves the console alone while this PC may be playing", () => {
    const t = new ClientTracker(); expect(maybePlaying(t.state)).toBe(false);
    for (const at of [{ inMatch: true }, { formed: true }, { matchId: '41234567' }]) expect(maybePlaying({ ...t.state, ...at })).toBe(true);
  });
});

describe('observer start: the whole launcher', () => {
  const start = async (settingsPath: string, f: ReturnType<typeof fake>) => {
    let got: SpectateOptions | null = null;
    const code = await runStart({ settingsPath, deps: f.deps, spectate: async (o) => { got = o; }, apiUrl: 'http://api.invalid' });
    return { code, o: got as SpectateOptions | null };
  };

  it("gives the desktop app's control room a fixed port and keeps the overlay's key, so its link in OBS stays the same", async () => {
    const path = tempSettings();
    const run = async (free: (prefer: number) => number) => {
      const f = fake({ answers: ['41234567', ''] });
      let got: SpectateOptions | null = null;
      await runStart({ settingsPath: path, deps: { ...f.deps, freePort: async (p) => free(p) }, spectate: async (o) => { got = o; }, apiUrl: 'http://api.invalid', onControlRoom: () => {} });
      return { o: got as SpectateOptions | null, text: f.text() };
    };
    const first = await run((p) => p);
    const room = (r: typeof first) => r.o!.room!.o;
    expect(room(first).port).toBe(41730);
    expect(first.o).toMatchObject({ overlay: { teamBar: true, card: true, popups: true, items: true, fights: true, feed: true, map: true }, objectives: true });
    expect(room(first).overlayKey).toMatch(/^[\w-]{32}$/);
    expect(first.text).not.toContain(room(first).overlayKey);
    expect(first.o!.hideDisplay).toBe(false);
    first.o!.onHideDisplay!(true);
    first.o!.onOverlay!({ teamBar: true, card: false, popups: false, items: false, fights: false, feed: false, map: false });
    const show = { event: 'Cup', round: null, bestOf: 5 as const, amber: { name: 'A', logo: null, wins: 2 }, sapphire: { name: 'B', logo: null, wins: 0 } };
    room(first).onShow!(show);
    const stage = { scene: 'break' as const, endsAt: null, at: Date.now() };
    room(first).onStage!(stage);
    // The pre-show check between matches: nothing is open afterwards.
    const idle = await room(first).idleCheck!(); idle.done();
    expect(idle.facts).toMatchObject({ match: false, obs: null, game: 'ok', autoClips: true, launchOptions: expect.stringContaining('-netconport') });
    const second = await run((p) => p);
    expect(second.o).toMatchObject({ hideDisplay: true, overlay: { teamBar: true, card: false, popups: false, items: false, fights: false, feed: false, map: false } });
    expect(room(second)).toMatchObject({ port: 41730, overlayKey: room(first).overlayKey, show, stage });
    // The port is taken: another for this start, said, and not kept.
    const third = await run(() => 50123);
    expect(room(third).port).toBe(50123);
    expect(third.text).toMatch(/Port 41730 is taken/);
    expect(loadSettings(path).settings.overlayPort).toBe(41730);
  });

  it('asks only for the match and how the client watches, then starts the spectator and remembers the match', async () => {
    const path = tempSettings();
    const first = fake({ answers: ['abc', '41234567', ''] });
    const r = await start(path, first);
    expect(r.code).toBe(0);
    expect(first.text()).toMatch(/isn't a match ID/);
    expect(first.ended()).toBe(true);
    expect(r.o).toMatchObject({ port: 2121, playcast: true, picture: 'broadcast', targeting: { by: 'entity', offset: 0 }, leadSec: null, anticipationSec: 1.5 });
    // Telemetry comes from the live-events that downloads ahead; the spectator shows how that goes, and the proxy stops with the launcher.
    expect(r.o!.stream).toMatchObject({ matchId: '41234567', liveEventsUrl: 'http://localhost:3002', outDir: join(path, '..', 'recordings') });
    expect(first.proxies).toEqual([{ port: 3129, ahead: 3 }]);
    expect(r.o!.feedNote!(false)).toBe('downloaded ahead 3/4 fragments in the last minute');
    expect(first.closed()).toBe(1);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ lastMatch: '41234567', watch: 'playcast' });

    // A correction during the run is kept for the next one.
    expect(r.o!.onTargeting!({ by: 'topbar', offset: -1 })).toMatch(/saved/);
    const second = fake({ answers: ['', '2'] });
    const r2 = await start(path, second);
    expect(r2.o).toMatchObject({ playcast: false, picture: 'broadcast', targeting: { by: 'topbar', offset: -1 } });
    expect(r2.o!.stream.matchId).toBe('41234567');
    expect(second.asked[0]).toMatch(/Enter for 41234567/);

    // From a lobby spectator slot: kept, and the next run offers it again.
    const r3 = await start(path, fake({ answers: ['', '3'] }));
    expect(r3.o).toMatchObject({ playcast: false, picture: 'lobby' });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ watch: 'lobby' });
    const again = fake({ answers: ['', ''] });
    expect((await start(path, again)).o).toMatchObject({ picture: 'lobby' });
  });

  it('runs dry without the game, and stops when live-events cannot start', async () => {
    const path = tempSettings();
    const dry = await start(path, fake({ answers: ['3', '41234567', ''], probes: ['closed'] }));
    expect(dry.o).toMatchObject({ port: null, playcast: false, picture: 'broadcast' });
    // Watching the broadcast in a dry run leaves "playcast" as the choice for runs with the console.
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ watch: 'playcast' });
    const lobby = await start(path, fake({ answers: ['3', '41234567', '2'], probes: ['closed'] }));
    expect(lobby.o).toMatchObject({ port: null, picture: 'lobby' });
    const down = fake({ http: () => false, exec: () => ({ missing: true, code: null }) });
    expect(await start(tempSettings(), down)).toEqual({ code: 1, o: null });
  });

  it('offers the numpad binds for a dry run, and writes them into Deadlock\'s cfg folder only when asked', async () => {
    const withGame = () => {
      const path = tempSettings(); const game = join(path, '..', 'Deadlock');
      writeFileSync(path, JSON.stringify({ deadlockDir: game }));
      return { path, game, cfg: join(cfgDir(game), KEYBINDS_CFG), off: join(cfgDir(game), UNBINDS_CFG), cut: join(cfgDir(game), CUT_CFG) };
    };
    // Dry run, write the binds, type a match ID.
    const a = withGame();
    const yes = fake({ answers: ['3', '1', '2', '41234567', ''], probes: ['closed'], folders: [cfgDir(a.game)] });
    // The dry run gets observer_cut.cfg to rewrite with each cut.
    expect((await start(a.path, yes)).o).toMatchObject({ port: null, cutCfg: a.cut });
    expect(yes.files.get(a.cfg)).toBe(keybindsCfg());
    expect(yes.files.get(a.cut)).toBe(cutCfg(null));
    expect(yes.files.get(a.off)).toBe(unbindsCfg());
    expect(yes.text()).toMatch(/exec observer" once/);

    const b = withGame();
    const no = fake({ answers: ['3', '2', '2', '41234567', ''], probes: ['closed'], folders: [cfgDir(b.game)] });
    expect((await start(b.path, no)).o).toMatchObject({ port: null, cutCfg: null });
    expect(no.files.size).toBe(0);

    // Already there: nothing asked. Someone else's observer.cfg: left alone, nothing asked.
    const c = withGame();
    const there = fake({ answers: ['3', '2', '41234567', ''], probes: ['closed'], files: new Map([[c.cfg, keybindsCfg()], [c.off, unbindsCfg()]]) });
    expect((await start(c.path, there)).o).toMatchObject({ cutCfg: c.cut });
    expect(there.text()).toMatch(/numpad binds \(observer\.cfg\) are in Deadlock's cfg folder/);
    const theirs = fake({ answers: ['3', '2', '41234567', ''], probes: ['closed'], files: new Map([[c.cfg, 'bind KP_1 "say hi"\n']]) });
    expect((await start(c.path, theirs)).o).toMatchObject({ cutCfg: null });
    expect(theirs.text()).toMatch(/didn't write/);
    expect(theirs.files.get(c.cfg)).toBe('bind KP_1 "say hi"\n');
  });
});

describe('observer start: console probe (local fake consoles)', () => {
  const servers: net.Server[] = [];
  afterEach(() => { for (const s of servers.splice(0)) s.close(); });
  const listen = async (answer: boolean) => {
    const server = net.createServer((sock) => {
      sock.on('data', (c) => { const m = /^echo (\S+)/.exec(c.toString()); if (m && answer) sock.write(`${m[1]}\n`); });
      sock.on('error', () => {});
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return (server.address() as net.AddressInfo).port;
  };

  it('tells a console that answers from a silent listener and from nothing at all', async () => {
    expect(await probeConsole(await listen(true), 500)).toBe('verified');
    expect(await probeConsole(await listen(false), 300)).toBe('silent');
    const port = await listen(false); servers.pop()!.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(await probeConsole(port, 500)).toBe('closed');
  });
});
