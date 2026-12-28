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
/** `bestOf` null: no series, so no score is shown. */
export interface Show { amber: ShowTeam; sapphire: ShowTeam; bestOf: BestOf | null }

const MAX_NAME = 40;
/** Characters in a logo's data URL (about 300 kB of picture). */
export const MAX_LOGO = 400_000;

export const emptyShow = (): Show => ({ amber: { name: null, logo: null, wins: 0 }, sapphire: { name: null, logo: null, wins: 0 }, bestOf: null });
export const winsNeeded = (bestOf: BestOf) => Math.ceil(bestOf / 2);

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
    const rawName = t.name ?? null; const logo = t.logo ?? null;
    if (rawName !== null && typeof rawName !== 'string') throw new Error(`${label}: the team name must be text.`);
    const name = rawName === null ? '' : rawName.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    if (name.length > MAX_NAME) throw new Error(`${label}: at most ${MAX_NAME} characters in the team name.`);
    if (logo !== null && (typeof logo !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(logo))) throw new Error(`${label}: that logo isn't a picture this can show.`);
    if (logo !== null && logo.length > MAX_LOGO) throw new Error(`${label}: that logo is too large.`);
    // Without a series there is no score to keep.
    const wins = bestOf === null ? 0 : t.wins ?? 0;
    if (typeof wins !== 'number' || !Number.isInteger(wins) || wins < 0 || wins > most) throw new Error(`${label}: games won must be 0 to ${most} in a best of ${bestOf}.`);
    return { name: name || null, logo, wins };
  };
  const show: Show = { amber: team('amber'), sapphire: team('sapphire'), bestOf: bestOf as BestOf | null };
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

export function saveShow(path: string, s: Show) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(s, null, 2)}\n`);
}
