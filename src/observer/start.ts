import { execFile, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface as createLineReader } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import type { Picture } from './agent.js';
import type { Targeting } from './camera.js';
import { controlRoomUrl } from './control.js';
import { ClientTracker, consoleTrouble, describeSituation, LogTail, situation, type ClientState } from './gamelog.js';
import { RESTORE_CFG } from './framing.js';
import { cfgDir, CUT_CFG, CUT_KEY, foreignFiles, installKeybinds, KEYBINDS_CFG, keybindsReady, keybindsStatus, UNBINDS_CFG } from './keybinds.js';
import { NetconLink } from './netcon.js';
import { lookAtObs } from './check.js';
import { obsAddress } from './obs.js';
import { ownObsLogin } from './obsSetup.js';
import { keepGameLog } from './report.js';
import { DEFAULT_PROFILE, loadProfile } from './profiles.js';
import { isBroadcastHost } from './record.js';
import { Room } from './room.js';
import { loadAuto, saveAuto } from './autoShow.js';
import { loadShow, loadStage, saveShow, saveStage } from './show.js';
import { aheadNote, startRelayProxy, type RelayProxy } from './relayproxy.js';
import type { RunSummary, SpectateOptions, SpectateResult } from './spectate.js';
import { consoleLogPath, findDeadlock, pcAccounts, type PcAccounts, type SteamReader } from './steam.js';

/**
 * `observer start`: a guided launcher for the standalone spectator (spectate.ts). It gets live-events running (starting its
 * Docker container if needed), checks that Deadlock's console answers (offering to launch Deadlock through Steam with
 * the console option), and starts the spectator: either for each match the client on this PC spectates (read from the
 * game's own log, `-condebug`), or for a typed match ID. Settings live in one JSON file. `observer.cmd` at the repo root
 * runs it on a double-click. With download-ahead on (the default) telemetry comes from a live-events container of its own
 * that downloads through a proxy in this process (relayproxy.ts), which fetches the broadcast a few fragments ahead.
 *
 * The desktop app (app/) runs it as `start --app --live-events-exe <file>`: live-events is then a program shipped with
 * the app (a Windows build of deadlock-api's live-events), started here instead of a container, and the questions go to
 * the app's window as messages (`appDeps`).
 */
export const DEADLOCK_STEAM_APP_ID = 1422450;
/**
 * Built from deadlock-api's monorepo (`live-events/`) on each push to master. The older `ghcr.io/deadlock-api/deadlock-live-events`
 * image stopped updating in March 2026 and can't parse current broadcasts ("unknown char", no entity events; seen November 2026).
 */
export const LIVE_EVENTS_IMAGE = 'ghcr.io/deadlock-api/deadlock-api/live-events:latest';
const DOCKER_DESKTOP = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';

export interface ObserverSettings {
  liveEventsUrl: string;
  /**
   * Fragments of the broadcast a proxy on this PC downloads ahead of live-events (relayproxy.ts); 0 turns it off.
   * live-events downloads one at a time, which was too slow from a PC far from Valve's relay (November 2026).
   */
  downloadAhead: number;
  /**
   * The live-events that downloads through the proxy: a container of its own (or, in the desktop app, the bundled program),
   * so the one at liveEventsUrl stays as it is.
   */
  aheadLiveEventsUrl: string;
  /** The proxy's port on 127.0.0.1. */
  proxyPort: number;
  /** The port Deadlock opens its console on (`-netconport`). */
  port: number;
  /** How the camera command names a hero (camera.ts): `entity` sends spec_player <entity index>. */
  target: 'entity' | 'topbar' | 'name';
  /** Added to the number `entity` or `topbar` targeting sends (the key kept its first name). */
  slotOffset: number;
  anticipationSec: number;
  /** A fixed picture delay in seconds; null measures it. */
  leadSec: number | null;
  /**
   * Cut with the lookahead planner when telemetry is far enough ahead of the picture (agent.ts). On by default: on the
   * replays it shows the most kills with their build-up when fights overlap (docs/OBSERVER.md §5); not yet run live.
   */
  plan: boolean;
  /** P3, untested on a live client: close or far view by dolly with each cut (agent.ts). */
  framing: boolean;
  /** P3, untested on a live client: an overview from a free camera above big fights (agent.ts). */
  overview: boolean;
  /** P3: no replay HUD or glows, hero names over health bars, put back on exit (spectate.ts). */
  cleanFeed: boolean;
  /**
   * The control API's port on 127.0.0.1 (control.ts), for screens and scripts that drive the spectator; null is off.
   * The launcher makes one token per start and keeps it across matches, so a screen reconnects without a new one.
   */
  controlPort: number | null;
  /** OBS's WebSocket server (`host:port`) for fight clips and scenes (obs.ts); null is off. The control room sets it too. */
  obsAddress: string | null;
  /** Its password (OBS: Tools > WebSocket Server Settings). Kept here as typed, so this file isn't for sharing. */
  obsPassword: string | null;
  /** With OBS connected, save a clip of each fight on camera with at least `clipKills` kills. */
  autoClips: boolean;
  clipKills: number;
  /** The stream overlay's pieces that are on (overlay.ts). */
  overlayTeamBar: boolean;
  overlayCard: boolean;
  overlayPopups: boolean;
  overlayItems: boolean;
  overlayFights: boolean;
  overlayFeed: boolean;
  overlayMap: boolean;
  /** Hide Deadlock's own display during a match, so the overlay takes its place (framing.ts). */
  hideGameDisplay: boolean;
  /** The key in the overlay's link, made once and kept so the browser source in OBS keeps working. Null: made at the next start. */
  overlayKey: string | null;
  /**
   * The desktop app's control API port when `controlPort` is null: fixed, since the overlay's link holds it. Taken by another
   * program, a free port is used for that start.
   */
  overlayPort: number;
  /**
   * How the observer client watches: the spectator loads the broadcast (`playcast`), someone loaded the broadcast
   * (`broadcast`: the Watch tab, or playcast typed in the console), or someone took a lobby spectator slot (`lobby`,
   * which runs ahead of the broadcast telemetry comes from, so cuts are held). The old value `spectator` reads as `lobby`.
   */
  watch: 'playcast' | 'broadcast' | 'lobby';
  lastMatch: string | null;
  /** Recordings and console logs, relative to the settings file. */
  outDir: string;
  /** A director profile file, relative to the settings file; null is the default (untuned) profile. */
  profile: string | null;
  /** Where the match comes from: the client on this PC (its log) or a typed match ID. */
  matchFrom: 'client' | 'typed';
  /** Deadlock's install folder (holding `game/citadel`); null finds it through Steam. */
  deadlockDir: string | null;
}

export const DEFAULT_SETTINGS: ObserverSettings = {
  liveEventsUrl: 'http://localhost:3000', downloadAhead: 3, aheadLiveEventsUrl: 'http://localhost:3002', proxyPort: 3129, port: 2121, target: 'entity', slotOffset: 0, anticipationSec: 1.5, leadSec: null, plan: true,
  framing: false, overview: false, cleanFeed: false, controlPort: null,
  obsAddress: null, obsPassword: null, autoClips: true, clipKills: 2,
  overlayTeamBar: true, overlayCard: true, overlayPopups: true, overlayItems: true, overlayFights: true, overlayFeed: true, overlayMap: true, hideGameDisplay: false, overlayKey: null, overlayPort: 41730,
  watch: 'playcast', lastMatch: null, outDir: 'recordings', profile: null, matchFrom: 'client', deadlockDir: null,
};

