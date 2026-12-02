import { BUILTIN_HEROES } from '../heroes.js';
import type { RecordedLine } from '../live/recording.js';
import { gameClock } from './analyze.js';
import { plannedCommands } from './camera.js';
import type { Decision } from './director.js';
import { StreamStartFix } from './frames.js';
import { AFTERMATH_SEC, ARRIVE_DEATH_SEC, BAD_CUT_SEC, LEAD_IN_SEC, LOPSIDED_SHARE, PING_PONG_SEC, SHORT_LEAD_SEC, SHORT_SHOT_SEC, TEAM_WINDOW_SEC, type ReplayMetrics, type TeamMetrics, type TimingMetrics } from './metrics.js';
import { planReplay, type PlannedRun } from './planner.js';
import { DEFAULT_PROFILE, type DirectorConfig } from './profiles.js';
import { ShadowRun, type RosterEntry, type RunResult } from './run.js';
import { TERMS, type ScoredEngagement } from './scoring.js';

/**
 * Shadow replay: runs the director over a live-events recording exactly as it runs live (the same `ShadowRun`
 * the live service uses, stepped at `stepHz` in game time) and reports its decisions and metrics.
 * No camera commands are sent; "would send" is what shadow mode plans.
 */

export type { RosterEntry };
/** `planned`: the lookahead planner's camera over the same recording (`planLeadSec`). */
export type ReplayResult = RunResult & { planned?: PlannedRun };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * `planLeadSec`: also run the lookahead planner (planner.ts) as it would for a client this far behind telemetry, and
 * measure its camera beside the reactive director's.
 */
export async function replayRecording(lines: AsyncIterable<RecordedLine>, profile: DirectorConfig = DEFAULT_PROFILE, opts: { planLeadSec?: number } = {}): Promise<ReplayResult> {
  const lead = opts.planLeadSec;
  if (lead !== undefined && !(lead > profile.plan.marginSec)) throw new Error(`The planner needs a lead of more than ${profile.plan.marginSec} s (plan.marginSec)`);
  const run = new ShadowRun(profile, lead !== undefined ? { slots: 'all' } : {});
  const fix = new StreamStartFix();
  for await (const l of lines) for (const [n, d, t] of fix.push(l.e, obj(l.d), l.t)) run.event(n, d, t);
  for (const [n, d, t] of fix.flush()) run.event(n, d, t);
  run.finish();
  const result: ReplayResult = run.result();
  if (lead !== undefined) result.planned = planReplay(run.slots, profile, lead);
  return result;
}

// ---------- Text report ----------

const TEAM: Record<number, string> = { 2: 'Amber', 3: 'Sapphire' };
const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const s1 = (v: number) => `${v.toFixed(1)} s`;
export const clock = (t: number) => `${gameClock(t)}.${Math.floor(Math.abs(t) * 10) % 10}`;

export function heroName(heroId: number | null): string {
  if (heroId === null) return 'hero ?';
  return BUILTIN_HEROES.find((h) => h.id === heroId)?.name ?? `hero ${heroId}`;
}

export function heroLabel(roster: Map<number, RosterEntry>, controller: number | null): string {
  if (controller === null) return 'unknown hero';
  const r = roster.get(controller);
  if (!r) return `controller ${controller}`;
  return `${r.name ?? `controller ${controller}`} (${heroName(r.heroId)}, ${TEAM[r.team] ?? `team ${r.team}`}, slot ${r.slot ?? '?'})`;
}

const TERM_LABEL: Record<string, string> = { intensity: 'intensity', killThreat: 'kill threat', size: 'size', objective: 'objective', anticipation: 'anticipation', stakes: 'stakes', momentum: 'momentum' };
const STAKES_LABEL: Record<string, string> = { 'ult-cast': 'ultimate cast', 'ult-ready': 'ultimates ready', 'mid-boss': 'Mid-Boss pit', urn: 'Urn window', rift: 'Rift window' };

