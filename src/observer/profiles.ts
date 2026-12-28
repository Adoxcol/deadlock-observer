import { readFileSync } from 'node:fs';
import type { EngageConfig } from './engagements.js';
import type { WorldConfig } from './frames.js';
import type { ScoreConfig } from './scoring.js';

/** Switching policy. Times are game seconds. */
export interface SwitchConfig {
  /** Shortest time on a fight before a normal switch. */
  minHoldSec: number;
  /**
   * A challenger must beat the current shot (plus continuity bonus) by this fraction at the end of the minimum hold.
   * The margin then fades to 0 at 1.5 × the target shot length (`targetShotSec`, `ambientTargetShotSec`), so shot
   * lengths spread out instead of bunching at a timer's limit…
   */
  hysteresis: number;
  /** …for this long. */
  confirmSec: number;
  /** Another fight with kill threat at or above this is cut to early (past the minimum hold and the confirmation)… */
  emergencyThreat: number;
  /** …when the current shot is calm: it scores below this… */
  calmScore: number;
  /** …or its fight's kill threat (0 off a fight) is at least this much lower. Never while the pre-kill lock holds. */
  emergencyGap: number;
  /** Never leave a fight whose kill threat is at or above this (pre-kill lock). */
  lockThreat: number;
  /** Stay on a killed target this long, then follow the killer. */
  deathHoldSec: number;
  /** Returning to a target shown this recently is penalised… */
  pingPongWindowSec: number;
  /** …by this fraction of its score. */
  pingPongPenalty: number;
  /** Shortest time between two switches of any kind. */
  cooldownSec: number;
  /** Added to the current shot's score. */
  continuityBonus: number;
  /** Target shot length on a fight, and on a quiet (ambient) shot. The hysteresis margin reaches 0 at 1.5 × this. */
  targetShotSec: number;
  ambientTargetShotSec: number;
  /** Ambient (no fight) holds: no switch before the minimum, rotate after the maximum. */
  ambientMinHoldSec: number;
  ambientMaxHoldSec: number;
  /** Mode stays "aftermath" this long after the shown fight ends. */
  aftermathSec: number;
  /** Shortest time between shot-kind changes (POV/chase/overhead) on the same target. */
  reframeHoldSec: number;
  /** An engagement that vanishes for up to this long keeps its identity. */
  engagementGraceSec: number;
  /**
   * Team balance. Each team's screen time is counted with this half-life, and every candidate's score is multiplied
   * by clamp(1 + `teamBalanceGain` × (0.5 − its team's share), `teamBalanceMin`, `teamBalanceMax`)…
   */
  teamHalfLifeSec: number;
  teamBalanceGain: number;
  teamBalanceMin: number;
  teamBalanceMax: number;
  /** …only while the less-shown team has at least this many heroes alive. */
  teamBalanceMinAlive: number;
  /** After this long on one team's heroes, cut to the other team (at the end of a minimum hold, outside a pre-kill lock). */
  teamRunCapSec: number;
  /** A fight's side without its focus hero scores this share of the fight's score. */
  otherSideShare: number;
  /** Swapping to the other side of the fight on camera: a shorter minimum hold and a lower hysteresis (also fading). */
  sideSwapMinHoldSec: number;
  sideSwapHysteresis: number;
  /** After a death hold, the killer and the victim's nearest teammate get this added to their score. */
  followupBonus: number;
  /** On an ambient rotation, the other team's best candidate is taken when it scores within this share of the best. */
  quietTeamPreference: number;
}

/**
 * The lookahead planner (planner.ts, P2). Telemetry runs ahead of the client's picture, so the camera can be planned
 * over the known window (the lead less `marginSec`) instead of reacting. Values are in score × seconds; every number
 * here is a placeholder, measured only on three replays (docs/OBSERVER.md).
 */