export function loadSettings(path: string): { settings: ObserverSettings; existed: boolean; problems: string[] } {
  const settings = { ...DEFAULT_SETTINGS };
  if (!existsSync(path)) return { settings, existed: false, problems: [] };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    return { settings, existed: true, problems: [`${path} isn't valid JSON (${(e as Error).message}), so the defaults are used`] };
  }
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const take = <K extends keyof ObserverSettings>(k: K, ok: (v: unknown) => boolean, hint: string) => {
    if (!(k in r)) return;
    if (ok(r[k])) settings[k] = r[k] as ObserverSettings[K];
    else problems.push(`"${k}" should be ${hint}, so ${JSON.stringify(DEFAULT_SETTINGS[k])} is used`);
  };
  const int = (lo: number, hi: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  const address = (v: unknown) => typeof v === 'string' && /^https?:\/\/\S+$/.test(v);
  take('liveEventsUrl', address, 'an http(s) address');
  take('downloadAhead', int(0, 8), 'a whole number from 0 (off) to 8');
  take('aheadLiveEventsUrl', address, 'an http(s) address');
  take('proxyPort', int(1, 65535), 'a port number');
  take('port', int(1, 65535), 'a port number');
  // "slot" sent spec_player <player_slot>, the wrong number (spec_player takes the entity index, gate G4): it's read as "entity",
  // and an offset that corrected player slots means nothing for entity indexes.
  if (r.target === 'slot') { r.target = 'entity'; r.slotOffset = 0; }
  take('target', (v) => v === 'entity' || v === 'topbar' || v === 'name', '"entity", "topbar" or "name"');
  take('slotOffset', int(-20, 20), 'a whole number');
  take('anticipationSec', (v) => typeof v === 'number' && v >= 0 && v <= 30, 'seconds (0 to 30)');
  take('leadSec', (v) => v === null || (typeof v === 'number' && Number.isFinite(v)), 'seconds or null');
  take('plan', (v) => typeof v === 'boolean', 'true or false');
  take('framing', (v) => typeof v === 'boolean', 'true or false');
  take('overview', (v) => typeof v === 'boolean', 'true or false');
  take('cleanFeed', (v) => typeof v === 'boolean', 'true or false');
  take('controlPort', (v) => v === null || int(1024, 65535)(v), 'a port number (1024-65535) or null (off)');
  take('obsAddress', (v) => v === null || (typeof v === 'string' && obsAddress(v) !== null), 'host:port or null (off)');
  if (settings.obsAddress) settings.obsAddress = obsAddress(settings.obsAddress);
  take('obsPassword', (v) => v === null || typeof v === 'string', 'text or null');
  take('autoClips', (v) => typeof v === 'boolean', 'true or false');
  take('clipKills', int(1, 12), 'a whole number from 1 to 12');
  take('overlayTeamBar', (v) => typeof v === 'boolean', 'true or false');
  take('overlayCard', (v) => typeof v === 'boolean', 'true or false');
  take('overlayPopups', (v) => typeof v === 'boolean', 'true or false');
  take('overlayItems', (v) => typeof v === 'boolean', 'true or false');
  take('overlayFights', (v) => typeof v === 'boolean', 'true or false');
  take('overlayFeed', (v) => typeof v === 'boolean', 'true or false');
  take('overlayMap', (v) => typeof v === 'boolean', 'true or false');
  take('hideGameDisplay', (v) => typeof v === 'boolean', 'true or false');
  take('overlayKey', (v) => v === null || (typeof v === 'string' && /^[\w-]{16,100}$/.test(v)), 'at least 16 letters and digits, or null');
  take('overlayPort', int(1024, 65535), 'a port number (1024-65535)');
  // "spectator" (before broadcast and lobby were told apart) meant a slot in the lobby, the safe reading: cuts are held.
  if (r.watch === 'spectator') r.watch = 'lobby';
  take('watch', (v) => v === 'playcast' || v === 'broadcast' || v === 'lobby', '"playcast", "broadcast" or "lobby"');
  take('lastMatch', (v) => v === null || typeof v === 'string', 'a match ID or null');
  take('outDir', (v) => typeof v === 'string' && v.trim().length > 0, 'a folder');
  take('profile', (v) => v === null || (typeof v === 'string' && v.trim().length > 0), 'a profile file or null');
  take('matchFrom', (v) => v === 'client' || v === 'typed', '"client" or "typed"');
  take('deadlockDir', (v) => v === null || (typeof v === 'string' && v.trim().length > 0), 'Deadlock\'s folder or null');
  return { settings, existed: true, problems };
}

export function saveSettings(path: string, s: ObserverSettings) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(s, null, 2)}\n`);
}

/**
 * The launch options the observer client needs. `-netconport` opens the console the agent drives, but retail Deadlock opens
 * it only with `-insecure` (gate G3: no console without it, twice; with it, the console answered and `spec_player` moved the
 * camera of a Watch-tab broadcast, November 2026). `-insecure` is Valve's own option: it turns VAC off for that session, and
 * an insecure client can't play on VAC-secured servers until it's restarted without it. `-condebug` makes the game write its
 * console log, which the launcher reads.
 */
export const consoleLaunchOptions = (port: number) => `-insecure -netconport ${port} -condebug`;

/** Steam's own link for starting a game with launch options; Steam asks the user to allow them. */
export const steamRunUrl = (port: number) => `steam://run/${DEADLOCK_STEAM_APP_ID}//${consoleLaunchOptions(port)}/`;

/** What `-insecure` costs, said wherever the launcher starts Deadlock or tells how to. */
const INSECURE_NOTE = '  "-insecure" turns VAC off until Deadlock restarts: it still plays broadcasts (the Watch tab, playcast), but it can\'t join\n'
  + '  a match as a player. Use an account that isn\'t playing.';

export type ConsoleProbe = 'verified' | 'silent' | 'closed';
export interface ExecResult { code: number | null; stdout: string; missing: boolean }
/** A program left running in the background (the bundled live-events). */
export interface Background {
  /** How it ended: "exit code 1", or why it couldn't start. */
  exited: Promise<string>;
  stop(): void;
}

/** Everything the launcher does to the outside world, so tests can replace it. */
export interface StartDeps {
  ask(question: string): Promise<string>;
  /** Shows the choices and returns the index picked. Without it they're listed in the log and asked for by number. */
  choose?(options: string[], def: number): Promise<number>;
  /** Ends the questions before the spectator takes over the keyboard. */
  endQuestions(): void;
  log(line: string): void;
  /** True when anything answers HTTP at the address. */
  httpUp(url: string): Promise<boolean>;
  exec(cmd: string, args: string[], o?: { show?: boolean }): ExecResult;
  /** Starts a program and leaves it running. */
  launch(file: string): boolean;
  openUrl(url: string): void;
  probeConsole(port: number): Promise<ConsoleProbe>;
  sleep(ms: number): Promise<void>;
  exists(path: string): boolean;
  readText(path: string): string | null;
  writeText(path: string, text: string): void;
  /** Whether deadlock.exe runs on this PC; null when that can't be checked here. Asked while a spectator runs, so it mustn't block. */
  gameRunning(): Promise<boolean | null>;
  /** Starts the download-ahead proxy on 127.0.0.1. */
  relayProxy(o: { port: number; ahead: number }): Promise<RelayProxy>;
  /** Starts a program in the background with these variables added to the environment, its output going to `logPath`. */
  background?(file: string, env: Record<string, string>, logPath: string): Background;
  /** A port on 127.0.0.1 that nothing listens on now: `prefer` if it's free, otherwise any. */
  freePort?(prefer: number): Promise<number>;
  platform: NodeJS.Platform;
  home?: string;
}

