// Fight clips: when to save OBS's replay buffer, and what to call the result. The buffer holds up to the last N seconds
// of the picture, so a clip is made by saving at the right moment: once the *picture* (not telemetry, which runs ahead
// of it) has shown the fight's end and a little after. Only fights the camera was on count.

import type { PlanSlot } from './planner.js';
import { slotAt } from './upcoming.js';

export interface ClipKill { time: number; wall: number; victim: number; attacker: number | null; /** Teams of the two, by controller. */ teams: Record<number, number> }

/** What a clip shows. Hero numbers are controllers. */
export interface ClipFacts {
  kills: ClipKill[];
  /** Every hero of the fights on camera, by team. */
  sides: Record<number, number[]>;
  objective: boolean;
  /** When the picture reached the fight's start on camera (ms), to say where in the file it begins. */
  startWall: number | null;
}

/** `more`: saved while the fight went on, before its first kill dropped out of the buffer. */
export type ClipPlan = ClipFacts & { more: boolean };

export interface ClipMoment {
  slots: readonly PlanSlot[];
  /** The game time on screen, null when unknown. */
  picture: number | null;
  now: number;
  /** The hero the camera is on; null when the spectator doesn't know (the operator has the camera). */
  onAir: number | null;
  /** Picture seconds to keep after the fight. */
  afterSec: number;
  bufferSec: number | null;
}

/** What OBS's replay buffer holds unless it's set otherwise. */
export const DEFAULT_BUFFER_SEC = 20;
/** A saved replay starts on a video keyframe, so it can be this much shorter than the buffer (OBS's x264 default: 250 frames,
 *  8.3 s at 30 fps, seen in the first clips saved with a real OBS; API_FEASIBILITY.md §9). */
const KEYFRAME_SEC = 8.5;
/** Seconds before the first kill a clip should still hold. */
const BUILD_UP_SEC = 4;
/** A fight on camera with another kill this close ahead in the picture isn't over. */
const JOIN_SEC = 6;
/** A kill belongs to a fight this long after the fight last held its victim. */
const KILL_LAG_SEC = 3;

interface Track { members: Set<number>; lastT: number }
interface Episode { startWall: number; lastT: number; sides: Map<number, Set<number>>; objective: boolean; kills: ClipKill[] }

/** Follows the picture through the planner's slots and says when a fight on camera is over (or won't fit any longer). */
export class ClipTracker {
  private seenT: number | null = null;
  private tracks = new Map<number, Track>();
  private seenKills = new Map<string, number>();
  private recent: ClipKill[] = [];
  private ep: Episode | null = null;

  constructor(private minKills: number) {}

  /** When the newest kill of the fight on camera was seen, in ms since 1970; null without one. */
  get newestKill(): number | null { return this.ep?.kills.at(-1)?.wall ?? null; }

  step(m: ClipMoment): ClipPlan | null {
    if (m.picture !== null && m.slots.length) this.follow(m, m.picture);
    const ep = this.ep;
    if (!ep) return null;
    const buffer = m.bufferSec ?? DEFAULT_BUFFER_SEC;
    const age = (k: ClipKill) => (m.now - k.wall) / 1000;
    const sure = Math.max(buffer / 2, buffer - KEYFRAME_SEC); // what a clip holds for certain
    const keep = Math.max(sure / 2, sure - BUILD_UP_SEC);
    // The first kill may soon be out of the clip. Save if that makes one (with a moment after the newest kill when it can
    // still fit). With too few kills, keep it while it may still fit, then let it go: the clip is of what comes after it.
    while (ep.kills.length && age(ep.kills[0]!) > keep) {
      if (ep.kills.length < this.minKills && age(ep.kills[0]!) <= buffer - 1) break;
      if (ep.kills.length >= this.minKills) {
        if (age(ep.kills[ep.kills.length - 1]!) < 2 && age(ep.kills[0]!) < buffer - 1) return null;
        return this.close(ep, true);
      }
      ep.kills.shift();
    }
    if (m.picture === null || m.picture - ep.lastT < m.afterSec || this.killComing(ep, m.slots, m.picture)) return null;
    if (ep.kills.length >= this.minKills) return this.close(ep, false);
    this.ep = null;
    return null;
  }

