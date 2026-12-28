import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readRecording, type ReadStats } from '../live/recording.js';
import { analyzeLines, formatAnalysis, parseAnchor, parseProbeLog, type Anchor } from './analyze.js';
import { formatCameraEstimate, RESTORE_CFG } from './framing.js';
import { cfgDir, installKeybinds, keybindsReady, keybindsStatus, keyTable } from './keybinds.js';
import { obsAddress } from './obs.js';
import { runProbe } from './probe.js';
import { DEFAULT_PROFILE, loadProfile } from './profiles.js';
import { formatFetchTest, liveEventsSpeed, newestRecording, readRecordingInfo, runFetchTest, type LiveEventsSpeed, type RecordingInfo } from './fetchtest.js';
import { isBroadcastHost, lookupBroadcastUrl, runRecord } from './record.js';
import { aheadNote, startRelayProxy } from './relayproxy.js';
import { formatReplay, replayRecording } from './replay.js';
import { saveReport } from './report.js';
import { runSpectate } from './spectate.js';
import { aheadContainer, appDeps, appLine, LIVE_EVENTS_IMAGE, loadSettings, proxyAddress, runStart, systemDeps, systemSteamReader } from './start.js';
import { consoleLogPath, findDeadlock, pcAccounts, steamRoot } from './steam.js';

/**
 * Smart Observer tools. Run from the repo root (or double-click observer.cmd for `start`):
 *   npm run observer -- start
 *   npm run observer -- record  --match <deadlock match id>
 *   npm run observer -- probe   --port 2121
 *   npm run observer -- analyze recordings/<file>.ndjson.gz --probe recordings/<probe>.ndjson
 *   npm run observer -- replay  recordings/<file>.ndjson.gz
 *   npm run observer -- spectate --match <deadlock match id> --port 2121
 *   npm run observer -- keybinds --write
 *   npm run observer -- fetchtest
 *   npm run observer -- ahead
 *   npm run observer -- report
 * See docs/OBSERVER_TEST_KIT.md and docs/OBSERVER.md.
 */
