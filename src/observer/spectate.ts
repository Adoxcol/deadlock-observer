import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { clearLine, createInterface, cursorTo, type Interface } from 'node:readline';
import { parseEntityEventName } from '../live/normalize.js';
import { gameClock } from './analyze.js';
import { SpectatorAgent, type AgentLink, type AgentNote, type Picture } from './agent.js';
import { TOPBAR_COMMAND, type Targeting } from './camera.js';
import { onThisPc } from './check.js';
import { ClipDesk, DEFAULT_BUFFER_SEC, topPlays, type Clip } from './clips.js';
import { briefCommand, CleanFeed, GameDisplay, parseRestoreCfg, RESTORE_CFG, SHOW_DISPLAY } from './framing.js';
import { CUT_KEY, KEYBINDS_CFG, keyFor, writeCut } from './keybinds.js';
import { cueHeldAt, cueStep, deadInPicture, upcomingFights, type Cue } from './upcoming.js';
import { formatReplay, heroName } from './replay.js';
import { NetconLink, type NetconState } from './netcon.js';
import { ObsClient, obsAddress } from './obs.js';
import { ReplayDesk, quietFor, replayTakes } from './instantReplay.js';
import { ObjectiveLog, readObjectives } from './objectives.js';
import { OverlayHistory, overlayHidden, overlayMoment, overlayShown, overlayTime, overlayView, matchScore, pauseStats, PauseWatch, PAUSE_READ_SEC, PAUSE_STATS_SEC, type OverlayInput, type OverlaySwitches, type PauseStats } from './overlay.js';
import type { HeroFrame } from './frames.js';
import { FightLog, fightsAt } from './fights.js';
import { ItemLog } from './items.js';
import { StoryLog } from './story.js';
import { Room, type RoomKept } from './room.js';
import type { Show } from './show.js';
import { gameArt } from './portraits.js';
import { ProbeLog } from './probe.js';
import type { DirectorConfig } from './profiles.js';
import { runRecord, type RecordOptions } from './record.js';
import { sameAccount, type PcAccounts } from './steam.js';
import { PlaybackClock, type BroadcastGap, type SyncSource } from './sync.js';
import { broadcastMatchId, PlaybackLog } from './gamelog.js';

/**
 * `observer spectate`: the Smart Observer as a standalone spectator. Run it on the observer PC next to a Deadlock
 * client that a human or a bot account has joined as a spectator (or that plays the broadcast with `playcast`).
 *
 *   live-events (SSE) ──► recorder ──► director ──► sync queue ──► camera command over netcon ──► observer client
 *
 * It needs no PUG server, database or Redis: only live-events and the client's console. Every run also saves the raw
 * telemetry (like `observer record`) and a console log in the probe's format, so `observer analyze --probe` can
 * measure the picture delay afterwards and `observer replay` can tune the director on the same match.
 */
export interface SpectateOptions {
  stream: Omit<RecordOptions, 'onEvent' | 'onBroadcastUrl' | 'onSync' | 'log' | 'tool' | 'signal'>;
  host: string;
  /** netcon port; null is a dry run with no client (commands are printed, never sent). */
  port: number | null;
  allowRemote: boolean;
  profile: DirectorConfig;
  targeting: Targeting;
  leadSec: number | null;
  anticipationSec: number;
  /** Cut with the lookahead planner when telemetry is far enough ahead of the picture (agent.ts). */
  plan?: boolean;
  /** P3, untested on a live client (agent.ts): close and far view by dolly with each cut, and the director's reframes. */
  framing?: boolean;
  /** P3, untested on a live client (agent.ts): an overview from a free camera when a cut goes into a big fight. */
  overview?: boolean;
  /**
   * P3 (framing.ts): settings for an overlay-ready picture (no replay HUD or glows, hero names over health bars, full
   * frame rate in the background), set once the console answers and put back on exit.
   */
  cleanFeed?: boolean;
  /** Where to write observer_restore.cfg, which puts the clean-feed settings back after a crash; null when there's no game folder. */
  restoreCfg?: string | null;
  /** Send `playcast "<url>"` once the console answers (for a client that watches the broadcast). */
  playcast: boolean;
  /**
   * Where the client's (or, in a dry run, the person's) picture comes from: the broadcast or a lobby spectator slot
   * (agent.ts). Cuts are held while telemetry trails it. Unset: the broadcast with `playcast`, otherwise unknown.
   */
  picture?: Picture | null;
  /** Send `tv_debug 1` so the client may print its playback tick (unverified), which makes sync automatic. */
  tvDebug: boolean;
  signal?: AbortSignal;
  input?: NodeJS.ReadableStream;
  log?: (line: string) => void;
  /** Called when the operator corrects the targeting (:offset, :target); may return where it was kept. */
  onTargeting?: (t: Targeting) => string | void;
  /**
   * This PC's Steam accounts. The spectator shows and sends nothing until the match's opening roster has been checked, and
   * stops for good if one of them is a player in the match: it never gives a player live information about their own match.
   */
  thisPc?: PcAccounts;
  /**
   * Deadlock's console log on this PC (`game/citadel/console.log`), read for the client's playback lines from before the
   * console connected (gamelog.ts `PlaybackLog`). Null or unset, a dry run, or a console on another PC: not read.
   */
  gameLog?: string | null;
  /** Dry runs only: observer_cut.cfg in Deadlock's cfg folder, rewritten with each cut for the numpad + key (keybinds.ts). */
  cutCfg?: string | null;
  /** How the telemetry is downloaded (the launcher's download-ahead), for the status line (`long` false) and :status. */
  feedNote?: (long: boolean) => string;
  /** The run in brief, once a second, for a window that shows it (the desktop app's launcher). Unset: not made. */
  onSummary?: (s: RunSummary) => void;
  /**
   * Port for the control API on 127.0.0.1 (control.ts): screens and scripts see the session and send it the terminal's
   * commands. Null or unset: off. 0 takes any free port (tests).
   */
  controlPort?: number | null;
  /** The launcher's control room, which goes on between matches (room.ts); `controlPort` is then not used. */
  room?: Room;
  /** Called once the control API listens, with its address and token. */
  onControl?: (url: string, token: string) => void;
  /** OBS's WebSocket server (obs.ts), for fight clips and scenes. Null or unset: not connected until the control room does it. */
  obs?: ObsLogin | null;
  /** Save a clip of each fight on camera with at least `clipKills` kills (clips.ts). On unless false; needs OBS. */
  autoClips?: boolean;
  /** Default 2. */
  clipKills?: number;
  /** Called when the control room sets or drops the OBS connection, to keep it. */
  onObs?: (login: ObsLogin | null) => void;
  /** Called when `:clips auto` changes it, to keep it for the next match. */
  onAutoClips?: (on: boolean) => void;
  /** The stream overlay's key (control.ts); a fresh random one per run when unset, so its link then changes each run. */
  overlayKey?: string;
  /** Read objective wins from deadlock-api for the overlay (objectives.ts). Off unless set; needs the control API and a broadcast URL. */
  objectives?: boolean;
  /** The overlay's pieces that are on (overlay.ts). All, when unset. */
  overlay?: OverlaySwitches;
  /** Called when `:overlay` changes them, to keep them for the next match. */
  onOverlay?: (on: OverlaySwitches) => void;
  /** Hide Deadlock's own display during the match, so the overlay takes its place (framing.ts); shown again on exit. */
  hideDisplay?: boolean;
  /** Called when `:gamehud` changes it, to keep it for the next match. */
  onHideDisplay?: (hide: boolean) => void;
  /** Called before a new match setup (show.ts) is used, without a `room`; throws when it can't be kept. */
  onShow?: (show: Show) => void;
}

/** `address`: `host:port`. The password stays out of logs and the control API's state. */
export interface ObsLogin { address: string; password: string | null }

export interface SpectateResult {
  recording: string;
  consoleLog: string;
  sent: number;
  /** `operator`: :quit. `signal`: stopped from outside (Ctrl+C, or the launcher). `stream`: the telemetry ended. `refused`: this PC plays in the match. */
  stoppedBy: 'operator' | 'signal' | 'stream' | 'refused';
}

/** The teams that play: Amber (2) and Sapphire (3). A controller on any other team (a lobby spectator) doesn't play. */
const PLAYING_TEAMS = new Set([2, 3]);

interface SeenController { id: unknown; name: string | null; team: number | null; since: number | null; noted: boolean }

export type GuardVerdict =
  /** `player`: on a playing team. `unknown team`: telemetry gave no team for two game seconds, so it may play. */
  | { verdict: 'refuse'; who: string; why: 'player' | 'unknown team' }
  /** This PC's account is in the match on a team that doesn't play (said once per controller). */
  | { verdict: 'spectator'; who: string; team: number }
  | { verdict: 'pass' };

/**
 * Watches a match's player controllers for this PC's Steam accounts. It passes once two game seconds of telemetry (the
 * opening roster) went by with players seen and none of them this PC's playing, and still refuses a later match (a
 * reconnect). The telemetry's `steam_id` decides when present; the Steam name only when it isn't. A controller of this PC on
 * Amber or Sapphire is refused at once; on another team (a lobby spectator slot) it's noted and allowed; with no team for
 * two game seconds it's refused, since it may play. A false match only stops the run.
 */
export class PlayerGuard {
  passed = false;
  /** Once refused, it stays refused. */
  refused = false;
  private firstTick: number | null = null;
  private players = 0;
  private seen = new Map<string, SeenController>();

  constructor(private pc: PcAccounts, private settleTicks = 128) {}

  private ours(c: SeenController): boolean {
    return c.id !== undefined && c.id !== null && c.id !== ''
      ? this.pc.ids.some((o) => sameAccount(c.id, o))
      : c.name !== null && this.pc.names.includes(c.name);
  }