  /** What the last `sec` seconds showed, for a clip asked for by hand. Its kills don't count towards an automatic clip again. */
  takeNow(now: number, sec: number): ClipFacts {
    const kills = this.recent.filter((k) => now - k.wall <= sec * 1000);
    const ep = this.ep; this.ep = null; this.recent = [];
    const sides = ep ? sidesOf(ep) : {};
    for (const [c, t] of kills.flatMap((k) => Object.entries(k.teams))) if (!sides[t]?.includes(Number(c))) (sides[t] ??= []).push(Number(c));
    return { kills, sides, objective: ep?.objective ?? false, startWall: ep?.startWall ?? null };
  }

  /** The fight on camera as the run ends, if it makes a clip. */
  finish(): ClipPlan | null { return this.ep && this.ep.kills.length >= this.minKills ? this.close(this.ep, true) : null; }

  /** The game leaves the stream (a replay): the fight on camera so far, if it makes a clip. What follows is another one. */
  cut(): ClipPlan | null { const plan = this.finish(); this.ep = null; return plan; }

  private close(ep: Episode, more: boolean): ClipPlan {
    this.ep = null;
    return { kills: ep.kills, sides: sidesOf(ep), objective: ep.objective, startWall: ep.startWall, more };
  }

  private follow(m: ClipMoment, picture: number) {
    const { slots, now, onAir } = m;
    const wallAt = (t: number) => now - Math.max(0, picture - t) * 1000;
    const first = this.seenT === null;
    const from = Math.max(0, slotAt(slots, Math.min(this.seenT ?? picture, picture)));
    const to = slotAt(slots, picture);
    this.seenT = picture;
    for (let i = from; i <= to; i++) {
      const s = slots[i]!;
      for (const f of s.fights) {
        const track = this.tracks.get(f.id) ?? { members: new Set<number>(), lastT: s.t };
        this.tracks.set(f.id, track);
        track.lastT = Math.max(track.lastT, s.t);
        for (const c of f.members) track.members.add(c);
        if (onAir === null || s.paused || !f.members.includes(onAir)) continue;
        const ep = this.open(wallAt(s.t), s.t);
        ep.objective ||= f.objective;
        for (const c of f.members) this.addHero(ep, s, c);
      }
      for (const k of s.kills) {
        const id = `${k.victim}:${k.time}`;
        if (k.victim === null || k.time > picture || this.seenKills.has(id)) continue;
        this.seenKills.set(id, k.time);
        // Kills from before the first look weren't seen on camera.
        if (first || onAir === null || !this.onCamera(k.victim, k.attacker, k.time, onAir)) continue;
        const teams = Object.fromEntries([k.victim, k.attacker].flatMap((c) => (c !== null && s.teams[c] !== undefined ? [[c, s.teams[c]!]] : [])));
        const kill: ClipKill = { time: k.time, wall: wallAt(k.time), victim: k.victim, attacker: k.attacker, teams };
        const ep = this.open(kill.wall, k.time);
        ep.kills.push(kill); this.recent.push(kill);
        for (const c of [k.victim, k.attacker]) if (c !== null) this.addHero(ep, s, c);
      }
    }
    for (const [id, t] of this.tracks) if (picture - t.lastT > 60) this.tracks.delete(id);
    for (const [id, t] of this.seenKills) if (picture - t > 120) this.seenKills.delete(id);
    this.recent = this.recent.filter((k) => now - k.wall < 600_000);
  }

  private open(wall: number, t: number): Episode {
    this.ep ??= { startWall: wall, lastT: t, sides: new Map(), objective: false, kills: [] };
    this.ep.lastT = Math.max(this.ep.lastT, t);
    return this.ep;
  }

  private addHero(ep: Episode, s: PlanSlot, c: number) {
    const team = s.teams[c];
    if (team === undefined) return;
    if (!ep.sides.has(team)) ep.sides.set(team, new Set());
    ep.sides.get(team)!.add(c);
  }