const HELP = `Smart Observer tools. See docs/OBSERVER_TEST_KIT.md (Phase 0) and docs/OBSERVER.md (director).

  start   [--settings <file>] [--live-events-exe <file>] [--app]
      The easy way: checks live-events (starts its Docker container if needed) and Deadlock's
      console (offers to start Deadlock through Steam with it), asks for the match, then runs
      spectate. Settings are kept in observer-settings.json at the repo root. observer.cmd at the
      repo root runs this on a double-click. --live-events-exe starts that live-events program
      on this PC instead of a container (the desktop app's Windows build). --app is for the
      desktop app: questions and the control room's address go out as "@app" JSON lines.

  record  --match <id> | --broadcast-url <url>
          [--live-events <url>] [--api <url>] [--out <dir>] [--label <name>]
          [--entities <comma list>] [--no-sync] [--max-reconnects <n>]
      Saves every live-events event verbatim to <out>/<label>-<stamp>.ndjson.gz and prints the
      "playcast" line for the observer client. Env: LIVE_EVENTS_URL, DEADLOCK_API_URL, DEADLOCK_API_KEY.

  probe   --port <netcon port> | --tail <path to console.log>
          [--host 127.0.0.1] [--out <dir>] [--from-start] [--allow-remote]
      Logs the observer client's console with timestamps, sends typed commands (netcon only),
      records marks and spec_player slot walks. Type :help inside for commands.

  analyze <recording.ndjson.gz> [--probe <probe.ndjson>] [--anchor name@<ISO time>=<mm:ss>]...
          [--window <sec>] [--json] [--out <file>]
      Prints the gate evidence: events, naming, timing, players and slots, kills, objectives,
      combat log, and the lead of telemetry over the observer picture.

  replay  <recording.ndjson.gz> [--profile <profile.json>] [--plan <lead seconds>] [--camera] [--no-log] [--max-log <n>] [--json] [--out <file>]
      Shadow mode on a recording: runs the director on the recorded telemetry and prints its
      decisions (who it would show and why) and metrics (kill coverage, switches/min, hold time).
      Sends no camera commands. The default profile's numbers are untuned placeholders.
      --camera: the console lines per minute --framing and --overview would add to the cuts.

  spectate --match <id> | --broadcast-url <url>   --port <netcon port> (omit for a dry run)
          [--live-events <url>] [--api <url>] [--host 127.0.0.1] [--allow-remote]
          [--target entity|topbar|name] [--slot-offset <n>] [--lead <sec>] [--anticipation <sec>]
          [--playcast] [--watch broadcast|lobby] [--no-tv-debug] [--no-plan] [--profile <profile.json>] [--out <dir>] [--label <name>]
          [--framing] [--overview] [--clean-feed] [--control <port>] [--obs <host:port>] [--no-auto-clips] [--clip-kills <n>]
      The standalone spectator: runs the director on live telemetry and moves the observer
      client's camera over netcon (spec_player <entity index of the hero's controller> by default;
      --target topbar sends citadel_spectate_topbar_player <slot>, --target name spec_player "<name>";
      --slot-offset adds to the number), timed to the client's picture. Needs only
      live-events and the client (no PUG server). Saves the telemetry and a console log.
      --watch says where the picture comes from (--playcast means broadcast). Cuts are held while
      telemetry trails it: always for a lobby spectator slot, which runs ahead of the broadcast.
      With telemetry far enough ahead of the picture, the lookahead planner cuts; --no-plan leaves it to the director's
      queue (the planner is measured on replays, not yet on a live client).
      --framing: close or far view by dolly with each cut. --overview: a free camera above big fights.
      --clean-feed: no replay HUD or glows, hero names over health bars; put back on exit.
      The three are untested on a live client (docs/OBSERVER.md §7 has the test order).
      Keys inside: Enter when a kill appears on screen, :pause, :resume, :take, :help.
      --control <port>: the control API on 127.0.0.1 (state, events and the same commands, for screens and
      scripts; it prints a token to send as "Authorization: Bearer <token>"). docs/OBSERVER.md §7.

      --obs <host:port>: connects OBS's WebSocket server (127.0.0.1:4455 is its default; password: env OBS_PASSWORD) and
      saves its replay buffer after each fight on camera with 2 or more kills (--clip-kills), timed to the picture.
      :clip saves one by hand; --no-auto-clips leaves it to that.

  keybinds [--write] [--force] [--deadlock-dir <folder>]
      The fallback when the game's console takes no commands: prints which numpad key cuts to which
      top bar place. --write puts observer.cfg, observer_off.cfg and observer_cut.cfg in Deadlock's cfg
      folder (found through Steam). Type "exec observer" in the game's console once; a dry run then
      rewrites observer_cut.cfg with each cut, and numpad + makes it (or press the slot's key it
      prints). "exec observer_off" removes the binds. --force replaces cfg files of the same names
      that this tool didn't write.

  fetchtest [--broadcast-url <url> | --match <id> | --recording <file>] [--out <dir>]
          [--count <n>] [--parallel <n>] [--rounds <n>] [--no-reconnect] [--api <url>]
      Run it while the spectator runs (observer-fetchtest.cmd at the repo root does). Times
      downloads of the live broadcast's fragments from this PC, one at a time (as live-events
      does) and several at once, compares them with how fast live-events got them (from the
      newest recording in --out, default recordings), and says what keeps telemetry behind.
      With no address it takes the broadcast from that recording. About a minute or two.

  ahead [--port 3129] [--ahead 3] [--live-events-port 3002]
      The download-ahead proxy on its own, for a live-events run by hand (start runs it itself:
      "downloadAhead" in observer-settings.json). live-events downloads a broadcast one fragment
      at a time; through this proxy the next ones are already on their way. It prints the docker
      command for a live-events container that downloads through it, and how it goes each minute.

  report [--settings <file>] [--out <folder>]
      Saves one zip with what explains a crash: Deadlock's log and newest crash dumps, and the
      observer's logs. Keys and links are taken out of the logs; dumps can't be cleaned.`;

const base = process.env.INIT_CWD ?? process.cwd();
const userPath = (p: string) => resolve(base, p);
const env = (k: string) => (process.env[k]?.trim() ? process.env[k]!.trim() : undefined);

function loadDotEnv() {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [resolve(base, '.env'), resolve(here, '../../.env')]) {
    if (!existsSync(p)) continue;
    try { process.loadEnvFile(p); } catch { /* malformed .env: rely on the real environment */ }
    return;
  }
}

