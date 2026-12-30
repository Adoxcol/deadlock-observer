import { parseEntityEventName } from '../live/normalize.js';
import { OBJECTIVE_TYPES } from './analyze.js';

/**
 * Smart Observer world model. Takes raw live-events payloads (the objects `LiveManager` receives and the
 * recorder saves, unchanged) and keeps per-hero and per-objective state plus the derived signals the
 * director needs: velocity, health ratio, alive flag and decaying damage windows.
 *
 * Time is game time in seconds from the `game_time` envelope field. When an event has only a tick, it is
 * converted with the last seen tick/game-time offset at 64 ticks per second (the tick interval upstream reads
 * from `CSVCMsg_ServerInfo`). A value the stream didn't provide stays null; nothing is filled in.
 */

export const TICKS_PER_SECOND = 64;
/** Deadlock's two playing teams (2 = Amber, 3 = Sapphire, as in the simulator and match data). */
export const PLAYING_TEAMS = [2, 3] as const;

export interface WorldConfig {
  /** Time constant of the velocity EMA, in game seconds. */
  velocityTauSec: number;
  /** Half-life of the damage windows, in game seconds. */
  damageHalfLifeSec: number;
  /** A position jump faster than this (units/s) is a teleport or respawn and resets the velocity. */
  teleportSpeed: number;
  /**
   * After a death, positive health on the hero's pawn is only treated as a respawn this many game seconds later, unless
   * the controller has moved to its observer pawn and back (the respawn itself).
   */
  respawnGuardSec: number;
  /** Live use: telemetry older than this (wall seconds) makes the frame stale. */
  staleSec: number;
}

/**
 * Mid-Boss respawn delays after its first, second and later kills (the research report; the three November 2026
 * recordings matched it to the second: 7, 6, then 5 minutes).
 */
export const MID_BOSS_RESPAWN_SEC = [420, 360, 300] as const;
/** A forward jump of `ultimate_cooldown_end` by more than this from a ready state is an ultimate cast. */
export const ULT_CAST_MIN_SEC = 10;
/** How long a hero's past deaths are kept, for `deadBetween` (the picture runs up to about 40 s behind telemetry). */
export const DEATH_KEEP_SEC = 120;

/**
 * Objective timing the telemetry gives. The Urn and the Rift have no entity: only the game's music cues mark them
 * (`idol_announce` at each Urn, `koth_announce` at each Rift; they matched the schedule in three recordings, but which
 * cue is which objective is inferred, not documented). The Mid-Boss is an entity, so its pit and kills are known.
 */
export interface Schedule {
  /** Game times of the Mid-Boss kills so far (its health reaching 0). */
  midBossKills: number[];
  /** When the next Mid-Boss spawns, after a kill; null while one is up or before any kill. */
  midBossSpawnAt: number | null;
  /** The Mid-Boss pit (its entity's position), null until seen. */
  midBossPit: [number, number, number] | null;
  /** Game time of the newest music cue, by cue name (`idol_announce`, `koth_announce`, `rejuv_drop`, …). */
  cues: Record<string, number>;
}

/**
 * How far from the Mid-Boss (level, then up or down) counts as in its pit. The pit lies under other floors: on a December
 * 2026 recording the boss stands at height -823, heroes in the pit at -640 to -900, and heroes right above it at -96 and up.
 */
const PIT_RADIUS = 1500; const PIT_HEIGHT = 450;
export const inPit = (p: readonly number[] | null, pit: readonly number[] | null): boolean => !!p && !!pit
  && Math.hypot(p[0]! - pit[0]!, p[1]! - pit[1]!) <= PIT_RADIUS && Math.abs(p[2]! - pit[2]!) <= PIT_HEIGHT;

export interface KillEvent {
  time: number; tick: number;
  /** Controller indices, null when the entity isn't a known hero. */
  victim: number | null; attacker: number | null; assisters: number[];
  firstBlood: boolean;
}

/** A trained ability: its live-events ID and how many of its three upgrades it has. */
export interface AbilityState { id: number; tier: number }
/**
 * What the overlay's player card shows beyond the director's own needs, null until the stream has said it. The stream has
 * no cooldown but the ultimate's, and no unspent souls or respawn time.
 */
