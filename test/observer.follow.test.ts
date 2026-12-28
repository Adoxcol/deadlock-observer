import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectatorAgent, type AgentLink } from '../src/observer/agent.js';
import { ClientTracker, consoleTrouble, LogTail, logLineTime, parseGameLogLine, PlaybackLog, situation } from '../src/observer/gamelog.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { PlayerGuard, runSpectate, type SpectateOptions, type SpectateResult } from '../src/observer/spectate.js';
import { ensureConsole, followClient, GameWatch, runStart, type ConsoleProbe, type StartDeps } from '../src/observer/start.js';
import { findDeadlock, pcAccounts, sameAccount, steamLibraries, type SteamReader } from '../src/observer/steam.js';
import { PlaybackClock } from '../src/observer/sync.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only. The game-log lines below are made up, in the format of a real Deadlock console log (a played
// match); names, IDs and match numbers are invented. Steam's files and the game are faked; nothing real is read or started.

let clockSec = 0;
const stamp = () => { clockSec++; const s = clockSec % 60; const m = Math.floor(clockSec / 60) % 60; return `11/26 07:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; };
const L = {
  launch: (args = '-steam -console -condebug -novid') => [`${stamp()} [CommandLine] command line arguments:`, `${stamp()} [CommandLine] ${args}`],
  hideout: () => [`${stamp()} Loading map "dl_hideout"`, `${stamp()} [Client] Map: "dl_hideout"`],
  ticket: (id: string) => [`${stamp()} [SteamNetSockets] Received Steam datagram ticket for server steamid:90000000000000001 vport -1. match_id=${id}`],
  formed: () => [`${stamp()} [Citadel Play Controller] CCitadel_PlayController::OnMatchFormed`],
  matchMap: () => [`${stamp()} [Client] Disconnecting from server: NETWORK_DISCONNECT_LOOPDEACTIVATE`, `${stamp()} [Client] Map: "start"`],
  leave: () => [`${stamp()} [Client] Disconnecting from server: NETWORK_DISCONNECT_DISCONNECT_BY_USER`, `${stamp()} [Client] Map: "<empty>"`, `${stamp()} [Client] Map: "dl_hideout"`],
  netconFail: (port: number) => [`${stamp()} Unable to open netconsole on port ${port}`],
  shutdown: () => [`${stamp()} Source2Shutdown`],
  // The Watch tab, in the format of a real log (November 2026): no ticket and no map line, only the host state.
  watchTab: (url: string) => [
    `${stamp()} [HLTV Broadcast] 3418. Stream State Stop -> Sync, fragment 0`,
    `${stamp()} [HostStateManager] CHostStateMgr::QueueNewRequest( Playing Broadcast (${url}), 3 )`,
    `${stamp()} [HostStateManager] HostStateRequest::Start(HSR_GAME):  loop(levelload) id(3) addons() desc(Playing Broadcast (${url}))`,
    `${stamp()} [Client] Disconnecting from server: NETWORK_DISCONNECT_LOOPDEACTIVATE`,
    `${stamp()} [HostStateManager] Host activate: Playing Broadcast (${url})`,
    `${stamp()} [HLTV Broadcast] 26878. Stream State Before Delta Frames -> Delta Frames, fragment 54`,
  ],
  hideoutAgain: () => [
    `${stamp()} [HostStateManager] CHostStateMgr::QueueNewRequest( Loading (dl_hideout), 4 )`,
    `${stamp()} [Client] Map: "dl_hideout"`,
    `${stamp()} [HostStateManager] Host activate: Loading (dl_hideout)`,
  ],
  // An -insecure client joining a match server, in the format of a real log (December 2026): the server's address, then
  // the match server's refusal and the way back to the hideout. A rejoin at the next launch logs the address, no ticket.
  connect: (server = 'A:1:1234567:52803') => [`${stamp()} CCitadelClientGCSystem::ConnectToAddress( =[${server}] )`],
  kicked: () => [
    `${stamp()} [Client] Disconnected from server: NETWORK_DISCONNECT_KICKED_INSECURECLIENT (Secure host does not allow insecure connection.)`,
    `${stamp()} [HostStateManager] Host activate: Idle (levelload)`,
    `${stamp()} [Client] Map: "<empty>"`,
    `${stamp()} [Client] Map: "dl_hideout"`,
    `${stamp()} [HostStateManager] Host activate: Loading (dl_hideout)`,
  ],
};
const INSECURE = '-steam -insecure -netconport 2121 -condebug';
const BROADCAST = 'http://dist1-ord1.steamcontent.com/tv/41234567_1000000001';
const feed = (t: ClientTracker, ...groups: string[][]) => { for (const g of groups) for (const l of g) t.line(l); return t.state; };

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'observer-follow-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const write = (path: string, ...groups: string[][]) => writeFileSync(path, `\uFEFF${groups.flat().join('\n')}\n`);
const append = (path: string, ...groups: string[][]) => appendFileSync(path, `${groups.flat().join('\n')}\n`);

describe('game log: lines and the client state', () => {
  it('reads the lines it needs and ignores the rest', () => {
    expect(parseGameLogLine('\uFEFF11/26 07:43:25 [CommandLine] -steam -netconport 2121 -condebug')).toEqual({ kind: 'launch', args: '-steam -netconport 2121 -condebug' });
    expect(parseGameLogLine('11/26 07:43:25 [CommandLine] command line arguments:')).toBeNull();
    expect(parseGameLogLine(L.ticket('41234567')[0]!)).toEqual({ kind: 'ticket', matchId: '41234567' });
    expect(parseGameLogLine('11/26 07:54:06 [Client] Map: "start"\r')).toEqual({ kind: 'map', map: 'start' });
    expect(parseGameLogLine(L.netconFail(2121)[0]!)).toEqual({ kind: 'netcon', line: 'Unable to open netconsole on port 2121' });
    expect(parseGameLogLine('11/26 07:54:04 [NetSteamConn] CloseSteamNetConnection handle #1 (userdata 0)')).toBeNull();
    expect(parseGameLogLine('11/26 08:38:31 Source2Shutdown')).toEqual({ kind: 'shutdown' });
    const [, queued, started, , active] = L.watchTab(BROADCAST);
    expect(parseGameLogLine(active!)).toEqual({ kind: 'broadcast', url: BROADCAST, matchId: '41234567' });
    // Only the line for the state the host is in counts, not the ones that queue or start it.
    expect(parseGameLogLine(queued!)).toBeNull();
    expect(parseGameLogLine(started!)).toBeNull();
    expect(parseGameLogLine(L.hideoutAgain()[2]!)).toEqual({ kind: 'host', desc: 'Loading (dl_hideout)' });
    expect(parseGameLogLine('11/26 08:00:00 [HostStateManager] Host activate: Playing Broadcast (http://dist1-ord1.steamcontent.com/tv/relay)'))
      .toEqual({ kind: 'broadcast', url: 'http://dist1-ord1.steamcontent.com/tv/relay', matchId: null });
  });

  it('follows a broadcast from the Watch tab, which writes no ticket and no map line, and its end', () => {
    const t = new ClientTracker();
    expect(situation(feed(t, L.launch(), L.hideout(), L.watchTab(BROADCAST)), true))
      .toEqual({ kind: 'watching', matchId: '41234567', broadcastUrl: BROADCAST });
    expect(t.state.formed).toBe(false);
    // Back to the hideout: its map line ends it, and the host line after it changes nothing more.
    expect(situation(feed(t, L.hideoutAgain()), true)).toEqual({ kind: 'menu' });
    // Straight from one broadcast to another, then into a match server (a ticket): the broadcast is over.
    const other = 'http://dist1-fra1.steamcontent.com/tv/47654321_1000000002';
    feed(t, L.watchTab(BROADCAST), L.watchTab(other));
    expect(situation(t.state, true)).toEqual({ kind: 'watching', matchId: '47654321', broadcastUrl: other });
    expect(situation(feed(t, L.ticket('555')), true)).toEqual({ kind: 'joining', matchId: '555' });
    expect(t.state.broadcastUrl).toBeNull();
    // Any other host state ends a broadcast even without a map line.
    feed(t, L.hideoutAgain(), L.watchTab(BROADCAST), [`${stamp()} [HostStateManager] Host activate: Idle (levelload)`]);
    expect(situation(t.state, true)).toEqual({ kind: 'menu' });
    // A new session forgets it.
    feed(t, L.watchTab(BROADCAST), L.shutdown());
    expect(t.state.broadcastUrl).toBeNull();
  });

  it('forgets the match when the game exits without logging a shutdown (a crash)', () => {
    const t = new ClientTracker();
    expect(situation(feed(t, L.launch(), L.hideout(), L.watchTab(BROADCAST)), true)).toMatchObject({ kind: 'watching', matchId: '41234567' });
    t.gone();
    // A game started again isn't taken to be in the match before its fresh log says so.
    expect(situation(t.state, true)).toEqual({ kind: 'menu' });
    expect(t.state).toMatchObject({ sessions: 1, matchId: null, inMatch: false, broadcastUrl: null });
  });

  it('tells a match joined through a lobby or matchmaking from one loaded otherwise, and follows it out again', () => {
    // OnMatchFormed comes for a lobby's players and its spectators alike (both seen in real logs), so it can't say "playing".
    const t = new ClientTracker();
    expect(situation(feed(t, L.launch(), L.hideout()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.ticket('111'), L.formed()), true)).toEqual({ kind: 'joining', matchId: '111' });
    expect(situation(feed(t, L.matchMap()), true)).toEqual({ kind: 'formed', matchId: '111' });
    expect(situation(feed(t, L.leave()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.ticket('222')), true)).toEqual({ kind: 'joining', matchId: '222' });
    expect(situation(feed(t, L.matchMap()), true)).toEqual({ kind: 'watching', matchId: '222', broadcastUrl: null });
    // OnMatchFormed before the ticket counts too.
    expect(situation(feed(t, L.leave(), L.formed(), L.ticket('333'), L.matchMap()), true)).toEqual({ kind: 'formed', matchId: '333' });
    // OnMatchFormed with no ticket line at all (seen in a real log): no match ID.
    expect(situation(feed(t, L.leave(), L.formed(), L.matchMap()), true)).toEqual({ kind: 'formed', matchId: null });
  });

  it('reads a match server refusing an -insecure client, and names the match of a rejoin by its server address', () => {
    expect(parseGameLogLine(L.connect()[0]!)).toEqual({ kind: 'connect', server: 'A:1:1234567:52803' });
    expect(parseGameLogLine(L.kicked()[0]!)).toEqual({ kind: 'insecure-kick' });
    expect(parseGameLogLine(`${stamp()} [Client] Disconnected from server: NETWORK_DISCONNECT_LOOPDEACTIVATE`)).toBeNull();
    const t = new ClientTracker();
    feed(t, L.launch(INSECURE), L.hideout(), L.ticket('41234567'), L.connect(), L.formed());
    expect(situation(t.state, true)).toEqual({ kind: 'joining', matchId: '41234567' });
    // Refused, the client is back in the hideout; the refusal stays until something else happens.
    expect(situation(feed(t, L.kicked()), true)).toEqual({ kind: 'refused', matchId: '41234567' });
    // The next launch rejoins with no ticket: the address it logged with the first join names the match.
    expect(situation(feed(t, L.shutdown(), L.launch(INSECURE), L.hideout()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.connect(), L.formed()), true)).toEqual({ kind: 'joining', matchId: '41234567' });
    expect(situation(feed(t, L.kicked()), true)).toEqual({ kind: 'refused', matchId: '41234567' });
    // Loading the broadcast ends the refusal.
    expect(situation(feed(t, L.watchTab(BROADCAST)), true)).toMatchObject({ kind: 'watching', matchId: '41234567' });
    expect(t.state.refused).toBeNull();
    // An address it never saw with a ticket: refused, but the match is unknown. A ticket for another match ends it.
    feed(t, L.hideoutAgain(), L.connect('A:1:7654321:52803'), L.formed(), L.kicked());
    expect(situation(t.state, true)).toEqual({ kind: 'refused', matchId: null });
    expect(situation(feed(t, L.ticket('555')), true)).toEqual({ kind: 'joining', matchId: '555' });
    expect(t.state.refused).toBeNull();
    // The address before the ticket names the match too.
    feed(t, L.hideout(), L.connect('A:1:2222222:1'), L.ticket('777'), L.kicked(), L.hideout(), L.connect('A:1:2222222:1'), L.kicked());
    expect(situation(t.state, true)).toEqual({ kind: 'refused', matchId: '777' });
  });

  it('knows when the game is closed, or runs without writing its log', () => {
    const t = new ClientTracker();
    feed(t, L.launch(), L.hideout(), L.ticket('222'), L.matchMap());
    expect(situation(t.state, false)).toEqual({ kind: 'closed' });
    feed(t, L.shutdown());
    expect(situation(t.state, true)).toEqual({ kind: 'unlogged' });
    expect(situation(t.state, null)).toEqual({ kind: 'closed' });
    expect(situation(t.state, null, "can't read it (EBUSY)")).toEqual({ kind: 'no-log', why: "can't read it (EBUSY)" });
  });

  it("explains a console that didn't open from the session started after the request", () => {
    const t = new ClientTracker();
    feed(t, L.launch());
    expect(consoleTrouble(t.state, 1, 2121)).toBeNull(); // no new session yet
    feed(t, L.launch('-steam -console -condebug'));
    expect(consoleTrouble(t.state, 1, 2121)).toMatch(/started without "-netconport 2121"/);
    // Retail Deadlock opens no console without -insecure, and says nothing about it.
    feed(t, L.launch('-steam -netconport 2121 -condebug'));
    expect(consoleTrouble(t.state, 1, 2121)).toMatch(/started without "-insecure"[\s\S]*opens this console only with it/);
    feed(t, L.launch('-steam -insecure -netconport 2121 -condebug'));
    expect(consoleTrouble(t.state, 1, 2121)).toBeNull();
    feed(t, L.netconFail(2121));
    expect(consoleTrouble(t.state, 1, 2121)).toBe('Deadlock says: "Unable to open netconsole on port 2121"');
  });
});

describe('game log: following the file', () => {
  it('reads what was added, keeps a partial line for later, and starts over when the game starts the file afresh', async () => {
    const path = join(tempDir(), 'console.log');
    const lines: string[] = [];
    const tail = new LogTail(path, (l) => lines.push(l));
    expect(await tail.poll()).toBe(0);
    expect(tail.problem).toBe('no log file yet');
    writeFileSync(path, '\uFEFF11/26 07:00:01 first\r\n11/26 07:00:02 sec');
    await tail.poll();
    appendFileSync(path, 'ond\n11/26 07:00:03 third\n');
    await tail.poll();
    expect(lines).toEqual(['\uFEFF11/26 07:00:01 first', '11/26 07:00:02 second', '11/26 07:00:03 third']);
    // A new session rewrites the file; even when it's already longer than what was read, the new beginning gives it away.
    writeFileSync(path, `\uFEFF11/26 09:00:01 new session ${'x'.repeat(200)}\n`);
    await tail.poll();
    expect(lines.at(-1)).toMatch(/^\uFEFF11\/26 09:00:01 new session/);
    expect(lines).toHaveLength(4);
  });
});

describe('steam: where Deadlock is and who uses this PC', () => {
  const fakeSteam = (files: Record<string, string>, dirsThatExist: string[]): SteamReader => ({
    exec: (cmd) => (cmd === 'reg' ? { code: 0, stdout: '\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    SteamPath    REG_SZ    c:/steam\r\n' } : { code: 1, stdout: '' }),
    readText: (p) => files[p.replace(/\\/g, '/')] ?? null,
    exists: (p) => dirsThatExist.includes(p.replace(/\\/g, '/')),
    platform: 'win32',
  });

  it('finds Deadlock in any Steam library and reads the accounts that use this PC', () => {
    const r = fakeSteam({
      'c:/steam/steamapps/libraryfolders.vdf': '"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"G:\\\\Games\\\\SteamLibrary"\n\t}\n}\n',
      'c:/steam/config/loginusers.vdf': '"users"\n{\n\t"76561198000000042"\n\t{\n\t\t"AccountName"\t\t"someone"\n\t\t"PersonaName"\t\t"Observer \\"One\\""\n\t}\n\t"76561198000000043"\n\t{\n\t\t"PersonaName"\t\t"Second"\n\t}\n}\n',
    }, ['G:/Games/SteamLibrary/steamapps/common/Deadlock/game/citadel']);
    expect(steamLibraries('c:/steam', r)).toEqual(['c:/steam', 'C:\\Program Files (x86)\\Steam', 'G:\\Games\\SteamLibrary']);
    expect(findDeadlock(r)?.replace(/\\/g, '/')).toBe('G:/Games/SteamLibrary/steamapps/common/Deadlock');
    expect(pcAccounts(r)).toEqual({ ids: ['76561198000000042', '76561198000000043'], names: ['Observer "One"', 'Second'] });
    expect(findDeadlock(fakeSteam({}, []))).toBeNull();
  });

  it('matches a telemetry steam_id in every form it may take, and nothing else', () => {
    const id = '76561198000000042';
    expect(sameAccount('76561198000000042', id)).toBe(true);
    expect(sameAccount(39734314, id)).toBe(true); // 32-bit account ID
    expect(sameAccount('39734314', id)).toBe(true);
    expect(sameAccount(76561198000000042, id)).toBe(true); // a JSON number has lost the last digits
    expect(sameAccount(39734315, id)).toBe(false);
    expect(sameAccount('76561198000000043', id)).toBe(false);
    expect(sameAccount(76561198000001042, id)).toBe(false);
    expect(sameAccount(null, id)).toBe(false);
  });
});

describe('spectate: never for a match this PC plays in', () => {
  const run = (pc: { ids: string[]; names: string[] }, extra: Array<{ e: string; d: Record<string, unknown> }> = []) => {
    const g = new PlayerGuard(pc);
    const verdicts: string[] = [];
    const lines = [...syntheticRecording().filter((l) => !l.e.startsWith('_')).map((l) => ({ e: l.e, d: l.d as Record<string, unknown> })), ...extra];
    for (const l of lines) {
      const v = g.event(l.e, l.d);
      if (v) verdicts.push(v.verdict === 'refuse' ? `refuse ${v.who}${v.why === 'unknown team' ? ' (no team)' : ''}` : v.verdict === 'spectator' ? `spectator ${v.who} on ${v.team}` : `pass at ${l.d.game_time}`);
    }
    return verdicts;
  };
  const tickAt = (tick: number) => ({ e: 'player_pawn_entity_update', d: { tick, game_time: tick / 64, entity_index: 1 } });

  it('passes once two game seconds went by without this PC in the roster', () => {
    expect(run({ ids: ['76561198000000099'], names: ['Nobody'] })).toEqual(['pass at 2']);
  });

  it('refuses at once when this PC is a player, by steam_id, and by name only when there is no steam_id', () => {
    expect(run({ ids: ['76561198000000003'], names: [] })).toEqual(['refuse Cy']);
    expect(run({ ids: [], names: ['Cy'] })).toEqual(['pass at 2']); // the roster has steam_ids, so a name alone doesn't decide
    const late = { e: 'player_controller_entity_create', d: { tick: 900, game_time: 14, entity_index: 9, steam_name: 'Late', team: 3 } };
    expect(run({ ids: [], names: ['Late'] }, [late])).toEqual(['pass at 2', 'refuse Late']);
  });

  it('allows this PC in a spectator slot, and refuses it when telemetry never says its team', () => {
    const spec = { e: 'player_controller_entity_create', d: { tick: 10, game_time: 10 / 64, entity_index: 20, steam_id: '76561198000000077', steam_name: 'Watcher', team: 1 } };
    expect(run({ ids: ['76561198000000077'], names: [] }, [spec, tickAt(2000)])).toEqual(['pass at 2', 'spectator Watcher on 1']);
    // Moved to a playing team later: refused then.
    const joins = { e: 'player_controller_entity_update', d: { tick: 2100, game_time: 2100 / 64, entity_index: 20, team: 2 } };
    expect(run({ ids: ['76561198000000077'], names: [] }, [spec, joins])).toEqual(['pass at 2', 'spectator Watcher on 1', 'refuse Watcher']);
    // No team at all: waits two game seconds for one, then refuses, since it may play.
    const noTeam = { e: 'player_controller_entity_create', d: { tick: 900, game_time: 900 / 64, entity_index: 21, steam_id: '76561198000000078', steam_name: 'Unsure' } };
    expect(run({ ids: ['76561198000000078'], names: [] }, [noTeam, tickAt(1000)])).toEqual(['pass at 2']);
    expect(run({ ids: ['76561198000000078'], names: [] }, [noTeam, tickAt(1000), tickAt(1030)])).toEqual(['pass at 2', 'refuse Unsure (no team)']);
  });

  it("doesn't touch the game's console until the roster check passes, and never when this PC plays", async () => {
    // A fake game console that counts connections, and a fake live-events that streams the synthetic match and stays open.
    let connections = 0;
    const server = net.createServer((sock) => { connections++; sock.on('error', () => {}); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const spectate = (ids: string[], signal?: AbortSignal) => runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: tempDir(), syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 0, anticipationSec: 1.5,
      playcast: false, tvDebug: true, signal, input: new PassThrough(), log: () => {}, thisPc: { ids, names: [] },
    });
    try {
      // Cy (team 3) uses this PC: stopped at the roster, and the console was never opened.
      expect(await spectate(['76561198000000003'])).toMatchObject({ stoppedBy: 'refused', sent: 0 });
      await new Promise((r) => setTimeout(r, 100));
      expect(connections).toBe(0);
      // Nobody in the match uses this PC: the console opens once the check passes.
      const ac = new AbortController();
      const run = spectate(['76561198000000099'], ac.signal);
      await vi.waitFor(() => expect(connections).toBe(1), { timeout: 5000 });
      ac.abort();
      expect(await run).toMatchObject({ stoppedBy: 'signal' });
    } finally { server.close(); }
  }, 10_000);

  /**
   * One spectator run with --clean-feed against a fake game console that answers the echo check, prints `name = value`
   * when asked and keeps what it is set to. `file`: observer_restore.cfg as the run finds it (null: there is none).
   * Returns what the game holds after the run, the file once the clean feed is on and after the run, and the log.
   */
  const cleanFeedRun = async (start: Record<string, string>, file: string[] | null, hideDisplay = false) => {
    const game = { ...start };
    const server = net.createServer((sock) => {
      let buf = ''; sock.on('error', () => {});
      sock.on('data', (c) => {
        buf += c.toString();
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          const echo = /^echo (.*)$/.exec(line);
          if (echo) { sock.write(`${echo[1]}\n`); continue; }
          for (const part of line.split(';').map((p) => p.trim())) {
            const [name, value] = part.split(/\s+/);
            if (!name || !(name in game)) continue;
            if (value === undefined) sock.write(`${name} = ${game[name]}\n`); else game[name] = value;
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const restoreCfg = join(tempDir(), 'observer_restore.cfg');
    if (file) writeFileSync(restoreCfg, [...file, ''].join('\n'));
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const logs: string[] = [];
    const ac = new AbortController();
    try {
      const run = runSpectate({
        stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: tempDir(), syncPoll: false, maxReconnects: 0, fetchImpl },
        host: '127.0.0.1', port, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 0, anticipationSec: 1.5,
        playcast: false, tvDebug: false, signal: ac.signal, input: new PassThrough(), log: (l) => logs.push(l), cleanFeed: true, restoreCfg, hideDisplay,
      });
      await vi.waitFor(() => expect(game.citadel_hide_replay_hud).toBe('1'), { timeout: 5000 }); // clean feed on
      if (hideDisplay) await vi.waitFor(() => expect(game).toMatchObject({ citadel_hud_visible: '0', citadel_hud_hide_own_health: '1' }), { timeout: 5000 });
      const on = readFileSync(restoreCfg, 'utf8');
      ac.abort();
      await run;
      // The whole put-back line arrives at once; every start value here has the replay HUD shown.
      await vi.waitFor(() => expect(game.citadel_hide_replay_hud).toBe('0'), { timeout: 2000 });
      if (hideDisplay) await vi.waitFor(() => expect(game.citadel_hud_visible).toBe('1'), { timeout: 2000 });
      return { game, on, after: readFileSync(restoreCfg, 'utf8'), log: logs.join('\n') };
    } finally { server.close(); }
  };
  // What the game held before the fifth live run (December 2026): its defaults, with boss glow off as the player's own.
  const GAME = {
    citadel_hide_replay_hud: '0', citadel_unit_status_hero_name_mode: '0', citadel_player_glow_disabled: '0',
    citadel_trooper_glow_disabled: '0', citadel_boss_glow_disabled: '1', engine_no_focus_sleep: '20',
  };
  const SAVED = ['citadel_hide_replay_hud 0', 'citadel_unit_status_hero_name_mode 0', 'citadel_player_glow_disabled 0',
    'citadel_trooper_glow_disabled 0', 'citadel_boss_glow_disabled 1', 'engine_no_focus_sleep 20'];

  it('first run: saves what the game printed as pending, puts it back on exit and marks the file put back', async () => {
    const r = await cleanFeedRun(GAME, null);
    expect(r.on).toMatch(/^\/\/ state: pending/m);
    for (const l of SAVED) expect(r.on).toMatch(new RegExp(`^${l}$`, 'm'));
    expect(r.log).not.toMatch(/the last run didn't put its settings back|older version/);
    expect(r.game).toEqual(GAME);
    expect(r.after).toMatch(/^\/\/ state: put back/m);
  }, 10_000);

  it("hides Deadlock's own display during the run and shows it again on exit", async () => {
    const shown = { ...GAME, citadel_hud_visible: '1', citadel_hud_hide_own_health: '0' };
    const r = await cleanFeedRun(shown, null, true);
    expect(r.game).toEqual(shown);
    expect(r.log).toMatch(/Deadlock's own display hidden/);
    expect(r.log).not.toMatch(/STILL HIDDEN/);
  }, 10_000);

  it("puts back a run's saved clean-feed values when the game still shows that run's leftovers", async () => {
    // The game still holds what the sixth live run found: the clean values the fifth left when it was closed first. The
    // fifth run's file is still pending, with what the game held before it.
    const leftovers = { ...GAME, citadel_unit_status_hero_name_mode: '1', engine_no_focus_sleep: '0' };
    const r = await cleanFeedRun(leftovers, ['// state: pending', ...SAVED]);
    expect(r.on).toMatch(/^engine_no_focus_sleep 20 \/\/ kept from a run that did not put it back$/m);
    expect(r.log).toMatch(/the last run didn't put its settings back/);
    // On exit the game gets the values from before that run, not the leftovers it showed, and the file says so.
    expect(r.game).toEqual(GAME);
    expect(r.after).toMatch(/^\/\/ state: put back/m);
  }, 10_000);

  it('after a completed restore, reads the game afresh: a put-back file is not used', async () => {
    // The last run put the settings back; since then the player chose hero names and no frame cap in the background,
    // both the clean values. Those are the player's own now, so they go back, not the file's.
    const own = { ...GAME, citadel_unit_status_hero_name_mode: '1', engine_no_focus_sleep: '0' };
    const r = await cleanFeedRun(own, ['// state: put back', ...SAVED]);
    expect(r.log).not.toMatch(/the last run didn't put its settings back/);
    expect(r.on).toMatch(/^\/\/ state: pending/m);
    expect(r.on).toMatch(/^engine_no_focus_sleep 0$/m);
    expect(r.game).toEqual(own);
  }, 10_000);

  it("doesn't use a file without a state line (the sixth run's, which may hold leftovers), and says so", async () => {
    const r = await cleanFeedRun(GAME, ['// Written by the Smart Observer spectator (--clean-feed).', 'citadel_unit_status_hero_name_mode 1', 'engine_no_focus_sleep 0']);
    expect(r.log).toMatch(/is from an older version and isn't used/);
    expect(r.on).toMatch(/^citadel_unit_status_hero_name_mode 0$/m);
    expect(r.game).toEqual(GAME);
  }, 10_000);

  it('a dry run puts each cut in observer_cut.cfg for the cut key, and leaves no cut behind', async () => {
    // The same synthetic match from a fake live-events that stays open; the cut file is in a temporary folder.
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const cutCfg = join(tempDir(), 'observer_cut.cfg');
    const read = () => readFileSync(cutCfg, 'utf8');
    const dry = (ids: string[], o: { signal?: AbortSignal; input?: PassThrough; log?: (l: string) => void; onTargeting?: SpectateOptions['onTargeting']; picture?: SpectateOptions['picture']; leadSec?: number | null } = {}) => runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: tempDir(), syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'topbar', offset: 0 }, leadSec: o.leadSec === undefined ? 0 : o.leadSec, anticipationSec: 1.5,
      playcast: false, picture: o.picture, tvDebug: true, signal: o.signal, input: o.input ?? new PassThrough(), log: o.log ?? (() => {}), onTargeting: o.onTargeting,
      thisPc: { ids, names: [] }, cutCfg,
    });

    // This PC plays (Cy, team 3): no cut is ever written.
    expect(await dry(['76561198000000003'])).toMatchObject({ stoppedBy: 'refused', sent: 0 });
    expect(read()).toMatch(/no cut yet/);

    const ac = new AbortController(); const input = new PassThrough(); const lines: string[] = []; const kept: unknown[] = [];
    const run = dry(['76561198000000099'], { signal: ac.signal, input, log: (l) => lines.push(l), onTargeting: (t) => { kept.push(t); } });
    await vi.waitFor(() => expect(read()).toMatch(/^citadel_spectate_topbar_player \d+$/m), { timeout: 5000 });
    expect(lines.some((l) => /DRY RUN, not sent: citadel_spectate_topbar_player (\d+) {3}→ press numpad \+ \(or numpad /.test(l))).toBe(true);
    // An offset keeps the top bar targeting; :target switches it ("slot" is gone, so it changes nothing).
    input.write(':offset 1\n:target entity\n:offset -1\n:target slot\n:target topbar\n');
    await vi.waitFor(() => expect(kept).toEqual([
      { by: 'topbar', offset: 1 }, { by: 'entity', offset: 1 }, { by: 'entity', offset: -1 }, { by: 'topbar', offset: -1 },
    ]));
    ac.abort();
    expect(await run).toMatchObject({ stoppedBy: 'signal' });
    expect(read()).toMatch(/no cut yet/);

    // Watched from a lobby spectator slot (the dry run's own assumed delay): every cut is held, so the cut key has
    // nothing to cut to, until the operator says the picture is the broadcast.
    const ac2 = new AbortController(); const input2 = new PassThrough(); const lines2: string[] = [];
    const held = dry(['76561198000000099'], { signal: ac2.signal, input: input2, log: (l) => lines2.push(l), picture: 'lobby', leadSec: null });
    await vi.waitFor(() => expect(lines2.some((l) => /HOLDING \(late\): this client watches from a lobby spectator slot/.test(l))).toBe(true), { timeout: 5000 });
    expect(lines2.join('\n')).toMatch(/Picture delay: assumed 0 s \(dry run[\s\S]*Picture: a lobby spectator slot\. Cuts are held/);
    expect(lines2.some((l) => /DRY RUN, not sent/.test(l))).toBe(false);
    expect(read()).toMatch(/no cut yet/);
    input2.write(':watch broadcast\n');
    await vi.waitFor(() => expect(read()).toMatch(/^citadel_spectate_topbar_player \d+$/m), { timeout: 5000 });
    ac2.abort();
    await held;
  }, 15_000);

  it("the agent's gate holds every command, an operator take included", () => {
    const sent: string[] = [];
    const link: AgentLink = { verified: true, send: (c) => { sent.push(c); return true; } };
    let now = 0;
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock: new PlaybackClock({ fixedLeadSec: 0 }), now: () => now });
    agent.gate = { reason: 'roster', note: 'checking' };
    for (const l of syntheticRecording().filter((x) => !x.e.startsWith('_') && x.t <= 3000)) agent.event(l.e, l.d as Record<string, unknown>, l.t);
    agent.command({ kind: 'take', target: 3 });
    for (now = 3000; now <= 4000; now += 100) agent.tick(now);
    expect(sent).toEqual([]);
    expect(agent.hold).toMatchObject({ reason: 'roster' });
    agent.gate = null;
    agent.tick(4100);
    expect(sent).toEqual(['spec_player 3']);
  });
});

function fakeDeps(o: { answers?: string[]; probes?: ConsoleProbe[]; onOpenUrl?: (u: string) => void; files?: Record<string, string>; dirs?: string[]; running?: () => boolean | null } = {}) {
  const log: string[] = []; const answers = [...(o.answers ?? [])]; const probes = o.probes ?? ['verified']; let probe = 0;
  const norm = (p: string) => p.replace(/\\/g, '/');
  const deps: StartDeps = {
    ask: async (q) => { if (!answers.length) throw new Error(`unexpected question: ${q}`); return answers.shift()!; },
    endQuestions: () => {}, log: (l) => log.push(l), httpUp: async () => true,
    exec: (cmd) => (cmd === 'reg' && o.files ? { code: 0, stdout: `    SteamPath    REG_SZ    ${Object.keys(o.files)[0]!.split('/steamapps/')[0]}\n`, missing: false } : { code: 1, stdout: '', missing: false }),
    launch: () => true, openUrl: (u) => o.onOpenUrl?.(u),
    probeConsole: async () => probes[Math.min(probe++, probes.length - 1)]!,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    exists: (p) => (o.dirs ?? []).some((d) => norm(p) === norm(d)),
    readText: (p) => o.files?.[norm(p)] ?? null,
    gameRunning: async () => o.running?.() ?? true, platform: 'win32',
  };
  return { deps, log, text: () => log.join('\n') };
}

describe('launcher: why the console stayed shut', () => {
  const setup = () => { const path = join(tempDir(), 'console.log'); write(path, L.launch(), L.hideout()); return { path, game: new GameWatch(path) }; };

  it("stops waiting once Deadlock has loaded with the option but no console, and says so", async () => {
    const { path, game } = setup();
    const f = fakeDeps({ answers: ['', '3'], probes: ['closed'], onOpenUrl: () => write(path, L.launch('-steam -insecure -netconport 2121 -condebug'), L.hideout()) });
    expect(await ensureConsole(2121, f.deps, 180, game)).toBe('dry');
    expect(f.text()).toMatch(/-insecure -netconport 2121 -condebug/);
    expect(f.text()).toMatch(/didn't open the console, and its log says nothing[\s\S]*camera can't be moved from here/);
  });

  it("reports the game's own error, and a launch that lost the option", async () => {
    const a = setup();
    const err = fakeDeps({ answers: ['', '4'], probes: ['closed'], onOpenUrl: () => write(a.path, L.launch('-steam -netconport 2121 -condebug'), L.netconFail(2121)) });
    expect(await ensureConsole(2121, err.deps, 180, a.game)).toBe('quit');
    expect(err.text()).toMatch(/Deadlock says: "Unable to open netconsole on port 2121"/);
    const b = setup();
    const lost = fakeDeps({ answers: ['', '4'], probes: ['closed'], onOpenUrl: () => write(b.path, L.launch('-steam -console'), L.hideout()) });
    expect(await ensureConsole(2121, lost.deps, 180, b.game)).toBe('quit');
    expect(lost.text()).toMatch(/started without "-netconport 2121"/);
  });
});

describe('launcher: following the client', () => {
  // After 111 the client joins 222 through a lobby (OnMatchFormed); then it leaves and watches 333 (whose run ends with :quit).
  const followThree = async (rosterCheck: boolean, run222: Partial<SpectateResult>) => {
    const path = join(tempDir(), 'console.log');
    write(path, L.launch(), L.hideout());
    const f = fakeDeps();
    const runs: string[] = []; const kinds: string[] = [];
    const follow = followClient(new GameWatch(path), f.deps, undefined, async (matchId, signal, kind): Promise<Partial<SpectateResult>> => {
      runs.push(matchId); kinds.push(kind);
      if (matchId === '333') return { stoppedBy: 'operator' };
      if (matchId === '222') return run222;
      if (matchId === '111') setTimeout(() => append(path, L.leave(), L.ticket('222'), L.formed(), L.matchMap()), 20);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      return { stoppedBy: 'signal' };
    }, rosterCheck);
    await new Promise((r) => setTimeout(r, 50));
    append(path, L.ticket('111'), L.matchMap());
    const waitFor = async (re: RegExp) => { for (let i = 0; i < 400 && !re.test(f.text()); i++) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor(rosterCheck ? /Not starting again for match 222/ : /in match 222, which it joined through a lobby/);
    append(path, L.leave(), L.ticket('333'), L.matchMap());
    expect(await follow).toBe(0);
    expect(f.text()).toMatch(/The client left match 111/);
    return { runs, kinds, text: f.text() };
  };

  it('starts for each match the client watches and stops when it leaves; a lobby match only with the roster check', async () => {
    const without = await followThree(false, { stoppedBy: 'stream' });
    expect(without.runs).toEqual(['111', '333']);
    expect(without.text).toMatch(/Steam accounts weren't found, so nothing could check that it doesn't play this match: not starting/);
    // With this PC's accounts known it starts, and the roster check finds a player: not started again for that match.
    const withCheck = await followThree(true, { stoppedBy: 'refused' });
    expect(withCheck.runs).toEqual(['111', '222', '333']);
    // 222 was joined through a lobby (a spectator slot, so runStart holds its cuts); the others were loaded.
    expect(withCheck.kinds).toEqual(['watching', 'formed', 'watching']);
    expect(withCheck.text).toMatch(/Starting the spectator for match 222\. It checks the match roster first/);
  }, 10_000);

  /** runStart on a fake Steam install whose game log is `log`; returns what it passed to the spectator. */
  const startOn = async (...log: string[][]) => {
    const root = tempDir();
    const steam = join(root, 'steam').replace(/\\/g, '/');
    const lib = join(root, 'lib').replace(/\\/g, '/');
    const citadel = `${lib}/steamapps/common/Deadlock/game/citadel`;
    mkdirSync(citadel, { recursive: true });
    write(`${citadel}/console.log`, ...log);
    const f = fakeDeps({
      answers: [''],
      files: {
        [`${steam}/steamapps/libraryfolders.vdf`]: `"libraryfolders" { "0" { "path" "${steam}" } "1" { "path" "${lib}" } }`,
        [`${steam}/config/loginusers.vdf`]: '"users" { "76561198000000042" { "PersonaName" "Watcher" } }',
      },
      dirs: [citadel],
    });
    let got: SpectateOptions | null = null;
    const code = await runStart({ settingsPath: join(root, 'observer-settings.json'), deps: f.deps, apiUrl: 'http://api.invalid', spectate: async (o) => { got = o; return { stoppedBy: 'operator' }; } });
    expect(code).toBe(0);
    return { o: got as unknown as SpectateOptions, text: f.text() };
  };

  it('runStart finds the game and the accounts through Steam and follows the client by default', async () => {
    const { o, text } = await startOn(L.launch(), L.hideout(), L.ticket('41234567'), L.matchMap());
    expect(text).toMatch(/The client is watching match 41234567/);
    expect(o.stream.matchId).toBe('41234567');
    // Loaded without a lobby, the client is taken to watch the broadcast.
    expect(o).toMatchObject({ playcast: false, picture: 'broadcast', port: 2121, thisPc: { ids: ['76561198000000042'], names: ['Watcher'] } });
    expect(o.stream.broadcastUrl).toBeUndefined();
  });

  it('runStart has the spectator load the broadcast when the match server refused the -insecure client', async () => {
    const { o, text } = await startOn(L.launch(INSECURE), L.hideout(), L.ticket('41234567'), L.connect(), L.formed(), L.kicked());
    expect(text).toMatch(/The match server refused the client for match 41234567: Deadlock runs with -insecure/);
    expect(text).toMatch(/Starting the spectator for match 41234567\. It checks the match roster first, then loads the broadcast in the client \(playcast\)/);
    expect(o).toMatchObject({ playcast: true, picture: 'broadcast', thisPc: { ids: ['76561198000000042'] } });
    expect(o.stream).toMatchObject({ matchId: '41234567' });
    expect(o.stream.broadcastUrl).toBeUndefined();
  });

  it('after a refusal, keeps the spectator while the client loads the broadcast, and stops when it leaves it', async () => {
    const path = join(tempDir(), 'console.log');
    write(path, L.launch(INSECURE), L.hideout());
    const f = fakeDeps();
    const runs: Array<{ matchId: string; kind: string }> = []; const abortedAfterHideout: boolean[] = [];
    let hideoutSent = false;
    const follow = followClient(new GameWatch(path), f.deps, undefined, async (matchId, signal, kind): Promise<Partial<SpectateResult>> => {
      runs.push({ matchId, kind });
      if (runs.length > 1) return { stoppedBy: 'operator' };
      // The spectator's playcast loads the broadcast; later the client goes back to the hideout.
      setTimeout(() => append(path, L.watchTab(BROADCAST)), 30);
      setTimeout(() => { hideoutSent = true; append(path, L.hideoutAgain()); }, 150);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      abortedAfterHideout.push(hideoutSent);
      return { stoppedBy: 'signal' };
    }, true, { logMs: 10 });
    await new Promise((r) => setTimeout(r, 50));
    append(path, L.ticket('41234567'), L.connect(), L.formed(), L.kicked());
    const waitFor = async (re: RegExp) => { for (let i = 0; i < 400 && !re.test(f.text()); i++) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor(/The client left match 41234567/);
    append(path, L.watchTab('http://dist1-fra1.steamcontent.com/tv/47654321_1000000002'));
    expect(await follow).toBe(0);
    expect(runs).toEqual([{ matchId: '41234567', kind: 'refused' }, { matchId: '47654321', kind: 'watching' }]);
    expect(abortedAfterHideout).toEqual([true]);
  }, 10_000);

  it('does not load the broadcast after a refusal without the roster check or the console', async () => {
    for (const [rosterCheck, canPlaycast, said] of [
      [false, true, /Steam accounts weren't found, so nothing could check that it doesn't play this match: not starting/],
      [true, false, /Without the console I can't load it: watch the match from the Watch tab/],
    ] as const) {
      const path = join(tempDir(), 'console.log');
      write(path, L.launch(INSECURE), L.hideout());
      const f = fakeDeps();
      const kinds: string[] = [];
      const follow = followClient(new GameWatch(path), f.deps, undefined, async (_m, _s, kind): Promise<Partial<SpectateResult>> => {
        kinds.push(kind); return { stoppedBy: 'operator' };
      }, rosterCheck, { canPlaycast });
      await new Promise((r) => setTimeout(r, 50));
      append(path, L.ticket('41234567'), L.connect(), L.formed(), L.kicked());
      const waitFor = async (re: RegExp) => { for (let i = 0; i < 400 && !re.test(f.text()); i++) await new Promise((r) => setTimeout(r, 10)); };
      await waitFor(said);
      expect(f.text()).toMatch(said);
      // Loaded from the Watch tab, it starts as usual.
      append(path, L.watchTab(BROADCAST));
      expect(await follow).toBe(0);
      expect(kinds).toEqual(['watching']);
    }
  }, 10_000);

  it('runStart gives the spectator the Watch tab\'s broadcast address, so it needs no lookup', async () => {
    const { o } = await startOn(L.launch(), L.hideout(), L.watchTab(BROADCAST));
    expect(o.stream).toMatchObject({ matchId: '41234567', broadcastUrl: BROADCAST });
    expect(o).toMatchObject({ playcast: false, picture: 'broadcast' });
  });

  it('starts for a Watch-tab broadcast with its address, and stops when the client goes back to the hideout', async () => {
    const path = join(tempDir(), 'console.log');
    write(path, L.launch(), L.hideout());
    const f = fakeDeps();
    const runs: Array<{ matchId: string; kind: string; url: string | null }> = [];
    const follow = followClient(new GameWatch(path), f.deps, undefined, async (matchId, signal, kind, url): Promise<Partial<SpectateResult>> => {
      runs.push({ matchId, kind, url });
      if (runs.length > 1) return { stoppedBy: 'operator' };
      setTimeout(() => append(path, L.hideoutAgain()), 20);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      return { stoppedBy: 'signal' };
    }, false);
    await new Promise((r) => setTimeout(r, 50));
    append(path, L.watchTab(BROADCAST));
    const waitFor = async (re: RegExp) => { for (let i = 0; i < 400 && !re.test(f.text()); i++) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor(/The client left match 41234567/);
    append(path, L.watchTab(BROADCAST));
    expect(await follow).toBe(0);
    expect(f.text()).toMatch(/The client is watching match 41234567 through its broadcast/);
    // No roster check needed (the Watch tab never plays), and the second visit to the same match starts again.
    expect(runs).toEqual([{ matchId: '41234567', kind: 'watching', url: BROADCAST }, { matchId: '41234567', kind: 'watching', url: BROADCAST }]);
  }, 10_000);

  it('stops when Deadlock closes (a crash logs no shutdown), and starts again once the restarted game shows the match', async () => {
    const path = join(tempDir(), 'console.log');
    write(path, L.launch(), L.hideout());
    let running = true;
    const f = fakeDeps({ running: () => running });
    const runs: string[] = []; const aborted: boolean[] = []; const keptLogs: string[] = [];
    const follow = followClient(new GameWatch(path), f.deps, undefined, async (matchId, signal): Promise<Partial<SpectateResult>> => {
      runs.push(matchId);
      if (runs.length > 1) return { stoppedBy: 'operator' };
      // The game crashes mid-match: deadlock.exe is gone, and its log just stops (no Source2Shutdown, no hideout).
      setTimeout(() => { running = false; }, 30);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      aborted.push(signal.aborted);
      return { stoppedBy: 'signal' };
    }, false, { logMs: 20, processMs: 20, keepLog: (id) => { keptLogs.push(id); return 'kept.log'; } });
    await new Promise((r) => setTimeout(r, 50));
    append(path, L.watchTab(BROADCAST));
    const after = (marker: RegExp, re: RegExp) => { const t = f.text(); const i = t.search(marker); return i >= 0 && re.test(t.slice(i)); };
    const waitFor = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor(() => /Deadlock closed during match 41234567/.test(f.text()));
    expect(f.text()).toMatch(/Deadlock closed during match 41234567 \(if nobody closed it, it crashed\), so the spectator stopped/);
    expect(aborted).toEqual([true]);
    expect(keptLogs).toEqual(['41234567']);

    // Started again: until its fresh log is written, the old one still shows the match, which no longer counts.
    running = true;
    await waitFor(() => after(/Deadlock closed during match/, /Deadlock is in the menu or hideout/));
    expect(after(/Deadlock closed during match/, /Deadlock is in the menu or hideout/)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(runs).toEqual(['41234567']);

    // The fresh log shows the client watching the same broadcast again: the spectator starts for it.
    write(path, L.launch(), L.hideout(), L.watchTab(BROADCAST));
    expect(await follow).toBe(0);
    expect(runs).toEqual(['41234567', '41234567']);
  }, 10_000);
});

// SYNTHETIC log lines in the format of a real Watch-tab log (December 2026).
describe("the client's playback lines from its log", () => {
  const play = (id: number) => `12/14 00:02:51 [HostStateManager] Host activate: Playing Broadcast (http://example.invalid/tv/${id}_7)\n`;
  const delta = (time: string, tick: number) => `12/14 ${time} [HLTV Broadcast] ${tick}. Stream State Before Delta Frames -> Delta Frames, fragment 3\n`;
  const at = (h: number, m: number, s: number) => new Date(2026, 11, 14, h, m, s, 500).getTime();
  const now = () => at(0, 10, 0);

  it('reads the stamps as local time, the year before across New Year', () => {
    expect(logLineTime(delta('00:02:53', 1), now())).toBe(at(0, 2, 53));
    const jan = new Date(2027, 0, 1, 0, 0, 5).getTime();
    expect(logLineTime('12/31 23:59:58 x', jan)).toBe(new Date(2026, 11, 31, 23, 59, 58, 500).getTime());
    expect(logLineTime('no stamp', now())).toBeNull();
  });

  it("keeps this match's newest broadcast only, and says when the client leaves it", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'playback-log-'));
    try {
      const path = join(dir, 'console.log');
      writeFileSync(path, play(111) + delta('00:02:53', 100) + play(222) + '12/14 00:03:00 [HLTV Broadcast] 5.1. GetStreamStartReference: Compensating for delay of 5.632934 seconds.\n' + delta('00:03:02', 200) + '12/14 00:03:03 something else\n');
      const log = new PlaybackLog(path, () => '222', now);
      expect(await log.poll()).toEqual([
        { line: '5.1. GetStreamStartReference: Compensating for delay of 5.632934 seconds.', at: at(0, 3, 0) },
        { line: '200. Stream State Before Delta Frames -> Delta Frames, fragment 3', at: at(0, 3, 2) },
      ]);
      expect(await log.poll()).toEqual([]);
      appendFileSync(path, delta('00:04:00', 300) + '12/14 00:05:00 [Client] Map: "dl_hideout"\n' + delta('00:05:01', 400));
      expect(await log.poll()).toEqual([{ line: null, at: at(0, 5, 0) }]);
      expect(await new PlaybackLog(path, () => '333', now).poll()).toEqual([]);
      expect(await new PlaybackLog(join(dir, 'none.log'), () => '222', now).poll()).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
