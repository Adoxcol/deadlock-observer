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
 * All three commands are in the game's command list; none has been tried on a live client yet (docs/OBSERVER.md §7).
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

/** A fight as the camera needs it: who is in it and where (telemetry positions, game units). */
export interface FightShape {
  id: number;
  members: number[];
  centroid: [number, number, number];
  spread: number;
  teamCentroids: Record<number, [number, number, number]>;
  /** The fight is at an objective under attack. */
  objective: boolean;
}

export const shapeOf = (e: Pick<ScoredEngagement, 'id' | 'members' | 'centroid' | 'spread' | 'teamCentroids' | 'objective'>): FightShape => ({
  id: e.id, members: e.members, centroid: e.centroid, spread: e.spread, teamCentroids: e.teamCentroids, objective: e.objective !== null,
});

/** The fight a director decision shows, or null for a quiet shot. */
export function fightOf(d: Decision): FightShape | null {
  const id = d.shot?.engagementId ?? null;
  const e = id === null ? undefined : d.engagements.find((x) => x.id === id);
  return e ? shapeOf(e) : null;
}

/** Close or far for a shot kind: POV is close; chase and overhead are far, except for heroes kept close. */
export function viewFor(kind: ShotKind, heroId: number | null, cfg: CameraConfig): 'close' | 'far' {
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

/** A cut into this fight opens with an overview: enough heroes, or fewer at an objective under attack. */
export function wantsOverview(f: FightShape | null, cfg: CameraConfig): f is FightShape {
  if (!f) return false;
  const o = cfg.overview;
  return f.members.length >= o.minHeroes || (f.objective && f.members.length >= o.objectiveMinHeroes);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const deg = (r: number) => (r * 180) / Math.PI;

/**
 * The yaw (degrees) that looks across the line between the two sides with Amber (team 2) on the left: in Source, +y is
 * on the left when looking along +x. Null when a side is missing or both stand at the same spot.
 */
export function acrossYaw(f: FightShape): number | null {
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
/** Turning the overview from the preferred yaw (sides left and right) costs this share of open sight line per 180°. */
const TURN_COST = 0.3;

/**
 * The share of the sight line's ground track, from the fight's centre out to below the camera (`back` units at `yaw`,
 * rising to `up`), that runs over cells a hero has stood in with room above them (`GroundMap`).
 */
export function openShare(g: GroundMap, centre: readonly [number, number, number], yaw: number, back: number, up: number): number {
  const r = (yaw * Math.PI) / 180; const step = g.cellSize;
  let open = 0; let n = 0;
  for (let h = step; h <= back + 1e-6; h += step) {
    const f = g.floor(centre[0] - h * Math.cos(r), centre[1] - h * Math.sin(r)); n++;
    if (f !== null && f + SIGHT_CLEARANCE <= centre[2] + (up * h) / back) open++;
  }
  return n ? open / n : 0;
}

/** Where an overview puts the free camera; `open` is its sight line's `openShare` (null without a ground map). */
export interface OverviewPose { x: number; y: number; z: number; pitch: number; yaw: number; open: number | null }

/**
 * The overview of a fight: `distMin` + `distPerSpread` × its spread from the centre (at most `distMax`), looking down at
 * `pitch`. The yaw puts Amber on the left (`acrossYaw`) unless the ground map says another of 24 directions has a
 * clearer sight line, at `TURN_COST` per 180° turned: the first live run's camera, looking across the lanes from
 * 1000–1900 units at 37–39°, often had buildings in the way (December 2026).
 */
export function overviewPose(f: FightShape, cfg: CameraConfig, ground: GroundMap | null = null): OverviewPose {
  const o = cfg.overview;
  const dist = clamp(o.distMin + o.distPerSpread * f.spread, o.distMin, o.distMax);
  const p = (o.pitch * Math.PI) / 180; const back = dist * Math.cos(p); const up = dist * Math.sin(p);
  const preferred = acrossYaw(f) ?? o.defaultYaw;
  let yaw = preferred; let open: number | null = null;
  if (ground && ground.cells) {
    let best = -Infinity;
    for (let k = 0; k < 24; k++) {
      const y = (preferred + k * 15) % 360; const share = openShare(ground, f.centroid, y, back, up);
      const score = share - (TURN_COST * Math.min(k * 15, 360 - k * 15)) / 180;
      if (score > best + 1e-9) { best = score; yaw = y; open = share; }
    }
  }
  const r = (yaw * Math.PI) / 180; const [cx, cy, cz] = f.centroid;
  return { x: cx - back * Math.cos(r), y: cy - back * Math.sin(r), z: cz + up, pitch: o.pitch, yaw, open };
}

/**
 * The overview's console line: `spec_goto x y z pitch yaw`, then `spec_setang pitch yaw`, since guides disagree on whether
 * `spec_goto` applies its angles (both commands are in the client's command list; Source pitch is positive looking down).
 */
export function overviewCommand(f: FightShape, cfg: CameraConfig, ground: GroundMap | null = null): string {
  const v = overviewPose(f, cfg, ground);
  const n = (x: number) => (Object.is(Math.round(x), -0) ? 0 : Math.round(x));
  const ang = `${v.pitch.toFixed(1)} ${v.yaw.toFixed(1)}`;
  return `spec_goto ${n(v.x)} ${n(v.y)} ${n(v.z)} ${ang};spec_setang ${ang}`;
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
  { name: 'citadel_hide_replay_hud', value: '1', before: '0', why: 'hides keybind hints, the selected player name and the team bar' },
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
 * Turns the clean feed on and puts it back. `start` asks the console for each value; `tick` sets the clean values once
 * all have answered or `readMs` has passed (an unanswered one is put back to its default later); `restore` puts every
 * one back.
 */
export class CleanFeed {
  state: 'off' | 'reading' | 'on' = 'off';
  /** What each setting was: read from the console, or the default when it didn't say. */
  readonly before = new Map<string, { value: string; read: boolean }>();
  private askedAt = 0;

  constructor(private send: (command: string) => boolean, readonly settings: CleanSetting[] = CLEAN_FEED, private readMs = 2000) {}

  start(now: number): boolean {
    if (this.state !== 'off') return false;
    if (!this.send(this.settings.map((s) => s.name).join('; '))) return false;
    this.state = 'reading'; this.askedAt = now; this.before.clear();
    return true;
  }

  line(line: string) {
    if (this.state !== 'reading') return;
    for (const s of this.settings) {
      if (this.before.has(s.name)) continue;
      const v = convarReply(line, s.name);
      if (v !== null) this.before.set(s.name, { value: v, read: true });
    }
  }

  /** Sets the clean values when it's time; returns the settings it couldn't read (put back to defaults), or null when it did nothing. */
  tick(now: number): { unread: string[] } | null {
    if (this.state !== 'reading') return null;
    if (this.before.size < this.settings.length && now - this.askedAt < this.readMs) return null;
    const unread: string[] = [];
    for (const s of this.settings) if (!this.before.has(s.name)) { this.before.set(s.name, { value: s.before, read: false }); unread.push(s.name); }
    if (!this.send(this.settings.map((s) => `${s.name} ${s.value}`).join('; '))) return null;
    this.state = 'on';
    return { unread };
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

  /** `observer_restore.cfg`: `exec observer_restore` in the game's console puts the settings back after a crash. */
  restoreCfg(): string | null {
    if (this.state !== 'on') return null;
    return [
      '// Written by the Smart Observer spectator (--clean-feed). Puts back the settings it changed:',
      '// exec observer_restore in the game console, if the spectator stopped before it could.',
      ...this.settings.map((s) => { const b = this.before.get(s.name); return `${s.name} ${b?.value ?? s.before}${b?.read ? '' : ' // the client did not say its value, so this is the game default'}`; }),
      '',
    ].join('\n');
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
 * holds and the picture delay aren't modelled, so it's an estimate of the command load, not of the picture.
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
      if (on.overview && fresh && d.mode !== 'manual' && wantsOverview(f, cam) && d.time - lastOverview >= cam.overview.cooldownSec) {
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