export interface HeroStats {
  level: number | null; kills: number | null; deaths: number | null; assists: number | null; lastHits: number | null; heroDamage: number | null;
  /** Item IDs in the order the stream lists them. */
  items: readonly number[];
  abilities: readonly AbilityState[];
  /** Seconds until a trained ultimate is ready, 0 when it is. */
  ultIn: number | null;
  /**
   * The highest health seen since the stream last changed `max_health`, or that when it's higher: the reported maximum
   * lags (two recordings: health was above it in 23-95 % of a hero's updates, up to three times it).
   */
  healthPeak: number | null;
}
export const noStats = (): HeroStats => ({ level: null, kills: null, deaths: null, assists: null, lastHits: null, heroDamage: null, items: [], abilities: [], ultIn: null, healthPeak: null });

interface HeroState {
  controller: number; pawn: number | null; slot: number | null; name: string | null; team: number | null; heroId: number | null;
  position: [number, number, number] | null; positionAt: number | null;
  velocity: [number, number, number];
  health: number | null; maxHealth: number | null;
  alive: boolean; diedAt: number | null; killedBy: number | null;
  /**
   * The pawn that named this controller (the hero), the pawn the controller points at now, whether the two have been
   * seen equal (so the controller's pawn field can be trusted), and whether the controller left the hero pawn since
   * the death. A dead hero's controller points at an observer pawn (four recordings: 4.0 s after each death) until
   * the respawn; a dead pawn can still report positive health before that (two deaths in one match).
   */
  heroPawn: number | null; ctrlPawn: number | null; linked: boolean; away: boolean;
  /** Deaths as [died, respawned) in game time, the newest open while dead; kept for `DEATH_KEEP_SEC`. */
  deaths: Array<[number, number | null]>;
  netWorth: number | null; heroDamageTotal: number | null;
  damageTaken: number; damageDealt: number; decayAt: number;
  /** `ultimate_cooldown_end` (server clock: tick / 64 less the pauses, not game time) and `ultimate_trained`; last cast, game time. */
  ultEnd: number | null; ultTrained: boolean | null; ultCastAt: number | null;
  stats: HeroStats;
}

interface ObjectiveState {
  key: string; type: string; entity: number; team: number | null; lane: number | null;
  position: [number, number, number] | null; health: number | null; maxHealth: number | null; alive: boolean;
  damage: number; decayAt: number;
}

export interface HeroFrame {
  controller: number; slot: number | null; name: string | null; team: number; heroId: number | null;
  alive: boolean; diedAt: number | null; killedBy: number | null;
  /** Null until the hero's pawn has reported a position. */
  position: [number, number, number] | null;
  velocity: [number, number, number];
  health: number | null; maxHealth: number | null;
  /** health / maxHealth, null when either is unknown. */
  hpRatio: number | null;
  /** Health lost over the damage window (decayed), from the pawn's health. */
  damageTaken: number;
  /** Hero damage dealt over the damage window (decayed), from the controller's cumulative `hero_damage`. */
  damageDealt: number;
  netWorth: number | null;
  /** Ultimate trained and off cooldown; null when the stream hasn't said. */
  ultReady: boolean | null;
  /** Game time of the hero's last ultimate cast (a jump of its cooldown end), null before one. */
  ultCastAt: number | null;
  stats: HeroStats;
}

export interface ObjectiveFrame {
  key: string; type: string; team: number | null; lane: number | null;
  position: [number, number, number] | null; health: number | null; maxHealth: number | null; alive: boolean;
  /** Health lost over the damage window (decayed). */
  damage: number;
}

/** A neutral camp with at least one creature left. `size`: 1 to 3, by its strongest creature. */
export interface CampFrame { x: number; y: number; size: 1 | 2 | 3 }

interface Neutral { spawned: number | null; x: number; y: number; maxHealth: number }

/** Creatures of one camp spawn together, this close to another of it (checked on three recordings, December 2026). */
const CAMP_LINK = 450;
/** The strongest creature's health from which a camp is the middle or the large size: it grows over a match, but the three never met. */
const CAMP_SIZES = [320, 1000] as const;