function stopSignal(): AbortSignal {
  const ac = new AbortController();
  let count = 0;
  process.on('SIGINT', () => {
    if (++count > 1) process.exit(130);
    console.log('\nStopping… (Ctrl+C again to force)');
    ac.abort();
  });
  return ac.signal;
}

async function record(args: string[]) {
  const { values } = parseArgs({ args, options: {
    match: { type: 'string' }, 'broadcast-url': { type: 'string' }, 'live-events': { type: 'string' }, api: { type: 'string' },
    out: { type: 'string' }, label: { type: 'string' }, entities: { type: 'string' }, 'no-sync': { type: 'boolean' }, 'max-reconnects': { type: 'string' },
  } });
  const liveEventsUrl = values['live-events'] ?? env('LIVE_EVENTS_URL');
  if (!liveEventsUrl) throw new Error('No live-events URL. Pass --live-events http://localhost:3000 or set LIVE_EVENTS_URL (docker compose --profile live up -d live-events).');
  if (!values.match && !values['broadcast-url']) throw new Error('Give --match <deadlock match id> or --broadcast-url <url>.');
  const result = await runRecord({
    matchId: values.match, broadcastUrl: values['broadcast-url'], liveEventsUrl,
    apiUrl: values.api ?? env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', apiKey: env('DEADLOCK_API_KEY'),
    outDir: userPath(values.out ?? 'recordings'), label: values.label, entities: values.entities,
    syncPoll: !values['no-sync'], maxReconnects: Number(values['max-reconnects'] ?? 20), signal: stopSignal(),
  });
  console.log(`Next: npm run observer -- analyze "${result.path}"`);
}

async function probe(args: string[]) {
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' }, tail: { type: 'string' }, host: { type: 'string' }, out: { type: 'string' }, label: { type: 'string' },
    'from-start': { type: 'boolean' }, 'allow-remote': { type: 'boolean' },
  } });
  const port = values.port === undefined ? null : Number(values.port);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('--port must be 1-65535');
  const { path } = await runProbe({
    host: values.host ?? '127.0.0.1', port, tail: values.tail ? userPath(values.tail) : null, fromStart: !!values['from-start'],
    outDir: userPath(values.out ?? 'recordings'), label: values.label, allowRemote: !!values['allow-remote'],
  });
  console.log(`Next: npm run observer -- analyze <recording> --probe "${path}"`);
  process.exit(0);
}

async function analyze(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    probe: { type: 'string' }, anchor: { type: 'string', multiple: true }, window: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' },
  } });
  const file = positionals[0];
  if (!file) throw new Error('Usage: analyze <recording.ndjson.gz> [--probe <probe.ndjson>] [--anchor name@<ISO>=<mm:ss>]');
  const anchors: Anchor[] = [];
  for (const a of values.anchor ?? []) {
    const p = parseAnchor(a);
    if (!p) throw new Error(`Bad --anchor "${a}". Format: name@2026-11-26T20:15:03.2+06:00=12:34`);
    anchors.push(p);
  }
  const probeLines = values.probe ? parseProbeLog(readFileSync(userPath(values.probe), 'utf8')) : undefined;
  const stats: ReadStats = { lines: 0, malformed: 0, truncated: false };
  const result = await analyzeLines(readRecording(userPath(file), stats), { anchors, probe: probeLines, markWindowSec: values.window ? Number(values.window) : undefined });
  const fileNote = `File: ${stats.lines} lines, ${stats.malformed} malformed${stats.truncated ? ', TRUNCATED (recorder did not exit cleanly; data up to the last flush is included)' : ''}.`;
  const text = values.json ? JSON.stringify({ file: stats, ...result }, null, 2) : `${formatAnalysis(result, file)}\n\n${fileNote}\n`;
  if (values.out) { writeFileSync(userPath(values.out), text); console.log(`Wrote ${userPath(values.out)}`); }
  else console.log(text);
}

/** The replay's `--camera` estimate, over the reactive director's decisions. */
function cameraText(r: Awaited<ReturnType<typeof replayRecording>>, profile: typeof DEFAULT_PROFILE): string {
  const heroes = new Map(r.roster.map((x) => [x.controller, x.heroId]));
  const minutes = r.start !== null && r.end !== null ? (r.end - r.start) / 60 : 0;
  return formatCameraEstimate(r.log, (c) => heroes.get(c) ?? null, profile, minutes)
    + (r.logDropped ? `\n  (the first ${r.logDropped} decisions were dropped from the log, so these are low)` : '');
}

