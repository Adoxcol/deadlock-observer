import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The match setup: what the broadcast's staff type in for the stream overlay (team names, logos, the series score). None of
 * it comes from telemetry, so it can't spoil anything the staff don't. Kept in a file of its own beside the settings.
 */
export const BEST_OF = [1, 3, 5, 7] as const;
export type BestOf = (typeof BEST_OF)[number];
export interface ShowTeam {
  /** Null shows the side's own name, Amber or Sapphire. */
  name: string | null;
  /** A PNG data URL, made small by the control room page. */
  logo: string | null;
  wins: number;
}
/** `bestOf` null: no series, so no score is shown. `event` and `round` show on the full-screen scenes. */
export interface Show { event: string | null; round: string | null; amber: ShowTeam; sapphire: ShowTeam; bestOf: BestOf | null }

const MAX_NAME = 40;
const MAX_EVENT = 60;
/** Characters in a logo's data URL (about 300 kB of picture). */
export const MAX_LOGO = 400_000;

export const emptyShow = (): Show => ({ event: null, round: null, amber: { name: null, logo: null, wins: 0 }, sapphire: { name: null, logo: null, wins: 0 }, bestOf: null });
export const winsNeeded = (bestOf: BestOf) => Math.ceil(bestOf / 2);

/** One line of typed text, tidied; null when there is none. */
function line(v: unknown, label: string, what: string, max: number): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new Error(`${label}: ${what} must be text.`);
  const t = v.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (t.length > max) throw new Error(`${label}: at most ${max} characters${what === 'it' ? '' : ` in ${what}`}.`);
  return t || null;
}

/** Checks a setup from the page or the file; throws what's wrong, in words for the person who typed it. */
export function parseShow(v: unknown): Show {
  const o = (v ?? {}) as Record<string, unknown>;
  const bestOf = o.bestOf ?? null;
  if (bestOf !== null && !BEST_OF.includes(bestOf as BestOf)) throw new Error(`Best of: ${BEST_OF.join(', ')}, or no series.`);
  const most = bestOf === null ? 0 : winsNeeded(bestOf as BestOf);
  const team = (side: 'amber' | 'sapphire'): ShowTeam => {
    const label = side === 'amber' ? 'Amber side' : 'Sapphire side';
    const t = o[side] as Record<string, unknown> | null | undefined;
    if (!t || typeof t !== 'object') throw new Error(`${label}: missing.`);
    const name = line(t.name, label, 'the team name', MAX_NAME); const logo = t.logo ?? null;
    if (logo !== null && (typeof logo !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(logo))) throw new Error(`${label}: that logo isn't a picture this can show.`);
    if (logo !== null && logo.length > MAX_LOGO) throw new Error(`${label}: that logo is too large.`);
    // Without a series there is no score to keep.
    const wins = bestOf === null ? 0 : t.wins ?? 0;
    if (typeof wins !== 'number' || !Number.isInteger(wins) || wins < 0 || wins > most) throw new Error(`${label}: games won must be 0 to ${most} in a best of ${bestOf}.`);
    return { name, logo, wins };
  };
  const show: Show = { event: line(o.event, 'Event', 'it', MAX_EVENT), round: line(o.round, 'Round', 'it', MAX_NAME), amber: team('amber'), sapphire: team('sapphire'), bestOf: bestOf as BestOf | null };
  if (most && show.amber.wins === most && show.sapphire.wins === most) throw new Error(`Only one team can win ${most} games in a best of ${bestOf}.`);
  return show;
}

/** Changes whenever the setup does, so the overlay page fetches it, logos and all, only then. */
export const showVersion = (s: Show) => createHash('sha256').update(JSON.stringify(s)).digest('base64url').slice(0, 12);

/** The kept setup; an empty one without a file, or with one that can't be read (`problem` says why). */
export function loadShow(path: string): { show: Show; problem: string | null } {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return { show: emptyShow(), problem: null }; }
  try { return { show: parseShow(JSON.parse(text)), problem: null }; } catch (e) { return { show: emptyShow(), problem: `${path} can't be used (${(e as Error).message}), so the overlay starts without team names.` }; }
}

function save(path: string, v: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(v, null, 2)}\n`);
}
export const saveShow = (path: string, s: Show) => save(path, s);

/** What fills the stream: the game with the overlay (`live`), or a full-screen scene. */
export const SCENES = ['live', 'soon', 'break'] as const;
export type Scene = (typeof SCENES)[number];
/** The scene on stream since `at`; its countdown runs to `endsAt` (null: none). Both in ms since 1970. */
export interface Stage { scene: Scene; endsAt: number | null; at: number }

const MAX_COUNTDOWN_SEC = 4 * 3600;
/** After a restart the scene goes on, so a crash in a break doesn't show the game; not one left from another day. */
const STAGE_KEPT_MS = 6 * 3600_000;

export const liveStage = (): Stage => ({ scene: 'live', endsAt: null, at: 0 });
/** Seconds left on the countdown, 0 once it ran out. */
export const stageLeft = (s: Stage, now = Date.now()) => (s.endsAt === null ? null : Math.max(0, (s.endsAt - now) / 1000));

/** `{"scene": "break", "seconds": 300}` from the control room; without `seconds` there is no countdown. */
export function parseStage(o: Record<string, unknown>, now = Date.now()): Stage {
  if (!SCENES.includes(o.scene as Scene)) throw new Error(`Scene: ${SCENES.join(', ')}.`);
  const sec = o.seconds ?? null;
  if (sec !== null && (typeof sec !== 'number' || !(sec > 0 && sec <= MAX_COUNTDOWN_SEC))) throw new Error('Countdown: up to 4 hours, or empty for none.');
  return { scene: o.scene as Scene, endsAt: sec === null || o.scene === 'live' ? null : now + sec * 1000, at: now };
}

export function loadStage(path: string, now = Date.now()): Stage {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8')) as Stage;
    const recent = typeof s.at === 'number' && s.at <= now && now - s.at < STAGE_KEPT_MS;
    if (recent && SCENES.includes(s.scene) && (s.endsAt === null || Number.isFinite(s.endsAt))) return { scene: s.scene, endsAt: s.endsAt, at: s.at };
  } catch { /* none kept, or not readable: the live match */ }
  return liveStage();
}
export const saveStage = (path: string, s: Stage) => save(path, s);