/** The camps the living neutrals make up. A camp keeps its place while it's being cleared only as far as who is left allows. */
function campsOf(neutrals: readonly Neutral[]): CampFrame[] {
  const left = new Set(neutrals); const camps: CampFrame[] = [];
  for (const first of neutrals) {
    if (!left.delete(first)) continue;
    const camp = [first];
    for (const a of camp) for (const b of left) if (a.spawned === b.spawned && Math.hypot(a.x - b.x, a.y - b.y) <= CAMP_LINK) { left.delete(b); camp.push(b); }
    const mean = (of: (n: Neutral) => number) => camp.reduce((s, n) => s + of(n), 0) / camp.length;
    const most = Math.max(...camp.map((n) => n.maxHealth));
    camps.push({ x: mean((n) => n.x), y: mean((n) => n.y), size: most >= CAMP_SIZES[1] ? 3 : most >= CAMP_SIZES[0] ? 2 : 1 });
  }
  return camps;
}

export interface WorldFrame {
  time: number; tick: number; paused: boolean;
  /** Heroes on the two playing teams, sorted by controller index. */
  heroes: HeroFrame[];
  objectives: ObjectiveFrame[];
  /** The neutral camps that are up. */
  camps?: readonly CampFrame[];
  schedule: Schedule;
  /** Kills since the previous frame. */
  kills: KillEvent[];
  /** No telemetry for longer than `staleSec` (wall clock) before this frame. */
  stale: boolean;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const vec3 = (v: unknown): [number, number, number] | null =>
  (Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((x) => typeof x === 'number' && Number.isFinite(x)) ? [v[0], v[1], v[2]] as [number, number, number] : null);

/** `pausedAt`: the game is paused in this payload, since that tick. */
export type Payload = [name: string, data: Record<string, unknown>, receiptMs: number | undefined, pausedAt?: number];

const MARKER_FIELDS = new Set(['event_type', 'tick', 'game_time']);
/** A payload at tick 0 with nothing but its type, tick and time. One that carries game data (an entity's) is kept as it is. */
const isStreamMarker = (d: Record<string, unknown>) => Object.keys(d).every((k) => MARKER_FIELDS.has(k));
const untimed = (d: Record<string, unknown>) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'tick' && k !== 'game_time'));

/**
 * live-events stamps the first ticks of each stream (from the full frame it starts with) with raw `tick / 64` as their game
 * time, before it has read the game's start time and pauses, then sends the real clock. Seen November 2026 on a match
 * joined 24 minutes in: 24:04 on the first one or two ticks, then 22:00 (the match had 52 s before its start and 71 s of
 * pauses). Code that keeps the newest game time would stay on the bad value for minutes, freezing the director.
 *
 * This holds a stream's first ticks (a payload at tick 0 starts a stream) while they carry the first tick's raw time. When
 * a tick brings an earlier time, each held payload gets that time less the ticks between. Otherwise they pass unchanged.
 *
 * Each stream opens with a bare `tick_end` at tick 0, game time 0 (all three recordings of November 2026), wherever the
 * match is. It marks the stream's start, not a game moment, so it's passed on without its tick and time: otherwise the
 * director stepped at 0:00 and a replay counted from there (a match joined at 28:54 showed 29 minutes suspended).
 */
export class StreamStartFix {
  private held: Array<{ p: Payload; tick: number }> = [];
  private raw: number | null = null;
  private armed = true;

  /** Feeds one payload; returns the payloads to process now, in order. */
  push(name: string, data: Record<string, unknown>, receiptMs?: number): Payload[] {
    const p: Payload = [name, data, receiptMs];
    const tick = num(data.tick); const gt = num(data.game_time);
    if (tick === 0) {
      const out = this.flush(); this.armed = true;
      out.push(isStreamMarker(data) ? [name, untimed(data), receiptMs] : p);
      return out;
    }
    if (!this.armed) return [p];
    const last = this.held[this.held.length - 1]?.tick ?? null;
    if (last === null) {
      if (tick === null || gt === null) return [p];
      // Only a raw stamp is held; anything else is a real clock.
      if (Math.abs(gt - tick / TICKS_PER_SECOND) >= 0.01) { this.armed = false; return [p]; }
      this.raw = gt; this.held.push({ p, tick }); return [];
    }
    const first = this.held[0]!.tick;
    if (tick === null || tick <= last || ((gt === null || Math.abs(gt - this.raw!) < 0.01) && tick - first < 2 * TICKS_PER_SECOND)) {
      this.held.push({ p, tick: tick ?? last }); return [];
    }
    const out = this.flush(gt !== null && gt < this.raw! - 1 ? { tick, time: gt } : null);
    out.push(p);
    return out;
  }

