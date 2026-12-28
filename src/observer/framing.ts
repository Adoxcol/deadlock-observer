import type { Decision } from './director.js';
import type { CameraConfig, DirectorConfig } from './profiles.js';
import type { ScoredEngagement, ShotKind } from './scoring.js';

/**
 * Camera framing (P3; reports/Deadlock observer camera directing.md, items 12–14). Deadlock's console can't read back the
 * camera's mode or zoom, so every view is an absolute recipe:
 * - close view (over the shoulder): `spec_dolly_in` sent `closeSteps` times ("At zero, this will switch to in eye mode");
 * - far view (chase): close view, then `spec_dolly_out` `farSteps` times;
 * - overview: `spec_goto x y z pitch yaw` (and `spec_setang`) above a big fight ("changes the spectate mode to roaming"), and back to a
 *   hero with `spec_player` plus close or far view.
 * Close view follows the player's aim; far view keeps the direction it had at the cut (docs/OBSERVER.md §7), so the
 * director uses it only with `camera.farShots`.
 * The view is chosen at the cut; a shot is reframed at most once, never during a pre-kill lock.
 */

export type View = 'close' | 'far' | 'overview';
/** What a cut put on air: a view, or `hero` when framing is off (whatever zoom the client had). */
export type AirView = View | 'hero';

/** A console line as the log shows it: repeats folded, `spec_player 5;spec_dolly_in ×16;spec_dolly_out ×8`. */
export function briefCommand(line: string): string {
  const out: string[] = [];
  let prev = ''; let n = 0;
  const flush = () => { if (n) out.push(n > 1 ? `${prev} ×${n}` : prev); };
  for (const c of line.split(';').map((x) => x.trim()).filter(Boolean)) {
    if (c === prev) { n++; continue; }
    flush(); prev = c; n = 1;
  }
  flush();
  return out.join(';');
}

export type Vec3 = [number, number, number];

/** A fight as the camera needs it: who is in it and where (telemetry positions, game units). */
export interface FightShape {
  id: number;
  members: number[];
  centroid: Vec3;
  spread: number;
  teamCentroids: Record<number, Vec3>;
  /** The fight is at an objective under attack. */
  objective: boolean;
  /** No opposing pair is in range yet: heroes closing in, not fighting. */
  imminent?: boolean;
  /** Each member's team and position, when known (the overview frames the fight's core from them). */
  heroes?: Record<number, { team: number; position: Vec3 }>;
  /** Members in the Mid-Boss pit: a floor hides them from a camera above. */
  inPit?: number[];
}

export const shapeOf = (e: Pick<ScoredEngagement, 'id' | 'members' | 'centroid' | 'spread' | 'teamCentroids' | 'objective' | 'imminent' | 'heroes' | 'inPit'>): FightShape => ({
  id: e.id, members: e.members, centroid: e.centroid, spread: e.spread, teamCentroids: e.teamCentroids, objective: e.objective !== null,
  imminent: e.imminent, heroes: e.heroes, inPit: e.inPit,
});

/** The fight a director decision shows, or null for a quiet shot. */
export function fightOf(d: Decision): FightShape | null {
  const id = d.shot?.engagementId ?? null;
  const e = id === null ? undefined : d.engagements.find((x) => x.id === id);
  return e ? shapeOf(e) : null;
}

/** Close, or with `farShots` far for chase and overhead shots, except for heroes kept close. */
export function viewFor(kind: ShotKind, heroId: number | null, cfg: CameraConfig): 'close' | 'far' {
  if (!cfg.farShots) return 'close';
  if (heroId !== null && cfg.closeHeroes.includes(heroId)) return 'close';
  return kind === 'pov' ? 'close' : 'far';
}

/**
 * The console commands for close or far view, one after another (`;` separates console commands, and no spaces keeps
 * the line short: at most 16 + 16 steps, under 480 characters with the cut in front). Empty when there are no steps.
 */
export function framingCommand(view: 'close' | 'far', cfg: CameraConfig): string {
  const steps: string[] = Array<string>(cfg.closeSteps).fill('spec_dolly_in');
  if (view === 'far') steps.push(...Array<string>(cfg.farSteps).fill('spec_dolly_out'));
  return steps.join(';');
}