/** One line of explanation for an engagement: sides, age, score and its biggest terms. */
export function explainEngagement(e: ScoredEngagement, t: number): string {
  const sides = Object.keys(e.sides).sort().map((k) => e.sides[Number(k)]).join('v');
  const top = [...TERMS].filter((k) => e.weighted[k] > 0).sort((a, b) => e.weighted[b] - e.weighted[a]).slice(0, 3)
    .map((k) => `${TERM_LABEL[k]}${k === 'stakes' && e.stakesWhy ? ` (${STAKES_LABEL[e.stakesWhy]})` : ''} ${e.terms[k].toFixed(2)}`).join(', ');
  const focus = e.focus.why === 'kill-threat' ? `focus at ${e.focus.hpRatio === null ? '?' : Math.round(e.focus.hpRatio * 100)}% HP, ${e.focus.enemiesNear} ${e.focus.enemiesNear === 1 ? 'enemy' : 'enemies'} in range`
    : e.focus.why === 'gank-target' ? 'focus: gank target' : 'focus: most involved';
  return `${sides}${e.imminent ? ' forming' : ''} fight #${e.id} (${Math.round(t - e.startedAt)} s) · score ${e.total.toFixed(2)}${top ? ` (${top})` : ''} · ${focus}${e.gank ? ' · gank' : ''}`;
}

/**
 * One line on what the shot is worth: its fight, or its ambient score, and the team balance factor on its team.
 * On a cut `currentScore` is the shot being left, so a new ambient shot takes its score from the challenger.
 */
export function explainShot(d: Decision, team: number | null, continuityBonus: number): string | null {
  if (d.action === 'suspend' || !d.shot) return null;
  const f = team === null ? 1 : d.balance?.factor[team] ?? 1;
  const bal = Math.abs(f - 1) < 0.005 ? '' : ` · team balance ×${f.toFixed(2)}`;
  const e = d.shot.engagementId !== null ? d.engagements.find((x) => x.id === d.shot!.engagementId) : undefined;
  if (e) return `${explainEngagement(e, d.time)}${bal}`;
  const score = d.action === 'switch' ? (d.challenger?.target === d.shot.target ? d.challenger.score : null)
    : d.currentScore === null ? null : (d.currentScore - continuityBonus) / f;
  return `ambient${score === null ? '' : ` · score ${score.toFixed(2)}`}${bal}`;
}

/** The team balance and rhythm lines of the metrics report. */
export function formatTeamMetrics(t: TeamMetrics, kills: number): string[] {
  const total = Object.values(t.teamSec).reduce((a, b) => a + b, 0);
  const teams = Object.entries(t.teamSec).sort(([a], [b]) => Number(a) - Number(b))
    .map(([k, v]) => `${TEAM[Number(k)] ?? `team ${k}`} ${pct(total ? v / total : null)}`).join(' · ');
  const w = t.windows;
  const buckets = t.shotLengths.map((b) => `${b.toSec === null ? `≥${b.fromSec}` : `${b.fromSec}–${b.toSec}`} s: ${b.shots}`).join(' · ');
  return [
    `  Team balance: ${teams || '–'} of screen time · ${TEAM_WINDOW_SEC / 60}-min windows with one team on screen ≥${Math.round(LOPSIDED_SHARE * 100)}%: ${w.lopsided}/${w.count}${w.worstShare === null ? '' : ` (worst ${pct(w.worstShare)})`}`,
    `  Time on one team before a cut to the other: ${t.runSec ? `median ${s1(t.runSec.median)} (p90 ${s1(t.runSec.p90)}, longest ${s1(t.runSec.max)})` : '–'} · cuts that change team: ${pct(t.crossTeamShare)}`,
    `  After a kill-followup the camera stayed on the killer's team ${t.afterKillFollowupSec ? `a median ${s1(t.afterKillFollowupSec.median)} (p90 ${s1(t.afterKillFollowupSec.p90)})` : '–'}`,
    `  Shot lengths: ${buckets} · under ${SHORT_SHOT_SEC} s: ${t.shortShots} · A→B→A returns within ${PING_PONG_SEC} s: ${t.pingPongs}`,
    `  Kills with the victim on camera at least ${LEAD_IN_SEC} s before: ${kills ? pct(t.coverageLeadIn) : '–'}`,
  ];
}

