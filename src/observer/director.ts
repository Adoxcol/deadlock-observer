import { active, detectEngagements, dist, emptyTracker, recordScore, trackEngagements, type TrackerState } from './engagements.js';
import { PLAYING_TEAMS, type HeroFrame, type KillEvent, type WorldFrame } from './frames.js';
import type { DirectorConfig } from './profiles.js';
import { ambientCandidates, scoreEngagement, TERMS, type ScoredEngagement, type ShotKind } from './scoring.js';

/**
 * The Smart Observer director: a pure, deterministic step function, built like `draft/engine.ts`.
 *   step(state, frame, config, commands) → { state, decision }
 * It never reads the clock or random numbers, so a recording always replays to the same decisions.
 * It decides *what* to show; a camera controller (camera.ts) decides how, or (shadow mode) only logs it.
 */

export type Mode = 'ambient' | 'imminent' | 'engaged' | 'aftermath' | 'objective' | 'manual' | 'degraded';
export type Why =
  | 'initial' | 'better-shot' | 'emergency' | 'kill-followup' | 'kill-teammate' | 'kill-next' | 'target-dead' | 'target-lost' | 'refocus'
  | 'ambient-rotate' | 'side-swap' | 'team-balance' | 'manual' | 'planned'
  | 'hold' | 'min-hold' | 'cooldown' | 'pre-kill-lock' | 'confirming' | 'death-hold' | 'locked' | 'paused' | 'reframe'
  | 'telemetry-stale' | 'no-heroes';

export interface Shot {
  /** Controller index of the hero on camera. */
  target: number;
  /** Engagement being shown, null in ambient mode. */
  engagementId: number | null;
  kind: ShotKind;
  since: number;
  kindSince: number;
  why: Why;
}

export interface DirectorState {
  time: number | null;
  mode: Mode;
  shot: Shot | null;
  lastSwitchAt: number | null;
  /** Challenger waiting out the hysteresis confirmation. */
  challenger: { key: string; since: number } | null;
  /** Targets left recently (ping-pong penalty). */
  recent: Array<{ target: number; at: number }>;
  deathHold: { victim: number; killer: number | null; until: number } | null;
  /** Operator override: show this hero until released. */
  manual: { target: number } | null;
  /** Operator lock: keep the current target, no automatic switches. */
  locked: boolean;
  /** The hero the lock keeps (the one on camera when it was set); null when not locked, or locked before any shot. */
  lockTarget: number | null;
  tracker: TrackerState;
  lastFightEndedAt: number | null;
  /** Screen time per team, decayed with `teamHalfLifeSec`. */
  teamTime: Record<number, number>;
  /** The team on camera, and since when without a cut to the other one. */
  teamRun: { team: number; since: number } | null;
}

/** The team balance in force for a decision: each team's share of the decayed screen time and its score factor. */
export interface Balance { share: Record<number, number>; factor: Record<number, number> }

export type DirectorCommand = { kind: 'take'; target: number } | { kind: 'release' } | { kind: 'lock'; target?: number } | { kind: 'unlock' };

export interface Candidate {
  /** `e:<engagement id>:<team>` (one side of a fight) or `a:<controller>` (ambient). */
  key: string;
  target: number; team: number; engagementId: number | null; kind: ShotKind;
  score: number;
  /** Score after the ping-pong penalty and the team balance factor. */
  adjusted: number;
  killThreat: number;
}

export interface Decision {
  time: number; tick: number; mode: Mode;
  /** `switch`: new target. `reframe`: same target, new shot kind. `suspend`: automation off (no commands). */
  action: 'hold' | 'switch' | 'reframe' | 'suspend';
  why: Why;
  shot: Shot | null;
  /** Score of the current shot with its team balance factor and the continuity bonus, when there is one. */
  currentScore: number | null;
  /** Team balance, once there has been screen time to measure it. */
  balance: Balance | null;
  /** Best alternative to the current shot. */
  challenger: Candidate | null;
  /** Every candidate this frame, best first (empty when suspended). The lookahead planner (planner.ts) reads it. */
  candidates: Candidate[];
  /** All engagements this frame, best first, with every score term. */
  engagements: ScoredEngagement[];
  kills: KillEvent[];
}

export const initialState = (): DirectorState => ({
  time: null, mode: 'degraded', shot: null, lastSwitchAt: null, challenger: null, recent: [], deathHold: null,
  manual: null, locked: false, lockTarget: null, tracker: emptyTracker(), lastFightEndedAt: null, teamTime: {}, teamRun: null,
});

