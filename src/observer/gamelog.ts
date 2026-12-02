import { open, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

/**
 * Deadlock's own console log (`game/citadel/console.log`, written when the game is started with `-condebug`). Reading it
 * tells the observer launcher what the client on this PC is doing (in the hideout, joining a match and which one, playing
 * it, back out) and why its console didn't open, without touching the game: the file is only read.
 *
 * The lines used here were read from real Deadlock logs (November 2026): a match played, and a private lobby's match
 * watched from its spectator slot. The spectated one wrote the same `match_id=` ticket line, and `OnMatchFormed` too, so
 * `OnMatchFormed` only says the client joined through a lobby or matchmaking, not whether it plays: the spectator's
 * roster check (spectate.ts) decides that. A broadcast from the Watch tab (a third log, November 2026) writes neither the
 * ticket nor a `[Client] Map:` line, only `[HostStateManager] Host activate: Playing Broadcast (<url>)` with the match ID
 * in the URL (`/tv/<match id>_<n>`); leaving it loads the hideout, whose map line ends it. No match ID means no automatic
 * start.
 *
 * A client started with `-insecure` (the console needs it) is refused by the match server, a lobby's spectator slot
 * included (a real log, December 2026): `[Client] Disconnected from server: NETWORK_DISCONNECT_KICKED_INSECURECLIENT`,
 * then the hideout. Deadlock rejoins at its next launch, and that rejoin logs no `match_id=` ticket, only the server's
 * address (`CCitadelClientGCSystem::ConnectToAddress( =[A:1:…:port] )`), the one the first join logged. So the tracker
 * remembers which address served which match, and a rejoin to a known address names its match.
 */

export type GameLogEvent =
  /** A new game session: the launch options it was started with. */
  | { kind: 'launch'; args: string }
  /** The client got a ticket for a match server: the match it is joining. */
  | { kind: 'ticket'; matchId: string }
  /** A lobby or matchmaking formed a match for this account: logged for players and for a lobby's spectators alike. */
  | { kind: 'formed' }
  | { kind: 'map'; map: string }
  /** The client plays a match's broadcast (the Watch tab, or `playcast`). `matchId` is null when the URL doesn't name one. */
  | { kind: 'broadcast'; url: string; matchId: string | null }
  /** The client switched to another host state (the hideout, a match server, the menu). */
  | { kind: 'host'; desc: string }
  /** The client is connecting to a match server at this address (`A:1:…:port`). */
  | { kind: 'connect'; server: string }
  /** The match server refused this client because it runs with `-insecure`. */
  | { kind: 'insecure-kick' }
  /** A console line about the network console (`-netconport`). */
  | { kind: 'netcon'; line: string }
  | { kind: 'shutdown' };

const STAMP_RE = /^\uFEFF?\d\d\/\d\d \d\d:\d\d:\d\d /;

/** The match ID in a broadcast URL (`…/tv/<match id>_<n>`), or null. */
export function broadcastMatchId(url: string): string | null {
  return /\/tv\/(\d{1,15})_\d+/.exec(url)?.[1] ?? null;
}

export function parseGameLogLine(raw: string): GameLogEvent | null {
  const line = raw.replace(/\r$/, '').replace(STAMP_RE, '');
  let m = /^\[CommandLine\] (-.*)$/.exec(line);
  if (m) return { kind: 'launch', args: m[1]!.trim() };
  m = /Received Steam datagram ticket for server .*\bmatch_id=(\d{1,15})\b/.exec(line);
  if (m) return { kind: 'ticket', matchId: m[1]! };
  if (line.includes('CCitadel_PlayController::OnMatchFormed')) return { kind: 'formed' };
  m = /ConnectToAddress\(\s*=?\[([^\]\s]+)\]\s*\)/.exec(line);
  if (m) return { kind: 'connect', server: m[1]! };
  if (/^\[Client\] Disconnected from server: NETWORK_DISCONNECT_KICKED_INSECURECLIENT\b/.test(line)) return { kind: 'insecure-kick' };
  m = /^\[Client\] Map: "(.*)"$/.exec(line);
  if (m) return { kind: 'map', map: m[1]! };
  m = /^\[HostStateManager\] Host activate: (.*?)\s*$/.exec(line);
  if (m) {
    const b = /^Playing Broadcast \((https?:\/\/[^\s()]+)\)$/.exec(m[1]!);
    return b ? { kind: 'broadcast', url: b[1]!, matchId: broadcastMatchId(b[1]!) } : { kind: 'host', desc: m[1]! };
  }
  if (/netcon/i.test(line) && !/NetConnection|NetSteamConn/i.test(line)) return { kind: 'netcon', line: line.trim() };
  if (line.trim() === 'Source2Shutdown') return { kind: 'shutdown' };
  return null;
}