  event(name: string, data: Record<string, unknown>): GuardVerdict | null {
    if (this.refused) return null;
    const tick = typeof data.tick === 'number' ? data.tick : typeof data.game_time === 'number' ? data.game_time * 64 : null;
    let note: GuardVerdict | null = null;
    const ent = parseEntityEventName(name);
    if (ent?.type === 'player_controller') {
      const key = typeof data.entity_index === 'number' ? `#${data.entity_index}` : `${String(data.steam_id ?? '')}|${String(data.steam_name ?? '')}`;
      if (ent.delta === 'deleted' || ent.delta === 'left') { this.seen.delete(key); return null; }
      let c = this.seen.get(key);
      if (!c) { c = { id: undefined, name: null, team: null, since: null, noted: false }; this.seen.set(key, c); this.players++; }
      if (data.steam_id !== undefined && data.steam_id !== null && data.steam_id !== '') c.id = data.steam_id;
      if (typeof data.steam_name === 'string') c.name = data.steam_name;
      if (typeof data.team === 'number') c.team = data.team;
      if (this.ours(c)) {
        const who = c.name ?? String(c.id);
        if (c.team !== null && PLAYING_TEAMS.has(c.team)) { this.refused = true; return { verdict: 'refuse', who, why: 'player' }; }
        if (c.team !== null && !c.noted) { c.noted = true; note = { verdict: 'spectator', who, team: c.team }; }
      }
    }
    if (tick === null) return note;
    let pending = false;
    for (const c of this.seen.values()) {
      if (c.team !== null || !this.ours(c)) continue;
      c.since ??= tick;
      if (tick - c.since >= this.settleTicks) { this.refused = true; return { verdict: 'refuse', who: c.name ?? String(c.id), why: 'unknown team' }; }
      pending = true;
    }
    if (this.passed || note) return note;
    this.firstTick ??= tick;
    if (this.players > 0 && !pending && tick - this.firstTick >= this.settleTicks) { this.passed = true; return { verdict: 'pass' }; }
    return null;
  }
}

export const SPECTATE_KEYS = `Keys (type, then Enter):
  <Enter> or :mark     a kill just appeared on the observer screen (measures the picture delay)
  :pause / :resume     take the camera yourself / hand it back
  :take <slot|name>    show this hero until :release      :lock / :unlock   keep the current hero
  :release             back to the director                :lead <sec>       set the picture delay by hand
  :cuts late|early     the cuts land late or early on screen: moves them 1 s (or :cuts late 2); :cuts reset undoes it
  :stay on|off         keep a taken or locked hero on camera while dead too (off: the director steps in until the respawn)
  :offset <n>          the camera shows the wrong player? shift the number (e.g. :offset 1 or :offset -1)
  :target entity|topbar|name how a hero is named: spec_player <entity index>, top bar place, or spec_player "name"
  :watch broadcast|lobby     where the picture comes from: the broadcast (playcast, Watch tab) or a lobby spectator slot
  :frame close|far     zoom on the hero on air now (dolly)     :overview   a free camera above the director's fight now
  :cleanfeed on|off    hide the replay HUD and glows, hero names over health bars (put back on exit)
  :cue <fight>|off     show a coming fight when it reaches the picture, then back to the director (fight numbers: the control room)
  :clip [title]        save what OBS's replay buffer holds now   :clips auto on|off   save each fight on camera by itself
  :clips               the clips saved so far                    :scene <name>        switch OBS to that scene
  :replay <n>|last     play a saved clip on stream, then go back :replay back          back to live now   (:replay setup makes its scene in OBS)
  :replay <n> slow     the same at half speed (also :replay last slow)
  :replay <n> fight    play it, then show its Team fight scene for a few seconds, then go back to live (also :replay last fight)
  :reel add|remove <n> pick clips for the reel (:reel all, :reel clear) :reel up|down <n>    change their order
  :reel top [n]        fill the reel with the match's best clips: most kills first, then fights at an objective
  :reel play [slow]    play the reel on stream, then go back; also under a full-screen scene and after the match (:reel shows it)
  :gamehud on|off      show or hide Deadlock's own display, minimap and abilities included (shown again on exit)
  :overlay bar|card|popups|items|fights|feed|map on|off   the stream overlay's pieces: team bar, player card, objective pop-ups, item pop-ups, fight recap, kill feed, minimap
  :status   :roster    :playcast    !<console command>     :quit (or Ctrl+C)`;

/** Commands the agent sends, logged from its notes (with what they mean) rather than as they go out. */
const agentCommand = (cmd: string) => /^(spec_player|spec_goto|spec_dolly_)/.test(cmd) || cmd.startsWith(TOPBAR_COMMAND);

const pictureText = (p: Picture | null) => (p === 'broadcast' ? 'the broadcast (playcast or the Watch tab)' : p === 'lobby' ? 'a lobby spectator slot' : 'not said (:watch broadcast or :watch lobby)');

const targetingText = (t: Targeting) => {
  if (t.by === 'name') return 'spec_player "<player name>"';
  const n = (what: string) => `<${what}${t.offset ? ` ${t.offset > 0 ? '+' : '−'} ${Math.abs(t.offset)}` : ''}>`;
  return t.by === 'topbar' ? `${TOPBAR_COMMAND} ${n('player_slot')} (the Nth hero on the top bar)` : `spec_player ${n('entity index')} (the hero's player controller)`;
};
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
/** Where the picture delay comes from, in a word. */
const DELAY_WORD: Record<SyncSource, string> = { console: 'measured', playback: 'measured', marks: 'your mark', fixed: 'set by you', assumed: 'assumed', estimated: 'ESTIMATED' };
const wall = (ms = Date.now()) => new Date(ms).toISOString().slice(11, 21);
const secs = (s: number | null | undefined) => (s === null || s === undefined ? '?' : `${s.toFixed(1)} s`);