/** The cut-timing lines of the metrics report. */
export function formatTimingMetrics(t: TimingMetrics, m: ReplayMetrics): string[] {
  const arrival = t.fightArrivalSec ? `the camera got there a median ${s1(t.fightArrivalSec.median)} after the start (p90 ${s1(t.fightArrivalSec.p90)})` : 'the camera never got there';
  return [
    `  Cut timing: kills in the shot with under ${SHORT_LEAD_SEC} s of lead-in ${t.shortLead}/${m.inShot} (${pct(t.shortLeadShare)}) · killer on camera for ${t.onKiller} of ${m.onTarget} on-camera kills (${pct(t.killerShare)}) · cuts away less than ${BAD_CUT_SEC} s before a kill: ${t.badCuts}, less than ${AFTERMATH_SEC} s after one: ${t.earlyLeaves} · cuts onto a hero who dies within ${ARRIVE_DEATH_SEC} s: ${t.arriveDeaths}`,
    `  Fights with a kill: ${t.fights}${t.fights ? `, ${arrival}, never shown: ${t.fightsMissed}` : ''}`
      + (t.fightsBusy ? ` · ${t.fightsBusy} began with the camera on another fight; the other ${t.freeFights}: ${t.freeArrivalSec ? `median ${s1(t.freeArrivalSec.median)}, p90 ${s1(t.freeArrivalSec.p90)}` : '–'}` : ''),
  ];
}

/** The metrics lines shared by the reactive and the planned camera. */
function formatMetrics(m: ReplayMetrics, unresolvedKills: number): string[] {
  const out: string[] = [];
  out.push(`  Kills: ${m.kills}${unresolvedKills ? ` (+${unresolvedKills} with an unknown victim, not counted)` : ''}`);
  out.push(`  Kill coverage: victim or killer on camera ${m.onTarget}/${m.kills} (${pct(m.coverageOnTarget)}) · victim in the fight on camera ${m.inShot}/${m.kills} (${pct(m.coverageInShot)})`);
  out.push(`  Anticipation: ${m.anticipationSec ? `on covered kills the camera had been there a median ${s1(m.anticipationSec.median)} (p10 ${s1(m.anticipationSec.p10)}, p90 ${s1(m.anticipationSec.p90)})` : '–'}`);
  const why = Object.entries(m.switchWhy).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([k, v]) => `${k} ${v}`).join(', ');
  out.push(`  Switches: ${m.switches}${m.switchesPerMin === null ? '' : ` (${m.switchesPerMin.toFixed(1)}/min)`}${why ? ` — ${why}` : ''}`);
  out.push(`  Hold per target: ${m.holdSec ? `median ${s1(m.holdSec.median)} (p10 ${s1(m.holdSec.p10)}, p90 ${s1(m.holdSec.p90)})` : '–'}`);
  out.push(...formatTeamMetrics(m.team, m.kills));
  out.push(...formatTimingMetrics(m.timing, m));
  const mo = m.moments;
  out.push(`  Objectives under attack with a hero there: ${s1(mo.objectiveSec)}, on camera ${s1(mo.objectiveShownSec)}${mo.objectiveSec > 0 ? ` (${pct(mo.objectiveShownSec / mo.objectiveSec)})` : ''} · ultimate casts on camera: ${mo.ultCasts ? `${mo.ultCastsShown}/${mo.ultCasts} (${pct(mo.ultCastsShown / mo.ultCasts)})` : '–'}`);
  return out;
}