/** Deadlock's console log on this PC, read as it grows. */
export class GameWatch {
  readonly tracker = new ClientTracker();
  readonly tail: LogTail;
  private inFlight: Promise<ClientState> | null = null;
  constructor(readonly path: string) { this.tail = new LogTail(path, (l) => { this.tracker.line(l); }); }
  poll(): Promise<ClientState> {
    this.inFlight ??= this.tail.poll().then(() => this.tracker.state).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}

async function choose(d: StartDeps, options: string[], def: number): Promise<number> {
  if (d.choose) return d.choose(options, def);
  options.forEach((o, i) => d.log(`  ${i + 1}  ${o}`));
  for (;;) {
    const a = (await d.ask(`Choose 1-${options.length} [${def + 1}]: `)).trim();
    if (!a) return def;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
  }
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const dockerUp = (d: StartDeps) => d.exec('docker', ['info', '--format', '{{.ServerVersion}}']).code === 0;

async function ensureDocker(d: StartDeps): Promise<boolean> {
  if (d.exec('docker', ['version', '--format', '{{.Client.Version}}']).missing) {
    d.log('  Docker isn\'t installed. Install Docker Desktop (https://www.docker.com/products/docker-desktop/), start it, and run this again.');
    return false;
  }
  if (dockerUp(d)) return true;
  if (d.platform === 'win32' && d.exists(DOCKER_DESKTOP) && d.launch(DOCKER_DESKTOP)) d.log('  Docker isn\'t running, so I\'m starting Docker Desktop. This can take a minute…');
  else d.log('  Docker isn\'t running. Start Docker Desktop; I\'ll wait up to 2 minutes…');
  for (let i = 0; i < 60; i++) {
    await d.sleep(2000);
    if (dockerUp(d)) { d.log('  Docker is running.'); return true; }
  }
  d.log('  Docker didn\'t start within 2 minutes. Start it, then run this again.');
  return false;
}

/** live-events answering at `url`, starting its Docker container on this PC if needed. */
export async function ensureLiveEvents(url: string, d: StartDeps, waitSec = 90, docker = () => ensureDocker(d)): Promise<boolean> {
  if (await d.httpUp(url)) { d.log(`  live-events answers at ${url}.`); return true; }
  const u = new URL(url);
  if (!LOCAL.has(u.hostname)) { d.log(`  Nothing answers at ${url}, and it isn't on this PC, so I can't start it. Check liveEventsUrl in the settings file.`); return false; }
  d.log(`  live-events isn't running at ${url}, so I'm starting it with Docker.`);
  if (!(await docker())) return false;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  // Reuse a container of the image that publishes this port (the compose one, or one this launcher made earlier).
  const names = d.exec('docker', ['ps', '-a', '--filter', `ancestor=${LIVE_EVENTS_IMAGE}`, '--format', '{{.Names}}']).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const match = names.find((n) => d.exec('docker', ['inspect', '-f', '{{json .HostConfig.PortBindings}}', n]).stdout.includes(`"HostPort":"${port}"`));
  const r = match
    ? (d.log(`  Starting the existing container "${match}"…`), d.exec('docker', ['start', match]))
    : (d.log(`  Creating a live-events container on port ${port} (the first time downloads the image)…`),
      d.exec('docker', ['run', '-d', '--name', `dbd-observer-live-events-${port}`, '--restart', 'unless-stopped', '-p', `127.0.0.1:${port}:3000`, '-e', 'DEADLOCK_API_KEY', LIVE_EVENTS_IMAGE], { show: true }));
  if (r.code !== 0) { d.log('  Docker couldn\'t start live-events (its message is above). Is something else using that port?'); return false; }
  for (let i = 0; i < waitSec; i++) {
    if (await d.httpUp(url)) { d.log(`  live-events answers at ${url}.`); return true; }
    await d.sleep(1000);
  }
  d.log(`  The container started, but nothing answers at ${url} after ${waitSec} s. Check it with "docker logs ${match ?? `dbd-observer-live-events-${port}`}".`);
  return false;
}

export const aheadContainer = (port: string) => `dbd-observer-live-events-ahead-${port}`;
/** How live-events in Docker reaches the proxy on this PC (Docker Desktop: seen working on Windows, November 2026). */
export const proxyAddress = (port: number) => `http://host.docker.internal:${port}`;

/**
 * The live-events that downloads through the proxy at `proxyPort`, answering at `url`. It's a container of its own,
 * because a container's `HTTP_PROXY` is set when it's made: the one at liveEventsUrl, which the PUG server may also use,
 * stays as it is. Made, started, or made again when it was made for another proxy port. It has no restart policy: it
 * can't download while the launcher (and so the proxy) isn't running.
 */
export async function ensureAheadLiveEvents(url: string, proxyPort: number, d: StartDeps, docker = () => ensureDocker(d), waitSec = 90): Promise<boolean> {
  const u = new URL(url);
  if (!LOCAL.has(u.hostname)) { d.log(`  "aheadLiveEventsUrl" (${url}) isn't on this PC, so it can't download through the proxy here.`); return false; }
  if (!(await docker())) return false;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  const name = aheadContainer(port);
  const proxy = proxyAddress(proxyPort);
  // Read without showing it: the environment also holds the API key, when there is one.
  const info = d.exec('docker', ['inspect', '-f', '{{.State.Running}} {{json .Config.Env}}', name]);
  let exists = info.code === 0;
  if (exists && !info.stdout.includes(`"HTTP_PROXY=${proxy}"`)) {
    d.log(`  The container "${name}" downloads through another proxy port, so I'm making it again.`);
    if (d.exec('docker', ['rm', '-f', name]).code !== 0) { d.log(`  Docker couldn't remove "${name}".`); return false; }
    exists = false;
  }
  const running = exists && info.stdout.trimStart().startsWith('true');
  if (!exists) {
    if (await d.httpUp(url)) { d.log(`  Something else answers at ${url}. Set "aheadLiveEventsUrl" in the settings file to a free port on this PC.`); return false; }
    d.log(`  Creating the live-events container that downloads through the proxy ("${name}", port ${port})…`);
    const r = d.exec('docker', ['run', '-d', '--name', name, '-p', `127.0.0.1:${port}:3000`, '-e', 'DEADLOCK_API_KEY',
      '-e', `HTTP_PROXY=${proxy}`, '-e', `http_proxy=${proxy}`, LIVE_EVENTS_IMAGE], { show: true });
    if (r.code !== 0) { d.log('  Docker couldn\'t create it (its message is above). Is something else using that port?'); return false; }
  } else if (!running) {
    d.log(`  Starting the container "${name}"…`);
    if (d.exec('docker', ['start', name]).code !== 0) { d.log(`  Docker couldn't start "${name}".`); return false; }
  }
  for (let i = 0; i < waitSec; i++) {
    if (await d.httpUp(url)) { d.log(`  live-events with download-ahead answers at ${url}.`); return true; }
    await d.sleep(1000);
  }
  d.log(`  "${name}" started, but nothing answers at ${url} after ${waitSec} s. Check it with "docker logs ${name}".`);
  return false;
}

export interface Feed {
  url: string;
  proxy: RelayProxy | null;
  /** The bundled live-events this start began (the desktop app), stopped with it. */
  liveEvents?: Background | null;
}

/**
 * Starts the bundled live-events program (`exe`, the desktop app's Windows build of deadlock-api's live-events) on this PC
 * to answer at `url`, downloading through the download-ahead proxy on `proxyPort` when given. It listens on 127.0.0.1
 * only, and writes its log to `logPath`. Returns it once it answers.
 */
export async function startLiveEventsExe(exe: string, url: string, proxyPort: number | null, logPath: string, d: StartDeps, waitSec = 30): Promise<Background | null> {
  const u = new URL(url);
  const setting = proxyPort === null ? 'liveEventsUrl' : 'aheadLiveEventsUrl';
  if (!LOCAL.has(u.hostname)) { d.log(`  "${setting}" (${url}) isn't on this PC, so the bundled live-events can't answer there.`); return null; }
  if (!d.background) { d.log('  This launcher can\'t start programs in the background.'); return null; }
  if (await d.httpUp(url)) { d.log(`  Something else answers at ${url}. Set "${setting}" in the settings file to a free port on this PC.`); return null; }
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  // RUST_LOG: its default logs each broadcast packet.
  const env: Record<string, string> = { HOST: '127.0.0.1', PORT: port, RUST_LOG: 'info' };
  if (proxyPort !== null) env.HTTP_PROXY = env.http_proxy = `http://127.0.0.1:${proxyPort}`;
  d.log(`  Starting live-events on ${url}${proxyPort === null ? '' : ', downloading through the proxy'}…`);
  let le: Background;
  try { le = d.background(exe, env, logPath); } catch (e) { d.log(`  live-events didn't start: ${(e as Error).message}`); return null; }
  let ended: string | null = null;
  void le.exited.then((how) => { ended = how; });
  for (let i = 0; i < waitSec; i++) {
    if (await d.httpUp(url)) { d.log(`  live-events answers at ${url}.`); return le; }
    if (ended !== null) { d.log(`  live-events stopped before it answered (${ended}). Its log: ${logPath}`); return null; }
    await d.sleep(1000);
  }
  le.stop();
  d.log(`  live-events started, but nothing answers at ${url} after ${waitSec} s. Its log: ${logPath}`);
  return null;
}

/** `ensureFeed` with the bundled live-events: the same choices, with the program in place of the containers. */
async function bundledFeed(s: ObserverSettings, d: StartDeps, exe: string, logPath: string): Promise<Feed | null> {
  if (s.downloadAhead > 0) {
    d.log(`  Download-ahead: a proxy on this PC fetches the broadcast ${s.downloadAhead} fragments ahead of live-events ("downloadAhead" in the settings file, 0 turns it off).`);
    let proxy: RelayProxy | null = null;
    try { proxy = await d.relayProxy({ port: s.proxyPort, ahead: s.downloadAhead }); } catch (e) {
      d.log(`  The proxy couldn't listen on 127.0.0.1:${s.proxyPort} (${(e as Error).message}). Is another observer running? Otherwise set "proxyPort" in the settings file.`);
    }
    if (proxy) {
      const le = await startLiveEventsExe(exe, s.aheadLiveEventsUrl, s.proxyPort, logPath, d);
      if (le) return { url: s.aheadLiveEventsUrl, proxy, liveEvents: le };
      await proxy.close();
    }
    d.log('  Going on without download-ahead: live-events downloads one fragment at a time, so telemetry may trail the picture.');
  }
  // A live-events already answering here (one run by hand, or a container) is used as it is.
  if (await d.httpUp(s.liveEventsUrl)) { d.log(`  live-events answers at ${s.liveEventsUrl}.`); return { url: s.liveEventsUrl, proxy: null }; }
  const le = await startLiveEventsExe(exe, s.liveEventsUrl, null, logPath, d);
  return le ? { url: s.liveEventsUrl, proxy: null, liveEvents: le } : null;
}

/**
 * Where the spectator reads telemetry: live-events with download-ahead when it's on and works, otherwise the plain one.
 * With `exe` (the desktop app), live-events is that program, its log at `logPath`; otherwise it runs in Docker.
 */
export async function ensureFeed(s: ObserverSettings, d: StartDeps, exe: string | null = null, logPath = 'live-events.log'): Promise<Feed | null> {
  if (exe) return bundledFeed(s, d, exe, logPath);
  let up: Promise<boolean> | null = null;
  const docker = () => (up ??= ensureDocker(d));
  if (s.downloadAhead > 0) {
    d.log(`  Download-ahead: a proxy on this PC fetches the broadcast ${s.downloadAhead} fragments ahead of live-events ("downloadAhead" in the settings file, 0 turns it off).`);
    let proxy: RelayProxy | null = null;
    try { proxy = await d.relayProxy({ port: s.proxyPort, ahead: s.downloadAhead }); } catch (e) {
      d.log(`  The proxy couldn't listen on 127.0.0.1:${s.proxyPort} (${(e as Error).message}). Is another "observer start" running? Otherwise set "proxyPort" in the settings file.`);
    }
    if (proxy) {
      if (await ensureAheadLiveEvents(s.aheadLiveEventsUrl, s.proxyPort, d, docker)) return { url: s.aheadLiveEventsUrl, proxy };
      await proxy.close();
    }
    d.log(`  Going on without download-ahead: live-events at ${s.liveEventsUrl} downloads one fragment at a time, so telemetry may trail the picture.`);
  }
  return (await ensureLiveEvents(s.liveEventsUrl, d, 90, docker)) ? { url: s.liveEventsUrl, proxy: null } : null;
}

/** Deadlock's console answering on `port`, offering to launch Deadlock through Steam with the console option. */
export async function ensureConsole(port: number, d: StartDeps, waitSec = 180, game: GameWatch | null = null): Promise<'ready' | 'unanswered' | 'dry' | 'quit'> {
  let st = await d.probeConsole(port);
  for (;;) {
    if (st === 'verified') { d.log(`  Deadlock's console answers on port ${port}.`); return 'ready'; }
    if (st === 'silent') {
      d.log(`  Something listens on port ${port} but doesn't answer like the game's console. If that's Deadlock, it may not take`);
      d.log('  commands this way (unverified, gate G3).');
      const c = await choose(d, ['Check again', 'Go on anyway (camera commands wait until the console answers)', 'Go on without the game (dry run: prints what it would send)', 'Quit'], 0);
      if (c === 1) return 'unanswered';
      if (c === 2) return 'dry';
      if (c === 3) return 'quit';
      st = await d.probeConsole(port);
      continue;
    }
    d.log(`  Deadlock's console isn't open on port ${port}. Deadlock opens it when started with "${consoleLaunchOptions(port)}".`);
    d.log(INSECURE_NOTE);
    const c = await choose(d, [
      `Start Deadlock for me with those options, through Steam (close Deadlock first if it's open)`,
      'I\'ll start it myself: show me how',
      'Go on without the game (dry run: prints what it would send)',
      'Quit',
    ], 0);
    if (c === 2) return 'dry';
    if (c === 3) return 'quit';
    if (c === 1) {
      d.log('  In Steam: Library, right-click Deadlock, Properties, General, Launch Options. Add:');
      d.log(`      ${consoleLaunchOptions(port)}`);
      d.log('  Then start Deadlock. (If it was open, close it first: the options only count at launch.) Take "-insecure" out of the');
      d.log('  launch options again before playing on this account.');
      await d.ask('  Press Enter once Deadlock is running… ');
      st = await d.probeConsole(port);
      continue;
    }
    const since = game ? (await game.poll()).sessions : null;
    d.openUrl(steamRunUrl(port));
    d.log(`  Asked Steam to start Deadlock with "${consoleLaunchOptions(port)}". Steam may ask you to allow it. Waiting for the`);
    d.log(`  console (up to ${Math.round(waitSec / 60)} minutes; Ctrl+C quits)…`);
    const until = waitSec * 1000; let waited = 0;
    let why: string | null = null; let silent = false;
    for (st = await d.probeConsole(port); st === 'closed' && waited < until; st = await d.probeConsole(port)) {
      if (game && since !== null) {
        const g = await game.poll();
        why = consoleTrouble(g, since, port);
        // The console opens while the engine starts, long before a map loads: a loaded map with no console is an answer.
        silent = g.sessions > since && g.map !== null;
        if (why || silent) { st = await d.probeConsole(port); break; }
      }
      await d.sleep(3000); waited += 3000;
    }
    if (st === 'closed') {
      if (why) d.log(`  The console didn't open. ${why}`);
      else if (silent) {
        d.log(`  Deadlock started with "-insecure -netconport ${port}" and loaded, but didn't open the console, and its log says nothing`);
        d.log('  about it, so the camera can\'t be moved from here. (It opened this way in November 2026; an update may have changed');
        d.log('  that.) The dry run still works: it follows the match and prints each cut for a person to make.');
      } else {
        d.log('  The console didn\'t open. Either Deadlock was already running (close it and try again) or Steam didn\'t pass the options.');
      }
    }
  }
}

/**
 * For a dry run: the numpad binds (keybinds.ts) let a person make each printed cut with one key. Writes them only when asked.
 * Returns observer_cut.cfg's path when the binds are in place, for the dry run to rewrite with each cut.
 */
export async function offerKeybinds(deadlockDir: string, d: StartDeps): Promise<string | null> {
  const k = keybindsStatus(deadlockDir, d);
  const load = () => {
    d.log(`  In the game's console, type "exec observer" once. Then press ${CUT_KEY.label} on each cut the dry run prints (or the slot's key it`);
    d.log('  shows). "exec observer_off" removes the binds.');
  };
  if (keybindsReady(k)) { d.log(`  The numpad binds (${KEYBINDS_CFG}) are in Deadlock's cfg folder.`); load(); return k.cut; }
  const theirs = foreignFiles(k);
  if (theirs.length) {
    d.log(`  ${theirs.join(' and ')} ${theirs.length > 1 ? 'are' : 'is'} in Deadlock's cfg folder but this tool didn't write ${theirs.length > 1 ? 'them' : 'it'}, so the numpad`);
    d.log('  binds aren\'t set up. "npm run observer -- keybinds --write --force" replaces it.');
    return null;
  }
  d.log(`  A dry run prints each cut for a person to make. ${k.state === 'missing' ? 'Numpad binds' : 'Newer numpad binds'} make each one a single key.`);
  const c = await choose(d, [`Write the numpad binds (${KEYBINDS_CFG}, ${UNBINDS_CFG}, ${CUT_CFG}) into Deadlock's cfg folder`, 'No, only print the cuts'], 0);
  if (c !== 0) return null;
  try { installKeybinds(deadlockDir, d); } catch (e) { d.log(`  Not written: ${(e as Error).message}`); return null; }
  d.log(`  Wrote them to ${k.dir}.`);
  load();
  return k.cut;
}

export async function askMatch(last: string | null, d: StartDeps): Promise<{ matchId?: string; broadcastUrl?: string; value: string }> {
  for (;;) {
    const a = (await d.ask(`  Deadlock match ID${last ? ` [Enter for ${last}]` : ''}: `)).trim() || last || '';
    if (/^\d{1,15}$/.test(a)) return { matchId: a, value: a };
    if (isBroadcastHost(a)) return { broadcastUrl: a, value: a };
    d.log(a ? '  That isn\'t a match ID (digits) or a Valve broadcast address.' : '  The match ID is needed (it\'s in the match page or the PUG site\'s Watch tab).');
  }
}

export interface StartOptions {
  settingsPath: string;
  deps: StartDeps;
  spectate: (o: SpectateOptions) => Promise<Partial<SpectateResult> | void>;
  apiUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
  /** The bundled live-events program (the desktop app), started on this PC instead of a Docker container. */
  liveEventsExe?: string | null;
  /**
   * The control room's address (with its token), once it listens: the desktop app opens it. With this set, the control
   * API is on even when "controlPort" is null, on a free port.
   */
  onControlRoom?: (url: string) => void;
  /** The running spectator in brief, once a second (the desktop app's launcher shows it). */
  onRunSummary?: (s: AppStatus) => void;
}

/** A run's summary with the download-ahead's last minute (fragments live-events asked for, and of those ahead); null: off. */
export type AppStatus = RunSummary & { download: { asked: number; ahead: number } | null };

/** The launcher. Returns the exit code. */
export async function runStart(o: StartOptions): Promise<number> {
  const d = o.deps;
  const loaded = loadSettings(o.settingsPath);
  const s = loaded.settings;
  d.log('Smart Observer: the standalone spectator. This checks everything it needs, then starts it.');
  for (const p of loaded.problems) d.log(`Settings: ${p}.`);
  if (!loaded.existed) { saveSettings(o.settingsPath, s); d.log(`Settings saved to ${o.settingsPath} (console port, targeting, picture delay and more).`); }
  else d.log(`Settings: ${o.settingsPath}`);

  d.log('\n1/3  live-events (reads the match broadcast)');
  const logPath = join(resolve(dirname(o.settingsPath), s.outDir), 'live-events.log');
  const feed = await ensureFeed(s, d, o.liveEventsExe ?? null, logPath);
  if (!feed) { d.endQuestions(); return 1; }
  try { return await launch(o, s, feed); } finally { await feed.proxy?.close(); feed.liveEvents?.stop(); }
}

/** The rest of the launcher, once live-events answers at `feed.url`. */
async function launch(o: StartOptions, s: ObserverSettings, feed: Feed): Promise<number> {
  const d = o.deps;
  const dir = dirname(o.settingsPath);
  const proxy = feed.proxy;

  d.log('\n2/3  Deadlock (the observer client)');
  const steam: SteamReader = { exec: d.exec, readText: d.readText, exists: d.exists, platform: d.platform, home: d.home };
  const deadlockDir = s.deadlockDir ? resolve(dir, s.deadlockDir) : findDeadlock(steam);
  const game = deadlockDir ? new GameWatch(consoleLogPath(deadlockDir)) : null;
  if (game) d.log(`  Deadlock: ${deadlockDir} (its log: ${game.path})`);
  else d.log('  Couldn\'t find Deadlock through Steam, so its log can\'t be read. Set "deadlockDir" in the settings file to its folder.');
  const thisPc = pcAccounts(steam);
  const con = await ensureConsole(s.port, d, 180, game);
  if (con === 'quit') { d.endQuestions(); return 1; }
  const dry = con === 'dry';
  const cutCfg = dry && deadlockDir ? await offerKeybinds(deadlockDir, d) : null;

  d.log('\n3/3  The match');
  let follow = false;
  let m: { matchId?: string; broadcastUrl?: string; value: string } | null = null;
  if (game) {
    const c = await choose(d, [
      'Follow this PC\'s client: start for each match it spectates, stop when it leaves (reads the game\'s log)',
      'Type a match ID',
    ], s.matchFrom === 'typed' ? 1 : 0);
    follow = c === 0;
    s.matchFrom = follow ? 'client' : 'typed';
  }
  if (!follow) {
    m = await askMatch(s.lastMatch, d);
    const lobbyChoice = 'From a lobby spectator slot (cuts are held: it runs ahead of the broadcast the telemetry comes from)';
    if (!dry) {
      d.log('  How does the observer client watch it?');
      const w = await choose(d, [
        'Load the broadcast for me (playcast). Best: the camera can be timed to the picture',
        'I load the broadcast myself (the Watch tab, or playcast in the console)',
        lobbyChoice,
      ], s.watch === 'playcast' ? 0 : s.watch === 'broadcast' ? 1 : 2);
      s.watch = w === 0 ? 'playcast' : w === 1 ? 'broadcast' : 'lobby';
    } else {
      d.log('  Where do you watch it? (cuts wait while telemetry is behind your picture)');
      const w = await choose(d, ['The broadcast (the Watch tab, or playcast in the console)', lobbyChoice], s.watch === 'lobby' ? 1 : 0);
      // "playcast" also plays the broadcast, and stays the choice for runs with the console.
      if (w === 1) s.watch = 'lobby';
      else if (s.watch === 'lobby') s.watch = 'broadcast';
    }
    s.lastMatch = m.value;
  }
  saveSettings(o.settingsPath, s);
  d.endQuestions();

  // One control room for this start, across the matches it follows and between them (room.ts). The desktop app always
  // gets one. The stream overlay's key is kept across starts: its link is in OBS.
  const controlPort = s.controlPort ?? (o.onControlRoom && d.freePort ? await d.freePort(s.overlayPort) : null);
  if (s.controlPort === null && controlPort !== null && controlPort !== s.overlayPort) {
    d.log(`Port ${s.overlayPort} is taken, so the control room is on ${controlPort} this time. A stream overlay already in OBS needs the new link from the control room.`);
  }
  if (controlPort !== null && !s.overlayKey) { s.overlayKey = randomBytes(24).toString('base64url'); saveSettings(o.settingsPath, s); }
  // The match setup typed in the control room, kept across matches and starts.
  const showPath = join(dirname(o.settingsPath), 'observer-match.json');
  const stagePath = join(dirname(o.settingsPath), 'observer-scene.json');
  const autoPath = join(dirname(o.settingsPath), 'observer-auto.json');
  const { show, problem } = loadShow(showPath);
  if (problem) d.log(problem);
  const room = controlPort === null ? undefined : new Room({
    port: controlPort, overlayKey: s.overlayKey ?? undefined, apiUrl: o.apiUrl, print: d.log,
    onOpen: (url, token) => o.onControlRoom?.(controlRoomUrl(url, token)),
    show, onShow: (next) => saveShow(showPath, next),
    renders: join(dirname(o.settingsPath), 'observer-renders'),
    stage: loadStage(stagePath), onStage: (next) => saveStage(stagePath, next),
    auto: loadAuto(autoPath), onAuto: (next) => saveAuto(autoPath, next),
    obsLogin: {
      kept: () => (s.obsAddress ? { address: s.obsAddress, password: s.obsPassword } : null),
      keep: (l) => { s.obsAddress = l.address; s.obsPassword = l.password; saveSettings(o.settingsPath, s); },
      own: () => ownObsLogin(process.env.APPDATA),
    },
    idleCheck: async () => {
      // Someone may be playing: then the console is left alone, as the spectator does until the roster check.
      const at = game ? await game.poll() : null;
      const probe = async () => (dry ? 'dry' : at && maybePlaying(at) ? 'playing' : await d.probeConsole(s.port));
      const login = s.obsAddress ? { address: s.obsAddress, password: s.obsPassword } : null;
      const [answer, obs] = await Promise.all([probe(), login && lookAtObs(login)]);
      return {
        facts: {
          match: false, game: answer === 'verified' ? 'ok' : answer, launchOptions: consoleLaunchOptions(s.port), delay: null, autoClips: s.autoClips,
          obs: obs && login ? { status: obs.status, address: login.address, ask: obs.ask.bind(obs) } : null,
        },
        done: () => obs?.stop(),
      };
    },
  });
  const options = (match: { matchId?: string; broadcastUrl?: string }, playcast: boolean, picture: Picture, signal: AbortSignal | undefined): SpectateOptions => ({
    stream: {
      matchId: match.matchId, broadcastUrl: match.broadcastUrl, liveEventsUrl: feed.url, apiUrl: o.apiUrl, apiKey: o.apiKey,
      outDir: resolve(dir, s.outDir), syncPoll: true, maxReconnects: 20,
    },
    host: '127.0.0.1', port: dry ? null : s.port, allowRemote: false,
    profile: s.profile ? loadProfile(resolve(dir, s.profile)) : DEFAULT_PROFILE,
    targeting: s.target === 'name' ? { by: 'name' } : { by: s.target, offset: s.slotOffset },
    leadSec: s.leadSec, anticipationSec: s.anticipationSec, plan: s.plan,
    framing: s.framing, overview: s.overview, cleanFeed: s.cleanFeed,
    restoreCfg: s.cleanFeed && deadlockDir ? join(cfgDir(deadlockDir), RESTORE_CFG) : null,
    room,
    obs: s.obsAddress ? { address: s.obsAddress, password: s.obsPassword } : null, autoClips: s.autoClips, clipKills: s.clipKills,
    onObs: (login) => { s.obsAddress = login?.address ?? null; s.obsPassword = login?.password ?? null; saveSettings(o.settingsPath, s); },
    onAutoClips: (on) => { s.autoClips = on; saveSettings(o.settingsPath, s); },
    overlay: { teamBar: s.overlayTeamBar, card: s.overlayCard, popups: s.overlayPopups, items: s.overlayItems, fights: s.overlayFights, feed: s.overlayFeed, map: s.overlayMap }, objectives: true,
    onOverlay: (on) => { s.overlayTeamBar = on.teamBar; s.overlayCard = on.card; s.overlayPopups = on.popups; s.overlayItems = on.items; s.overlayFights = on.fights; s.overlayFeed = on.feed; s.overlayMap = on.map; saveSettings(o.settingsPath, s); },
    hideDisplay: s.hideGameDisplay, onHideDisplay: (hide) => { s.hideGameDisplay = hide; saveSettings(o.settingsPath, s); },
    playcast, picture, tvDebug: true, signal, thisPc, cutCfg,
    gameLog: dry || !deadlockDir ? null : consoleLogPath(deadlockDir),
    feedNote: proxy ? (long: boolean) => aheadNote(proxy.stats(), long) : undefined,
    onSummary: o.onRunSummary ? (r: RunSummary) => o.onRunSummary!({ ...r, download: proxy ? { ...proxy.stats().recent } : null }) : undefined,
    onTargeting: (t: Targeting) => {
      // A correction typed during the run (:offset, :target) is kept for next time.
      s.target = t.by; if (t.by !== 'name') s.slotOffset = t.offset;
      saveSettings(o.settingsPath, s);
      return `saved in ${o.settingsPath}`;
    },
  });
  d.log('');
  await room?.open();
  // What it does between matches shows in the control room's log too.
  const both: StartDeps = room ? { ...d, log: (l) => { d.log(l); room.log(l); } } : d;
  try {
    if (follow) {
      return await followClient(game!, both, o.signal, (matchId, signal, kind, broadcastUrl) => {
        s.lastMatch = matchId; saveSettings(o.settingsPath, s);
        // The client already shows the match (someone spectated it), so no playcast. Joined through a lobby, it watches
        // from a spectator slot; loaded another way, it's taken to be the broadcast. The Watch tab's log line names the
        // broadcast itself, so the spectator reads that one and needs no deadlock-api lookup. Refused by the match server
        // (-insecure), the client is in the hideout: the spectator loads the broadcast, once the roster check passes.
        if (kind === 'refused') return o.spectate(options({ matchId }, true, 'broadcast', signal));
        return o.spectate(options({ matchId, broadcastUrl: broadcastUrl ?? undefined }, false, kind === 'formed' ? 'lobby' : 'broadcast', signal));
      }, thisPc.ids.length > 0 || thisPc.names.length > 0, { canPlaycast: !dry, keepLog: (id) => keepGameLog(game!.path, resolve(dir, s.outDir), id) });
    }
    await o.spectate(options(m!, !dry && s.watch === 'playcast', s.watch === 'lobby' ? 'lobby' : 'broadcast', o.signal));
    return 0;
  } finally { await room?.close(); }
}

const hhmmss = () => new Date().toTimeString().slice(0, 8);

/**
 * Starts the spectator for each match the client on this PC spectates, and stops it when the client leaves that match.
 * The log can't tell a lobby's spectator from its players (both get `OnMatchFormed`), so for such a match it starts only
 * when `rosterCheck` (this PC's Steam accounts are known): the spectator then does nothing until the match roster shows
 * none of them plays, and stops if one does. It also stops when deadlock.exe exits: a crash logs no shutdown, so the log
 * alone would still show the match. When the match server refuses the client for `-insecure` (gamelog.ts), it starts the
 * spectator to load the match's broadcast instead (`canPlaycast`: the console answers), behind the same roster check: the
 * spectator opens the console, and so sends `playcast`, only once the roster shows this PC doesn't play. Returns at Ctrl+C
 * or :quit. `o` sets how often the log (`logMs`) and the process list (`processMs`) are read during a run; `keepLog` copies the
 * game's log when the game closes during a match, since its next start overwrites it.
 */
export async function followClient(
  game: GameWatch, d: StartDeps, signal: AbortSignal | undefined,
  run: (matchId: string, signal: AbortSignal, kind: 'formed' | 'watching' | 'refused', broadcastUrl: string | null) => Promise<Partial<SpectateResult> | void>,
  rosterCheck: boolean,
  o: { logMs?: number; processMs?: number; canPlaycast?: boolean; keepLog?: (matchId: string) => string | null } = {},
): Promise<number> {
  const canPlaycast = o.canPlaycast ?? true;
  d.log('Following the client on this PC: spectate a match in Deadlock and the spectator starts; it stops when the client');
  d.log('leaves the match or Deadlock closes. Ctrl+C quits.');
  let said = ''; let done: string | null = null; let polls = 0; let running: boolean | null = null;
  while (!signal?.aborted) {
    const st = await game.poll();
    if (polls++ % 5 === 0) running = await d.gameRunning();
    if (running === false) game.tracker.gone();
    const sit = situation(st, running, game.tail.problem);
    const key = JSON.stringify(sit);
    if (key !== said) {
      said = key; d.log(`${hhmmss()}  ${describeSituation(sit)}`);
      if ((sit.kind === 'formed' || sit.kind === 'refused') && sit.matchId && sit.matchId !== done && !rosterCheck) {
        d.log('          This PC\'s Steam accounts weren\'t found, so nothing could check that it doesn\'t play this match: not starting.');
      } else if (sit.kind === 'refused' && sit.matchId && !canPlaycast) {
        d.log('          Without the console I can\'t load it: watch the match from the Watch tab and I\'ll pick it up.');
      }
    }
    if (!('matchId' in sit) || sit.matchId !== done) done = null;
    const startable = sit.kind === 'watching' || ((sit.kind === 'formed' || (sit.kind === 'refused' && canPlaycast)) && rosterCheck);
    if (startable && sit.matchId && sit.matchId !== done) {
      const matchId: string = sit.matchId;
      const kind = sit.kind;
      // A refused run starts in the hideout and goes on while the client rejoins the match, loads its broadcast or
      // waits; any other run, while the client is in its match.
      const stays = (g: ClientState) => (kind === 'refused'
        ? g.matchId === matchId || (g.matchId === null && (g.inMatch || g.refused?.matchId === matchId))
        : g.inMatch && g.matchId === matchId && !(g.formed && !rosterCheck));
      const ac = new AbortController();
      const outer = () => ac.abort();
      signal?.addEventListener('abort', outer, { once: true });
      let left: 'match' | 'closed' | null = null;
      const leave = (why: 'match' | 'closed') => { left ??= why; ac.abort(); };
      const watcher = setInterval(() => {
        void game.poll().then((g) => { if (!stays(g)) leave('match'); });
      }, o.logMs ?? 1000);
      let asking = false;
      const processes = setInterval(() => {
        if (asking) return;
        asking = true;
        void d.gameRunning().then((r) => { if (r === false) leave('closed'); }, () => {}).finally(() => { asking = false; });
      }, o.processMs ?? 5000);
      d.log(`${hhmmss()}  Starting the spectator for match ${matchId}.${kind === 'formed' ? ' It checks the match roster first and does nothing unless it shows this PC isn\'t playing.'
        : kind === 'refused' ? ' It checks the match roster first, then loads the broadcast in the client (playcast).' : ''}\n`);
      let r: Partial<SpectateResult> | void;
      const url = sit.kind === 'watching' ? sit.broadcastUrl : null;
      try { r = await run(matchId, ac.signal, kind, url); } finally { clearInterval(watcher); clearInterval(processes); signal?.removeEventListener('abort', outer); }
      const by = r?.stoppedBy ?? 'stream';
      if (signal?.aborted || by === 'operator') return 0;
      if (left === 'closed') {
        game.tracker.gone();
        polls = 0; // the next poll asks for the process again
        d.log(`\n${hhmmss()}  Deadlock closed during match ${matchId} (if nobody closed it, it crashed), so the spectator stopped.`);
        if (o.keepLog?.(matchId)) d.log('          Deadlock\'s log is kept. If it crashed, "Crash report" in the app (or `observer report`) saves it for whoever looks into it.');
        d.log('          Start Deadlock again and spectate the match; the spectator starts again for it.');
      } else if (left) d.log(`\n${hhmmss()}  The client left match ${matchId}, so the spectator stopped.`);
      else {
        done = matchId;
        d.log(by === 'refused'
          ? `\n${hhmmss()}  Not starting again for match ${matchId}.`
          : `\n${hhmmss()}  The telemetry for match ${matchId} ended. Waiting for the client to spectate another match.`);
      }
      said = '';
      continue;
    }
    await d.sleep(1000);
  }
  return 0;
}

/** The client is in a match or joining one, perhaps as a player: only a roster check can tell. */
export const maybePlaying = (st: ClientState) => st.inMatch || st.formed || st.matchId !== null;

/** Whether Deadlock's console answers an `echo` on this PC's `port`. */
export function probeConsole(port: number, waitMs = 4000): Promise<ConsoleProbe> {
  return new Promise((resolveProbe) => {
    let connected = false; let done = false;
    const finish = (r: ConsoleProbe) => { if (done) return; done = true; clearTimeout(t); link.stop(); resolveProbe(r); };
    const link = new NetconLink({
      host: '127.0.0.1', port, answerMs: waitMs, heartbeatMs: 3_600_000, reconnectMs: 3_600_000,
      onState: (st) => {
        if (st === 'verified') finish('verified');
        else if (st === 'unverified') connected = true;
        else if (st === 'connecting' && !connected) finish('closed');
      },
    });
    const t = setTimeout(() => finish(connected ? 'silent' : 'closed'), waitMs + 250);
    link.start();
  });
}

/** This PC's Steam install, read for real. */
export function systemSteamReader(): SteamReader {
  return {
    exec: (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true }); return { code: r.status, stdout: r.stdout ?? '' }; },
    readText: (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } },
    exists: existsSync, platform: process.platform, home: homedir(),
  };
}