  /** Releases what is held (the stream ended, or the real clock came), timed back from `real` when given. */
  flush(real: { tick: number; time: number } | null = null): Payload[] {
    const out = this.held.map(({ p: [n, d, r], tick }): Payload =>
      [n, real && num(d.game_time) !== null ? { ...d, game_time: real.time - (real.tick - tick) / TICKS_PER_SECOND } : d, r]);
    this.held = []; this.raw = null; this.armed = false;
    return out;
  }
}

/** After a resume, payloads of the same moment still carry the time that ran on. */
const RESUME_TICKS = TICKS_PER_SECOND;

/**
 * Makes game time stand still while the game is paused, as the match clock on screen does. live-events counts `game_time` on
 * through a pause, and the payload that ends it still has that time; the next one has gone back by the pause's length
 * (12 pauses in five recorded matches, November and December 2026; API_FEASIBILITY.md). Code that keeps the newest game time would
 * then wait at the wrong one for as long as the pause was. Ticks count on through a pause and aren't touched.
 *
 * A stream joined during a pause says so only after other payloads of its first tick, so those wait for it.
 */
export class PauseFix {
  /** `time`: what the match clock stands at. */
  private pause: { tick: number; time: number } | null = null;
  private resumed: { tick: number; time: number } | null = null;
  private held: Payload[] = [];
  private opening: { tick: number | null } | null = null;

  /** A stream (re)started: whatever was paused may not be any more. */
  restart(): Payload[] { const out = this.flush(); this.pause = null; this.resumed = null; this.opening = { tick: null }; return out; }

  push(p: Payload): Payload[] {
    const tick = num(p[1].tick);
    if (!this.opening || (tick === null && !this.held.length)) return [this.timed(p)];
    this.opening.tick ??= tick;
    if (tick !== null && tick !== this.opening.tick) return [...this.flush(), this.timed(p)];
    if (pausedBy(p) === null) { this.held.push(p); return []; }
    const rules = this.timed(p);
    return [...this.flush(), rules];
  }

  /** Releases what waits. */
  flush(): Payload[] { const out = this.held.map((p) => this.timed(p)); this.held = []; this.opening = null; return out; }

  private timed(p: Payload): Payload {
    const [name, data, at] = p;
    const tick = num(data.tick); let gt = num(data.game_time);
    const r = this.resumed;
    if (r && tick !== null) {
      const real = r.time + Math.max(0, tick - r.tick) / TICKS_PER_SECOND;
      if (tick - r.tick > RESUME_TICKS) this.resumed = null;
      else if (gt !== null && gt > real + 0.25) gt = real;
    }
    const paused = pausedBy(p);
    if (paused && !this.pause && tick !== null && gt !== null) {
      const since = num(data.pause_start_tick);
      const from = since !== null && since > 0 && since <= tick ? since : tick;
      this.pause = { tick: from, time: gt - (tick - from) / TICKS_PER_SECOND };
    }
    const now = this.pause;
    if (now && (tick !== null || gt !== null)) gt = now.time;
    if (paused === false && now) { this.pause = null; this.resumed = tick === null ? null : { tick, time: now.time }; }
    const d = gt === num(data.game_time) ? data : { ...data, game_time: gt };
    return this.pause ? [name, d, at, this.pause.tick] : [name, d, at];
  }
}

/** Whether a payload says the game is paused; null when it says nothing about it. */
const pausedBy = ([name, d]: Payload): boolean | null => (typeof d.game_paused === 'boolean' && parseEntityEventName(name)?.type === 'game_rules_proxy' ? d.game_paused : null);

/** Every payload on the match's own clock: the stream's first ticks and the game's pauses put right. Live and replay both read through it. */
export class MatchTime {
  private start = new StreamStartFix();
  private pauses = new PauseFix();

  /** Feeds one payload; returns the payloads to process now, in order. */
  push(name: string, data: Record<string, unknown>, receiptMs?: number): Payload[] {
    const ready = this.start.push(name, data, receiptMs);
    if (num(data.tick) !== 0) return ready.flatMap((p) => this.pauses.push(p));
    // The stream's first payload is the last of these; the others are the stream's before it.
    const first = ready.pop()!;
    return [...ready.flatMap((p) => this.pauses.push(p)), ...this.pauses.restart(), ...this.pauses.push(first)];
  }

  /** Releases what is held (the stream ended). */
  flush(): Payload[] { return [...this.start.flush().flatMap((p) => this.pauses.push(p)), ...this.pauses.flush()]; }
}