export function formatReplay(r: ReplayResult, file: string, opts: { log?: 'switches' | 'none'; maxLog?: number; heading?: [title: string, note: string] } = {}): string {
  const out: string[] = [];
  const roster = new Map(r.roster.map((x) => [x.controller, x]));
  const [title, note] = opts.heading ?? ['SHADOW REPLAY', 'The director ran on recorded telemetry. No camera commands were sent; "would send" is what shadow mode planned.'];
  out.push(`${title} — ${file}`);
  out.push(note);
  out.push(r.profile.untuned
    ? `Profile: ${r.profile.name}. Its radii, weights and thresholds are UNTUNED PLACEHOLDERS: read the numbers below as a test of the engine, not of the camera.`
    : `Profile: ${r.profile.name}.`);
  out.push('');
  out.push('Telemetry');
  out.push(`  Events: ${r.events} · director steps: ${r.frames} at ${r.profile.stepHz}/s · game time ${r.start === null ? '?' : clock(r.start)}–${r.end === null ? '?' : clock(r.end)}`);
  const positioned = r.roster.filter((x) => x.framesWithPosition > 0).length;
  out.push(`  Heroes: ${r.roster.length}, ${positioned} with positions`);
  for (const x of r.roster) out.push(`    slot ${String(x.slot ?? '?').padStart(2)}  ${(TEAM[x.team] ?? `team ${x.team}`).padEnd(8)}  ${heroName(x.heroId).padEnd(14)}  ${x.name ?? `controller ${x.controller}`}  (position in ${r.frames ? Math.round((x.framesWithPosition / r.frames) * 100) : 0}% of steps)`);
  if (!positioned) out.push('  No hero positions in this recording, so the director had nothing to direct and stayed suspended.');

  const m = r.metrics;
  out.push('');
  out.push('Metrics');
  if (!m) out.push('  No timed events: nothing to measure.');
  else {
    out.push(...formatMetrics(m, r.unresolvedKills));
    const total = Object.values(m.modeSec).reduce((a, b) => a + (b ?? 0), 0);
    const modes = Object.entries(m.modeSec).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([k, v]) => `${k} ${pct(total ? (v ?? 0) / total : null)}`).join(' · ');
    out.push(`  Time by mode: ${modes || '–'}`);
    out.push(`  Suspended (stale telemetry or no heroes): ${s1(m.suspendedSec)} · game paused: ${s1(m.pausedSec)} (left out of hold, team and rhythm figures)`);
  }
  if (r.planned) {
    const pl = r.planned;
    out.push('');
    out.push(`Planned camera (lookahead planner, picture ${pl.leadSec} s behind telemetry: it plans ${Math.min(pl.leadSec - r.profile.plan.marginSec, r.profile.plan.horizonSec)} s ahead)`);
    if (!pl.metrics) out.push('  Nothing to plan over.');
    else {
      out.push(...formatMetrics(pl.metrics, r.unresolvedKills));
      out.push(`  Suspended: ${s1(pl.metrics.suspendedSec)} · game paused: ${s1(pl.metrics.pausedSec)} · a new plan lost to the one before ${pl.kept} times`);
    }
  }

  if (opts.log !== 'none') {
    out.push('');
    out.push('Decision log (switches, reframes, suspensions)');
    const limit = opts.maxLog ?? Infinity;
    for (const d of r.log.slice(0, limit)) {
      const head = `  ${clock(d.time).padStart(8)}  `;
      if (d.action === 'suspend') { out.push(`${head}SUSPEND  ${d.why}`); continue; }
      if (!d.shot) continue;
      const what = explainShot(d, roster.get(d.shot.target)?.team ?? null, r.profile.switching.continuityBonus);
      const cmds = plannedCommands(d);
      const verb = d.action === 'switch' ? 'SWITCH ' : d.action === 'reframe' ? 'REFRAME' : 'RESUME ';
      out.push(`${head}${verb}  ${heroLabel(roster, d.shot.target)} · ${d.shot.kind} · ${d.why} · ${d.mode}`);
      out.push(`  ${' '.repeat(8)}  ${' '.repeat(9)}${what}${cmds.length ? ` · would send: ${cmds.join('; ')}` : ''}`);
    }
    if (r.log.length > limit) out.push(`  … ${r.log.length - limit} more (use --json for all)`);
    if (!r.log.length) out.push('  none');
  }
  return out.join('\n');
}