/**
 * The hysteresis margin left at a shot's age: all of it at the minimum hold, fading in a straight line to 0 at
 * 1.5 × the target shot length (P2). A fixed margin makes shots bunch at the minimum hold or run long; a fading one
 * lets a challenger in earlier the longer the shot has run.
 */
export function fadedMargin(margin: number, age: number, minHold: number, target: number): number {
  const end = 1.5 * target;
  if (age <= minHold) return margin;
  return end <= minHold ? 0 : margin * Math.max(0, 1 - (age - minHold) / (end - minHold));
}

/** Screen time below this (decayed seconds, both teams) is too little to balance on. */
const BALANCE_MIN_SEC = 5;

/** Each playing team's share of the decayed screen time and its score factor; null with too little screen time. */
export function teamBalance(teamTime: Record<number, number>, alive: (team: number) => number, sw: DirectorConfig['switching']): Balance | null {
  const total = PLAYING_TEAMS.reduce((a, tm) => a + (teamTime[tm] ?? 0), 0);
  if (total < BALANCE_MIN_SEC) return null;
  const share: Record<number, number> = {}; const factor: Record<number, number> = {};
  for (const tm of PLAYING_TEAMS) share[tm] = (teamTime[tm] ?? 0) / total;
  // The less-shown team needs enough heroes alive to be worth showing more of.
  const under = PLAYING_TEAMS.find((tm) => share[tm]! < 0.5);
  const on = under === undefined || alive(under) >= sw.teamBalanceMinAlive;
  for (const tm of PLAYING_TEAMS) factor[tm] = on ? Math.min(sw.teamBalanceMax, Math.max(sw.teamBalanceMin, 1 + sw.teamBalanceGain * (0.5 - share[tm]!))) : 1;
  return { share, factor };
}

/**
 * The hero the operator keeps on camera: a take, else the lock's hero. While that hero is dead the director steps aside
 * after the death hold and shows the rest of the match; it goes back when they respawn.
 */
export const pinnedHero = (s: DirectorState): number | null => s.manual?.target ?? (s.locked ? s.lockTarget : null);

export function applyCommand(s: DirectorState, c: DirectorCommand): DirectorState {
  switch (c.kind) {
    case 'take': return { ...s, manual: { target: c.target }, lockTarget: s.locked ? c.target : null, challenger: null };
    case 'release': return { ...s, manual: null };
    case 'lock': return { ...s, locked: true, lockTarget: s.manual?.target ?? c.target ?? s.shot?.target ?? null, challenger: null };
    case 'unlock': return { ...s, locked: false, lockTarget: null };
  }
}