/** The real outside world, asking on the terminal. */
export function systemDeps(): StartDeps {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => { rl.close(); console.log('\nStopped.'); process.exit(130); });
  return {
    ...systemWorld(),
    ask: (q) => rl.question(q),
    endQuestions: () => rl.close(),
    log: (line) => console.log(line),
  };
}

/** The desktop app reads the observer's output: a line starting with this is a JSON message for it, every other line is the log. */
export const APP_PREFIX = '@app ';
export type AppMessage =
  /** A question: the app shows `q` and sends back one line. */
  | { t: 'ask'; q: string }
  /** Choices: the app sends back the number picked (1 for the first), or an empty line for `def` (0-based). */
  | { t: 'choose'; options: string[]; def: number }
  /** No more questions: lines sent now go to the spectator as commands (`:status`, `:quit`, …). */
  | { t: 'questions-done' }
  /** The control room is up at `url` (the token is after `#`). */
  | { t: 'control'; url: string }
  /** The running spectator in brief, once a second. */
  | ({ t: 'status' } & AppStatus)
  /** For the app to open: only Steam's link that starts Deadlock, which the app takes (and nothing else). */
  | { t: 'open'; url: string }
  /** `observer report`: where the crash report was saved, and how many files it holds. */
  | { t: 'report'; path: string; files: number };