const OUT_OF_MATCH = new Set(['<empty>', 'dl_hideout']);

export interface ClientState {
  /** Game sessions seen in the log (each launch starts one). */
  sessions: number;
  /** The current session's launch options; null before the first launch line or after a shutdown. */
  args: string | null;
  map: string | null;
  /** The match the client is joining or in. */
  matchId: string | null;
  /** A match map is loaded. */
  inMatch: boolean;
  /** The client joined this match through a lobby or matchmaking (`OnMatchFormed`): as a player or a lobby spectator. */
  formed: boolean;
  /** The broadcast the client plays (the Watch tab, or `playcast`), while it plays one. */
  broadcastUrl: string | null;
  /** The last console line about the network console, this session. */
  netcon: string | null;
  /** The address of the match server the client is joining (`connect`), until it leaves for the hideout. */
  server: string | null;
  /**
   * The match server refused this client for running with `-insecure`; `matchId` is that match, null when the log didn't
   * say. Kept in the hideout, until the client loads a match or a broadcast, or the game restarts.
   */
  refused: { matchId: string | null } | null;
}

const fresh = (sessions: number, args: string | null): ClientState => ({
  sessions, args, map: null, matchId: null, inMatch: false, formed: false, broadcastUrl: null, netcon: null, server: null, refused: null,
});

export class ClientTracker {
  state: ClientState = fresh(0, null);
  private formedPending = false;
  /** Match server address → the match it served, from joins that logged both. Kept across game sessions. */
  private servers = new Map<string, string>();

  /** Feeds one log line; returns its event when it changed anything. */
  line(raw: string): GameLogEvent | null {
    const e = parseGameLogLine(raw);
    if (!e) return null;
    const s = this.state;
    switch (e.kind) {
      case 'launch':
        this.state = fresh(s.sessions + 1, e.args);
        this.formedPending = false;
        break;
      case 'ticket':
        s.matchId = e.matchId; s.inMatch = false; s.formed = this.formedPending; this.formedPending = false; s.broadcastUrl = null;
        if (s.server) this.servers.set(s.server, e.matchId);
        if (s.refused && s.refused.matchId !== e.matchId) s.refused = null;
        break;
      case 'connect':
        s.server = e.server;
        if (s.matchId && !s.inMatch) this.servers.set(e.server, s.matchId);
        else if (!s.inMatch) {
          // A rejoin logs no ticket: the address names the match if an earlier join here logged both.
          const known = this.servers.get(e.server);
          if (known) { s.matchId = known; s.formed = this.formedPending; this.formedPending = false; s.broadcastUrl = null; }
        }
        break;
      case 'insecure-kick':
        s.refused = { matchId: s.matchId }; s.inMatch = false;
        break;
      case 'formed':
        // Logged after the ticket (both real logs); kept for the next ticket in case it ever comes first.
        if (s.matchId && !s.inMatch) s.formed = true; else this.formedPending = true;
        break;
      case 'map':
        s.map = e.map;
        if (OUT_OF_MATCH.has(e.map)) {
          s.inMatch = false; s.matchId = null; s.formed = false; s.broadcastUrl = null; s.server = null; this.formedPending = false;
        } else {
          // A real log (November 2026) had OnMatchFormed and the match map with no `match_id=` ticket line between them.
          s.inMatch = true; s.refused = null;
          if (this.formedPending) { s.formed = true; this.formedPending = false; }
        }
        break;
      case 'broadcast':
        // The real log had no map line for the broadcast, so the hideout's stood until the client left it.
        s.broadcastUrl = e.url; s.matchId = e.matchId; s.inMatch = true; s.formed = false; s.refused = null; this.formedPending = false;
        break;
      case 'host':
        if (s.broadcastUrl !== null) { s.broadcastUrl = null; s.inMatch = false; s.matchId = null; }
        break;
      case 'netcon':
        s.netcon = e.line;
        break;
      case 'shutdown':
        this.state = { ...s, args: null, map: null, matchId: null, inMatch: false, formed: false, broadcastUrl: null, server: null, refused: null };
        this.formedPending = false;
        break;
    }
    return e;
  }