export class WorldModel {
  /** Game seconds of the newest event, null before any timed event. */
  time: number | null = null;
  tick = -1;
  paused = false;
  /** Wall time (ms) the newest event was received. */
  lastReceiptMs: number | null = null;
  private timeOffset: number | null = null;
  /** The match's start on the server's clock. */
  private startTime: number | null = null;
  private heroes = new Map<number, HeroState>();
  private pawnToCtrl = new Map<number, number>();
  private objectives = new Map<string, ObjectiveState>();
  private neutrals = new Map<number, Neutral>();
  /** Kept until a neutral spawns or falls. */
  private camps: CampFrame[] | null = null;
  private pendingKills: KillEvent[] = [];
  private seenKills = new Set<string>();
  private midBossKills: number[] = [];
  private cues: Record<string, number> = {};

  constructor(private cfg: WorldConfig) {}

  /** Applies one live-events payload. `receiptMs` is the wall time it arrived (recording `t`, or Date.now() live). */
  apply(name: string, data: Record<string, unknown>, receiptMs?: number): void {
    if (receiptMs !== undefined) this.lastReceiptMs = receiptMs;
    const tick = num(data.tick); const gt = num(data.game_time);
    if (tick !== null && gt !== null) this.timeOffset = gt - tick / TICKS_PER_SECOND;
    const t = gt ?? (tick !== null ? tick / TICKS_PER_SECOND + (this.timeOffset ?? 0) : null);
    if (tick !== null && tick > this.tick) this.tick = tick;
    if (t !== null && (this.time === null || t > this.time)) this.time = t;
    const now = this.time ?? 0;

    if (name === 'hero_killed') { this.kill(data, now); return; }
    if (name === 'music_queue') { if (typeof data.queue_name === 'string') this.cues[data.queue_name] = now; return; }
    const ent = parseEntityEventName(name);
    if (!ent) return;
    const idx = num(data.entity_index);
    if (ent.type === 'game_rules_proxy') {
      const start = num(data.game_start_time);
      if (start !== null && start > 0) this.startTime = start;
      if (typeof data.game_paused === 'boolean') { this.paused = data.game_paused; return; }
    }
    if (idx === null) return;
    if (ent.type === 'player_controller') this.controller(idx, data, now);
    else if (ent.type === 'player_pawn') this.pawn(idx, data, ent.delta, now);
    else if (ent.type === 'trooper_neutral') this.neutral(idx, data, ent.delta);
    else if (OBJECTIVE_TYPES.has(ent.type)) this.objective(ent.type, idx, data, ent.delta, now);
  }

  /**
   * The server's clock, which cooldowns end on. It stands still in a pause, as ticks don't: in three recordings a cast's cooldown
   * after a pause was shorter by exactly the pause when read on ticks (API_FEASIBILITY.md). Ticks until the match's start is known.
   */
  private server(): number { return this.startTime !== null && this.time !== null ? this.time + this.startTime : this.tick / TICKS_PER_SECOND; }

  private hero(ctrl: number): HeroState {
    let h = this.heroes.get(ctrl);
    if (!h) {
      h = { controller: ctrl, pawn: null, slot: null, name: null, team: null, heroId: null, position: null, positionAt: null, velocity: [0, 0, 0], health: null, maxHealth: null, alive: true, diedAt: null, killedBy: null, heroPawn: null, ctrlPawn: null, linked: false, away: false, deaths: [], netWorth: null, heroDamageTotal: null, damageTaken: 0, damageDealt: 0, decayAt: this.time ?? 0, ultEnd: null, ultTrained: null, ultCastAt: null, stats: noStats() };
      this.heroes.set(ctrl, h);
    }
    return h;
  }

  private decayHero(h: HeroState, t: number) {
    if (t <= h.decayAt) return;
    const f = 0.5 ** ((t - h.decayAt) / this.cfg.damageHalfLifeSec);
    h.damageTaken *= f; h.damageDealt *= f; h.decayAt = t;
  }