  private onCamera(victim: number, attacker: number | null, time: number, onAir: number): boolean {
    if (onAir === victim || onAir === attacker) return true;
    return [...this.tracks.values()].some((t) => time - t.lastT <= KILL_LAG_SEC && t.members.has(victim) && t.members.has(onAir));
  }

  /** One of the fight's heroes falls soon in the picture, even if the fight itself has broken up. */
  private killComing(ep: Episode, slots: readonly PlanSlot[], picture: number): boolean {
    const heroes = new Set([...ep.sides.values()].flatMap((side) => [...side]));
    for (let i = Math.max(0, slotAt(slots, picture)); i < slots.length && slots[i]!.t <= picture + JOIN_SEC; i++) {
      if (slots[i]!.kills.some((k) => k.victim !== null && k.time > picture && k.time <= picture + JOIN_SEC && heroes.has(k.victim))) return true;
    }
    return false;
  }
}

const sidesOf = (ep: Episode): Record<number, number[]> => Object.fromEntries([...ep.sides].map(([t, set]) => [t, [...set].sort((a, b) => a - b)]));

/** A suggested title from the kills on camera: who got several, who killed whom, or the fight's score. */
export function clipTitle(f: ClipFacts, name: (controller: number) => string): string {
  const teamOf = (c: number) => Object.entries(f.sides).find(([, cs]) => cs.includes(c))?.[0];
  const by = new Map<number, number>();
  for (const k of f.kills) if (k.attacker !== null) by.set(k.attacker, (by.get(k.attacker) ?? 0) + 1);
  const [top, n] = [...by].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  const at = f.objective ? ' at an objective' : '';
  const size = [2, 3].map((t) => f.sides[t]?.length ?? 0);
  const fight = size[0] && size[1] ? `${size[0]}v${size[1]} fight` : 'fight';
  if (!f.kills.length) return size[0] && size[1] ? `${fight}${at}` : 'Clip';
  if (top !== null && n >= 2) return `${name(top)}: ${n} kills${at}`;
  if (f.kills.length === 1) return `${top === null ? `${name(f.kills[0]!.victim)} dies` : `${name(top)} kills ${name(f.kills[0]!.victim)}`}${at}`;
  const lost = (t: string) => f.kills.filter((k) => teamOf(k.victim) === t).length;
  const amber = lost('3'); const sapphire = lost('2');
  const score = amber === sapphire ? `${amber}–${sapphire}` : amber > sapphire ? `Amber ${amber}–${sapphire}` : `Sapphire ${sapphire}–${amber}`;
  return `${fight}, ${score}${at}`;
}

/** Whom a clip is about: the hero with the most kills in it, and the team with more. */
function standOut(f: ClipFacts): Pick<Clip, 'star' | 'team'> {
  const count = (of: (k: ClipKill) => number | null | undefined) => {
    const n = new Map<number, number>();
    for (const k of f.kills) { const x = of(k); if (x !== null && x !== undefined) n.set(x, (n.get(x) ?? 0) + 1); }
    return [...n].sort((a, b) => b[1] - a[1]);
  };
  const teams = count((k) => (k.attacker === null ? null : k.teams[k.attacker]));
  return { star: count((k) => k.attacker)[0]?.[0] ?? null, team: teams[0] && teams[0][1] !== teams[1]?.[1] ? teams[0][0] : null };
}

/** How many clips a reel of top plays has. */
export const TOP_PLAYS = 5;
/** The best clips with a kill in them: the most kills first, then fights at an objective, then the latest. In the match's order. */
export function topPlays<T extends Pick<Clip, 'id' | 'kills' | 'objective'>>(clips: readonly T[], n = TOP_PLAYS): T[] {
  return clips.filter((c) => c.kills > 0).sort((a, b) => b.kills - a.kills || Number(b.objective) - Number(a.objective) || b.id - a.id)
    .slice(0, n).sort((a, b) => a.id - b.id);
}