  /**
   * The game exited without logging `Source2Shutdown` (a crash: November 2026, the netcon port closed about 2 s after it,
   * and the log just stopped). The match it was in no longer holds, so a game started again isn't taken to be in it
   * before its fresh log says so.
   */
  gone(): void {
    this.state = { ...this.state, map: null, matchId: null, inMatch: false, formed: false, broadcastUrl: null, server: null, refused: null };
    this.formedPending = false;
  }
}

/**
 * Follows a log file that the game starts afresh at every launch. Reads whatever was added since the last poll, and starts
 * over when the file's beginning changes (a new session) or it shrinks. Opens the file only while reading it.
 */
export class LogTail {
  private offset = 0;
  private head: string | null = null;
  private decoder = new StringDecoder('utf8');
  private partial = '';
  /** Why the last poll couldn't read the file, if it couldn't. */
  problem: string | null = null;

  constructor(readonly path: string, private onLine: (line: string) => void, private o: { maxChunk?: number } = {}) {}

  /** Reads what's new. Returns the number of new lines. */
  async poll(): Promise<number> {
    let fh;
    try {
      const st = await stat(this.path);
      fh = await open(this.path, 'r');
      const headBuf = Buffer.alloc(Math.min(64, st.size));
      await fh.read(headBuf, 0, headBuf.length, 0);
      const head = headBuf.toString('latin1');
      if (st.size < this.offset || (this.head !== null && head.length >= this.head.length && !head.startsWith(this.head))) this.restart();
      this.head = head;
      let lines = 0;
      const max = this.o.maxChunk ?? 4 * 1024 * 1024;
      while (this.offset < st.size) {
        const n = Math.min(max, st.size - this.offset);
        const buf = Buffer.alloc(n);
        const { bytesRead } = await fh.read(buf, 0, n, this.offset);
        if (!bytesRead) break;
        this.offset += bytesRead;
        lines += this.feed(this.decoder.write(buf.subarray(0, bytesRead)));
      }
      this.problem = null;
      return lines;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      this.problem = code === 'ENOENT' ? 'no log file yet' : `can't read it (${code ?? (e as Error).message})`;
      if (code === 'ENOENT') this.restart();
      return 0;
    } finally {
      await fh?.close();
    }
  }

  private restart() { this.offset = 0; this.head = null; this.partial = ''; this.decoder = new StringDecoder('utf8'); }

  private feed(text: string): number {
    const parts = (this.partial + text).split('\n');
    this.partial = parts.pop() ?? '';
    for (const p of parts) this.onLine(p.replace(/\r$/, ''));
    return parts.length;
  }
}

/** What the client on this PC is doing, in the words the launcher uses. */
export type Situation =
  | { kind: 'no-log'; why: string }
  | { kind: 'closed' }
  /** The game runs, but its log isn't being written (started without `-condebug`). */
  | { kind: 'unlogged' }
  | { kind: 'menu' }
  | { kind: 'joining'; matchId: string }
  /** In a match it joined through a lobby or matchmaking: as a player or from a spectator slot, the log doesn't say. */
  | { kind: 'formed'; matchId: string | null }
  /** In a match it loaded without `OnMatchFormed`; `broadcastUrl` when it plays the match's broadcast (the Watch tab). */
  | { kind: 'watching'; matchId: string | null; broadcastUrl: string | null }
  /** Back in the hideout after the match server refused it for `-insecure`; `matchId` null when the log didn't say which. */
  | { kind: 'refused'; matchId: string | null };