  private controller(idx: number, d: Record<string, unknown>, t: number) {
    const h = this.hero(idx);
    // While a hero is dead, the controller's pawn points at an observer pawn: only use it until the hero pawn reports in.
    const pawn = num(d.pawn);
    if (h.pawn === null && pawn !== null) { h.pawn = pawn; if (!this.pawnToCtrl.has(pawn)) this.pawnToCtrl.set(pawn, idx); }
    if (pawn !== null) {
      h.ctrlPawn = pawn;
      if (pawn === h.heroPawn) h.linked = true;
      // The controller moved off its hero's pawn: the hero is dead (also after a false respawn) until it comes back.
      else if (h.linked && h.heroPawn !== null) { h.away = true; if (h.alive) this.die(h, t); }
    }
    h.slot = num(d.player_slot) ?? h.slot;
    if (typeof d.steam_name === 'string') h.name = d.steam_name;
    h.team = num(d.team) ?? h.team; h.heroId = num(d.hero_id) ?? h.heroId;
    h.netWorth = num(d.net_worth) ?? h.netWorth;
    const dmg = num(d.hero_damage);
    if (dmg !== null) {
      this.decayHero(h, t);
      if (h.heroDamageTotal !== null && dmg > h.heroDamageTotal) h.damageDealt += dmg - h.heroDamageTotal;
      h.heroDamageTotal = dmg;
    }
    const s = h.stats;
    s.kills = num(d.kills) ?? s.kills; s.deaths = num(d.deaths) ?? s.deaths; s.assists = num(d.assists) ?? s.assists;
    s.lastHits = num(d.last_hits) ?? s.lastHits; s.heroDamage = dmg ?? s.heroDamage;
    // The lists come with every update: the old one is kept while nothing changed, since the overlay keeps minutes of them.
    if (Array.isArray(d.upgrades)) {
      const items = d.upgrades.filter((x): x is number => typeof x === 'number');
      if (items.length !== s.items.length || items.some((x, i) => x !== s.items[i])) s.items = items;
    }
    if (Array.isArray(d.ability_upgrades)) {
      const list: AbilityState[] = [];
      for (const a of d.ability_upgrades as Array<Record<string, unknown> | null>) {
        const id = num(a?.ability_id);
        // Not unlocked: another hero's ability, borrowed for a while.
        if (id !== null && a!.unlocked === true) list.push({ id, tier: Math.max(0, Math.min(3, num(a!.tier) ?? 0)) });
      }
      if (list.length !== s.abilities.length || list.some((x, i) => x.id !== s.abilities[i]!.id || x.tier !== s.abilities[i]!.tier)) s.abilities = list;
    }
    if (typeof d.ultimate_trained === 'boolean') h.ultTrained = d.ultimate_trained;
    // The cooldown end is on the server's clock: read on game time, 104 of 234 casts in three recordings came before the
    // previous end; on the server's clock 8 did. A cast is a forward jump from a ready state.
    const end = num(d.ultimate_cooldown_end);
    if (end !== null) {
      const server = this.server();
      if (h.ultEnd !== null && end > h.ultEnd + ULT_CAST_MIN_SEC && h.ultEnd <= server + 1) h.ultCastAt = t;
      h.ultEnd = end;
    }
  }

  private ctrlForPawn(pawn: number): number | null {
    const c = this.pawnToCtrl.get(pawn);
    if (c !== undefined) return c;
    for (const h of this.heroes.values()) if (h.pawn === pawn) return h.controller;
    return null;
  }