async function replay(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    profile: { type: 'string' }, plan: { type: 'string' }, 'no-log': { type: 'boolean' }, 'max-log': { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' },
    camera: { type: 'boolean' },
  } });
  const file = positionals[0];
  if (!file) throw new Error('Usage: replay <recording.ndjson.gz> [--profile <profile.json>] [--plan <lead seconds>]');
  const profile = values.profile ? loadProfile(userPath(values.profile)) : DEFAULT_PROFILE;
  const planLeadSec = values.plan === undefined ? undefined : Number(values.plan);
  if (planLeadSec !== undefined && !Number.isFinite(planLeadSec)) throw new Error('--plan takes the picture delay in seconds, e.g. --plan 20');
  const stats: ReadStats = { lines: 0, malformed: 0, truncated: false };
  const result = await replayRecording(readRecording(userPath(file), stats), profile, { planLeadSec });
  const fileNote = `File: ${stats.lines} lines, ${stats.malformed} malformed${stats.truncated ? ', TRUNCATED (data up to the last flush is included)' : ''}.`;
  const maxLog = values['max-log'] ? Number(values['max-log']) : undefined;
  const text = values.json
    ? JSON.stringify({ file: stats, ...result }, null, 2)
    : `${formatReplay(result, file, { log: values['no-log'] ? 'none' : 'switches', maxLog })}
${values.camera ? `\n${cameraText(result, profile)}\n` : ''}
${fileNote}
`;
  if (values.out) { writeFileSync(userPath(values.out), text); console.log(`Wrote ${userPath(values.out)}`); }
  else console.log(text);
}