export interface PlanConfig {
  /** Slot length, seconds; the plan is redone every slot. */
  slotSec: number;
  /** The plan stops this far short of the newest telemetry (a tick there may not have fully arrived). */
  marginSec: number;
  /** Below this lead the reactive director cuts instead. */
  minLeadSec: number;
  /** The plan looks at most this far ahead, however long the lead (it bounds the work per plan). */
  horizonSec: number;
  /** Shortest shot the planner chooses to end (a hero dying or vanishing can end one sooner, at `shortShotCost`). */
  minShotSec: number;
  shortShotCost: number;
  /** Shot lengths are costed as a log-normal with this median and sigma: (ln d − µ)²/(2σ²) + ln d, less its minimum. */
  medianShotSec: number;
  shotSigma: number;
  rhythmWeight: number;
  /**
   * Each cut costs this. With `minShotSec` 5, `medianShotSec` 10 and `pingPongCost` 4 (raised from 3, 7.5, 1 and 2 after a
   * live run looked choppy, December 2026) five recordings get 5.1 cuts a minute instead of 6.7 and 2 shots under 4 s
   * instead of 55, for 6 fewer of 230 kills in the shot.
   */
  cutCost: number;
  /**
   * Each second of play a shot runs past `longShotSec` costs `longShotCost` (a game pause doesn't count). The rhythm cost
   * barely grows past the median (a shot already long costs about the same to end now or later), so without this a hero
   * worth a little more than the rest kept the camera for up to 47 s of play on three replays (December 2026); the director
   * rotates such a shot after 6–12 s.
   */
  longShotSec: number;
  longShotCost: number;
  /** Fight members other than their side's focus are worth this share of the side's score. */
  memberShare: number;
  /**
   * Added to the value of heroes in the Mid-Boss pit while the boss is under attack (all of it once the boss lost
   * `score.objectiveDamageScale` of its health over the damage window) and for `pitAfterSec` after it dies, when the Rejuvenator
   * is there to take. A team alone with the boss otherwise scores as a quiet moment, and any small fight elsewhere wins.
   */
  pitBonus: number;
  pitAfterSec: number;
  /** A kill on camera: the full reward with `leadInSec` of lead-in or more, less with less. */
  killReward: number;
  /**
   * …plus this for any kill in the shot, whatever its lead-in or aftermath. With two kills a few seconds apart in two
   * fights, it pays for a short aftermath on the first to catch the second; with one kill it changes nothing. Not paid
   * on a victim the shot reached less than `arriveDeathSec` before the death.
   */
  killSeenReward: number;
  leadInSec: number;
  /** A kill on a fight member who is neither victim nor killer earns this share. */
  fightKillShare: number;
  /** A shot ending sooner than this after a kill on it earns `aftermathShare` of the reward; a dead hero can be shown this long. */
  aftermathSec: number;
  aftermathShare: number;
  /** A dead hero, while shown, is worth this share of their value alive (the victim's side of a kill against the killer's). */
  deathValueShare: number;
  /** Cutting back to a hero shown within `pingPongSec`. */
  pingPongSec: number;
  pingPongCost: number;
  /** Leaving a hero less than `cutAwaySec` before a kill they are in. */
  cutAwaySec: number;
  cutAwayCost: number;
  /** Arriving on a hero less than `arriveDeathSec` before they die. */
  arriveDeathSec: number;
  arriveDeathCost: number;
  /** A changed plan replaces the old one's next cut only when it scores this much more. */
  replanMargin: number;
}

/**
 * Camera framing (P3): close and far view by dolly, and an overview from a free camera above big fights (framing.ts).
 * The commands are in Deadlock's command list, but none has been tried on a live client yet, so every number here is a
 * placeholder until the live tests in docs/OBSERVER.md §7 measure it. The spectator uses them only with `--framing` or
 * `--overview`.
 */