  private pawn(idx: number, d: Record<string, unknown>, delta: string, t: number) {
    const ctrlField = num(d.controller);
    if (ctrlField !== null) this.pawnToCtrl.set(idx, ctrlField);
    const ctrl = ctrlField ?? this.ctrlForPawn(idx);
    if (ctrl === null) return;
    const h = this.hero(ctrl);
    if (ctrlField !== null) { h.pawn = idx; h.heroPawn = idx; if (h.ctrlPawn === idx) h.linked = true; }
    h.team = num(d.team) ?? h.team; h.heroId = num(d.hero_id) ?? h.heroId;
    const max = num(d.max_health);
    if (max !== null && max !== h.maxHealth) { h.maxHealth = max; h.stats.healthPeak = max; }
    h.stats.level = num(d.level) ?? h.stats.level;
    if (delta === 'deleted') { h.position = null; h.positionAt = null; h.velocity = [0, 0, 0]; return; }

    const hp = num(d.health);
    if (hp !== null) {
      this.decayHero(h, t);
      if (h.health !== null && hp < h.health) h.damageTaken += h.health - hp;
      h.health = hp;
      if (hp > (h.stats.healthPeak ?? 0)) h.stats.healthPeak = hp;
      if (hp <= 0) { if (h.alive) this.die(h, t); }
      else if (!h.alive && this.respawned(h, idx, t)) {
        h.alive = true; h.diedAt = null; h.killedBy = null; h.velocity = [0, 0, 0]; h.positionAt = null; h.away = false;
        const last = h.deaths[h.deaths.length - 1];
        if (last && last[1] === null) last[1] = t;
      }
    }

    const pos = vec3(d.position);
    if (pos) {
      if (h.position && h.positionAt !== null && t > h.positionAt) {
        const dt = t - h.positionAt;
        const inst: [number, number, number] = [(pos[0] - h.position[0]) / dt, (pos[1] - h.position[1]) / dt, (pos[2] - h.position[2]) / dt];
        if (Math.hypot(...inst) > this.cfg.teleportSpeed) h.velocity = [0, 0, 0];
        else {
          const a = 1 - Math.exp(-dt / this.cfg.velocityTauSec);
          h.velocity = [h.velocity[0] + a * (inst[0] - h.velocity[0]), h.velocity[1] + a * (inst[1] - h.velocity[1]), h.velocity[2] + a * (inst[2] - h.velocity[2])];
        }
      }
      if (!h.position || h.positionAt === null || t > h.positionAt) h.positionAt = t;
      h.position = pos;
    }
  }

  private die(h: HeroState, t: number) {
    h.alive = false; h.diedAt = t; h.away = false;
    h.deaths = h.deaths.filter(([, end]) => end === null || end > t - DEATH_KEEP_SEC);
    h.deaths.push([t, null]);
  }

  /**
   * Was this hero dead at any moment from `from` to `to` (game time)? For a camera command that reaches a picture behind
   * telemetry: the world model's `alive` is the newest telemetry's. False for an unknown controller.
   */
  deadBetween(ctrl: number, from: number, to: number): boolean {
    const h = this.heroes.get(ctrl);
    return !!h && h.deaths.some(([start, end]) => start <= to && (end === null || end > from));
  }

  /** The heroes `deadBetween` is true for. */
  deadHeroes(from: number, to: number): number[] {
    return [...this.heroes.keys()].filter((c) => this.deadBetween(c, from, to));
  }

  /** Positive health on a dead hero's pawn: a respawn, or a dead pawn reporting in while the hero is still dead? */
  private respawned(h: HeroState, idx: number, t: number): boolean {
    if (h.linked && h.ctrlPawn !== idx) return false; // the controller is still on its observer pawn
    if (h.away) return true; // it went to the observer pawn and came back: the respawn
    return h.diedAt === null || t - h.diedAt >= this.cfg.respawnGuardSec;
  }

  private objective(type: string, idx: number, d: Record<string, unknown>, delta: string, t: number) {
    const key = `${type}:${idx}`;
    let o = this.objectives.get(key);
    if (!o) { o = { key, type, entity: idx, team: null, lane: null, position: null, health: null, maxHealth: null, alive: true, damage: 0, decayAt: t }; this.objectives.set(key, o); }
    o.team = num(d.team) ?? o.team; o.lane = num(d.lane) ?? o.lane; o.maxHealth = num(d.max_health) ?? o.maxHealth;
    o.position = vec3(d.position) ?? o.position;
    if (t > o.decayAt) { o.damage *= 0.5 ** ((t - o.decayAt) / this.cfg.damageHalfLifeSec); o.decayAt = t; }
    const hp = num(d.health);
    const wasAlive = o.alive;
    if (hp !== null) {
      if (o.health !== null && hp < o.health) o.damage += o.health - hp;
      o.health = hp;
      if (hp <= 0) o.alive = false;
    }
    if (type === 'mid_boss' && wasAlive && !o.alive) this.midBossKills.push(t);
    if (delta === 'deleted') o.alive = false;
  }

  private neutral(idx: number, d: Record<string, unknown>, delta: string) {
    if (delta === 'created') {
      const p = vec3(d.position);
      if (!p || num(d.health) === 0) return;
      this.neutrals.set(idx, { spawned: num(d.create_time), x: p[0], y: p[1], maxHealth: num(d.max_health) ?? 0 });
    } else {
      const hp = num(d.health);
      if (delta === 'updated' && (hp === null || hp > 0)) return;
      if (!this.neutrals.delete(idx)) return;
    }
    this.camps = null;
  }