export function step(prev: DirectorState, frame: WorldFrame, cfg: DirectorConfig, commands: DirectorCommand[] = []): { state: DirectorState; decision: Decision } {
  const t = frame.time; const sw = cfg.switching;
  let s: DirectorState = { ...prev, time: t, recent: prev.recent.filter((r) => t - r.at <= sw.pingPongWindowSec) };
  for (const c of commands) s = applyCommand(s, c);

  const teamOf = (c: number) => frame.heroes.find((h) => h.controller === c)?.team ?? null;
  // Screen time per team: decay it, then count the time since the last step for the team that was on camera. A game
  // pause stops both clocks: nothing is played, so it counts toward neither the balance nor the one-team cap.
  const dt = prev.time === null ? 0 : Math.min(Math.max(0, t - prev.time), 5);
  if (frame.paused) {
    if (prev.teamRun) s.teamRun = { ...prev.teamRun, since: prev.teamRun.since + dt };
  } else {
    const shownTeam = prev.shot && prev.mode !== 'degraded' ? teamOf(prev.shot.target) : null;
    const teamTime: Record<number, number> = {};
    for (const [k, v] of Object.entries(prev.teamTime)) teamTime[Number(k)] = v * 0.5 ** (dt / sw.teamHalfLifeSec);
    if (shownTeam !== null) teamTime[shownTeam] = (teamTime[shownTeam] ?? 0) + dt;
    s.teamTime = teamTime;
  }

  let engagements: ScoredEngagement[] = [];
  let currentScore: number | null = null;
  let challenger: Candidate | null = null;
  let balance: Balance | null = null;
  let candidates: Candidate[] = [];
  const out = (action: Decision['action'], why: Why, mode: Mode): { state: DirectorState; decision: Decision } => {
    s.mode = mode;
    return { state: s, decision: { time: t, tick: frame.tick, mode, action, why, shot: s.shot, currentScore, balance, challenger, candidates, engagements, kills: frame.kills } };
  };

  // Fail-safe: no fresh telemetry or nobody to show → suspend automation, never guess.
  if (frame.stale) return out('suspend', 'telemetry-stale', 'degraded');
  if (!active(frame.heroes).length) return out('suspend', 'no-heroes', 'degraded');

  const heroes = new Map<number, HeroFrame>(frame.heroes.map((h) => [h.controller, h]));
  if (s.locked && s.lockTarget === null) s.lockTarget = s.shot?.target ?? null;
  const pin = pinnedHero(s);
  const pinDead = pin !== null && heroes.get(pin)?.alive === false;
  const usable = (c: number) => { const h = heroes.get(c); return !!h && h.alive && h.position !== null; };
  const aliveOn = (team: number) => frame.heroes.filter((h) => h.team === team && usable(h.controller)).length;
  balance = teamBalance(s.teamTime, aliveOn, sw);
  const bal = (team: number | null) => (team === null ? 1 : balance?.factor[team] ?? 1);

  // Engagements: detect, keep identities, score.
  const tr = trackEngagements(s.tracker, detectEngagements(frame.heroes, cfg.engage), t, sw.engagementGraceSec);
  let tracker = tr.tracker;
  engagements = tr.tracked.map((e) => scoreEngagement(e, frame, tracker.active.find((a) => a.id === e.id)?.history ?? [], cfg.engage, cfg.score));
  for (const e of engagements) tracker = recordScore(tracker, e.id, t, e.base, cfg.score.momentumWindowSec);
  engagements.sort((a, b) => b.total - a.total || a.id - b.id);
  s.tracker = tracker;
  if (s.shot && s.shot.engagementId !== null && tr.ended.some((x) => x.id === s.shot!.engagementId)) s.lastFightEndedAt = t;
  const engagementOf = (c: number) => engagements.find((e) => e.members.includes(c));

  // The hero on camera just died (kill event or health reaching 0): stay on the death, then follow up.
  const shown = s.shot ? heroes.get(s.shot.target) : undefined;
  if (shown && !shown.alive && shown.diedAt !== null && !s.deathHold && t - shown.diedAt < sw.deathHoldSec) {
    s.deathHold = { victim: shown.controller, killer: shown.killedBy, until: shown.diedAt + sw.deathHoldSec };
  }

  // Candidates: each side of each fight (shot on that side's focus hero), plus heroes outside any fight. The side
  // without the fight's focus scores `otherSideShare` of it; every score is weighted by its team's balance factor.
  const inFight = new Set(engagements.flatMap((e) => e.members));
  const ambient = ambientCandidates(frame, cfg.engage, cfg.score);
  const penalty = (target: number) => (s.recent.some((r) => r.target === target) ? 1 - sw.pingPongPenalty : 1);
  const sideScore = (e: ScoredEngagement, team: number) => e.total * (e.sideFocus[team]?.controller === e.focus.controller ? 1 : sw.otherSideShare);
  candidates = [
    ...engagements.flatMap((e) => Object.entries(e.sideFocus).map(([k, f]) => {
      const team = Number(k); const score = sideScore(e, team);
      return { key: `e:${e.id}:${team}`, target: f.controller, team, engagementId: e.id, kind: e.shot, score, adjusted: score * penalty(f.controller) * bal(team), killThreat: e.terms.killThreat };
    })),
    ...ambient.filter((a) => !inFight.has(a.controller)).map((a) => {
      const team = teamOf(a.controller) ?? 0;
      return { key: `a:${a.controller}`, target: a.controller, team, engagementId: null, kind: 'pov' as const, score: a.score, adjusted: a.score * penalty(a.controller) * bal(team), killThreat: 0 };
    }),
  ].sort((a, b) => b.adjusted - a.adjusted || a.key.localeCompare(b.key));
  /** What showing this hero is worth now: its side of a fight or its ambient score, with its team's balance factor. */
  const heroValue = (c: number) => {
    const team = teamOf(c); const e = engagementOf(c);
    return (e && team !== null ? sideScore(e, team) : ambient.find((a) => a.controller === c)?.score ?? 0) * bal(team);
  };

  const switchTo = (target: number, why: Why) => {
    const e = engagementOf(target);
    if (s.shot && s.shot.target === target) return out('hold', why, modeFor());
    if (s.shot) s.recent = [...s.recent.filter((r) => r.target !== s.shot!.target), { target: s.shot.target, at: t }];
    s.shot = { target, engagementId: e?.id ?? null, kind: e?.shot ?? 'pov', since: t, kindSince: t, why };
    const team = teamOf(target);
    if (team !== null && s.teamRun?.team !== team) s.teamRun = { team, since: t };
    s.lastSwitchAt = t; s.challenger = null;
    return out('switch', why, modeFor());
  };
  const modeFor = (): Mode => {
    if (s.manual && !pinDead) return 'manual';
    if (s.deathHold) return 'aftermath';
    const e = s.shot?.engagementId != null ? engagements.find((x) => x.id === s.shot!.engagementId) : undefined;
    if (e) {
      if (e.imminent) return 'imminent';
      const top = TERMS.reduce((a, k) => (e.weighted[k] > e.weighted[a] ? k : a), TERMS[0]);
      return top === 'objective' ? 'objective' : 'engaged';
    }
    if (s.lastFightEndedAt !== null && t - s.lastFightEndedAt <= sw.aftermathSec) return 'aftermath';
    const amb = s.shot ? ambient.find((a) => a.controller === s.shot!.target) : undefined;
    return amb && amb.terms.objective > 0 ? 'objective' : 'ambient';
  };

  /**
   * After a death hold: the killer, the victim's nearest live teammate (within the threat radius) or the best shot
   * elsewhere, whichever is worth most. The first two get `followupBonus`; all three carry the balance factor, so
   * the camera follows the killer's team about as often as it stays with the victim's.
   */
  const followup = (victim: number, killer: number | null): { target: number; why: Why } | null => {
    const options: Array<{ target: number; why: Why; value: number }> = [];
    if (killer !== null && killer !== victim && usable(killer)) options.push({ target: killer, why: 'kill-followup', value: heroValue(killer) + sw.followupBonus });
    const v = heroes.get(victim);
    if (v?.position) {
      const near = (h: HeroFrame) => dist(h.position!, v.position!);
      const mate = frame.heroes.filter((h) => h.team === v.team && h.controller !== victim && usable(h.controller) && near(h) <= cfg.engage.threatRadius)
        .sort((a, b) => near(a) - near(b) || a.controller - b.controller)[0];
      if (mate) options.push({ target: mate.controller, why: 'kill-teammate', value: heroValue(mate.controller) + sw.followupBonus });
    }
    const other = candidates.find((c) => c.target !== victim && !options.some((o) => o.target === c.target));
    if (other) options.push({ target: other.target, why: 'kill-next', value: other.adjusted });
    return options.reduce<{ target: number; why: Why; value: number } | null>((best, o) => (!best || o.value > best.value ? o : best), null);
  };

  // Operator override always wins, while its hero is alive: a take, then the lock. A dead one gets the death hold below,
  // then the director carries on until the respawn.
  if (pin !== null && !pinDead) {
    s.deathHold = null;
    return s.shot?.target === pin && !s.manual ? out('hold', 'locked', modeFor()) : switchTo(pin, s.manual ? 'manual' : 'locked');
  }

  if (s.deathHold) {
    if (t < s.deathHold.until) return out('hold', 'death-hold', 'aftermath');
    // The kill event can arrive after health reached 0, so read the killer now rather than when the hold began.
    const victim = s.deathHold.victim;
    const killer = heroes.get(victim)?.killedBy ?? s.deathHold.killer;
    s.deathHold = null; s.lastFightEndedAt = t;
    const next = followup(victim, killer);
    if (next) return switchTo(next.target, next.why);
  }
  if (frame.paused && s.shot) return out('hold', 'paused', modeFor());

  const cur = s.shot;
  if (!cur) return candidates[0] ? switchTo(candidates[0].target, 'initial') : out('hold', 'hold', modeFor());

  // The camera never stays on a dead or vanished hero.
  if (!usable(cur.target)) {
    const next = candidates[0];
    const why: Why = heroes.get(cur.target)?.alive === false ? 'target-dead' : 'target-lost';
    return next ? switchTo(next.target, why) : out('hold', why, modeFor());
  }

  const sinceSwitch = s.lastSwitchAt === null ? Infinity : t - s.lastSwitchAt;
  const shownFight = cur.engagementId !== null ? engagements.find((e) => e.id === cur.engagementId) : undefined;
  const curEng = engagementOf(cur.target);
  const curTeam = teamOf(cur.target) ?? 0;
  // The target walked out of the fight being shown: stay with the fight, on its better side.
  if (!curEng && shownFight && sinceSwitch >= sw.cooldownSec) {
    return switchTo(candidates.find((c) => c.engagementId === shownFight.id)?.target ?? shownFight.focus.controller, 'refocus');
  }
  // A fight that reaches the target is adopted without a cut.
  if ((curEng?.id ?? null) !== cur.engagementId) s.shot = { ...cur, engagementId: curEng?.id ?? null };
  const shot = s.shot!;

  const curKey = curEng ? `e:${curEng.id}:${curTeam}` : `a:${cur.target}`;
  const base = curEng ? sideScore(curEng, curTeam) : (ambient.find((a) => a.controller === cur.target)?.score ?? 0);
  const current = base * bal(curTeam) + sw.continuityBonus;
  currentScore = current;
  challenger = candidates.find((c) => c.key !== curKey) ?? null;
  const reframeOrHold = (why: Why) => {
    if (curEng && curEng.shot !== shot.kind && t - shot.kindSince >= sw.reframeHoldSec) {
      s.shot = { ...shot, kind: curEng.shot, kindSince: t };
      return out('reframe', 'reframe', modeFor());
    }
    return out('hold', why, modeFor());
  };
  /**
   * Switches to `c` once it has beaten the current shot by `margin` for `confirmSec`. Another fight is confirmed as a
   * fight, so the balance moving its best side from one team to the other doesn't restart the wait.
   */
  const confirm = (c: Candidate | null, margin: number, why: Why, otherwise: Why) => {
    if (!c || !(c.adjusted > current * (1 + margin))) { s.challenger = null; return reframeOrHold(otherwise); }
    const key = c.engagementId !== null && c.engagementId !== curEng?.id ? `e:${c.engagementId}` : c.key;
    if (s.challenger?.key !== key) s.challenger = { key, since: t };
    if (t - s.challenger.since >= sw.confirmSec) return switchTo(c.target, why);
    return reframeOrHold('confirming');
  };
  // Too long on one team: the cap cuts to the other team's best shot (a fight, or a team with enough heroes alive).
  const runOver = s.teamRun !== null && s.teamRun.team === curTeam && t - s.teamRun.since >= sw.teamRunCapSec;

  // Pre-kill lock: never leave a fight about to produce a kill. It holds the fight, not the hero: the other side of
  // the same fight stays open, on the side-swap rules.
  if (curEng && curEng.terms.killThreat >= sw.lockThreat) {
    const side = candidates.find((c) => c.engagementId === curEng.id && c.key !== curKey) ?? null;
    challenger = side;
    if (!side || sinceSwitch < sw.cooldownSec || t - shot.since < sw.sideSwapMinHoldSec) { s.challenger = null; return reframeOrHold('pre-kill-lock'); }
    if (runOver) return switchTo(side.target, 'team-balance');
    return confirm(side, sw.sideSwapHysteresis, 'side-swap', 'pre-kill-lock');
  }
  if (sinceSwitch < sw.cooldownSec) return reframeOrHold('cooldown');
  // Emergency: a kill is imminent in another fight while the shot on camera is calm (a low score, or a fight whose own kill
  // threat is `emergencyGap` lower). With two fights at once this is what gets the camera to the next kill in time.
  const curThreat = curEng?.terms.killThreat ?? 0;
  const urgent = candidates.find((c) => c.engagementId !== null && c.engagementId !== curEng?.id && c.killThreat >= sw.emergencyThreat
    && (base < sw.calmScore || c.killThreat >= curThreat + sw.emergencyGap));
  if (urgent) { challenger = urgent; return switchTo(urgent.target, 'emergency'); }
  const sameFight = !!curEng && challenger?.engagementId === curEng.id;
  const age = t - shot.since;
  const minHold = curEng ? (sameFight ? sw.sideSwapMinHoldSec : sw.minHoldSec) : sw.ambientMinHoldSec;
  if (age < minHold) return reframeOrHold('min-hold');
  if (runOver) {
    const other = candidates.find((c) => c.team !== curTeam && (c.engagementId !== null || aliveOn(c.team) >= sw.teamBalanceMinAlive));
    if (other) return switchTo(other.target, 'team-balance');
  }
  if (!curEng && challenger && t - shot.since >= sw.ambientMaxHoldSec) {
    // Quiet rotation: the other team's best shot when it's close to the best one.
    const other = challenger.team === curTeam ? candidates.find((c) => c.team !== curTeam) : undefined;
    return switchTo(other && other.adjusted >= challenger.adjusted * (1 - sw.quietTeamPreference) ? other.target : challenger.target, 'ambient-rotate');
  }
  const margin = sameFight ? sw.sideSwapHysteresis : fadedMargin(sw.hysteresis, age, minHold, curEng ? sw.targetShotSec : sw.ambientTargetShotSec);
  return confirm(challenger, margin, sameFight ? 'side-swap' : 'better-shot', 'hold');
}