/**
 * A cut into this fight opens with an overview: enough heroes, or fewer at an objective under attack, and fighting
 * already (not `imminent`: heroes still closing in are spread out). Whether it frames enough of them from a clear spot
 * is `planOverview`'s question.
 */
export function wantsOverview(f: FightShape | null, cfg: CameraConfig): f is FightShape {
  if (!f || f.imminent) return false;
  const o = cfg.overview;
  return f.members.length >= o.minHeroes || (f.objective && f.members.length >= o.objectiveMinHeroes);
}

/** What the overview frames: the fight's core, or the whole fight when its heroes' positions aren't known. */
export interface FightCore {
  members: number[];
  centre: Vec3;
  /** Its farthest hero from the centre. */
  spread: number;
  teamCentroids: Record<number, Vec3>;
}

const mean3 = (ps: Vec3[]): Vec3 => [0, 1, 2].map((k) => ps.reduce((s, p) => s + p[k]!, 0) / ps.length) as Vec3;
const flat = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!);

/**
 * The fight's core: the most of its heroes within `coreRadius` of one of them, both sides in it if any such group has
 * them. A fight is a chain of heroes within support or threat range of each other, so it can run over 2000 units
 * (the median overview candidate's spread across seven recordings, December 2026), and the centre of all of them is
 * often empty ground: the sixth live run's overviews looked at it.
 */