export const appLine = (m: AppMessage) => `${APP_PREFIX}${JSON.stringify(m)}`;

/**
 * The launcher's outside world in the desktop app: as on the terminal, but the questions go to the app as messages and
 * their answers come back one line each on `input`. Lines sent while nothing is asked are dropped. Steam is started by the
 * app: it keeps every process of a run in one Windows job, which ends with the run, and Steam (with Deadlock) must not.
 */
export function appDeps(io: { input: NodeJS.ReadableStream; write: (line: string) => void } = { input: process.stdin, write: (line) => { process.stdout.write(`${line}\n`); } }): StartDeps {
  const rl = createLineReader({ input: io.input, terminal: false });
  let waiting: { resolve: (line: string) => void; reject: (e: Error) => void } | null = null;
  let closed = false;
  rl.on('line', (line) => { const w = waiting; waiting = null; w?.resolve(line); });
  rl.on('close', () => {
    closed = true;
    const w = waiting; waiting = null;
    w?.reject(new Error('the app closed the observer\'s input before it answered'));
  });
  const answer = () => (closed
    ? Promise.reject(new Error('the app closed the observer\'s input before it answered'))
    : new Promise<string>((resolve, reject) => { waiting = { resolve, reject }; }));
  return {
    ...systemWorld(),
    ask: (q) => { io.write(appLine({ t: 'ask', q: q.trim() })); return answer(); },
    choose: async (options, def) => {
      for (;;) {
        io.write(appLine({ t: 'choose', options, def }));
        const a = (await answer()).trim();
        if (!a) return def;
        const n = Number(a);
        if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
      }
    },
    endQuestions: () => { rl.close(); io.write(appLine({ t: 'questions-done' })); },
    log: (line) => io.write(line),
    openUrl: (url) => io.write(appLine({ t: 'open', url })),
  };
}