export interface CameraConfig {
  /** `spec_dolly_in` sent this many times reaches close view from any zoom (`citadel_observer_max_dolly_level` is 16). */
  closeSteps: number;
  /** Far view: close view, then this many `spec_dolly_out` (how far one step moves is unmeasured). */
  farSteps: number;
  /**
   * Chase and overhead shots in far view. Off: in far view Deadlock's camera keeps the direction it had at the cut and never
   * turns with the player (measured on a live match, December 2026), so it ends up beside or in front of them. Close view
   * follows their aim. `:frame far` works either way.
   */
  farShots: boolean;
  /**
   * 0 (the default): the framing rides on the cut's console line (`spec_player n;spec_dolly_in;…`), so a cut stays one
   * line. More: it goes this long after the cut as a line of its own, in case the live test shows the zoom must wait for
   * the switch (that doubles the console lines per cut).
   */
  afterCutMs: number;
  /** A shot is reframed (close ↔ far) at most once, and only after it has run this long. */
  reframeMinSec: number;
  /** Heroes (hero IDs) kept in close view, since far view hides aimed-ability indicators. Default: Grey Talon (17), the guide's example. */
  closeHeroes: number[];
  overview: {
    /** A cut into a fight with at least this many heroes opens with an overview… */
    minHeroes: number;
    /** …or into a fight at an objective under attack with at least this many. */
    objectiveMinHeroes: number;
    /**
     * The camera's distance from the fight's centre, game units: `distMin` plus `distPerSpread` × the fight's spread (its
     * farthest hero from the centre), at most `distMax`. The first live run's 1000–1900 was too far out.
     */
    distMin: number;
    distMax: number;
    distPerSpread: number;
    /** How steeply it looks down (degrees; Source pitch, positive down): steep, so buildings beside a street don't block it. */
    pitch: number;
    /** The overview lasts at most this long (seconds), then the camera returns to the director's hero. */
    maxSec: number;
    /**
     * No overview within this long (seconds) of the last one. The first live run opened 13 in 16 minutes, two 4 s apart;
     * replayed with this and the planner's new pacing, that match opens 7 and five recordings 0.14–0.53 a minute.
     */
    cooldownSec: number;
    /** With the lookahead planner, only a shot it plans to hold at least this long (seconds) opens with an overview. */
    minPlannedSec: number;
    /** The direction it looks (yaw, degrees) when the two sides' positions and the ground map don't give one. */
    defaultYaw: number;
    /** It frames the fight's core: the most of its heroes within this many units of one of them (framing.ts `fightCore`). */
    coreRadius: number;
    /** The free camera's field of view across the picture (degrees, 16:9), for which heroes are in it. Unmeasured. */
    fov: number;
    /** The share of its sight line, out to the camera's own spot, that must run over ground heroes have walked (0–1). */
    minOpenShare: number;
    /** It opens only with at least this many of the fight's heroes in the picture (when their positions are known)… */
    minInFrame: number;
    /** …and ends early, back to the hero, once fewer than this many are still in it. */
    keepInFrame: number;
    /**
     * It opens only when telemetry (ahead of the picture) shows the fight staying in its picture at least this long
     * (seconds). Replayed on seven recordings (114 minutes) with the rules above, 2 opens 15 (4 kills on air, 4.5 s on
     * average), 3 only 7 (1 kill), before the cooldown and planner.
     */
    minHoldSec: number;
  };
}

export interface DirectorConfig {
  name: string;
  /** True while the numbers are placeholders that haven't been tuned on real recordings. */
  untuned: boolean;
  /** Director steps per game second. */
  stepHz: number;
  world: WorldConfig;
  engage: EngageConfig;
  score: ScoreConfig;
  switching: SwitchConfig;
  plan: PlanConfig;
  camera: CameraConfig;
}

/**
 * Default profile. Every radius, weight and threshold below is a PLACEHOLDER chosen so the engine runs;
 * none has been measured. Distances are game units (Source 2), times are game seconds. They are to be tuned
 * on recordings from real matches once the Phase 0 gates pass (docs/OBSERVER.md, "Tuning").
 */