export interface Clip {
  id: number;
  kind: 'auto' | 'manual';
  state: 'saving' | 'saved' | 'failed';
  title: string;
  /** Game time on screen when it was saved; null when the picture's time is unknown. */
  time: number | null;
  kills: number;
  /** Game times of its first and last kill; null without one. */
  killsAt: [number, number] | null;
  sides: Record<number, number[]>;
  /** The fight was at an objective. */
  objective: boolean;
  /** Who got the most kills in it, and the team that got more; null when nobody did, or both got the same. */
  star: number | null;
  team: number | null;
  /** The picture delay was only estimated, so the clip may start or end a few seconds off. */
  estimated: boolean;
  /** The fight went on after it. */
  more: boolean;
  /** Seconds from the clip's end back to where the fight began on camera; null when unknown or before the clip. */
  fightSec: number | null;
  /** Seconds at its end that hold no replay; null when none of it does. */
  cleanSec: number | null;
  /** The file's name (OBS's folder isn't shown: it can name the Windows user). */
  file: string | null;
  /** Why it failed. */
  note: string | null;
  /** There is a still of it (`ClipDesk.pictureOf`). */
  picture: boolean;
}

export interface ClipDeskOptions {
  minKills: number;
  save: () => Promise<string>;
  name: (controller: number) => string;
  log: (line: string) => void;
  /** What OBS shows now, for a clip's picture; a clip without one is saved all the same. */
  still?: () => Promise<Buffer | null>;
  /** Each saved clip with its full path, for the list kept next to the recording. */
  onSaved?: (clip: Clip, path: string) => void;
}

const MAX_LISTED = 50;

/** Two fights that waited for the same moment make one clip. */
function joined(a: ClipPlan, b: ClipPlan): ClipPlan {
  const sides: Record<number, number[]> = {};
  for (const [t, cs] of [...Object.entries(a.sides), ...Object.entries(b.sides)]) sides[Number(t)] = [...new Set([...(sides[Number(t)] ?? []), ...cs])].sort((x, y) => x - y);
  return { kills: [...a.kills, ...b.kills], sides, objective: a.objective || b.objective, startWall: a.startWall ?? b.startWall, more: b.more };
}

/** Saves the clips and keeps their list. */
export class ClipDesk {
  /** Newest first. */
  readonly clips: Clip[] = [];
  private tracker: ClipTracker;
  private nextId = 1;
  private working = new Set<Promise<void>>();
  /** Each saved clip's full path, which no screen gets. */
  private paths = new Map<number, string>();
  /** A fight that waits until the replay before it has left OBS's replay buffer. */
  private held: ClipPlan | null = null;
  /** Stills, kept in memory only, and the one taken at the newest kill on camera. */
  private pictures = new Map<number, Buffer>();
  private shot: Promise<Buffer | null> | null = null; private shotKill: number | null = null;

  constructor(private o: ClipDeskOptions) { this.tracker = new ClipTracker(o.minKills); }

  /** Where a saved clip's file is; null while there is none. */
  pathOf(id: number): string | null { return this.paths.get(id) ?? null; }

  /** A clip's still, as a JPEG; null while there is none. */
  pictureOf(id: number): Buffer | null { return this.pictures.get(id) ?? null; }
  private shoot(): Promise<Buffer | null> { return Promise.resolve().then(() => this.o.still?.() ?? null).catch(() => null); }

  /** Follows the picture. With `auto`, saves each fight that ends in it, or with `hold` (the buffer has a replay in it) once that is over. */
  tick(m: ClipMoment, o: { auto: boolean; estimated: boolean; hold?: boolean }) {
    if (this.held && !o.hold) { const plan = this.held; this.held = null; if (o.auto) this.save('auto', plan, plan.more, m, o.estimated); }
    const plan = this.tracker.step(m);
    const kill = this.tracker.newestKill;
    if (kill !== null && kill !== this.shotKill && this.o.still) { this.shotKill = kill; this.shot = this.shoot(); }
    if (!plan || !o.auto) return;
    if (o.hold) this.held = this.held ? joined(this.held, plan) : plan;
    else this.save('auto', plan, plan.more, m, o.estimated);
  }