  private kill(d: Record<string, unknown>, t: number) {
    const resolve = (raw: number | null): number | null => {
      if (raw === null || raw < 0) return null;
      return this.ctrlForPawn(raw) ?? (this.heroes.has(raw) ? raw : null);
    };
    const victim = resolve(num(d.entindex_victim) ?? num(d.victim));
    const attacker = resolve(num(d.entindex_attacker) ?? num(d.attacker));
    const assisters = (Array.isArray(d.entindex_assisters) ? d.entindex_assisters : [])
      .map((x) => resolve(num(x))).filter((x): x is number => x !== null && x !== attacker);
    const tick = num(d.tick) ?? this.tick;
    const key = `${tick}:${String(victim)}:${String(attacker)}`;
    if (this.seenKills.has(key)) return;
    this.seenKills.add(key);
    if (victim !== null) {
      const h = this.hero(victim);
      if (h.alive) this.die(h, t);
      h.killedBy = attacker;
    }
    this.pendingKills.push({ time: t, tick, victim, attacker, assisters: [...new Set(assisters)].sort((a, b) => a - b), firstBlood: d.first_blood === true });
  }

  /**
   * Snapshot at the newest game time. Drains the kills seen since the previous frame. `nowMs` is the wall
   * clock for the staleness check (live: Date.now(); replay: the receipt time of the next event).
   */
  frame(nowMs?: number): WorldFrame | null {
    if (this.time === null) return null;
    const t = this.time;
    const heroes: HeroFrame[] = [];
    for (const h of [...this.heroes.values()].sort((a, b) => a.controller - b.controller)) {
      if (h.team === null || !(PLAYING_TEAMS as readonly number[]).includes(h.team)) continue;
      this.decayHero(h, t);
      heroes.push({
        controller: h.controller, slot: h.slot, name: h.name, team: h.team, heroId: h.heroId,
        alive: h.alive, diedAt: h.diedAt, killedBy: h.killedBy,
        position: h.position, velocity: h.velocity, health: h.health, maxHealth: h.maxHealth,
        hpRatio: h.health !== null && h.maxHealth !== null && h.maxHealth > 0 ? Math.max(0, Math.min(1, h.health / h.maxHealth)) : null,
        damageTaken: h.damageTaken, damageDealt: h.damageDealt, netWorth: h.netWorth,
        ultReady: h.ultTrained === null || h.ultEnd === null ? null : h.ultTrained && this.server() >= h.ultEnd,
        ultCastAt: h.ultCastAt,
        stats: { ...h.stats, ultIn: h.ultTrained && h.ultEnd !== null ? Math.max(0, h.ultEnd - this.server()) : null },
      });
    }
    const objectives: ObjectiveFrame[] = [];
    for (const o of [...this.objectives.values()].sort((a, b) => a.key.localeCompare(b.key))) {
      if (t > o.decayAt) { o.damage *= 0.5 ** ((t - o.decayAt) / this.cfg.damageHalfLifeSec); o.decayAt = t; }
      objectives.push({ key: o.key, type: o.type, team: o.team, lane: o.lane, position: o.position, health: o.health, maxHealth: o.maxHealth, alive: o.alive, damage: o.damage });
    }
    const kills = this.pendingKills; this.pendingKills = [];
    const stale = nowMs !== undefined && (this.lastReceiptMs === null || nowMs - this.lastReceiptMs > this.cfg.staleSec * 1000);
    this.camps ??= campsOf([...this.neutrals.values()]);
    return { time: t, tick: this.tick, paused: this.paused, heroes, objectives, camps: this.camps, schedule: this.schedule(objectives), kills, stale };
  }

  private schedule(objectives: ObjectiveFrame[]): Schedule {
    const bosses = objectives.filter((o) => o.type === 'mid_boss');
    const pit = bosses.find((o) => o.position)?.position ?? null;
    const n = this.midBossKills.length; const lastKill = this.midBossKills[n - 1];
    const spawnAt = lastKill === undefined || bosses.some((o) => o.alive) ? null
      : lastKill + MID_BOSS_RESPAWN_SEC[Math.min(n, MID_BOSS_RESPAWN_SEC.length) - 1]!;
    return { midBossKills: [...this.midBossKills], midBossSpawnAt: spawnAt, midBossPit: pit, cues: { ...this.cues } };
  }
}