export const DEFAULT_PROFILE: DirectorConfig = {
  name: 'default',
  untuned: true,
  stepHz: 10,
  world: { velocityTauSec: 0.5, damageHalfLifeSec: 3, teleportSpeed: 3000, respawnGuardSec: 5, staleSec: 15 },
  engage: { engageRadius: 1200, fireRadius: 2200, underFireRatio: 0.05, threatRadius: 3000, supportRadius: 800, ttcMaxSec: 6, minClosingSpeed: 50 },
  score: {
    weights: { intensity: 1, killThreat: 1.5, size: 0.5, objective: 1, anticipation: 0.8, stakes: 0.6, momentum: 0.4 },
    phaseWeights: { early: { objective: 0.8 }, mid: {}, late: { objective: 1.3, size: 1.2 } },
    phaseStartsMin: { mid: 10, late: 25 },
    intensityScale: 0.5,
    pressureEnemies: 2,
    objectiveRadius: 2000,
    objectiveDamageScale: 0.05,
    // Which in-game objective each type is was inferred from three recordings (when each died, how many there are),
    // not documented: trooper_boss Guardian, boss_tier2 Walker, destroyable_building Shrine, boss_tier3 Patron.
    objectiveWeights: { boss_tier3: 1.2, mid_boss: 1, destroyable_building: 1, boss_tier2: 0.8, trooper_barrack_boss: 0.6, trooper_boss: 0.5, base_defense_sentry: 0.4, shielded_sentry: 0.4 },
    momentumWindowSec: 2,
    momentumScale: 0.5,
    overheadMinHeroes: 6,
    overheadSpread: 2500,
    ambientWeights: { proximity: 0.3, lowHealth: 0.1, carry: 0.05, objective: 0.4, push: 0.4 },
    stakes: { ultCastSec: 3, ultReady: 0.4, pitAlive: 0.1, pitLeadSec: 60, cueSec: 60, cue: 0.3, pushMinAdvantage: 2 },
  },
  switching: {
    minHoldSec: 5, hysteresis: 0.3, confirmSec: 1, emergencyThreat: 0.75, calmScore: 0.4, emergencyGap: 0.5, lockThreat: 0.6,
    deathHoldSec: 2, pingPongWindowSec: 20, pingPongPenalty: 0.25, cooldownSec: 1.5, continuityBonus: 0.2,
    targetShotSec: 6, ambientTargetShotSec: 9,
    ambientMinHoldSec: 6, ambientMaxHoldSec: 12, aftermathSec: 3, reframeHoldSec: 2.5, engagementGraceSec: 1.5,
    teamHalfLifeSec: 60, teamBalanceGain: 2, teamBalanceMin: 0.7, teamBalanceMax: 1.4, teamBalanceMinAlive: 3, teamRunCapSec: 45,
    otherSideShare: 0.9, sideSwapMinHoldSec: 4, sideSwapHysteresis: 0.15, followupBonus: 0.2, quietTeamPreference: 0.25,
  },
  plan: {
    slotSec: 0.5, marginSec: 2.5, minLeadSec: 6, horizonSec: 30, minShotSec: 5, shortShotCost: 4,
    medianShotSec: 10, shotSigma: 0.7, rhythmWeight: 1, cutCost: 2, longShotSec: 25, longShotCost: 1, memberShare: 0.85, pitBonus: 3, pitAfterSec: 10,
    killReward: 8, killSeenReward: 4, leadInSec: 3.5, fightKillShare: 0.5, aftermathSec: 2, aftermathShare: 0.25, deathValueShare: 0.25,
    pingPongSec: 20, pingPongCost: 4, cutAwaySec: 1.5, cutAwayCost: 6, arriveDeathSec: 2, arriveDeathCost: 3, replanMargin: 1,
  },
  // 16 steps to close view is the report's start value. The overview's distance, pitch, cooldown and thresholds come from
  // the first live run (too far out, too often, December 2026) and are still placeholders, as are farSteps and the timing.
  camera: {
    closeSteps: 16, farSteps: 8, farShots: false, afterCutMs: 0, reframeMinSec: 3, closeHeroes: [17],
    overview: {
      minHeroes: 6, objectiveMinHeroes: 4, distMin: 600, distMax: 1100, distPerSpread: 0.6, pitch: 60, maxSec: 8,
      cooldownSec: 60, minPlannedSec: 6, defaultYaw: 90, coreRadius: 700, fov: 90, minOpenShare: 1, minInFrame: 3, keepInFrame: 2,
      minHoldSec: 2,
    },
  },
};