/** The real outside world, apart from asking and printing. */
function systemWorld(): Omit<StartDeps, 'ask' | 'endQuestions' | 'log'> {
  const detached = (file: string, args: string[]) => {
    try { const c = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); c.unref(); return true; } catch { return false; }
  };
  return {
    httpUp: async (url) => { try { await fetch(url, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } },
    exec: (cmd, args, opt = {}) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: opt.show ? ['ignore', 'inherit', 'inherit'] : 'pipe', windowsHide: true });
      return { code: r.status, stdout: r.stdout ?? '', missing: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' };
    },
    launch: (file) => detached(file, []),
    // `start` hands the link to Windows, which passes it to Steam. The empty argument is start's window title.
    openUrl: (url) => {
      if (process.platform === 'win32') detached('cmd', ['/c', 'start', '', url]);
      else detached(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
    },
    probeConsole: (port) => probeConsole(port),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    exists: existsSync,
    readText: (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } },
    writeText: (path, text) => writeFileSync(path, text),
    relayProxy: (r) => startRelayProxy(r),
    background: (file, env, logPath) => {
      mkdirSync(dirname(logPath), { recursive: true });
      const out = openSync(logPath, 'w');
      let c: ReturnType<typeof spawn>;
      try { c = spawn(file, [], { env: { ...process.env, ...env }, stdio: ['ignore', out, out], windowsHide: true }); } finally { closeSync(out); }
      const stop = () => { if (c.exitCode === null && c.signalCode === null) c.kill(); };
      // Also when this process ends without stopping it.
      process.once('exit', stop);
      const exited = new Promise<string>((resolveExit) => {
        c.once('error', (e) => resolveExit(`couldn't start: ${e.message}`));
        c.once('exit', (code, sig) => resolveExit(sig ? `ended by ${sig}` : `exit code ${code}`));
      }).finally(() => process.off('exit', stop));
      return { exited, stop };
    },
    freePort: (prefer) => {
      const probe = (want: number) => new Promise<number>((resolvePort, reject) => {
        const s = createServer();
        s.once('error', reject);
        s.listen(want, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolvePort(port)); });
      });
      return probe(prefer).catch(() => probe(0));
    },
    gameRunning: () => new Promise((resolveRunning) => {
      if (process.platform !== 'win32') { resolveRunning(null); return; }
      execFile('tasklist', ['/FI', 'IMAGENAME eq deadlock.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
        (err, stdout) => resolveRunning(err ? null : /"deadlock\.exe"/i.test(stdout ?? '')));
    }),
    platform: process.platform,
    home: homedir(),
  };
}