/** `running`: whether deadlock.exe runs (null when that can't be checked on this system). */
export function situation(s: ClientState, running: boolean | null, problem: string | null = null): Situation {
  if (running === false) return { kind: 'closed' };
  if (s.args === null) {
    if (problem && problem !== 'no log file yet') return { kind: 'no-log', why: problem };
    return running ? { kind: 'unlogged' } : { kind: 'closed' };
  }
  if (s.inMatch) return s.formed ? { kind: 'formed', matchId: s.matchId } : { kind: 'watching', matchId: s.matchId, broadcastUrl: s.broadcastUrl };
  if (s.matchId) return { kind: 'joining', matchId: s.matchId };
  if (s.refused) return { kind: 'refused', matchId: s.refused.matchId };
  return { kind: 'menu' };
}

export function describeSituation(s: Situation): string {
  switch (s.kind) {
    case 'no-log': return `Can't read Deadlock's log: ${s.why}.`;
    case 'closed': return 'Deadlock isn\'t running. Start it (with -condebug) and spectate a match; I\'ll pick it up.';
    case 'unlogged': return 'Deadlock is running without writing its log, so I can\'t see what it watches. Restart it with -condebug in its launch options.';
    case 'menu': return 'Deadlock is in the menu or hideout. Spectate a match in the client and I\'ll pick it up.';
    case 'joining': return `The client is joining match ${s.matchId}…`;
    case 'formed': return s.matchId
      ? `The client is in match ${s.matchId}, which it joined through a lobby or matchmaking: as a player or from a spectator slot, its log doesn't say.`
      : 'The client is in a match it joined through a lobby or matchmaking, but its log didn\'t say which one, so I can\'t start. If this PC is spectating, quit (Ctrl+C) and start again with "Type a match ID".';
    case 'watching':
      if (s.matchId) return `The client is watching match ${s.matchId}${s.broadcastUrl ? ' through its broadcast (the Watch tab or playcast)' : ''}.`;
      return s.broadcastUrl
        ? `The client plays a broadcast whose address doesn't name its match (${s.broadcastUrl}), so I can't start. Quit (Ctrl+C) and start again with "Type a match ID".`
        : 'The client is in a match, but its log didn\'t say which one, so I can\'t start. Quit (Ctrl+C) and start again with "Type a match ID".';
    case 'refused': return s.matchId
      ? `The match server refused the client for match ${s.matchId}: Deadlock runs with -insecure (the console needs it), and a match server takes no insecure client, not even in a spectator slot. Its broadcast works, so I'll load that (playcast).`
      : 'The match server refused the client: Deadlock runs with -insecure (the console needs it), and a match server takes no insecure client, not even in a spectator slot. Its log didn\'t say which match, so watch it from the Watch tab (the broadcast works with -insecure) and I\'ll pick it up.';
  }
}

/** Why the console didn't open, from the log of the session started after `sinceSession`; null when the log doesn't say. */
export function consoleTrouble(s: ClientState, sinceSession: number, port: number): string | null {
  if (s.sessions <= sinceSession || s.args === null) return null;
  if (!new RegExp(`(^|\\s)-netconport\\s+${port}(\\s|$)`).test(s.args)) {
    return `Deadlock started without "-netconport ${port}" (its launch options were: ${s.args}). Steam didn't pass the option.`;
  }
  if (s.netcon) return `Deadlock says: "${s.netcon}"`;
  if (!/(^|\s)-insecure(\s|$)/.test(s.args)) {
    return `Deadlock started without "-insecure" (its launch options were: ${s.args}). Retail Deadlock opens this console only with it.`;
  }
  return null;
}