export function fightCore(f: FightShape, coreRadius: number): FightCore {
  const hs = f.members.map((c) => ({ c, h: f.heroes?.[c] })).filter((x): x is { c: number; h: { team: number; position: Vec3 } } => !!x.h);
  if (!hs.length) return { members: f.members, centre: f.centroid, spread: f.spread, teamCentroids: f.teamCentroids };
  let best: typeof hs = []; let bestScore = -Infinity;
  for (const a of hs) {
    const group = hs.filter((b) => flat(a.h.position, b.h.position) <= coreRadius);
    const twoSided = new Set(group.map((g) => g.h.team)).size >= 2;
    const score = group.length + (twoSided ? 0.5 : 0) - group.reduce((s, g) => s + flat(a.h.position, g.h.position), 0) / 1e7;
    if (score > bestScore) { bestScore = score; best = group; }
  }
  const centre = mean3(best.map((g) => g.h.position));
  const teamCentroids: Record<number, Vec3> = {};
  for (const team of new Set(best.map((g) => g.h.team))) teamCentroids[team] = mean3(best.filter((g) => g.h.team === team).map((g) => g.h.position));
  return { members: best.map((g) => g.c), centre, spread: Math.max(...best.map((g) => flat(g.h.position, centre))), teamCentroids };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const deg = (r: number) => (r * 180) / Math.PI;

/**
 * The yaw (degrees) that looks across the line between the two sides with Amber (team 2) on the left: in Source, +y is
 * on the left when looking along +x. Null when a side is missing or both stand at the same spot.
 */
export function acrossYaw(f: Pick<FightShape, 'teamCentroids'>): number | null {
  const a = f.teamCentroids[2]; const b = f.teamCentroids[3];
  if (!a || !b) return null;
  const ax = b[0] - a[0]; const ay = b[1] - a[1];
  if (Math.hypot(ax, ay) < 1) return null;
  // Looking along d = (−ay, ax), the left is (−dy, dx) = (−ax, −ay): from Sapphire towards Amber.
  return (deg(Math.atan2(ax, -ay)) + 360) % 360;
}

/**
 * Where heroes have stood, on a grid of `cellSize` units: the lowest height seen in each cell. Telemetry carries no map
 * geometry, but a street a hero walked has open sky above it, and a cell no hero ever reached is most likely inside a
 * building. The overview uses it to look down a street rather than across the buildings beside it.
 */
export class GroundMap {
  private floors = new Map<number, number>();
  constructor(readonly cellSize = 150) {}
  private key(x: number, y: number) { return (Math.floor(x / this.cellSize) + 4096) * 8192 + Math.floor(y / this.cellSize) + 4096; }
  add(p: readonly [number, number, number]) {
    const k = this.key(p[0], p[1]); const f = this.floors.get(k);
    if (f === undefined || p[2] < f) this.floors.set(k, p[2]);
  }
  /** The lowest height a hero has stood at in the cell holding (x, y), or null when none has been there. */
  floor(x: number, y: number): number | null { return this.floors.get(this.key(x, y)) ?? null; }
  get cells(): number { return this.floors.size; }
}

/** A sample of the sight line is open when a hero has stood in its cell this far below the line, or more. */
const SIGHT_CLEARANCE = 100;
/** The sight line is sampled this often (game units), out to the spot below the camera itself. */
const SIGHT_STEP = 50;
/** Turning the overview from the preferred yaw (sides left and right) costs this share of open sight line per 180°. */
const TURN_COST = 0.3;

/**
 * The share of the sight line's ground track, from the fight's centre out to below the camera (`back` units at `yaw`,
 * rising to `up`), that runs over cells a hero has stood in with room above them (`GroundMap`). Sampled every
 * `SIGHT_STEP` units, the camera's own spot included: the sixth live run's camera sat over a cell no hero had reached,
 * most likely inside a building, while the 150-unit samples stopped short of it and called the line fully open.
 */
export function openShare(g: GroundMap, centre: readonly [number, number, number], yaw: number, back: number, up: number): number {
  const r = (yaw * Math.PI) / 180; const n = Math.max(1, Math.ceil(back / SIGHT_STEP));
  let open = 0;
  for (let k = 1; k <= n; k++) {
    const h = (back * k) / n;
    const f = g.floor(centre[0] - h * Math.cos(r), centre[1] - h * Math.sin(r));
    if (f !== null && f + SIGHT_CLEARANCE <= centre[2] + (up * h) / back) open++;
  }
  return open / n;
}

/**
 * Where an overview puts the free camera, and what it looks at (`target`, the fight's core). `open` is its sight
 * line's `openShare`, null without a ground map.
 */
export interface OverviewPose { x: number; y: number; z: number; pitch: number; yaw: number; open: number | null; target: Vec3; core: number[] }

/**
 * The overview of a fight's core (`fightCore`): `distMin` + `distPerSpread` × the core's spread (at most `distMax`),
 * looking down at `pitch`. The yaw puts Amber on the left (`acrossYaw`) unless the ground map says another of 24
 * directions has a clearer sight line, at `TURN_COST` per 180° turned: the first live run's camera, looking across the
 * lanes from 1000–1900 units at 37–39°, often had buildings in the way (December 2026). With a ground map that has seen
 * nothing yet, every direction is closed (`open` 0).
 */
export function overviewPose(f: FightShape, cfg: CameraConfig, ground: GroundMap | null = null): OverviewPose {
  const o = cfg.overview;
  const core = fightCore(f, o.coreRadius);
  const dist = clamp(o.distMin + o.distPerSpread * core.spread, o.distMin, o.distMax);
  const p = (o.pitch * Math.PI) / 180; const back = dist * Math.cos(p); const up = dist * Math.sin(p);
  const preferred = acrossYaw(core) ?? acrossYaw(f) ?? o.defaultYaw;
  let yaw = preferred; let open: number | null = null;
  if (ground) {
    let best = -Infinity;
    for (let k = 0; k < 24; k++) {
      const y = (preferred + k * 15) % 360; const share = openShare(ground, core.centre, y, back, up);
      const score = share - (TURN_COST * Math.min(k * 15, 360 - k * 15)) / 180;
      if (score > best + 1e-9) { best = score; yaw = y; open = share; }
    }
  }
  const r = (yaw * Math.PI) / 180; const [cx, cy, cz] = core.centre;
  return { x: cx - back * Math.cos(r), y: cy - back * Math.sin(r), z: cz + up, pitch: o.pitch, yaw, open, target: core.centre, core: core.members };
}

/**
 * The overview's console line: `spec_goto x y z pitch yaw`, then `spec_setang pitch yaw`, since guides disagree on whether
 * `spec_goto` applies its angles (both commands are in the client's command list; Source pitch is positive looking down).
 */
export function poseCommand(v: OverviewPose): string {
  const n = (x: number) => (Object.is(Math.round(x), -0) ? 0 : Math.round(x));
  const ang = `${v.pitch.toFixed(1)} ${v.yaw.toFixed(1)}`;
  return `spec_goto ${n(v.x)} ${n(v.y)} ${n(v.z)} ${ang};spec_setang ${ang}`;
}

export function overviewCommand(f: FightShape, cfg: CameraConfig, ground: GroundMap | null = null): string {
  return poseCommand(overviewPose(f, cfg, ground));
}

/** A hero is framed at its chest, this far above the position telemetry gives (its feet). */
const HERO_CHEST = 70;
/** Heroes this close to the picture's edge (share of the half-width or half-height) don't count as in it. */
const FRAME_MARGIN = 0.9;

/**
 * Whether a point is in the free camera's picture: a pinhole camera at the pose with `camera.overview.fov` degrees
 * across a 16:9 picture. Source angles: yaw from +x towards +y, pitch positive looking down, +y on the left.
 * UNVERIFIED: the spectator camera's field of view in Deadlock hasn't been measured (90° is the setting's default).
 */
export function inFrame(v: Pick<OverviewPose, 'x' | 'y' | 'z' | 'pitch' | 'yaw'>, p: readonly number[], fov: number, aspect = 16 / 9): boolean {
  const d = [p[0]! - v.x, p[1]! - v.y, p[2]! + HERO_CHEST - v.z];
  const cp = Math.cos((v.pitch * Math.PI) / 180); const sp = Math.sin((v.pitch * Math.PI) / 180);
  const cy = Math.cos((v.yaw * Math.PI) / 180); const sy = Math.sin((v.yaw * Math.PI) / 180);
  const fwd = [cp * cy, cp * sy, -sp]; const right = [sy, -cy, 0];
  const up = [right[1]! * fwd[2]! - right[2]! * fwd[1]!, right[2]! * fwd[0]! - right[0]! * fwd[2]!, right[0]! * fwd[1]! - right[1]! * fwd[0]!];
  const dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const depth = dot(d, fwd);
  if (depth <= 0) return false;
  const tx = Math.tan((fov * Math.PI) / 360); const ty = tx / aspect;
  return Math.abs(dot(d, right) / depth) <= tx * FRAME_MARGIN && Math.abs(dot(d, up) / depth) <= ty * FRAME_MARGIN;
}

/** How many of the fight's heroes are in the free camera's picture (none in the Mid-Boss pit: the floor above hides them); null when their positions aren't known. */
export function heroesInFrame(f: FightShape, v: OverviewPose, cfg: CameraConfig): number | null {
  if (!f.heroes) return null;
  return f.members.filter((c) => { const h = f.heroes![c]; return !!h && !f.inPit?.includes(c) && inFrame(v, h.position, cfg.overview.fov); }).length;
}

/**
 * An overview to send (`framed`: the fight's heroes in its picture, null when unknown; `holdSec`: how long it stays,
 * from the lookahead, at most `maxSec`), or why not.
 */
export type OverviewPlan = { pose: OverviewPose; command: string; framed: number | null; holdSec: number } | { skip: string };

/**
 * The fight as telemetry already shows it after the picture's moment: `sec` after it, null once it has ended. Telemetry
 * runs ahead of the picture, so the agent knows where the fight goes before the picture shows it.
 */
export interface FightAhead { sec: number; fight: FightShape | null }

/**
 * How long the overview would keep the fight in its picture (`overviewEnds`): the first moment in the lookahead it
 * would end, else `maxSec` (past what telemetry has shown, the early end on air still applies).
 */
export function overviewHold(v: OverviewPose, ahead: FightAhead[], cfg: CameraConfig): number {
  for (const a of ahead) {
    if (a.sec >= cfg.overview.maxSec) break;
    if (overviewEnds(a.fight, v, cfg)) return a.sec;
  }
  return cfg.overview.maxSec;
}

/**
 * Whether an overview of this fight is worth sending, and where from: only with the whole sight line over ground
 * heroes have walked (`minOpenShare`; skipped without a ground map), with at least `minInFrame` of the fight's heroes in
 * the picture when their positions are known, and, given the lookahead (`ahead`), only when they would stay in it for
 * `minHoldSec`: fights move fast, and a still camera over one held it a median 2.5–4 s across seven recordings
 * (December 2026). Otherwise the cut goes to the hero as usual.
 */
export function planOverview(f: FightShape, cfg: CameraConfig, ground: GroundMap | null, ahead: FightAhead[] | null = null): OverviewPlan {
  const o = cfg.overview;
  const pose = overviewPose(f, cfg, ground);
  // The ground map can't tell: it knows the lowest floor heroes walked, not that another lies over it.
  if (pose.core.some((c) => f.inPit?.includes(c))) return { skip: 'the fight is in the Mid-Boss pit, under a floor' };
  if (pose.open !== null && pose.open < o.minOpenShare) {
    return { skip: `no clear spot for the camera: ${Math.round(pose.open * 100)}% of the best sight line runs over ground heroes have walked` };
  }
  const framed = heroesInFrame(f, pose, cfg);
  if (framed !== null && framed < o.minInFrame) return { skip: `only ${framed} of its ${f.members.length} heroes would be in the picture` };
  const holdSec = ahead ? overviewHold(pose, ahead, cfg) : o.maxSec;
  if (holdSec < Math.min(o.minHoldSec, o.maxSec)) return { skip: `the fight would leave its picture within ${holdSec.toFixed(1)} s` };
  return { pose, command: poseCommand(pose), framed, holdSec };
}

/**
 * Why an overview on air should end now, or null to keep it: its fight ended, or (positions known) fewer than
 * `keepInFrame` of its heroes are still in the picture. `f` is the fight as the picture shows it now; undefined when
 * that isn't known, which keeps it.
 */
export function overviewEnds(f: FightShape | null | undefined, v: OverviewPose, cfg: CameraConfig): string | null {
  if (f === undefined) return null;
  if (f === null) return 'the fight ended';
  const framed = heroesInFrame(f, v, cfg);
  return framed !== null && framed < cfg.overview.keepInFrame ? `${framed === 0 ? 'none' : `only ${framed}`} of its heroes in the picture` : null;
}

/** The shot on air, as the reframe rule needs it. `at` and `until` are on one clock (the agent's ms, a replay's seconds). */
export interface ShotOnAir { controller: number; view: AirView; engagementId: number | null; at: number; reframed: boolean; until?: number }

/**
 * The view a director reframe asks for, or null when the shot keeps its framing: only close ↔ far on the hero on air,
 * once per shot, after `reframeMinSec` (`ageSec`), and never while the shown fight's kill threat holds the pre-kill lock.
 */
export function reframeTo(air: ShotOnAir, d: Decision, heroId: number | null, ageSec: number, cfg: DirectorConfig): 'close' | 'far' | null {
  if (d.action !== 'reframe' || !d.shot || d.shot.target !== air.controller) return null;
  if ((air.view !== 'close' && air.view !== 'far') || air.reframed || ageSec < cfg.camera.reframeMinSec) return null;
  const id = d.shot.engagementId;
  const e = id === null ? undefined : d.engagements.find((x) => x.id === id);
  if (e && e.terms.killThreat >= cfg.switching.lockThreat) return null;
  const v = viewFor(d.shot.kind, heroId, cfg.camera);
  return v === air.view ? null : v;
}

// ---------- Clean feed ----------

/**
 * Item 14: settings for an overlay-ready picture, from the community tournament guide. `before` is the game's default in
 * the convar dump the camera report cites (SteamTracking's convars.txt), put back when the client didn't say what it was.
 * Two are archived (saved to the game's config), so they must be put back: the spectator does that on exit and writes
 * them to `observer_restore.cfg`.
 */
export interface CleanSetting { name: string; value: string; before: string; why: string }
export const CLEAN_FEED: CleanSetting[] = [
  // The dump's `false` is written 0: a console line sets a boolean convar with 0 or 1.
  { name: 'citadel_hide_replay_hud', value: '1', before: '0', why: 'hides keybind hints and the selected player name' },
  { name: 'citadel_unit_status_hero_name_mode', value: '1', before: '0', why: 'hero names, not player names, above health bars (archived)' },
  { name: 'citadel_player_glow_disabled', value: '1', before: '0', why: 'no hero outlines (a cheat convar, reported to work while spectating)' },
  { name: 'citadel_trooper_glow_disabled', value: '1', before: '0', why: 'no trooper outlines' },
  { name: 'citadel_boss_glow_disabled', value: '1', before: '0', why: 'no objective outlines' },
  { name: 'engine_no_focus_sleep', value: '0', before: '20', why: 'full frame rate while the game window is in the background (archived)' },
];

export const RESTORE_CFG = 'observer_restore.cfg';
/** A value that is safe to put back on a console line. */
const SAFE_VALUE = /^[\w.+-]{1,32}$/;

/**
 * A console line that reports `name`'s value: `name = value`, `"name" = "value" ( def. … )` or `name : value …`, after an
 * optional channel prefix. The exact format Deadlock prints hasn't been seen yet, so this takes all three.
 */
export function convarReply(line: string, name: string): string | null {
  const m = new RegExp(`^(?:[A-Za-z]{1,12}:\\s+)?(?:\\[[^\\]]*\\]\\s*)?"?${name}"?\\s*(?:=|:)\\s*"?([^"\\s]+)"?`).exec(line.trim());
  if (!m || !SAFE_VALUE.test(m[1]!)) return null;
  const v = m[1]!.toLowerCase();
  return v === 'true' ? '1' : v === 'false' ? '0' : m[1]!;
}

/**
 * What `observer_restore.cfg` holds. `state` is `pending` while the settings it lists haven't been put back (the run
 * that wrote it is on, or stopped first), `put back` once they were, and `unknown` for a file without the state line
 * (written before it had one), whose values may be the clean ones read back from an earlier run that didn't restore.
 */
export interface SavedRestore { state: 'pending' | 'put back' | 'unknown'; values: Map<string, string> }

export function parseRestoreCfg(text: string, settings: CleanSetting[] = CLEAN_FEED): SavedRestore {
  const names = new Set(settings.map((s) => s.name));
  const values = new Map<string, string>();
  let state: SavedRestore['state'] = 'unknown';
  for (const raw of text.split(/\r?\n/)) {
    const st = /^\/\/\s*state:\s*(pending|put back)\b/.exec(raw.trim());
    if (st) { state = st[1] as SavedRestore['state']; continue; }
    const m = /^([a-z_]+)\s+([^\s/]+)/.exec(raw.replace(/\/\/.*$/, '').trim());
    if (m && names.has(m[1]!) && SAFE_VALUE.test(m[2]!)) values.set(m[1]!, m[2]!);
  }
  return { state, values };
}

/**
 * Turns the clean feed on and puts it back. `start` asks the console for each value; `tick` sets the clean values once
 * all have answered or `readMs` has passed; `restore` puts every one back.
 *
 * What goes back for each setting: the value the console printed, unless it is the clean value and a run that didn't put
 * the clean feed back left its values (`saved`, from a pending `observer_restore.cfg`): then the clean value is most
 * likely that run's leftover, and the saved value goes back. A setting the console didn't print goes back to the saved
 * value, or else the game's default. A printed clean value with nothing saved is taken as the player's own (the fifth
 * live run read `citadel_boss_glow_disabled true` before it had changed anything).
 */
export class CleanFeed {
  state: 'off' | 'reading' | 'on' = 'off';
  /** What each setting was, and where that came from: the console, the last run's saved values, or the game's default. */
  readonly before = new Map<string, { value: string; from: 'read' | 'saved' | 'default' }>();
  private readonly read = new Map<string, string>();
  private saved = new Map<string, string>();
  private askedAt = 0;

  constructor(private send: (command: string) => boolean, readonly settings: CleanSetting[] = CLEAN_FEED, private readMs = 2000) {}

  /** `saved`: the values of a pending `observer_restore.cfg`, left by a run that didn't put the clean feed back. */
  start(now: number, saved: ReadonlyMap<string, string> | null = null): boolean {
    if (this.state !== 'off') return false;
    if (!this.send(this.settings.map((s) => s.name).join('; '))) return false;
    this.state = 'reading'; this.askedAt = now; this.before.clear(); this.read.clear();
    this.saved = new Map(saved ?? []);
    return true;
  }

  line(line: string) {
    if (this.state !== 'reading') return;
    for (const s of this.settings) {
      if (this.read.has(s.name)) continue;
      const v = convarReply(line, s.name);
      if (v !== null) this.read.set(s.name, v);
    }
  }

  /**
   * Sets the clean values when it's time, or returns null when it did nothing. `unread`: settings the console didn't print
   * that go back to the game's default; `saved`: settings that go back to the last run's saved value.
   */
  tick(now: number): { unread: string[]; saved: string[] } | null {
    if (this.state !== 'reading') return null;
    if (this.read.size < this.settings.length && now - this.askedAt < this.readMs) return null;
    const before = new Map<string, { value: string; from: 'read' | 'saved' | 'default' }>();
    const unread: string[] = []; const saved: string[] = [];
    for (const s of this.settings) {
      const read = this.read.get(s.name); const kept = this.saved.get(s.name);
      if (read !== undefined && (read !== s.value || kept === undefined)) before.set(s.name, { value: read, from: 'read' });
      else if (kept !== undefined) { before.set(s.name, { value: kept, from: 'saved' }); saved.push(s.name); }
      else { before.set(s.name, { value: s.before, from: 'default' }); unread.push(s.name); }
    }
    if (!this.send(this.settings.map((s) => `${s.name} ${s.value}`).join('; '))) return null;
    for (const [k, v] of before) this.before.set(k, v);
    this.state = 'on';
    return { unread, saved };
  }

  /** The console line that puts every setting back, or null when nothing was changed. */
  restoreLine(): string | null {
    if (this.state !== 'on') return null;
    return this.settings.map((s) => `${s.name} ${this.before.get(s.name)?.value ?? s.before}`).join('; ');
  }

  restore(): boolean {
    const line = this.restoreLine();
    if (line === null) { this.state = 'off'; return false; }
    if (!this.send(line)) return false;
    this.state = 'off';
    return true;
  }

  /**
   * `observer_restore.cfg`: `exec observer_restore` in the game's console puts the settings back after a crash. Written
   * `pending` once the clean feed is on, and `put back` after `restore`, so the next run knows whether to trust it. Null
   * before the clean feed was on (or, for `pending`, once it is off again).
   */
  restoreCfg(state: 'pending' | 'put back' = 'pending'): string | null {
    if (state === 'pending' ? this.state !== 'on' : this.before.size === 0) return null;
    const note = { read: '', saved: ' // kept from a run that did not put it back', default: ' // the client did not say its value, so this is the game default' };
    return [
      '// Written by the Smart Observer spectator (--clean-feed). Puts back the settings it changed:',
      '// exec observer_restore in the game console, if the spectator stopped before it could.',
      state === 'pending'
        ? '// state: pending (the spectator turns this into "put back" once it has put them back)'
        : '// state: put back (the next run reads the values from the game again)',
      ...this.settings.map((s) => { const b = this.before.get(s.name); return `${s.name} ${b?.value ?? s.before}${note[b?.from ?? 'default']}`; }),
      '',
    ].join('\n');
  }
}

// ---------- Deadlock's own display ----------

/**
 * Hides the game's own display so the stream overlay can take its place: the team bar, souls and items, abilities, minimap,
 * and the health gauge beside the hero, which the first setting leaves up (both seen on a live match, December 2026).
 * Neither is saved to the game's config, so a restart of the game shows it again.
 */
export const HIDE_DISPLAY = 'citadel_hud_visible 0; citadel_hud_hide_own_health 1';
export const SHOW_DISPLAY = 'citadel_hud_visible 1; citadel_hud_hide_own_health 0';

export class GameDisplay {
  /** `unknown`: hidden before the console reconnected, which may be a new start of the game. */
  state: 'shown' | 'hidden' | 'unknown' = 'shown';

  constructor(private send: (command: string) => boolean, public hide: boolean) {}

  reconnected() { if (this.state === 'hidden') this.state = 'unknown'; }

  /** `ready`: the console answers, and the camera isn't in free cam, where changing HUD settings was reported to crash the game. */
  tick(ready: boolean): 'shown' | 'hidden' | null {
    const want = this.hide ? 'hidden' : 'shown';
    if (!ready || this.state === want || !this.send(this.hide ? HIDE_DISPLAY : SHOW_DISPLAY)) return null;
    this.state = want;
    return want;
  }
}

// ---------- Command load on a replay ----------

export interface CameraEstimate {
  /** Cuts to a hero (spec_player), overviews (spec_goto), reframes sent and turned down by the rule. */
  cuts: number; overviews: number; reframes: number; reframesSkipped: number;
  /** Console lines in all, and without P3 (one per cut). */
  lines: number; linesWithout: number;
}

/**
 * What the P3 camera would add to the console over a replay's decision log: the agent's rules, on game time. Dead heroes,
 * holds, the picture delay, the overview's sight line (no ground map here) and its early end aren't modelled, so it's an
 * estimate of the command load, not of the picture.
 */
/** The replay's `--camera` section: console lines per minute today, with framing, and with overviews too. */
export function formatCameraEstimate(log: Decision[], heroIdOf: (controller: number) => number | null, cfg: DirectorConfig, minutes: number): string {
  const framing = cameraEstimate(log, heroIdOf, cfg, { framing: true, overview: false });
  const both = cameraEstimate(log, heroIdOf, cfg, { framing: true, overview: true });
  const per = (n: number) => (minutes > 0 ? `${(n / minutes).toFixed(1)}/min` : '–');
  const times = (n: number) => (framing.linesWithout ? `×${(n / framing.linesWithout).toFixed(2)}` : '–');
  const same = cfg.camera.afterCutMs <= 0 ? 'the zoom rides on the cut\'s line' : `the zoom is a line of its own ${cfg.camera.afterCutMs} ms after the cut`;
  return [
    'CAMERA (P3, --camera): console lines the spectator would send over this replay (game time; holds, dead heroes and the picture delay not modelled)',
    `  today:                    ${framing.linesWithout} cuts, ${per(framing.linesWithout)}`,
    `  --framing:                ${framing.lines} lines, ${per(framing.lines)} (${times(framing.lines)}; ${same}); ${framing.reframes} reframes sent, ${framing.reframesSkipped} turned down`,
    `  --framing --overview:     ${both.lines} lines, ${per(both.lines)} (${times(both.lines)}); ${both.overviews} overviews, ${both.cuts} cuts to a hero`,
  ].join('\n');
}

export function cameraEstimate(log: Decision[], heroIdOf: (controller: number) => number | null, cfg: DirectorConfig, on: { framing: boolean; overview: boolean }): CameraEstimate {
  const cam = cfg.camera;
  const r: CameraEstimate = { cuts: 0, overviews: 0, reframes: 0, reframesSkipped: 0, lines: 0, linesWithout: 0 };
  // As the agent: fights a cut went into (an overview opens only the first), a reframe waiting for the shot to run long enough.
  const shown = new Set<number>();
  let air: ShotOnAir | null = null;
  let pending: Decision | null = null;
  let roaming = false;
  const onAir = () => air as ShotOnAir | null;
  const cutTo = (target: number, kind: ShotKind, engagementId: number | null, t: number) => {
    r.cuts++; pending = null;
    const framed = on.framing || roaming;
    r.lines += framed && cam.afterCutMs > 0 ? 2 : 1;
    if (framed) roaming = false;
    air = { controller: target, view: framed ? viewFor(kind, heroIdOf(target), cam) : 'hero', engagementId, at: t, reframed: false };
  };
  const reframe = (d: Decision, t: number): 'wait' | 'done' => {
    const a = onAir();
    if (!a || a.view === 'overview' || a.controller !== d.shot!.target) return 'done';
    if (t - a.at < cam.reframeMinSec) return 'wait';
    const v = reframeTo(a, d, heroIdOf(a.controller), t - a.at, cfg);
    if (v) { r.reframes++; r.lines++; a.view = v; a.reframed = true; } else r.reframesSkipped++;
    return 'done';
  };
  const settle = (t: number) => {
    const a = onAir();
    if (pending && a && t >= a.at + cam.reframeMinSec) { const d = pending; pending = null; reframe(d, a.at + cam.reframeMinSec); }
  };
  let lastKind: ShotKind = 'pov';
  let lastOverview = -Infinity;
  for (const d of log) {
    if (d.action === 'suspend' || !d.shot) continue;
    const a = onAir();
    if (a?.view === 'overview' && d.time >= a.until!) cutTo(a.controller, lastKind, a.engagementId, a.until!);
    settle(d.time);
    lastKind = d.shot.kind;
    if (d.action === 'switch') {
      r.linesWithout++;
      const f = fightOf(d);
      const cur = onAir();
      if (cur?.view === 'overview' && f?.id === cur.engagementId) { cur.controller = d.shot.target; continue; }
      const fresh = !!f && !shown.has(f.id);
      if (f) shown.add(f.id);
      if (on.overview && fresh && d.mode !== 'manual' && wantsOverview(f, cam) && d.time - lastOverview >= cam.overview.cooldownSec && !('skip' in planOverview(f, cam, null))) {
        r.overviews++; r.lines++; pending = null; roaming = true; lastOverview = d.time;
        air = { controller: d.shot.target, view: 'overview', engagementId: f.id, at: d.time, reframed: false, until: d.time + cam.overview.maxSec };
        continue;
      }
      cutTo(d.shot.target, d.shot.kind, f?.id ?? null, d.time);
    } else if (d.action === 'reframe' && on.framing && reframe(d, d.time) === 'wait') pending = d;
  }
  settle(Infinity);
  return r;
}