  /** A replay takes the stream: saves the fight on camera so far, unless an earlier replay is still in the buffer. */
  async cut(m: Pick<ClipMoment, 'picture' | 'now' | 'bufferSec'>, o: { auto: boolean; estimated: boolean; hold: boolean }) {
    const plan = this.tracker.cut(); const lost = this.held ?? (o.hold ? plan : null);
    this.held = null;
    if (lost && o.auto) this.o.log(`CLIP  not saved: ${clipTitle(lost, this.o.name)}. Two replays were too close together for a clip without either.`);
    if (!plan || !o.auto || o.hold) return;
    this.save('auto', plan, true, m, o.estimated);
    await Promise.all(this.working);
  }

  /** Saves what the buffer holds now. */
  now(title: string, m: Pick<ClipMoment, 'picture' | 'now' | 'bufferSec'>, estimated: boolean, cleanSec: number | null = null): Clip {
    return this.save('manual', this.tracker.takeNow(m.now, m.bufferSec ?? DEFAULT_BUFFER_SEC), false, m, estimated, title, cleanSec);
  }

  /** The run ends: saves the fight on camera, if any, and waits a little for the files. */
  async finish(m: Pick<ClipMoment, 'picture' | 'now' | 'bufferSec'>, o: { auto: boolean; estimated: boolean }, waitMs = 5000) {
    const plan = o.auto ? this.tracker.finish() : null;
    if (plan) this.save('auto', plan, true, m, o.estimated);
    if (!this.working.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(this.working), new Promise((r) => { timer = setTimeout(r, waitMs); })]);
    clearTimeout(timer);
  }

  private save(kind: Clip['kind'], f: ClipFacts, more: boolean, m: Pick<ClipMoment, 'picture' | 'now' | 'bufferSec'>, estimated: boolean, title = '', cleanSec: number | null = null): Clip {
    const fightSec = f.startWall === null ? null : Math.round((m.now - f.startWall) / 1000);
    const clip: Clip = {
      id: this.nextId++, kind, state: 'saving', title: title || clipTitle(f, this.o.name), time: m.picture, kills: f.kills.length, killsAt: f.kills.length ? [Math.min(...f.kills.map((k) => k.time)), Math.max(...f.kills.map((k) => k.time))] : null, sides: f.sides, objective: f.objective, ...standOut(f),
      estimated, more, fightSec: fightSec !== null && fightSec <= (m.bufferSec ?? DEFAULT_BUFFER_SEC) ? fightSec : null, cleanSec, file: null, note: null, picture: false,
    };
    this.clips.unshift(clip);
    if (this.clips.length > MAX_LISTED) { const { id } = this.clips.pop()!; this.paths.delete(id); this.pictures.delete(id); }
    const shot = f.kills.length ? this.shot : kind === 'manual' && this.o.still ? this.shoot() : null; this.shot = null;
    void shot?.then((jpg) => { if (jpg && this.clips.includes(clip)) { this.pictures.set(clip.id, jpg); clip.picture = true; } });
    const work = this.o.save().then((path) => {
      clip.state = 'saved'; clip.file = path.split(/[\\/]/).pop() || null;
      if (path) this.paths.set(clip.id, path);
      this.o.log(`CLIP  #${clip.id} saved: ${clip.title}${clip.file ? `  → ${clip.file}` : ''}${estimated && kind === 'auto' ? ' (timed on an estimated picture delay)' : ''}`);
      this.o.onSaved?.(clip, path);
    }).catch((e: Error) => {
      if (clip.state === 'saved') { this.o.log(`CLIP  #${clip.id}: the clip list wasn't written: ${e.message}`); return; }
      clip.state = 'failed'; clip.note = e.message;
      this.o.log(`CLIP  #${clip.id} NOT saved (${clip.title}): ${e.message}`);
    }).finally(() => { this.working.delete(work); });
    this.working.add(work);
    return clip;
  }
}