async function spectate(args: string[]) {
  const { values } = parseArgs({ args, options: {
    match: { type: 'string' }, 'broadcast-url': { type: 'string' }, 'live-events': { type: 'string' }, api: { type: 'string' },
    port: { type: 'string' }, host: { type: 'string' }, 'allow-remote': { type: 'boolean' },
    target: { type: 'string' }, 'slot-offset': { type: 'string' }, lead: { type: 'string' }, anticipation: { type: 'string' },
    playcast: { type: 'boolean' }, watch: { type: 'string' }, 'no-tv-debug': { type: 'boolean' }, profile: { type: 'string' },
    out: { type: 'string' }, label: { type: 'string' }, entities: { type: 'string' }, 'max-reconnects': { type: 'string' }, plan: { type: 'boolean' },
    'no-plan': { type: 'boolean' }, framing: { type: 'boolean' }, overview: { type: 'boolean' }, 'clean-feed': { type: 'boolean' },
    control: { type: 'string' }, obs: { type: 'string' }, 'no-auto-clips': { type: 'boolean' }, 'clip-kills': { type: 'string' },
  } });
  const liveEventsUrl = values['live-events'] ?? env('LIVE_EVENTS_URL');
  if (!liveEventsUrl) throw new Error('No live-events URL. Pass --live-events http://localhost:3000 or set LIVE_EVENTS_URL (docker compose --profile live up -d live-events).');
  if (!values.match && !values['broadcast-url']) throw new Error('Give --match <deadlock match id> or --broadcast-url <url>.');
  if (values.plan && values['no-plan']) throw new Error('--plan and --no-plan: give one (the planner is on by default)');
  const watch = values.watch ?? (values.playcast ? 'broadcast' : null);
  if (watch !== null && watch !== 'broadcast' && watch !== 'lobby') throw new Error('--watch must be broadcast or lobby');
  if (values.playcast && watch === 'lobby') throw new Error('--playcast loads the broadcast, so it can\'t go with --watch lobby');
  const port = values.port === undefined ? null : Number(values.port);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('--port must be 1-65535');
  const num = (name: string, v: string | undefined, fallback: number | null) => {
    if (v === undefined) return fallback;
    const n = Number(v); if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`); return n;
  };
  const target = values.target ?? 'entity';
  if (target !== 'entity' && target !== 'topbar' && target !== 'name') throw new Error('--target must be entity, topbar or name (spec_player takes the entity index, so "slot" is gone)');
  const offset = num('slot-offset', values['slot-offset'], 0)!;
  if (!Number.isInteger(offset)) throw new Error('--slot-offset must be a whole number');
  const control = values.control === undefined ? null : Number(values.control);
  if (control !== null && (!Number.isInteger(control) || control < 1024 || control > 65535)) throw new Error('--control must be a port, 1024-65535');
  const obs = values.obs === undefined ? null : obsAddress(values.obs);
  if (values.obs !== undefined && !obs) throw new Error('--obs must be an address like 127.0.0.1:4455');
  const clipKills = num('clip-kills', values['clip-kills'], 2)!;
  if (!Number.isInteger(clipKills) || clipKills < 1 || clipKills > 12) throw new Error('--clip-kills must be a whole number, 1-12');
  const anticipation = num('anticipation', values.anticipation, 1.5)!;
  if (anticipation < 0 || anticipation > 30) throw new Error('--anticipation must be 0-30 seconds');
  const { sent } = await runSpectate({
    stream: {
      matchId: values.match, broadcastUrl: values['broadcast-url'], liveEventsUrl,
      apiUrl: values.api ?? env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', apiKey: env('DEADLOCK_API_KEY'),
      outDir: userPath(values.out ?? 'recordings'), label: values.label, entities: values.entities,
      syncPoll: true, maxReconnects: Number(values['max-reconnects'] ?? 20),
    },
    host: values.host ?? '127.0.0.1', port, allowRemote: !!values['allow-remote'],
    profile: values.profile ? loadProfile(userPath(values.profile)) : DEFAULT_PROFILE,
    targeting: target === 'name' ? { by: 'name' } : { by: target, offset },
    leadSec: num('lead', values.lead, null), anticipationSec: anticipation, plan: !values['no-plan'],
    framing: !!values.framing, overview: !!values.overview, cleanFeed: !!values['clean-feed'],
    restoreCfg: values['clean-feed'] && port !== null ? restoreCfgPath() : null,
    controlPort: control, objectives: true,
    obs: obs ? { address: obs, password: env('OBS_PASSWORD') ?? null } : null, autoClips: !values['no-auto-clips'], clipKills,
    playcast: !!values.playcast, picture: watch, tvDebug: !values['no-tv-debug'], signal: stopSignal(),
    thisPc: pcAccounts(systemSteamReader()),
    gameLog: port === null ? null : gameLogPath(),
    cutCfg: port === null ? dryRunCut() : null,
  });
  process.exit(sent >= 0 ? 0 : 1);
}

async function start(args: string[]) {
  const { values } = parseArgs({ args, options: { settings: { type: 'string' }, 'live-events-exe': { type: 'string' }, app: { type: 'boolean' } } });
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const app = !!values.app;
  const code = await runStart({
    settingsPath: values.settings ? userPath(values.settings) : resolve(repoRoot, 'observer-settings.json'),
    deps: app ? appDeps() : systemDeps(), spectate: runSpectate, signal: stopSignal(),
    apiUrl: env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', apiKey: env('DEADLOCK_API_KEY'),
    liveEventsExe: values['live-events-exe'] ? userPath(values['live-events-exe']) : null,
    onControlRoom: app ? (url) => { process.stdout.write(`${appLine({ t: 'control', url })}\n`); } : undefined,
    onRunSummary: app ? (s) => { process.stdout.write(`${appLine({ t: 'status', ...s })}\n`); } : undefined,
  });
  process.exit(code);
}

/** Reads and writes one zip: it never touches the game or a running spectator. */
function report(args: string[]) {
  const { values } = parseArgs({ args, options: { settings: { type: 'string' }, out: { type: 'string' }, 'app-version': { type: 'string' }, app: { type: 'boolean' } } });
  const settingsPath = values.settings ? userPath(values.settings) : resolve(dirname(fileURLToPath(import.meta.url)), '../..', 'observer-settings.json');
  const dataDir = dirname(settingsPath);
  const s = loadSettings(settingsPath).settings;
  const steam = systemSteamReader();
  const key = env('DEADLOCK_API_KEY');
  const saved = saveReport({
    dataDir, settingsPath, recordingsDir: resolve(dataDir, s.outDir), steamDir: steamRoot(steam),
    deadlockDir: s.deadlockDir ? resolve(dataDir, s.deadlockDir) : findDeadlock(steam),
    version: values['app-version'] ?? 'run from source', secrets: [key, s.overlayKey, s.obsPassword, env('OBS_PASSWORD')].filter((x): x is string => !!x),
  }, values.out ? userPath(values.out) : base);
  console.log(values.app ? appLine({ t: 'report', ...saved }) : `Saved ${saved.path} (${saved.files} files). Share it privately: crash dumps can hold personal details.`);
}

function keybinds(args: string[]) {
  const { values } = parseArgs({ args, options: { write: { type: 'boolean' }, force: { type: 'boolean' }, 'deadlock-dir': { type: 'string' } } });
  const dir = values['deadlock-dir'] ? userPath(values['deadlock-dir']) : findDeadlock(systemSteamReader());
  console.log(`Numpad keys for the cuts (observer.cfg binds them; whether the top bar runs in player_slot order is unverified, gate G4):\n${keyTable()}\n`);
  if (!dir) throw new Error('Couldn\'t find Deadlock through Steam. Pass --deadlock-dir <Deadlock\'s folder>.');
  const io = { exists: existsSync, readText: (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : null), writeText: (p: string, t: string) => writeFileSync(p, t) };
  const word = { missing: 'not there', current: 'there, up to date', outdated: 'there, from an older version', foreign: 'there, but not written by this tool' } as const;
  if (!values.write) {
    const s = keybindsStatus(dir, io);
    console.log(`${s.cfg}: ${word[s.state]}\n${s.off}: ${word[s.offState]}\n${s.cut}: ${s.cutState === 'foreign' ? word.foreign : s.cutState === 'missing' ? word.missing : 'there'}`);
    if (!keybindsReady(s)) console.log('\n--write puts them there.');
    return;
  }
  const s = installKeybinds(dir, io, !!values.force);
  console.log(`Wrote ${s.cfg}, ${s.off} and ${s.cut}.

In the game's console, type once:  exec observer
A dry run (spectate without --port) then rewrites ${s.cut} with each cut: press numpad + to make it.
The binds stay in your key settings (Steam Cloud syncs them) until:  exec observer_off`);
}

async function fetchtest(args: string[]) {
  const { values } = parseArgs({ args, options: {
    'broadcast-url': { type: 'string' }, match: { type: 'string' }, recording: { type: 'string' }, out: { type: 'string' }, api: { type: 'string' },
    count: { type: 'string' }, parallel: { type: 'string' }, rounds: { type: 'string' }, 'no-reconnect': { type: 'boolean' },
  } });
  const int = (name: string, v: string | undefined, fallback: number, lo: number, hi: number) => {
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be a whole number from ${lo} to ${hi}`);
    return n;
  };
  const count = int('count', values.count, 6, 2, 30);
  const parallel = int('parallel', values.parallel, 3, 2, 8);
  const rounds = int('rounds', values.rounds, 2, 1, 5);

  const recPath = values.recording ? userPath(values.recording) : newestRecording(userPath(values.out ?? 'recordings'));
  let rec: RecordingInfo | null = recPath ? await readRecordingInfo(recPath) : null;
  let url = values['broadcast-url'] ?? null;
  if (!url && values.match) {
    console.log(`Asking for the broadcast address of match ${values.match} (rate limited: about 6 lookups per hour without an API key)…`);
    const found = await lookupBroadcastUrl(values.api ?? env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', values.match, env('DEADLOCK_API_KEY'));
    if (!found.url) throw new Error(`No broadcast address (${found.status}): ${found.body || 'empty answer'}`);
    url = found.url;
  }
  if (!url) {
    if (!rec?.broadcastUrl) {
      throw new Error(rec
        ? `${rec.path} doesn't say which broadcast it recorded. Pass --broadcast-url <url> (the spectator prints it in its playcast line) or --match <id>.`
        : 'No recording to take the broadcast from. Start the spectator first, or pass --broadcast-url <url> (the spectator prints it in its playcast line) or --match <id>.');
    }
    url = rec.broadcastUrl;
    console.log(`Broadcast from the newest recording, ${rec.path}${rec.startedAt ? ` (started ${new Date(rec.startedAt).toLocaleTimeString()})` : ''}.`);
  }
  if (!isBroadcastHost(url)) throw new Error(`Only Valve broadcast addresses (*.steamcontent.com, *.valve.net) can be tested, got ${url}`);
  const same = (a: string, b: string) => a.replace(/\/$/, '') === b.replace(/\/$/, '');
  if (rec && (!rec.broadcastUrl || !same(rec.broadcastUrl, url))) {
    console.log(`${rec.path} is from another broadcast, so live-events' speed can't be compared.`);
    rec = null;
  }
  let speed: LiveEventsSpeed | null = null;
  if (rec) {
    console.log("Reading it for live-events' speed over its last 2 minutes…");
    speed = await liveEventsSpeed(rec.path);
  }
  console.log(`Timing downloads: ${rounds} round${rounds === 1 ? '' : 's'} of ${count} fragments, one at a time and ${parallel} at once. About a minute or two. It shares this PC's connection with live-events and the game, which may slow them for a moment.\n`);
  const result = await runFetchTest({ broadcastUrl: url, count, parallel, rounds, reconnect: !values['no-reconnect'], signal: stopSignal(), log: (s) => console.log(s) });
  console.log(`\n${formatFetchTest(result, { parallel, liveEvents: speed, recording: rec?.path ?? null, now: Date.now() })}`);
  if (result.problem) process.exitCode = 1;
}