/** Objects whose keys are open (new entries allowed), by path. */
const OPEN = new Set(['score.objectiveWeights', 'score.phaseWeights.early', 'score.phaseWeights.mid', 'score.phaseWeights.late']);
/** Values that must be strictly positive. */
const POSITIVE = [
  'stepHz', 'world.velocityTauSec', 'world.damageHalfLifeSec', 'world.teleportSpeed', 'world.staleSec',
  'engage.engageRadius', 'engage.fireRadius', 'engage.underFireRatio', 'engage.threatRadius', 'engage.supportRadius', 'engage.ttcMaxSec',
  'score.stakes.ultCastSec', 'score.stakes.pitLeadSec', 'score.stakes.cueSec', 'score.stakes.pushMinAdvantage', 'score.intensityScale', 'score.pressureEnemies', 'score.objectiveRadius', 'score.objectiveDamageScale', 'score.momentumWindowSec', 'score.momentumScale', 'score.overheadMinHeroes',
  'switching.targetShotSec', 'switching.ambientTargetShotSec', 'switching.teamHalfLifeSec',
  'camera.closeSteps', 'camera.overview.minHeroes', 'camera.overview.objectiveMinHeroes', 'camera.overview.distMin', 'camera.overview.maxSec',
  'camera.overview.coreRadius',
  'plan.slotSec', 'plan.horizonSec', 'plan.minShotSec', 'plan.medianShotSec', 'plan.longShotSec', 'plan.shotSigma', 'plan.leadInSec', 'switching.teamBalanceMin', 'switching.teamBalanceMax', 'switching.teamRunCapSec', 'switching.otherSideShare',
];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function merge(base: unknown, over: unknown, path: string): unknown {
  if (!isObj(base)) {
    if (typeof over !== typeof base || (typeof over === 'number' && !Number.isFinite(over))) throw new Error(`Profile: ${path} must be a ${typeof base}`);
    return over;
  }
  if (!isObj(over)) throw new Error(`Profile: ${path || 'profile'} must be an object`);
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in base)) {
      if (!OPEN.has(path)) throw new Error(`Profile: unknown setting ${p}`);
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Profile: ${p} must be a number`);
      out[k] = v; continue;
    }
    out[k] = merge(base[k], v, p);
  }
  return out;
}

/** Applies a partial profile (e.g. a JSON file) over the defaults. Throws on unknown keys or wrong types. */
export function resolveProfile(overrides: unknown, base: DirectorConfig = DEFAULT_PROFILE): DirectorConfig {
  if (overrides === undefined || overrides === null) return base;
  const cfg = merge(base, overrides, '') as DirectorConfig;
  for (const p of POSITIVE) {
    const v = p.split('.').reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), cfg);
    if (typeof v !== 'number' || !(v > 0)) throw new Error(`Profile: ${p} must be greater than 0`);
  }
  if (cfg.engage.threatRadius < cfg.engage.engageRadius) throw new Error('Profile: engage.threatRadius must be at least engage.engageRadius');
  if (cfg.engage.fireRadius < cfg.engage.engageRadius) throw new Error('Profile: engage.fireRadius must be at least engage.engageRadius');
  const sw = cfg.switching;
  if (sw.ambientMaxHoldSec < sw.ambientMinHoldSec) throw new Error('Profile: switching.ambientMaxHoldSec must be at least ambientMinHoldSec');
  if (1.5 * sw.targetShotSec <= Math.max(sw.minHoldSec, sw.sideSwapMinHoldSec)) throw new Error('Profile: 1.5 × switching.targetShotSec must be longer than minHoldSec and sideSwapMinHoldSec');
  if (1.5 * sw.ambientTargetShotSec <= sw.ambientMinHoldSec) throw new Error('Profile: 1.5 × switching.ambientTargetShotSec must be longer than ambientMinHoldSec');
  if (sw.teamBalanceMin > 1 || sw.teamBalanceMax < 1) throw new Error('Profile: switching.teamBalanceMin must be at most 1 and teamBalanceMax at least 1');
  if (sw.teamBalanceGain < 0) throw new Error('Profile: switching.teamBalanceGain must not be negative');
  if (sw.emergencyGap < 0) throw new Error('Profile: switching.emergencyGap must not be negative');
  for (const k of ['otherSideShare', 'quietTeamPreference'] as const) if (sw[k] < 0 || sw[k] > 1) throw new Error(`Profile: switching.${k} must be between 0 and 1`);
  for (const k of ['ultReady', 'pitAlive', 'cue'] as const) if (cfg.score.stakes[k] < 0 || cfg.score.stakes[k] > 1) throw new Error(`Profile: score.stakes.${k} must be between 0 and 1`);
  const pl = cfg.plan;
  for (const k of ['memberShare', 'fightKillShare', 'aftermathShare', 'deathValueShare'] as const) if (pl[k] < 0 || pl[k] > 1) throw new Error(`Profile: plan.${k} must be between 0 and 1`);
  for (const k of ['marginSec', 'minLeadSec', 'shortShotCost', 'rhythmWeight', 'cutCost', 'longShotCost', 'killReward', 'killSeenReward', 'aftermathSec', 'pingPongSec', 'pingPongCost', 'cutAwaySec', 'cutAwayCost', 'arriveDeathSec', 'arriveDeathCost', 'replanMargin'] as const) {
    if (pl[k] < 0) throw new Error(`Profile: plan.${k} must not be negative`);
  }
  if (pl.minLeadSec <= pl.marginSec) throw new Error('Profile: plan.minLeadSec must be more than plan.marginSec');
  const cam = cfg.camera;
  for (const k of ['closeSteps', 'farSteps'] as const) if (!Number.isInteger(cam[k]) || cam[k] < 0 || cam[k] > 16) throw new Error(`Profile: camera.${k} must be a whole number from 0 to 16 (the dolly has 16 levels)`);
  for (const k of ['afterCutMs', 'reframeMinSec'] as const) if (cam[k] < 0) throw new Error(`Profile: camera.${k} must not be negative`);
  if (!Array.isArray(cam.closeHeroes) || !cam.closeHeroes.every((h) => Number.isInteger(h) && h > 0)) throw new Error('Profile: camera.closeHeroes must be a list of hero IDs');
  const ov = cam.overview;
  if (ov.distMax < ov.distMin) throw new Error('Profile: camera.overview.distMax must be at least distMin');
  if (!(ov.pitch > 0 && ov.pitch < 90)) throw new Error('Profile: camera.overview.pitch must be between 0 and 90 (degrees, looking down)');
  for (const k of ['distPerSpread', 'cooldownSec', 'minPlannedSec', 'minHoldSec'] as const) if (ov[k] < 0) throw new Error(`Profile: camera.overview.${k} must not be negative`);
  if (!(ov.fov > 0 && ov.fov < 180)) throw new Error('Profile: camera.overview.fov must be between 0 and 180 (degrees across the picture)');
  if (ov.minOpenShare < 0 || ov.minOpenShare > 1) throw new Error('Profile: camera.overview.minOpenShare must be between 0 and 1');
  for (const k of ['minInFrame', 'keepInFrame'] as const) if (!Number.isInteger(ov[k]) || ov[k] < 0) throw new Error(`Profile: camera.overview.${k} must be a whole number, 0 or more`);
  return cfg;
}

/** Reads a profile JSON file and applies it over the defaults. Throws with the file name on any problem. */
export function loadProfile(path: string): DirectorConfig {
  let overrides: unknown;
  try { overrides = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new Error(`Can't read profile ${path}: ${(e as Error).message}`); }
  return resolveProfile(overrides);
}