/** The startup lines for the P3 options that are on. */
function p3Lines(o: SpectateOptions): string[] {
  const cam = o.profile.camera;
  const out: string[] = [];
  if (o.framing) out.push(`Framing (--framing): each cut also zooms by dolly, ${cam.farShots ? `close view (${cam.closeSteps}× spec_dolly_in) for POV shots and heroes kept close, far view (then ${cam.farSteps}× spec_dolly_out) for chase and overhead shots; at most one reframe per shot. In far view the camera doesn't turn with the player` : `close view (${cam.closeSteps}× spec_dolly_in), which stays behind the player`}.`);
  if (o.overview) out.push(`Overview (--overview): the first cut into a fight of ${cam.overview.minHeroes}+ heroes (${cam.overview.objectiveMinHeroes}+ at an objective under attack) opens with a free camera above it (spec_goto and spec_setang, ${cam.overview.distMin}–${cam.overview.distMax} units away at ${cam.overview.pitch}°, turned to look down a street heroes have walked) for up to ${cam.overview.maxSec} s, at most one per ${cam.overview.cooldownSec} s, then spec_player and ${o.framing && cam.farShots ? 'close or far' : 'close'} view. The placement is new: check the first ones on screen.`);
  if (o.cleanFeed) out.push(`Clean feed (--clean-feed): once the console answers, no replay HUD or glows, hero names over health bars and full frame rate in the background; put back on exit${o.restoreCfg ? ` (or with exec ${RESTORE_CFG.replace(/\.cfg$/, '')})` : ''}.`);
  if (o.cleanFeed && o.port === null) out.push('Dry run: the clean feed needs a console, so it is only printed (:cleanfeed on).');
  return out;
}

/** The run in brief (SpectateOptions.onSummary): what the desktop app's launcher shows while the spectator runs. */
export interface RunSummary {
  match: string | null;
  dry: boolean;
  picture: Picture | null;
  /** checking: the roster check holds everything; paused: the operator has the camera (:pause). */
  camera: 'checking' | 'driving' | 'holding' | 'paused';
  /** Why it holds; while checking, the roster check's note. */
  hold: { reason: string; note: string } | null;
  onAir: { name: string | null; hero: string; team: 'Amber' | 'Sapphire' | null; slot: number | null; at: number } | null;
  /** Telemetry ahead of where the broadcast starts a viewer, in seconds (negative: behind); null before a /sync answer. */
  aheadSec: number | null;
  cuts: number;
}

/** How far telemetry trails the broadcast, for :status and the status line. */
export function gapText(g: BroadcastGap): string {
  const join = g.joinSec >= 0 ? `${secs(g.joinSec)} behind` : `${secs(-g.joinSec)} ahead of`;
  return `telemetry ${join} where the broadcast starts a viewer${g.newestSec === null ? '' : `, ${secs(Math.max(0, g.newestSec))} behind its newest tick`}`;
}

/**
 * What a dry run prints for a command: with the numpad key that observer.cfg binds to it, for a person to press. With
 * `cutKey`, observer_cut.cfg holds the command, so the one cut key works for any command, a name included.
 */
export function dryRunLine(command: string, cutKey = false): string {
  const key = keyFor(command);
  const press = cutKey ? `${CUT_KEY.label}${key ? ` (or ${key.label})` : ''}` : key?.label;
  return `DRY RUN, not sent: ${command}${press ? `   → press ${press}` : ''}`;
}

/** A link for dry runs: prints what it would send, and puts it in observer_cut.cfg when there is one. */
class DryLink implements AgentLink {
  readonly verified = true;
  constructor(private log: (s: string) => void, private cut: ((command: string) => boolean) | null) {}
  send(command: string) {
    const written = this.cut ? this.cut(command) : false;
    this.log(`${wall()}  ${dryRunLine(command, written)}`);
    return true;
  }
}

/** Rewrites observer_cut.cfg at `path`; false when it couldn't be written. */
const cutWriter = (path: string) => (command: string | null) => {
  try { writeCut(path, command, { writeText: (p, t) => writeFileSync(p, t), rename: renameSync }); return true; } catch { return false; }
};

/**
 * Prints `text` above the line being typed: clears that line, writes the text, then draws the prompt and what was typed
 * again. Without it a status line arriving mid-command lands in the middle of it, and the half-typed command is easy to
 * type a second time onto the end of the first.
 */
export function printAboveInput(out: NodeJS.WritableStream, rl: Pick<Interface, 'prompt'>, text: string): void {
  clearLine(out, 0);
  cursorTo(out, 0);
  out.write(`${text}\n`);
  rl.prompt(true);
}

export async function runSpectate(o: SpectateOptions): Promise<SpectateResult> {
  // On a terminal the keys below are read by readline, which keeps the typed line; everything printed goes above it.
  let typing: Interface | null = null;
  const print = o.log ?? ((s: string) => (typing ? printAboveInput(process.stdout, typing, s) : console.log(s)));
  // Everything the run prints also goes to the control API's screens (control.ts), once that is on.
  let control: Room | null = null;
  // While a control API command runs, what it prints is also its reply.
  let capture: string[] | null = null;
  /** The room that keeps this match's clips after it (below). */
  let keeping: Room | null = null;
  const log = (s: string) => { print(s); (control ?? keeping)?.log(s); capture?.push(s); };
  const stop = new AbortController();
  o.signal?.addEventListener('abort', () => stop.abort(), { once: true });
  const dry = o.port === null;
  const clog = new ProbeLog(o.stream.outDir, `${o.stream.label ?? (o.stream.matchId ? `match-${o.stream.matchId}` : 'broadcast')}-console`);

  let broadcastUrl: string | null = o.stream.broadcastUrl ?? null;
  let playcastSent = false;
  let link: NetconLink | null = null;
  const sendRaw = (cmd: string) => (link ? link.send(cmd) : false);
  const playcast = () => {
    if (!broadcastUrl) {
      log(`${wall()}  No broadcast address (the deadlock-api lookup failed, see [stream] above), so the client can't be told to playcast.\n`
        + '             Watch the match in the client yourself (join as a spectator), or add DEADLOCK_API_KEY to .env and start again.');
      return;
    }
    if (sendRaw(`playcast "${broadcastUrl}"`)) {
      playcastSent = true; agent.broadcastLoading(); log(`${wall()}  sent playcast for ${broadcastUrl}`);
      // The client now plays the broadcast, whatever it showed before.
      if (agent.picture !== 'broadcast') { agent.setPicture('broadcast'); log(`${wall()}  picture: ${pictureText('broadcast')}`); }
    } else if (!dry) log(`${wall()}  playcast not sent: ${notOpen()}`);
  };
  const notOpen = () => (link ? "the console hasn't answered its check" : 'the console opens once the roster check passes');

  const label = (controller: number) => {
    const r = agent.hero(controller);
    return r ? `${r.name ?? `controller ${controller}`} (${heroName(r.heroId)}, ${r.team === 2 ? 'Amber' : r.team === 3 ? 'Sapphire' : `team ${r.team}`}, slot ${r.slot ?? '?'})` : `controller ${controller}`;
  };
  const onNote = (n: AgentNote) => {
    if (n.kind === 'sent') {
      clog.write('cmd', n.command);
      // A take isn't timed to the picture, so how far ahead it went says nothing.
      const late = n.lateSec === null || n.decision.mode === 'manual' ? '' : n.lateSec > 0 ? `, ${secs(n.lateSec)} after the action reached the picture` : `, ${secs(-n.lateSec)} ahead of the picture`;
      log(`${wall(n.at)}  ${gameClock(n.decision.time)}  ON AIR  ${label(n.controller)}${n.view ? ` (${n.view} view)` : ''}  ${n.decision.mode} · ${n.decision.why}  → ${briefCommand(n.command)}${late}`);
    } else if (n.kind === 'framed') {
      clog.write('cmd', n.command);
      log(`${wall(n.at)}  FRAMING  ${n.view} view on ${label(n.controller)} (${n.why === 'cut' ? 'after the cut' : n.why === 'reframe' ? "the director's reframe" : ':frame'})  → ${briefCommand(n.command)}`);
    } else if (n.kind === 'overview') {
      clog.write('cmd', n.command);
      const framed = n.framed === null ? '' : `, ${n.framed} of them in the picture`;
      log(`${wall(n.at)}  OVERVIEW of a ${n.heroes}-hero fight${framed}${n.why === 'operator' ? ' (:overview)' : ''}  → ${n.command}; back to ${label(n.controller)} within ${o.profile.camera.overview.maxSec} s, or when the director leaves the fight or it leaves the picture`);
    } else if (n.kind === 'overview-skipped') {
      log(`${wall(n.at)}  no overview of this fight: ${n.why}`);
    } else if (n.kind === 'overview-ended') {
      log(`${wall(n.at)}  overview ends early: ${n.why}`);
    } else if (n.kind === 'hold') {
      log(`${wall(n.at)}  HOLDING (${n.hold.reason}): ${n.hold.note}`);
      // The cut key mustn't cut to a target the director has stopped standing behind (it's written again on DRIVING).
      cut?.(null);
    } else if (n.kind === 'driving') log(`${wall(n.at)}  DRIVING the camera`);
    else if (n.kind === 'estimate') {
      log(`${wall(n.at)}  WARNING: the picture delay isn't measured, so cuts are timed on an ESTIMATE of ${secs(n.sec)} (${n.basis}). They may land a few seconds early or late: press Enter when a kill appears on the observer screen, or type :lead <seconds>, to measure it.`);
    } else if (n.kind === 'measured') {
      clog.write('info', `picture delay measured from the client's playback lines: ${n.sec.toFixed(1)} s`);
      log(`${wall(n.at)}  The picture delay is MEASURED from the client's playback lines: ${secs(n.sec)} behind telemetry. Cuts are timed on it (Enter or :lead overrides it until the client's next line).`);
    } else if (n.kind === 'pin') {
      log(`${wall(n.at)}  ${n.away ? `${label(n.controller)} is dead: the director has the camera until they respawn (:stay on keeps it on them)` : `back to ${label(n.controller)}`}`);
    } else { clog.write('info', `${n.problem}: ${n.line}`); log(`${wall(n.at)}  console: ${n.problem}: ${n.line}`); }
  };

  const cut = dry && o.cutCfg ? cutWriter(o.cutCfg) : null;
  // A cut left from an earlier match would show the wrong player.
  cut?.(null);
  const agentLink: AgentLink = dry ? new DryLink(log, cut) : { get verified() { return link?.verified ?? false; }, send: (c) => sendRaw(c) };
  const history = new OverlayHistory(); const story = new StoryLog(); const bought = new ItemLog(); const fights = new FightLog(story); let held: readonly HeroFrame[] = [];
  const wins = new ObjectiveLog(); let readingWins = false;
  /** Once the broadcast is known and the roster check has passed. */
  const openWins = () => {
    if (!o.objectives || (!o.room && o.controlPort == null) || readingWins || !broadcastUrl || agent.gate) return;
    readingWins = true;
    void readObjectives({ apiUrl: o.stream.apiUrl, broadcastUrl, into: wins, signal: stop.signal, fetchImpl: o.stream.fetchImpl, log: (s) => log(`${wall()}  ${s}`) });
  };
  const agent = new SpectatorAgent({
    profile: o.profile, link: agentLink, targeting: o.targeting, anticipationSec: o.anticipationSec, plan: o.plan, onNote,
    onFrame: (f) => { history.add(f); story.add(f); bought.add(f); fights.add(f); held = f.heroes; },
    framing: o.framing, overview: o.overview,
    picture: o.picture ?? (o.playcast ? 'broadcast' : null),
    // A dry run prints each cut as its telemetry arrives; that's an assumption, so the broadcast check still applies.
    // Otherwise, until something measures the delay, cuts are timed on an estimate rather than held (sync.ts).
    clock: new PlaybackClock({ fixedLeadSec: o.leadSec, assumedLeadSec: dry ? 0 : null, estimate: !dry }),
  });
  const guard = o.thisPc && (o.thisPc.ids.length || o.thisPc.names.length) ? new PlayerGuard(o.thisPc) : null;
  if (guard) agent.gate = { reason: 'roster', note: "checking that none of this PC's Steam accounts plays in this match" };
  let refused: { who: string; why: 'player' | 'unknown team'; afterPass: boolean } | null = null;
  let quitByOperator = false;

  // The clean feed: asked for its old values once the console answers, set when they're in (or after 2 s), put back on
  // exit. Never while the camera may be in free cam, where changing HUD settings was reported to crash the game.
  const feed = new CleanFeed(sendRaw);
  let feedWanted = false;
  // A pending observer_restore.cfg is from a run that didn't put the clean feed back: the game may still hold its clean
  // values, so the file's values are the ones to put back (CleanFeed). A file without a state line is from before it had
  // one and may itself hold leftovers, so it isn't used.
  const savedFeed = (now: number): Map<string, string> | null => {
    if (!o.restoreCfg) return null;
    let text: string;
    try { text = readFileSync(o.restoreCfg, 'utf8'); } catch { return null; }
    const saved = parseRestoreCfg(text, feed.settings);
    if (saved.state === 'pending' && saved.values.size) {
      log(`${wall(now)}  clean feed: the last run didn't put its settings back (${o.restoreCfg}); where the game still shows the clean value, its saved value goes back on exit.`);
      return saved.values;
    }
    if (saved.state === 'unknown' && saved.values.size) log(`${wall(now)}  clean feed: ${o.restoreCfg} is from an older version and isn't used. If a run stopped without putting the clean feed back, check the values the game prints below.`);
    return null;
  };
  const feedTick = (now: number) => {
    if (feedWanted && feed.state === 'off' && link?.verified && !agent.freeCam && feed.start(now, savedFeed(now))) log(`${wall(now)}  clean feed: reading the current settings first, to put them back on exit`);
    const r = feed.tick(now);
    if (!r) return;
    log(`${wall(now)}  clean feed ON: ${feed.settings.map((x) => `${x.name} ${x.value}`).join(', ')}`);
    if (r.saved.length) log(`             ${r.saved.join(', ')}: the game showed the clean value, left by the last run, so on exit ${r.saved.length === 1 ? 'it goes' : 'they go'} back to the value that run saved.`);
    if (r.unread.length) log(`             The client didn't print ${r.unread.join(', ')}, so on exit ${r.unread.length === 1 ? 'it goes' : 'they go'} back to the game's default instead of the value before.`);
    const cfg = feed.restoreCfg()!;
    if (o.restoreCfg) {
      try { writeFileSync(o.restoreCfg, cfg); log(`             If the spectator stops before it can put them back, type exec ${RESTORE_CFG.replace(/\.cfg$/, '')} in the game's console (${o.restoreCfg}).`); }
      catch (e) { log(`             Couldn't write ${o.restoreCfg} (${(e as Error).message}). To put them back by hand: ${feed.restoreLine()}`); }
    } else log(`             To put them back by hand if the spectator stops first: ${feed.restoreLine()}`);
  };
  const feedOff = (why: string): boolean => {
    if (feed.state === 'reading') { feed.state = 'off'; return true; }
    if (feed.state !== 'on') return true;
    if (agent.freeCam) {
      log(`${wall()}  clean feed NOT put back ${why}: the camera may be in free cam, where changing HUD settings was reported to crash the game. Once it follows a hero, type exec ${RESTORE_CFG.replace(/\.cfg$/, '')} in the game's console${o.restoreCfg ? '' : ` (or: ${feed.restoreLine()})`}.`);
      return false;
    }
    const line = feed.restoreLine();
    if (!feed.restore()) { log(`${wall()}  clean feed NOT put back ${why}: ${notOpen()}. In the game's console: ${o.restoreCfg ? `exec ${RESTORE_CFG.replace(/\.cfg$/, '')}` : line}`); return false; }
    log(`${wall()}  clean feed off ${why}: ${line}`);
    // So the next run reads the game's values again instead of keeping these.
    if (o.restoreCfg) {
      try { writeFileSync(o.restoreCfg, feed.restoreCfg('put back')!); }
      catch (e) { log(`             Couldn't mark ${o.restoreCfg} as put back (${(e as Error).message}); the next run will keep its values where the game shows the clean ones.`); }
    }
    return true;
  };

  // Deadlock's own display, hidden while the overlay takes its place. Shown again on exit, with the same free cam rule.
  const display = new GameDisplay(sendRaw, !dry && o.hideDisplay === true);
  const displayTick = () => {
    const now = display.tick(!!link?.verified && !agent.freeCam);
    if (now) log(`${wall()}  Deadlock's own display ${now}${now === 'hidden' ? ` (minimap and abilities too). :gamehud on shows it again, and so does the end of this run. If the spectator is cut off first, type in the game's console: ${SHOW_DISPLAY}` : ''}`);
  };
  const displayBack = () => {
    display.hide = false; displayTick();
    if (display.state !== 'shown') log(`${wall()}  Deadlock's own display is STILL HIDDEN: ${agent.freeCam ? 'the camera may be in free cam, where changing HUD settings was reported to crash the game. Once it follows a hero' : `${notOpen()}. If the game is still open`}, type this in its console: ${SHOW_DISPLAY}`);
  };

  // OBS: fight clips from its replay buffer, timed to the picture (clips.ts), and its scenes. Like the console, it's left
  // alone until the roster check passes.
  let obsLogin: ObsLogin | null = o.obs ?? null;
  let obs: ObsClient | null = null;
  let autoClips = o.autoClips !== false;
  const clipList = clog.path.replace(/-console-(?=[^\\/]*$)/, '-clips-');
  const shortName = (c: number) => { const r = agent.hero(c); return r ? r.name ?? heroName(r.heroId) : `#${c}`; };
  const desk = new ClipDesk({
    minKills: o.clipKills ?? 2, name: shortName, log: (s) => log(`${wall()}  ${s}`),
    still: async () => obs?.still() ?? null,
    save: () => (obs ? obs.saveReplay() : Promise.reject(new Error('OBS is not connected'))),
    onSaved: (c, path) => appendFileSync(clipList, `${JSON.stringify({
      savedAt: new Date().toISOString(), gameTime: c.time, title: c.title, kind: c.kind, file: path, kills: c.kills, fightStartsSecBeforeEnd: c.fightSec,
      delayEstimated: c.estimated, heroes: Object.values(c.sides).flat().map((x) => ({ name: shortName(x), hero: heroName(agent.hero(x)?.heroId ?? null), team: agent.hero(x)?.team ?? null })),
    })}\n`),
  });
  // Instant replays (instantReplay.ts): a saved clip on stream, when a person asks for it.
  const replays = new ReplayDesk({
    obs: () => obs, log: (s) => log(`${wall()}  ${s}`),
    // The page is on this PC only, so an OBS on another one plays replays with the plain label.
    page: () => (room && obsLogin && onThisPc(obsLogin.address) ? room.replayPage : null),
  });
  const bufferSec = () => obs?.status.bufferSec ?? DEFAULT_BUFFER_SEC;
  const openObs = () => {
    if (obs || !obsLogin) return;
    obs = new ObsClient({ ...obsLogin, log: (s) => log(`${wall()}  ${s}`), onEvent: (type, data) => replays.event(type, data) });
    obs.start();
  };
  const setObs = (login: ObsLogin | null) => {
    if (replays.onAir && obs?.status.state === 'connected') throw new Error('A replay is on stream. Go back to live first.');
    replays.forget();
    obs?.stop(); obs = null; obsLogin = login;
    if (!login) log(`${wall()}  OBS: disconnected`);
    openObs();
    o.onObs?.(login);
  };
  /** Why fights aren't clipped by themselves now, or null when they are. */
  const clipsWait = (now: number): string | null => {
    if (!autoClips) return 'automatic clips are off';
    if (agent.picture === 'lobby') return "a lobby spectator slot runs ahead of telemetry, so fights can't be timed";
    const lead = agent.clock.lead(now);
    if (!lead || lead.source === 'assumed') return 'the picture delay is unknown';
    if (replays.onAir || room?.recapOn) return 'a replay is on stream';
    if (agent.status(now).paused) return 'the camera is paused, so what it shows is unknown';
    return null;
  };
  const clipMoment = (now: number) => {
    const estimated = agent.clock.lead(now)?.source === 'estimated';
    const s = agent.status(now);
    return {
      estimated,
      m: {
        slots: agent.run.slots, picture: s.clientTime, now, onAir: s.paused || replays.onAir || room?.recapOn ? null : s.onAir?.controller ?? null,
        // An estimate can be a few seconds off: saving later keeps the fight's end in.
        afterSec: o.profile.plan.aftermathSec + (estimated ? 4 : 1), bufferSec: obs?.status.bufferSec ?? null,
      },
    };
  };
  const clipTick = (now: number) => {
    if (!obs || agent.gate) return;
    replays.tick(now);
    if (room?.recapOn) replays.stillHides(now);
    const { m, estimated } = clipMoment(now);
    // While a replay is on stream nothing counts as seen; a fight after it waits until the buffer holds none of it.
    desk.tick(m, { auto: obs.status.buffer === 'active' && (replays.onAir || room?.recapOn || clipsWait(now) === null), estimated, hold: replays.cleanAt(now, bufferSec()) !== null });
  };
  const savedClip = (id: number) => {
    const c = desk.clips.find((x) => x.id === id); const path = desk.pathOf(id);
    if (!c || !path) throw new Error(c?.state === 'saving' ? `Clip #${id} is still being saved.` : `There is no saved clip #${id}.`);
    return { id, title: c.title, path, fightSec: c.fightSec, cleanSec: c.cleanSec, about: { time: c.time, team: c.team, heroId: c.star === null ? null : agent.hero(c.star)?.heroId ?? null } };
  };
  /** The fight a saved clip shows, for its Team fight scene. */
  const fightOf = (c: Clip) => (desk.pathOf(c.id) === null ? null : room?.fightOf(c.killsAt) ?? null);
  /** `fight`: its Team fight scene comes after the clip. */
  const playReplay = async (ids: number[], slow: boolean, fight: number | null = null) => {
    const after = fight === null ? null : () => room!.showFight(fight);
    const clips = ids.map((id) => ({ ...savedClip(id), slow }));
    // After the match no fight is on camera.
    if (keeping) return replays.play(clips, undefined, after);
    const now = Date.now(); const { m, estimated } = clipMoment(now);
    const auto = obs?.status.buffer === 'active' && clipsWait(now) === null;
    return replays.play(clips,
      () => desk.cut({ ...m, now: Date.now() }, { auto, estimated, hold: replays.dirty(Date.now(), bufferSec()) }), after);
  };
  const lastClip = () => desk.clips.find((c) => desk.pathOf(c.id) !== null);
  // The reel: saved clips to play in a row, in the order the host chose.
  let reel: number[] = [];
  const reelNow = () => (reel = reel.filter((id) => desk.pathOf(id) !== null));
  const reelState = () => { const clips = reelNow().map((id) => desk.clips.find((c) => c.id === id)!); return { clips: clips.map(({ id, title, time }) => ({ id, title, time })), takes: clips.reduce((n, c) => n + replayTakes(c, bufferSec()), 0) }; };
  const reelLine = () => (reelNow().length ? `reel: ${reel.map((id) => `#${id}`).join(', ')}` : 'The reel is empty. Add clips with :reel add <clip number>,  :reel top  or  :reel all');
  /** `:replay`, `:reel` and `:scene`, which also work on this match's clips after it. */
  const obsCommand = (name: string, arg: string, line: string, out: (s: string) => void): boolean => {
    const failed = (e: Error) => log(`${wall()}  REPLAY  ${e.message}`);
    switch (name) {
      case 'replay': {
        if (arg === 'setup') { out(`${wall()}  replays: making the replay scene in OBS`); replays.setup().then(() => log(`${wall()}  replays: ready`), failed); return true; }
        if (arg === 'back') { replays.back().catch(failed); out(`${wall()}  replay: back to live`); return true; }
        const which = /^(last|#?\d+)( slow| fight)?$/.exec(arg);
        const withFight = which?.[2] === ' fight';
        const id = which?.[1] === 'last' ? (withFight ? desk.clips.find((c) => fightOf(c) !== null) : lastClip())?.id : which ? Number(which[1]!.replace('#', '')) : undefined;
        if (id === undefined) { out(withFight ? 'No saved clip shows a fight of three kills or more that is over on stream.' : which ? 'No clip has been saved yet.' : 'usage: :replay <clip number>  or  :replay last  (add slow for half speed, or fight for its Team fight scene after it)  or  :replay back  or  :replay setup'); return true; }
        const clip = desk.clips.find((c) => c.id === id); const fight = withFight && clip ? fightOf(clip) : null;
        if (withFight && fight === null) { out(clip ? `Clip #${id} shows no fight of three kills or more that is over on stream.` : `There is no saved clip #${id}.`); return true; }
        out(`${wall()}  replay: opening clip #${id}${withFight ? ', then its Team fight scene' : which![2] ? ' at half speed' : ''}`);
        playReplay([id], which![2] === ' slow', fight).catch(failed);
        return true;
      }
      case 'reel': {
        const m = /^(add|remove|up|down) #?(\d+)$/.exec(arg); const id = Number(m?.[2]); const at = reelNow().indexOf(id);
        if (arg === 'play' || arg === 'play slow') {
          if (!reel.length) { out(reelLine()); return true; }
          out(`${wall()}  reel: opening ${reel.length} clip${reel.length === 1 ? '' : 's'}${arg === 'play' ? '' : ' at half speed'}`);
          playReplay([...reel], arg !== 'play').catch(failed);
          return true;
        }
        if (arg === 'all') reel = desk.clips.filter((c) => desk.pathOf(c.id) !== null).map((c) => c.id).reverse();
        else if (/^top( [1-9]\d?)?$/.test(arg)) {
          const best = topPlays(desk.clips.filter((c) => desk.pathOf(c.id) !== null), Number(arg.slice(4)) || undefined);
          if (!best.length) { out('No saved clip has a kill in it yet.'); return true; }
          reel = best.map((c) => c.id);
        } else if (arg === 'clear') reel = [];
        else if (m?.[1] === 'add') { try { savedClip(id); } catch (e) { out((e as Error).message); return true; } if (at < 0) reel.push(id); }
        else if (m && at < 0) { out(`Clip #${id} is not in the reel.`); return true; }
        else if (m?.[1] === 'remove') reel.splice(at, 1);
        else if (m) { const to = at + (m[1] === 'up' ? -1 : 1); if (to >= 0 && to < reel.length) { reel.splice(at, 1); reel.splice(to, 0, id); } }
        else if (arg) { out('usage: :reel add|remove|up|down <clip number>  or  :reel top [how many]  or  :reel all  or  :reel clear  or  :reel play [slow]'); return true; }
        out(reelLine());
        return true;
      }
      case 'scene': {
        const scenes = obs?.status.scenes ?? [];
        // The rest of the line as typed: a scene's name may hold several spaces in a row.
        const scene = line.slice(line.indexOf('scene') + 5).trim();
        if (!obs || obs.status.state !== 'connected') { out('OBS is not connected.'); return true; }
        if (!scenes.includes(scene)) { out(`${scene ? `OBS has no scene "${scene}"` : 'usage: :scene <name>'}. Scenes: ${scenes.join(', ') || 'none'}`); return true; }
        obs.setScene(scene).then(() => log(`${wall()}  OBS scene: ${scene}`), (e: Error) => log(`${wall()}  OBS scene not changed: ${e.message}`));
        return true;
      }
      default: return false;
    }
  };
  /** Before a replay: how long nothing happens in the picture, and how long the newest replay takes. */
  const quiet = (now: number) => {
    const s = agent.status(now); const last = lastClip();
    // In a game pause game time stands still: what telemetry knows of the rest of it is quiet as well.
    const still = s.lead && s.edge !== null && s.clientTime !== null && agent.clock.shown(now)!.pausedSec !== null ? Math.max(0, s.lead.sec - (s.edge - s.clientTime)) : 0;
    const q = agent.picture === 'lobby' ? null : quietFor(upcomingFights(agent.run.slots, s.clientTime).map((f) => ({ startsIn: f.startsIn + still })), s.clientTime, s.edge === null ? null : s.edge + still, s.lead?.source ?? null);
    return q && { ...q, takes: last ? replayTakes(last, bufferSec()) : null };
  };
  const obsState = (now: number) => ({
    ...(obs ? obs.status : { state: 'off' as const, note: '', buffer: null, bufferSec: null, bufferNextSec: null, scene: null, scenes: [] }),
    address: obsLogin?.address ?? null, autoClips, waiting: clipsWait(now), clips: desk.clips.slice(0, 20).map((c) => ({ ...c, fight: fightOf(c) !== null, takes: replayTakes(c, bufferSec()) })), replay: { ...replays.view(now), quiet: keeping ? null : quiet(now) }, reel: reelState(),
  });
  /** What the room keeps between matches: OBS and this match's clips, for a reel in the break. The next match ends it. */
  const keepClips = (room: Room): RoomKept => {
    const timer = setInterval(() => replays.tick(Date.now()), 100).unref();
    const roster = agent.run.rosterEntries().map((r) => ({ controller: r.controller, slot: r.slot, name: r.name, heroId: r.heroId, hero: heroName(r.heroId), team: r.team }));
    keeping = room;
    return {
      state: () => ({ roster, obs: { ...obsState(Date.now()), autoClips: false, waiting: null } }),
      clipPicture: (id) => desk.pictureOf(id),
      command: (line) => {
        const said: string[] = []; const [, name = '', arg = ''] = /^:?(\S*)\s*(.*)$/.exec(line) ?? [];
        return obsCommand(name.toLowerCase(), arg.trim().replace(/\s+/g, ' '), line, (s) => { said.push(s); print(s); }) ? said : ['No match is being observed right now. Only :replay, :reel and :scene work.'];
      },
      close: async () => { await replays.close(); clearInterval(timer); obs?.stop(); keeping = null; },
    };
  };

  // The stream overlay (overlay.ts): what the picture has reached, for a browser source in OBS.
  const pieces: OverlaySwitches = { teamBar: o.overlay?.teamBar ?? true, card: o.overlay?.card ?? true, popups: o.overlay?.popups ?? true, items: o.overlay?.items ?? true, fights: o.overlay?.fights ?? true, feed: o.overlay?.feed ?? true, map: o.overlay?.map ?? true };
  const overlayInput = (now: number): OverlayInput => {
    const s = agent.status(now);
    // The card needs to know whose view it is: not while a person has the camera, in free cam, or with the console gone.
    const known = !s.paused && !agent.freeCam && s.hold?.reason !== 'link' && s.onAir?.view !== 'overview';
    return {
      gated: agent.gate !== null, lobby: agent.picture === 'lobby', clientTime: s.clientTime, source: s.lead?.source ?? null, shown: (back) => agent.clock.shown(now, back),
      unsure: agent.clock.pictureUnsure(now) || agent.clock.trimmed(now) !== 0,
      coarse: s.lead?.source === 'playback' && agent.clock.pictureCoarse,
      stopped: agent.pictureStopped(now), stale: agent.run.isStale(now), onAir: known ? s.onAir?.controller ?? null : null,
    };
  };
  const art = o.room?.art ?? gameArt(o.stream.apiUrl);
  // Every item's picture is fetched while an overlay is open, before a screen needs it.
  const scoreAt = (t: number) => matchScore(history, wins, t, heroName, story, { log: bought, catalog: art }, fights, (tick) => agent.clock.timeOfTick(tick));
  const pauses = new PauseWatch(); const shownNow = (i: OverlayInput) => { const s = overlayShown(i); return s && pauses.see(s); };
  /** A pause's numbers stand still, so they are made once. */
  let paused: { at: number; stats: PauseStats | null } | null = null;
  const pausedStats = (t: number) => {
    if (paused?.at === t) return paused.stats;
    // As if the match were over: a fight that the pause interrupted counts.
    const s = scoreAt(t); const m = s && history.at(t);
    const last = m && fightsAt(fights, { time: m.time, ended: true, players: m.heroes.map((h) => ({ controller: h.controller, team: h.team, name: h.name, heroId: h.heroId, hero: h.heroId === null ? null : heroName(h.heroId) })) }).at(-1);
    paused = { at: t, stats: s && pauseStats(s, last ?? null) };
    return paused.stats;
  };
  /** Whether the pause goes on for long enough to read its numbers, as far as telemetry knows: it runs ahead of the picture. */
  const lasts = (i: OverlayInput, sec: number) => {
    const more = PAUSE_STATS_SEC + PAUSE_READ_SEC - sec;
    return more <= 0 || overlayShown({ ...i, shown: (back) => i.shown!(back - more) })?.pausedSec != null;
  };
  const overlayNow = () => {
    for (const h of held) art.warm(h.stats.items);
    const i = overlayInput(Date.now()); const at = shownNow(i);
    return overlayView(at && history.at(at.time), i.onAir, pieces, heroName, art, wins, bought, fights, at && at.pausedSec !== null ? { sec: at.pausedSec, stats: () => (lasts(i, at.pausedSec!) ? pausedStats(at.time) : null) } : null);
  };
  // The score the picture has reached. Not hidden once telemetry stops: at a match's end the picture is still behind it.
  const scoreInput = (now: number) => ({ ...overlayInput(now), stale: false });
  const scoreNow = (now: number) => { const at = shownNow(scoreInput(now)); const s = at && scoreAt(at.time); return s && { ...s, pausedSec: at.pausedSec }; };
  /** After the match: the score as the picture plays on to the end, timed from here, as its clock is gone by then. */
  const scoreAfter = () => {
    const end = history.end; const i = scoreInput(Date.now()); const from = overlayTime(i); const at = Date.now();
    if (end === null || i.gated) return null;
    return (now: number) => {
      const t = from === null ? end : Math.min(end, from + (now - at) / 1000);
      const s = scoreAt(t);
      // Where the picture is isn't known: the score is there, but no winner is suggested.
      return s && { ...s, ended: s.ended || t >= end, winner: from === null && !i.lobby ? null : s.winner };
    };
  };
  const overlayState = (now: number) => {
    const i = overlayInput(now); const why = overlayHidden(i);
    return { ...pieces, hidden: why ?? (overlayMoment(history, i) ? null : "there is no telemetry for the picture's moment yet"), estimated: i.source === 'estimated' };
  };

  // With a roster check, the client's console is left alone until it passes: nothing reaches a game this PC may play.
  const openConsole = () => {
    if (dry || link) return;
    link = new NetconLink({
      host: o.host, port: o.port!, allowRemote: o.allowRemote,
      onLine: (line, at) => { clog.write('out', line); agent.consoleLine(line, at); feed.line(line); },
      onSend: (cmd) => { if (!cmd.startsWith('echo dbd-observer-') && !agentCommand(cmd)) clog.write('cmd', cmd); },
      onState: (s: NetconState, note) => {
        clog.write('info', `netcon ${s}: ${note}`);
        log(`${wall()}  console ${s}: ${note}`);
        if (s !== 'verified') return;
        // Valve's own autodirector (`spec_autodirector`, on by default in Source games) could move the camera between
        // our cuts; `spec_player` is not known to turn it off (inference, untested in Deadlock), so turn it off after
        // every connect.
        sendRaw('spec_autodirector 0');
        if (o.tvDebug) sendRaw('tv_debug 1');
        if (o.playcast && !playcastSent) playcast();
        if (o.cleanFeed) { feedWanted = true; feedTick(Date.now()); }
        display.reconnected(); displayTick();
      },
    });
    link.start();
  };
  if (!guard) { openConsole(); openObs(); openWins(); }

  log([
    `Smart Observer spectator. Profile "${o.profile.name}"${o.profile.untuned ? ' (UNTUNED: placeholder numbers until tuned on real recordings)' : ''}.`,
    dry
      ? `DRY RUN: no game console, so commands are printed, never sent.${cut
        ? ` Each cut is also written to ${o.cutCfg}: with the numpad binds loaded in the game (type exec observer in its console once), press ${CUT_KEY.label} on each cut.`
        : o.targeting.by === 'topbar' ? ` With the numpad binds loaded in the game (${KEYBINDS_CFG}: type exec observer in its console once), press the key printed with each cut.` : ''}`
      : `Client console: netcon ${o.host}:${o.port}${guard ? ', opened once the roster check passes' : ''}. Commands are held until it answers a check (Deadlock opens it only when started with -insecure -netconport ${o.port}).`,
    `Targeting: ${targetingText(o.targeting)}.${o.targeting.by === 'entity' ? ' Checked on one match (gate G4).' : ' Unverified (gate G4).'} If the camera shows a different player than the one named ON AIR, type :target entity, topbar or name (or :offset 1 or -1).`,
    guard
      ? `This PC's Steam accounts (${o.thisPc!.names.join(', ') || `${o.thisPc!.ids.length} account(s)`}): nothing is shown or sent until the roster shows none of them plays in this match.`
      : "This PC's Steam accounts weren't found, so nothing checks that this PC isn't playing in the match. Only spectate matches this PC doesn't play.",
    `Picture delay: ${o.leadSec !== null ? `${o.leadSec} s (--lead)` : dry ? 'assumed 0 s (dry run: each cut is printed as its telemetry arrives)' : 'measured from the client\'s playback ticks if it prints them, otherwise press Enter when a kill appears on screen; until then, cuts are timed on an estimate from the broadcast\'s /sync answers'}. Cuts arrive ${o.anticipationSec} s before the action.${o.plan ? ` With telemetry at least ${o.profile.plan.minLeadSec} s ahead of the picture, the lookahead planner cuts instead (off with --no-plan, or "plan": false in observer-settings.json).` : ''}`,
    `Picture: ${pictureText(agent.picture)}. ${agent.picture === 'lobby'
      ? "Cuts are held: a lobby spectator slot runs ahead of Valve's broadcast, which telemetry comes from, so each cut would come after the action. :take still works."
      : "Cuts are held while the broadcast's /sync shows telemetry behind where it starts a viewer (each cut would come late)."}`,
    ...p3Lines(o),
    '', SPECTATE_KEYS, '', `Console log: ${clog.path}`,
  ].join('\n'));

  // The operator's cue (:cue, the control room's Follow): a coming fight, taken when it reaches the picture (less the
  // planner's lead-in) and handed back to the director once it has left the picture (upcoming.ts).
  let cue: Cue | null = null;
  const cueTick = (now: number) => {
    if (!cue || agent.gate) return;
    const c = cue; const ct = agent.clock.clientTime(now);
    const step = cueStep(c, agent.run.slots, ct, { leadInSec: o.profile.plan.leadInSec, afterSec: o.profile.plan.aftermathSec });
    c.heldAt = cueHeldAt(c, agent.run.slots, ct);
    if (step.kind === 'wait') return;
    if (step.kind === 'drop') { cue = null; log(`${wall(now)}  cue dropped: ${step.why}`); return; }
    if (step.kind === 'take') {
      try { agent.command({ kind: 'take', target: step.target }, now); c.taken = step.target; log(`${wall(now)}  CUE  fight ${c.fight} reaches the picture: ${label(step.target)}`); }
      catch (e) { cue = null; log(`${wall(now)}  cue dropped: ${(e as Error).message}`); }
      return;
    }
    cue = null;
    agent.command({ kind: 'release' }, now);
    log(`${wall(now)}  CUE  fight ${c.fight} ${step.why === 'ended' ? 'is over' : 'has left the picture'}: back to the director`);
  };
  const timer = setInterval(() => { agent.tick(); feedTick(Date.now()); displayTick(); cueTick(Date.now()); clipTick(Date.now()); }, 100);
  const playbackLog = !dry && o.gameLog && LOCAL_HOSTS.has(o.host)
    ? new PlaybackLog(o.gameLog, () => o.stream.matchId ?? (broadcastUrl ? broadcastMatchId(broadcastUrl) : null)) : null;
  const pollLog = () => {
    if (!playbackLog || agent.gate) return;
    void playbackLog.poll().then((lines) => { for (const l of lines) agent.logLine(l.line, l.at); });
  };
  const logTimer = playbackLog ? setInterval(pollLog, 1000) : null;
  const statusTimer = setInterval(() => {
    const s = agent.status();
    log(`${wall()}  [status] ${s.hold ? `holding (${s.hold.reason})` : 'driving'} · on air ${s.onAir ? label(s.onAir.controller) : 'nothing yet'} · picture delay ${s.lead ? `${secs(s.lead.sec)} (${DELAY_WORD[s.lead.source]})` : 'unknown'} · telemetry ${s.edge === null ? 'none yet' : gameClock(s.edge)}${s.broadcast ? ` · ${gapText(s.broadcast)}` : ''}${o.feedNote ? ` · ${o.feedNote(false)}` : ''} · ${s.sent} cuts${s.framed || s.overviews ? ` (+${s.framed} framing, ${s.overviews} overview lines)` : ''}`);
  }, 30_000);
  const summary = (): RunSummary => {
    const at = Date.now();
    const s = agent.status(at);
    const r = s.onAir ? agent.hero(s.onAir.controller) : null;
    return {
      match: o.stream.matchId ?? null, dry, picture: agent.picture,
      camera: agent.gate ? 'checking' : s.paused ? 'paused' : s.hold ? 'holding' : 'driving',
      hold: agent.gate ? { ...agent.gate } : s.hold ? { reason: s.hold.reason, note: s.hold.note } : null,
      onAir: s.onAir ? {
        name: r?.name ?? null, hero: r ? heroName(r.heroId) : `controller ${s.onAir.controller}`,
        team: r?.team === 2 ? 'Amber' : r?.team === 3 ? 'Sapphire' : null, slot: r?.slot ?? null, at: s.onAir.at,
      } : null,
      aheadSec: s.broadcast ? Math.round(-s.broadcast.joinSec * 10) / 10 : null,
      cuts: s.sent,
    };
  };
  const summaryTimer = o.onSummary ? setInterval(() => o.onSummary!(summary()), 1000) : null;
  const broadcastLine = (g: BroadcastGap | null) => (g
    ? `${gapText(g)} (${g.samples} /sync answer${g.samples === 1 ? '' : 's'})`
    : broadcastUrl && o.stream.syncPoll ? 'no recent /sync answer' : 'not checked (no broadcast address to poll /sync)');

  const status = () => {
    if (agent.gate) return `holding (${agent.gate.reason}): ${agent.gate.note}`;
    const s = agent.status(); const d = s.director;
    return [
      `on air     ${s.onAir ? `${label(s.onAir.controller)} (${s.onAir.command}, ${secs((Date.now() - s.onAir.at) / 1000)} ago)` : 'nothing sent yet'}`,
      `director   ${d ? `${d.mode} · ${d.action} · ${d.why}${d.shot ? ` · wants ${label(d.shot.target)}` : ''}` : 'no decision yet'}`,
      `picture    ${pictureText(s.picture)} · delay ${s.lead ? `${secs(s.lead.sec)} ${s.lead.source === 'assumed' ? '(assumed)' : s.lead.source === 'estimated' ? `(ESTIMATED: ${agent.clock.estimated(Date.now())?.basis ?? '?'})` : `from ${s.lead.source} (${s.lead.samples} sample${s.lead.samples === 1 ? '' : 's'})`}` : 'unknown'} · showing ${s.clientTime === null ? '?' : gameClock(s.clientTime)} · telemetry at ${s.edge === null ? '?' : gameClock(s.edge)}`,
      `broadcast  ${broadcastLine(s.broadcast)}`,
      ...(o.feedNote ? [`download   ${o.feedNote(true)}`] : []),
      `camera     ${s.hold ? `holding (${s.hold.reason}): ${s.hold.note}` : 'driving'} · ${s.queued} decision(s) waiting for the picture · ${s.sent} cuts sent${s.onAir ? ` · ${s.onAir.view === 'hero' ? 'zoom not set by the spectator' : `${s.onAir.view} view`}` : ''}`,
      `framing    ${[o.framing ? 'close/far by dolly (--framing)' : null, o.overview ? 'overviews of big fights (--overview)' : null].filter(Boolean).join(', ') || 'off'} · ${s.framed} framing line(s), ${s.overviews} overview(s) · clean feed ${feed.state}`,
      `obs        ${obs ? `${obs.status.state}${obs.status.note ? ` (${obs.status.note})` : ''} · replay buffer ${obs.status.buffer ?? 'unknown'}${obs.status.bufferSec === null ? '' : ` (${obs.status.bufferSec} s${obs.status.bufferNextSec === null ? '' : `; ${obs.status.bufferNextSec} s once restarted in OBS`})`} · ${desk.clips.filter((c) => c.state === 'saved').length} clip(s) saved · ${clipsWait(Date.now()) ?? 'fights on camera are clipped'}` : 'not connected'}`,
      `console    ${dry ? 'dry run' : link ? `${link.state}: ${link.note}` : 'not opened until the roster check passes'} · targeting ${targetingText(agent.targeting)}`,
    ].join('\n');
  };
  const roster = () => {
    const rows = agent.run.rosterEntries();
    return rows.length ? rows.map((r) => `  slot ${String(r.slot ?? '?').padStart(2)}  entity ${String(r.controller).padStart(2)}  ${(r.name ?? '?').padEnd(20)} ${heroName(r.heroId).padEnd(14)} ${r.team === 2 ? 'Amber' : r.team === 3 ? 'Sapphire' : r.team}`).join('\n') : 'no heroes yet';
  };
  const findHero = (q: string) => {
    const rows = agent.run.rosterEntries();
    if (/^\d+$/.test(q)) return rows.find((r) => r.slot === Number(q));
    // `#12`: by controller, for heroes with no slot or name yet (the control room uses it).
    if (/^#\d+$/.test(q)) return rows.find((r) => r.controller === Number(q.slice(1)));
    const lq = q.toLowerCase();
    return rows.find((r) => r.name?.toLowerCase() === lq) ?? rows.find((r) => r.name?.toLowerCase().includes(lq) || heroName(r.heroId).toLowerCase().includes(lq));
  };

  const tty = !o.input && !o.log && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const rl = createInterface(tty
    ? { input: process.stdin, output: process.stdout, terminal: true, prompt: '> ' }
    : { input: o.input ?? process.stdin });
  if (tty) {
    typing = rl;
    // readline now takes Ctrl+C itself, so it's passed on to the CLI's stop handler (or stops the run when there's none).
    rl.on('SIGINT', () => {
      if (process.listenerCount('SIGINT') > 0) process.emit('SIGINT');
      else { quitByOperator = true; stop.abort(); }
    });
    rl.prompt();
  }
  /**
   * Runs one command line, typed in the terminal or sent to the control API (control.ts), and prints its answer through
   * `out`. The control API can't send raw console commands (!): only the terminal can.
   */
  const execute = (line: string, out: (s: string) => void, from: 'terminal' | 'control') => {
    try {
      // While the roster is being checked (or this PC was found in it), only :quit, :status and :help answer.
      if (agent.gate && !/^:(quit|q|status|help)$/.test(line)) { out(status()); return; }
      if (!line && from === 'control') { out('An empty line does nothing here: :mark marks a kill on screen.'); return; }
      if (!line || line === ':mark') {
        // Logged either way: `analyze --probe` matches marks afterwards, with all the telemetry in hand.
        const r = agent.mark(); clog.write('mark', 'kill');
        if (r && 'refused' in r) { out(`${wall()}  mark not taken: ${r.refused}`); return; }
        out(r ? `${wall()}  mark: kill at ${gameClock(r.killTime)} is on screen, so the picture is ${secs(r.leadSec)} behind telemetry (now ${secs(agent.clock.lead(Date.now())?.sec)})` : `${wall()}  mark: no kill received in the last 30 s to match it to`);
        return;
      }
      if (line.startsWith('!')) {
        if (from === 'control') { out('Raw console commands (!) are taken from the terminal only.'); return; }
        const cmd = line.slice(1).trim();
        const ok = !dry && sendRaw(cmd);
        // The console log leaves the agent's own commands to its notes, so a typed one is written here.
        if (ok && agentCommand(cmd)) clog.write('cmd', cmd);
        out(dry ? 'dry run: no console' : ok ? `${wall()}  sent: ${cmd}` : `${wall()}  not sent: ${notOpen()}`);
        return;
      }
      if (!line.startsWith(':')) { out('Commands start with ":" (or "!" for a raw console command). :help lists them.'); return; }
      const [cmd, ...args] = line.slice(1).split(/\s+/); const arg = args.join(' ');
      // A camera command of the operator's own replaces a cue.
      if (cue && (cmd === 'take' || cmd === 'release' || cmd === 'lock' || cmd === 'unlock' || cmd === 'pause')) { cue = null; out(`${wall()}  cue cancelled`); }
      switch (cmd) {
        case 'pause': agent.pause(); break;
        case 'resume': agent.resume(); break;
        case 'lock': case 'unlock': case 'release': agent.command({ kind: cmd as 'lock' | 'unlock' | 'release' }); out(`${wall()}  ${cmd}`); break;
        case 'take': {
          const h = arg ? findHero(arg) : undefined;
          if (!h) { out(`No hero matches "${arg}". :roster lists them.`); break; }
          agent.command({ kind: 'take', target: h.controller }); out(`${wall()}  take: ${label(h.controller)} until :release`); break;
        }
        case 'lead': {
          if (arg === 'auto' || arg === 'off') { agent.setLead(null); out('Picture delay: back to console ticks or Enter marks.'); break; }
          const v = Number(arg);
          if (!arg || !Number.isFinite(v)) { out('usage: :lead <seconds> (or :lead auto)'); break; }
          agent.setLead(v); out(`Picture delay set to ${v} s.`); break;
        }
        case 'cuts': {
          const m = /^(?:(late|early)(?:\s+(\d+(?:\.\d+)?))?|reset)$/.exec(arg);
          if (!m) { out('usage: :cuts late  or  :cuts early  (add the seconds, e.g. :cuts late 2)  or  :cuts reset'); break; }
          if (!agent.clock.lead(Date.now())) { out('The picture delay is unknown, so there is nothing to correct: :mark or :lead <sec> sets it.'); break; }
          // Late cuts: the picture is closer to the telemetry than the clock thinks.
          const r = agent.nudge(m[1] ? (m[1] === 'late' ? -1 : 1) * Number(m[2] ?? 1) : null);
          out(`${wall()}  cuts ${r === null || r === 0 ? 'back on the clock\'s own timing' : `now come ${secs(Math.abs(r))} ${r < 0 ? 'earlier' : 'later'} than the clock's own timing`}`);
          break;
        }
        case 'stay': {
          if (arg !== 'on' && arg !== 'off') { out('usage: :stay on  or  :stay off  (with a take or the lock: keep the camera on the hero while they are dead)'); break; }
          out(agent.setStay(arg === 'on') ? `${wall()}  stay ${arg}: ${arg === 'on' ? 'the camera stays on your hero if they die' : 'if your hero dies, the director has the camera until they respawn'}` : 'Take or lock a hero first.');
          break;
        }
        case 'offset': case 'target': {
          const cur = agent.targeting;
          const offset = cur.by === 'name' ? 0 : cur.offset;
          const t: Targeting | null = cmd === 'target'
            ? (arg === 'name' ? { by: 'name' } : arg === 'entity' || arg === 'topbar' ? { by: arg, offset } : null)
            // An offset keeps the entity or top bar targeting it corrects (name targeting goes back to entity indexes).
            : (/^[+-]?\d{1,2}$/.test(arg) ? { by: cur.by === 'topbar' ? 'topbar' : 'entity', offset: Number(arg) } : null);
          if (!t) { out(cmd === 'target' ? 'usage: :target entity  or  :target topbar  or  :target name' : 'usage: :offset <whole number>, e.g. :offset 1 or :offset -1'); break; }
          agent.setTargeting(t);
          const kept = o.onTargeting?.(t);
          out(`${wall()}  targeting: ${targetingText(t)}${kept ? ` (${kept})` : ''}`);
          break;
        }
        case 'watch': {
          const p: Picture | null = arg === 'broadcast' || arg === 'lobby' ? arg : null;
          if (!p) { out('usage: :watch broadcast  (playcast or the Watch tab)  or  :watch lobby  (a lobby spectator slot)'); break; }
          agent.setPicture(p); out(`${wall()}  picture: ${pictureText(p)}`); break;
        }
        case 'frame': {
          if (arg !== 'close' && arg !== 'far') { out('usage: :frame close  or  :frame far'); break; }
          const r = agent.frameNow(arg);
          if ('refused' in r) out(`${wall()}  not framed: ${r.refused}`);
          else if (arg === 'far') out(`${wall()}  far view doesn't turn with the player: :frame close, or the next cut, puts the camera behind them again`);
          break;
        }
        case 'overview': {
          const r = agent.overviewNow();
          if ('refused' in r) out(`${wall()}  no overview: ${r.refused}`);
          break;
        }
        case 'cleanfeed': {
          if (arg === 'on') {
            if (dry) { out(`dry run: no console. The clean feed would set ${feed.settings.map((x) => `${x.name} ${x.value}`).join('; ')}`); break; }
            feedWanted = true;
            if (feed.state !== 'off') out(`clean feed is already ${feed.state}`);
            else if (agent.freeCam) out('clean feed waits until the camera follows a hero again (HUD changes in free cam were reported to crash the game)');
            feedTick(Date.now());
          } else if (arg === 'off') { feedWanted = false; feedOff('(:cleanfeed off)'); }
          else out(`usage: :cleanfeed on  or  :cleanfeed off (now ${feed.state})`);
          break;
        }
        case 'cue': {
          if (arg === 'off') {
            if (!cue) { out('No cue.'); break; }
            const was = cue; cue = null;
            if (was.taken !== null) agent.command({ kind: 'release' });
            out(`${wall()}  cue off${was.taken !== null ? ': back to the director' : ''}`);
            break;
          }
          const id = Number(arg);
          const f = Number.isInteger(id) ? upcomingFights(agent.run.slots, agent.clock.clientTime(Date.now()), Infinity).find((x) => x.id === id) : undefined;
          if (!f) { out(arg ? `No fight ${arg} between the picture and the newest telemetry. The control room lists them.` : 'usage: :cue <fight number>  or  :cue off'); break; }
          cue = { fight: id, taken: null, heldAt: null };
          out(`${wall()}  cue: fight ${id} ${f.onScreen ? 'is on screen' : `reaches the picture in ${secs(f.startsIn)}`}; the camera goes to it then, and back to the director after`);
          cueTick(Date.now());
          break;
        }
        case 'clip': {
          if (!obs) { out('OBS is not connected, so there is nothing to save a clip from (the control room connects it).'); break; }
          if (replays.onAir || room?.recapOn) { out('A replay is on stream, so a clip would only show that again.'); break; }
          const { m, estimated } = clipMoment(Date.now());
          const c = desk.now(arg.slice(0, 80), m, estimated, replays.cleanAt(m.now, bufferSec()) === null ? null : replays.sinceSec(m.now));
          out(`${wall()}  clip #${c.id}: saving ${c.title}`);
          break;
        }
        case 'clips': {
          if (arg === 'auto on' || arg === 'auto off') { autoClips = arg === 'auto on'; o.onAutoClips?.(autoClips); out(`${wall()}  automatic clips ${autoClips ? 'on' : 'off'}`); break; }
          if (arg) { out('usage: :clips  or  :clips auto on  or  :clips auto off'); break; }
          out(desk.clips.length ? desk.clips.map((c) => `  #${c.id}  ${c.time === null ? '?' : gameClock(c.time)}  ${c.title}  ${c.state === 'saved' ? c.file ?? 'saved' : c.state === 'failed' ? `not saved: ${c.note}` : 'saving'}`).join('\n') : 'No clips yet.');
          break;
        }
        case 'gamehud': {
          if (arg !== 'on' && arg !== 'off') { out(`usage: :gamehud on  or  :gamehud off (now ${display.hide ? 'off' : 'on'})`); break; }
          if (dry) { out("dry run: no console, so Deadlock's own display stays as it is"); break; }
          // On always sends, whatever this run believes: an earlier run may have been cut off with the display hidden.
          if (arg === 'on') display.state = 'unknown';
          display.hide = arg === 'off'; o.onHideDisplay?.(display.hide);
          if (agent.freeCam) out("Deadlock's own display changes once the camera follows a hero again (HUD changes in free cam were reported to crash the game)");
          displayTick();
          break;
        }
        case 'overlay': {
          const m = /^(bar|card|popups|items|fights|feed|map) (on|off)$/.exec(arg); const is = (on: boolean) => (on ? 'on' : 'off');
          if (!m) { out(`usage: :overlay bar on|off, :overlay card on|off, :overlay popups on|off, :overlay items on|off, :overlay fights on|off, :overlay feed on|off  or  :overlay map on|off (now: team bar ${is(pieces.teamBar)}, player card ${is(pieces.card)}, pop-ups ${is(pieces.popups)}, item pop-ups ${is(pieces.items)}, fight recap ${is(pieces.fights)}, kill feed ${is(pieces.feed)}, minimap ${is(pieces.map)})`); break; }
          const [piece, title] = ({ bar: ['teamBar', 'team bar'], card: ['card', 'player card'], popups: ['popups', 'pop-ups'], items: ['items', 'item pop-ups'], fights: ['fights', 'fight recap'], feed: ['feed', 'kill feed'], map: ['map', 'minimap'] } as const)[m[1] as 'bar' | 'card' | 'popups' | 'items' | 'fights' | 'feed' | 'map'];
          pieces[piece] = m[2] === 'on';
          o.onOverlay?.({ ...pieces });
          out(`${wall()}  overlay: ${title} ${m[2]}`);
          break;
        }
        case 'replay': case 'reel': case 'scene': obsCommand(cmd, arg, line, out); break;
        case 'status': out(status()); break;
        case 'roster': out(guard && !guard.passed ? 'The roster is shown once the check that this PC doesn\'t play in the match passes.' : roster()); break;
        case 'playcast': playcast(); break;
        case 'help': out(SPECTATE_KEYS); break;
        case 'quit': case 'q': quitByOperator = true; stop.abort(); break;
        default: out(`Unknown command :${cmd ?? ''}. :help lists them.`);
      }
    } catch (e) { out(`${wall()}  ${(e as Error).message}`); }
  };
  // Closing stdin doesn't stop it, so it can run unattended; :quit and Ctrl+C do.
  rl.on('line', (raw) => { execute(raw.trim(), log, 'terminal'); typing?.prompt(); });

  // The control API's view of the session. While the roster is being checked it shows only that, as the terminal does.
  // It holds telemetry ahead of the picture (who the director wants next): for staff screens on this PC only.
  const controlState = () => {
    const at = Date.now();
    if (agent.gate) return { at, gate: agent.gate };
    const s = agent.status(at); const d = s.director;
    return {
      at, gate: null, hold: s.hold, paused: s.paused,
      // The operator's overrides: a take (:take, until :release) and the lock (:lock).
      manual: agent.run.state.manual?.target ?? null, locked: agent.run.state.locked,
      // That hero on camera: `away` while they're dead and the director has the camera, `stay` with :stay on.
      pin: agent.pin,
      onAir: s.onAir ? { controller: s.onAir.controller, command: s.onAir.command, at: s.onAir.at, view: s.onAir.view } : null,
      director: d ? { mode: d.mode, action: d.action, why: d.why, wants: d.shot?.target ?? null } : null,
      picture: {
        source: s.picture, delaySec: s.lead?.sec ?? null, delayFrom: s.lead?.source ?? null, delayTrim: agent.clock.trimmed(at),
        showing: s.clientTime, telemetry: s.edge,
        // Who is dead in the picture: `heroes` below is telemetry, which can be a death or a respawn ahead of it.
        dead: deadInPicture(agent.run.slots, s.clientTime),
      },
      console: dry ? { state: 'dry run', note: 'no console: commands are printed' } : link ? { state: link.state, note: link.note } : { state: 'closed', note: notOpen() },
      cuts: s.sent, queued: s.queued, framed: s.framed, overviews: s.overviews, cleanFeed: feed.state, gameDisplay: dry ? null : { hide: display.hide, state: display.state }, targeting: agent.targeting,
      roster: agent.run.rosterEntries().map((r) => ({ controller: r.controller, slot: r.slot, name: r.name, heroId: r.heroId, hero: heroName(r.heroId), team: r.team })),
      // The newest telemetry, ahead of the picture by `picture.telemetry - picture.showing` seconds.
      heroes: agent.run.lastHeroes.map((h) => ({
        controller: h.controller, team: h.team, alive: h.alive, diedAt: h.diedAt, health: h.health, maxHealth: h.maxHealth,
        netWorth: h.netWorth, ultReady: h.ultReady,
      })),
      upcoming: upcomingFights(agent.run.slots, s.clientTime),
      cue,
      obs: obsState(at),
      overlay: overlayState(at),
    };
  };
  const room = o.room ?? (o.controlPort === undefined || o.controlPort === null ? null
    : new Room({ port: o.controlPort, overlayKey: o.overlayKey, apiUrl: o.stream.apiUrl, print, onOpen: o.onControl, onShow: o.onShow }));
  if (room) {
    room.attach({
      state: controlState,
      overlay: overlayNow, score: scoreNow, clipPicture: (id) => desk.pictureOf(id),
      check: () => {
        const { lead } = agent.status(Date.now());
        // Before the roster check the console isn't open, and isn't asked.
        const game = dry ? 'dry' : agent.gate ? 'playing' : !link ? 'closed' : link.state === 'verified' ? 'ok' : link.state === 'stopped' ? 'stopped' : 'connecting';
        return { match: true, game, delay: { sec: lead?.sec ?? null, from: lead?.source ?? null }, obs: obs && obsLogin ? { status: obs.status, address: obsLogin.address, ask: obs.ask.bind(obs) } : null, autoClips };
      },
      obs: ({ address, password }) => {
        if (agent.gate) throw new Error('Wait for the roster check.');
        if (address === null) { setObs(null); return; }
        const to = obsAddress(address);
        if (!to) throw new Error('Type the address as host:port, for example 127.0.0.1:4455.');
        // An empty field keeps the password already set for that OBS.
        setObs({ address: to, password: password || (obsLogin?.address === to ? obsLogin.password : null) });
      },
      command: (line) => {
        const replies: string[] = [];
        // Questions are answered to the screen that asked; the terminal shows the rest, with who sent it.
        if (/^:(status|roster|help)$/.test(line)) { execute(line, (x) => replies.push(x), 'control'); return replies; }
        log(`${wall()}  control API: ${line || '(empty line)'}`);
        capture = replies;
        try { execute(line, log, 'control'); } finally { capture = null; }
        return replies;
      },
    });
    if (await room.open()) control = room;
  }

  let recording = ''; let ended = false;
  try {
    const r = await runRecord({
      ...o.stream, tool: 'observer spectate', signal: stop.signal,
      log: (s) => log(s.split('\n').map((l) => (l ? `[stream] ${l}` : l)).join('\n')),
      onEvent: (name, data, at) => {
        if (refused) return;
        const g = guard?.event(name, data);
        if (g?.verdict === 'refuse') {
          refused = { who: g.who, why: g.why, afterPass: guard!.passed };
          agent.gate = { reason: 'roster', note: 'this PC plays in this match' };
          stop.abort();
          return;
        }
        if (g?.verdict === 'spectator') log(`${wall(at)}  "${g.who}", a Steam account that uses this PC, is in this match on team ${g.team}, which doesn't play (a spectator slot). Allowed.`);
        if (g?.verdict === 'pass') {
          agent.gate = null; log(`${wall(at)}  roster checked: none of this PC's Steam accounts plays in this match.`);
          openConsole(); openObs(); openWins();
        }
        agent.event(name, data, at);
      },
      onBroadcastUrl: (url) => { broadcastUrl = url; openWins(); if (o.playcast && link?.verified && !playcastSent) playcast(); },
      onSync: (body, at) => agent.clock.broadcastSync(body, at),
    });
    recording = r.path; ended = r.ended;
  } finally {
    // `link` is set in a callback, which TypeScript's narrowing doesn't see.
    clearInterval(timer); clearInterval(statusTimer); if (logTimer) clearInterval(logTimer); if (summaryTimer) clearInterval(summaryTimer);
    // Started now, waited for below: the game's settings are put back first.
    const last = clipMoment(Date.now());
    const clean = replays.cleanAt(Date.now(), bufferSec()) === null;
    const clipsDone = obs && !refused ? desk.finish(last.m, { auto: clean && (obs as ObsClient).status.buffer === 'active' && clipsWait(Date.now()) === null, estimated: last.estimated }, 3000) : null;
    // A launcher's room keeps OBS and the clips for a reel after the match, and a replay on stream plays on.
    const keep = o.room && obs && !refused && desk.clips.some((c) => c.state !== 'failed') ? keepClips(o.room) : null;
    const replayDone = keep ? null : replays.close();
    await (o.room ? o.room.detach(refused ? 'forget' : ended ? scoreAfter() : null, keep) : control?.close()); control = null;
    // The last prompt goes, so the run's summary starts on a clean line.
    if (typing) { typing = null; clearLine(process.stdout, 0); cursorTo(process.stdout, 0); }
    rl.close();
    // Put the clean feed back before the console closes (stop() flushes what was sent).
    feedOff('on exit');
    displayBack();
    (link as NetconLink | null)?.stop();
    // Nothing of this match stays behind the cut key (a roster refusal included).
    cut?.(null);
    agent.run.finish();
    await clipsDone; await replayDone; if (!keep) (obs as ObsClient | null)?.stop();
    await clog.close();
  }
  if (refused) {
    const r = refused as { who: string; why: 'player' | 'unknown team'; afterPass: boolean };
    log(r.why === 'player'
      ? `\nSTOPPED: "${r.who}", a Steam account that uses this PC, is a player in this match. The spectator never runs for a match`
      : `\nSTOPPED: "${r.who}", a Steam account that uses this PC, is in this match and telemetry didn't say its team, so it may play. The spectator never runs for a match`);
    log(`this PC plays in, so a player can't get live information about their own match. ${r.afterPass ? 'They joined after the start; the spectator stopped then.' : 'Nothing was shown or sent.'}`);
    return { recording, consoleLog: clog.path, sent: agent.sent, stoppedBy: 'refused' };
  }
  const stoppedBy: SpectateResult['stoppedBy'] = quitByOperator ? 'operator' : o.signal?.aborted ? 'signal' : 'stream';
  const result = agent.run.result();
  log(`\n${formatReplay(result, recording, { log: 'none', heading: ['SPECTATOR RUN', "The director's decisions on this run's telemetry, operator takes included. Coverage is judged at telemetry time; the client got each cut later, when its picture caught up (times in the console log)."] })}`);
  log(`\n${agent.sent} camera cuts sent${dry ? ' (dry run: none really sent)' : ''}.`);
  const saved = desk.clips.filter((c) => c.state === 'saved').length;
  if (saved) log(`${saved} clip${saved === 1 ? '' : 's'} saved by OBS, listed in ${clipList}`);
  log(`Telemetry: ${recording}\nConsole log: ${clog.path}\nPicture delay report: npm run observer -- analyze "${recording}" --probe "${clog.path}"`);
  return { recording, consoleLog: clog.path, sent: agent.sent, stoppedBy };
}