/** observer_cut.cfg for a dry run, when the numpad binds are in Deadlock's cfg folder. */
/** observer_restore.cfg in Deadlock's cfg folder (found through Steam), or null without the game. */
function gameLogPath(): string | null {
  const dir = findDeadlock(systemSteamReader());
  return dir && consoleLogPath(dir);
}

function restoreCfgPath(): string | null {
  const dir = findDeadlock(systemSteamReader());
  return dir && existsSync(cfgDir(dir)) ? resolve(cfgDir(dir), RESTORE_CFG) : null;
}

function dryRunCut(): string | null {
  const dir = findDeadlock(systemSteamReader());
  if (!dir) return null;
  const s = keybindsStatus(dir, { readText: (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null) });
  return keybindsReady(s) ? s.cut : null;
}

async function ahead(args: string[]) {
  const { values } = parseArgs({ args, options: { port: { type: 'string' }, ahead: { type: 'string' }, 'live-events-port': { type: 'string' } } });
  const int = (name: string, v: string | undefined, fallback: number, lo: number, hi: number) => {
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be a whole number from ${lo} to ${hi}`);
    return n;
  };
  const port = int('port', values.port, 3129, 1, 65535);
  const n = int('ahead', values.ahead, 3, 1, 8);
  const lePort = String(int('live-events-port', values['live-events-port'], 3002, 1, 65535));
  const proxy = await startRelayProxy({ port, ahead: n });
  const via = proxyAddress(port);
  console.log(`Download-ahead proxy on 127.0.0.1:${proxy.port}, ${n} fragments ahead. It fetches only Valve's broadcast hosts.

A live-events container that downloads through it (Docker Desktop):
  docker run -d --name ${aheadContainer(lePort)} -p 127.0.0.1:${lePort}:3000 -e DEADLOCK_API_KEY -e HTTP_PROXY=${via} -e http_proxy=${via} ${LIVE_EVENTS_IMAGE}
Then use http://localhost:${lePort} as the live-events address (--live-events, or LIVE_EVENTS_URL for the PUG server).
It downloads nothing while this isn't running. Ctrl+C stops.
`);
  const signal = stopSignal();
  const every = setInterval(() => console.log(`${new Date().toTimeString().slice(0, 8)}  ${aheadNote(proxy.stats(), true)}`), 60_000);
  await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  clearInterval(every);
  await proxy.close();
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  // The desktop app passes the environment itself (its API key); a .env near its folder isn't read.
  if (!rest.includes('--app')) loadDotEnv();
  switch (cmd) {
    case 'record': return record(rest);
    case 'probe': return probe(rest);
    case 'analyze': return analyze(rest);
    case 'replay': return replay(rest);
    case 'spectate': return spectate(rest);
    case 'start': return start(rest);
    case 'keybinds': return keybinds(rest);
    case 'fetchtest': return fetchtest(rest);
    case 'ahead': return ahead(rest);
    case 'report': return report(rest);
    case undefined: case 'help': case '--help': case '-h': console.log(HELP); return;
    default: console.error(`Unknown command "${cmd}".\n\n${HELP}`); process.exitCode = 1;
  }
}

main().catch((e: unknown) => { console.error(`Error: ${(e as Error).message}`); process.exitCode = 1; });
