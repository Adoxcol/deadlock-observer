import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ITEM_KINDS, type ItemKind } from './portraits.js';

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
  /** `#rrggbb`, on every scene; null for the side's own. The pages make a dark one lighter, so black text stays readable on it. */
  colour: string | null;
  wins: number;
}
/** The broadcast's own look: the tournament's logo and its sponsors', as PNG data URLs. `live`: over the match too. */
export interface Brand { logo: string | null; sponsors: string[]; live: boolean }
export type Side = 'amber' | 'sapphire';
export interface GamePlayer { name: string | null; heroId: number | null; hero: string | null; kills: number | null; deaths: number | null; assists: number | null; heroDamage: number | null; souls: number | null }
export interface GameTeam { souls: number | null; kills: number | null; players: GamePlayer[] }
/**
 * A finished game, its winner confirmed by a person. The sides are the ones the teams have in the setup now, not in that
 * game: swapping sides swaps them here too, so a game stays with its team. `time`: its length in seconds.
 */
export interface Game { winner: Side; time: number | null; stats: Record<Side, GameTeam> | null; mvp: Pick | null; story?: Story; builds?: Builds }
/** A player by place in the game's stats. */
export interface Pick { side: Side; player: number }
/** One player of each team, as they stood `time` seconds into their match. */
export interface KeyPlayers { time: number | null; amber: GamePlayer; sapphire: GamePlayer }
export type StoryKind = 'fight' | 'rejuv' | 'steal' | 'rift' | 'urn' | 'walker' | 'base' | 'shrine';
/**
 * A fight or objective `side` won at `t`, and the lead (Amber's souls less Sapphire's) from then to `sec` seconds later: `gain` is
 * what that was worth to `side`. `kills`: both teams' in a fight. `player`: the winner's who did the most in it, with their kills
 * there. `top`: one of the moments that moved the lead most. `last`: the fight that ended the match.
 */
export interface StoryMark {
  t: number; side: Side; kind: StoryKind; count: number; kills: Record<Side, number> | null;
  player: { name: string | null; heroId: number | null; hero: string | null } | null; playerKills: number | null;
  sec: number; before: number; after: number; gain: number; top: boolean; last: boolean;
}
/** How a match went, up to `time` (story.ts). `points`: [seconds, Amber's souls less Sapphire's]. `best`: each team's largest lead. */
export interface Story {
  time: number; winner: Side | null; souls: Record<Side, number>; points: Array<[number, number]>; changes: number;
  best: Record<Side, { lead: number; t: number } | null>; rejuv: Array<{ side: Side; from: number; to: number }>; marks: StoryMark[];
}
/**
 * An item a player holds. `at`: when they bought it, or with `known` false when it was first seen (joined mid-match). `from`: what it
 * was upgraded from. `kills` and `damage`: theirs since they bought it; null when that isn't known.
 */
export interface BuildItem { id: number; name: string; kind: ItemKind; cost: number; at: number; known: boolean; from: string | null; kills: number | null; damage: number | null }
/** `spent`: what the items cost; null when one of them isn't known. */
export interface Build extends GamePlayer { spent: number | null; items: BuildItem[] }
/** Everyone's items `time` seconds into a match (items.ts). `versus`: the two players set side by side; `one`: whose build is told over time. */
export interface Builds extends Record<Side, Build[]> { time: number; versus: Record<Side, number> | null; one: Pick | null }
/** A player in a fight, with what they did there. `ult`: when they used their ultimate, in seconds from the fight's start; below 0 it opened the fight. */
export interface FightPlayer extends Omit<GamePlayer, 'souls'> { ult: number | null }
/**
 * A fight (fights.ts). `t`: its first kill, on the match clock; every other time is in seconds from the fight's start, a little before
 * that. `winner` null: as many kills each. `points`: [seconds, Amber's damage so far, Sapphire's]. The players are the ones who were
 * near, those with the most damage first. `lead`: Amber's souls less Sapphire's; `later` two minutes on, null before that.
 */
export interface Fight extends Record<Side, FightPlayer[]> {
  t: number; winner: Side | null; best: Pick; kills: Array<{ t: number; killer: Pick; victim: Pick }>;
  points: Array<[number, number, number]>; lead: { before: number; after: number; later: number | null } | null;
}
/** Someone who comments on the match. `cam`: the Casters scene leaves a see-through space for their webcam. */
export interface Caster { name: string; role: string | null; cam: boolean }
/**
 * `bestOf` null: no series, so no score is shown. `event` and `round` show on the full-screen scenes. `games`: in order;
 * the games won can be more than are listed, when they were typed. `key`: the players last put on stream as key players; `story`: the
 * match last put there as Turning points; `builds`: the one last put there with its items; `fight`: the last one shown there.
 */
export interface Show { event: string | null; round: string | null; amber: ShowTeam; sapphire: ShowTeam; bestOf: BestOf | null; games: Game[]; key: KeyPlayers | null; story: Story | null; builds: Builds | null; fight: Fight | null; casters: Caster[]; brand: Brand }

const MAX_NAME = 40;
const MAX_EVENT = 60;
/** Characters in a logo's data URL (about 300 kB of picture). */
export const MAX_LOGO = 400_000;
export const MAX_SPONSORS = 4;
export const emptyBrand = (): Brand => ({ logo: null, sponsors: [], live: true });

export const emptyShow = (): Show => ({ event: null, round: null, amber: { name: null, logo: null, colour: null, wins: 0 }, sapphire: { name: null, logo: null, colour: null, wins: 0 }, bestOf: null, games: [], key: null, story: null, builds: null, fight: null, casters: [], brand: emptyBrand() });
export const winsNeeded = (bestOf: BestOf) => Math.ceil(bestOf / 2);

/** One line of typed text, tidied; null when there is none. */
function line(v: unknown, label: string, what: string, max: number): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new Error(`${label}: ${what} must be text.`);
  const t = v.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (t.length > max) throw new Error(`${label}: at most ${max} characters${what === 'it' ? '' : ` in ${what}`}.`);
  return t || null;
}

const swap = <T>(o: Record<Side, T>): Record<Side, T> => ({ amber: o.sapphire, sapphire: o.amber });
export const swapSides = <T extends { winner: Side | null }>(g: T & Partial<Record<Side, GameTeam>>): T => ({ ...g, winner: g.winner && other(g.winner), ...(g.amber && g.sapphire ? swap({ amber: g.amber, sapphire: g.sapphire }) : {}) });
export const swapGame = (g: Game): Game => ({ ...g, winner: other(g.winner), stats: g.stats && swap(g.stats), mvp: g.mvp && { ...g.mvp, side: other(g.mvp.side) }, ...(g.story ? { story: swapStory(g.story)! } : {}), ...(g.builds ? { builds: swapBuilds(g.builds)! } : {}) });
/** The show without the parts of its games that only the match report needs: they are asked for one game at a time. */
export const withoutReports = (s: Show): Show => ({ ...s, games: s.games.map(({ story, builds, ...g }) => g) });
export const swapKey = (k: KeyPlayers | null): KeyPlayers | null => k && { ...k, ...swap(k) };
export const swapBuilds = (b: Builds | null): Builds | null => b && { ...b, ...swap(b), versus: b.versus && swap(b.versus), one: b.one && { ...b.one, side: other(b.one.side) } };
export const swapFight = (f: Fight | null): Fight | null => {
  if (!f) return null;
  const at = (p: Pick): Pick => ({ ...p, side: other(p.side) });
  return {
    ...f, ...swap(f), winner: f.winner && other(f.winner), best: at(f.best), kills: f.kills.map((k) => ({ ...k, killer: at(k.killer), victim: at(k.victim) })),
    points: f.points.map(([t, a, b]) => [t, b, a]), lead: f.lead && { before: 0 - f.lead.before, after: 0 - f.lead.after, later: f.lead.later === null ? null : 0 - f.lead.later },
  };
};
/** `0 - n`, not `-n`: a level score stays 0, not -0. */
export const swapStory = (s: Story | null): Story | null => s && {
  ...s, winner: s.winner && other(s.winner), souls: swap(s.souls), best: swap(s.best), points: s.points.map(([t, lead]) => [t, 0 - lead]), rejuv: s.rejuv.map((r) => ({ ...r, side: other(r.side) })),
  marks: s.marks.map((m) => ({ ...m, side: other(m.side), before: 0 - m.before, after: 0 - m.after, kills: m.kills && swap(m.kills) })),
};
export const other = (s: Side): Side => (s === 'amber' ? 'sapphire' : 'amber');

/** The place of a team's best player by its stats, or -1. The same sum as the control room's suggestion (`bestPlayer` in scenes.js). */
export function bestPlayer(players: GamePlayer[]): number {
  const parts = [(p: GamePlayer) => (p.kills ?? 0) + (p.assists ?? 0), (p: GamePlayer) => p.heroDamage ?? 0, (p: GamePlayer) => p.souls ?? 0, (p: GamePlayer) => p.deaths ?? 0];
  const all = parts.map((of) => players.reduce((a, p) => a + of(p), 0) || 1); let best = -1; let most = -Infinity;
  players.forEach((p, i) => { const s = parts.map((of, n) => of(p) / all[n]!); const score = s[0]! + s[1]! + s[2]! - s[3]!; if (score > most) { most = score; best = i; } });
  return best;
}

/** Who has won the series; null while it goes on, or without one. */
export function seriesWinner(s: Show): Side | null {
  if (s.bestOf === null) return null;
  const most = winsNeeded(s.bestOf);
  return s.amber.wins === most ? 'amber' : s.sapphire.wins === most ? 'sapphire' : null;
}

/** The show with one more game, and its win counted. Without a series only the last game is kept. */
export function addGame(s: Show, g: Game): Show {
  if (s.bestOf === null) return { ...s, games: [g] };
  if (seriesWinner(s)) throw new Error('This series is already won. Press New series in Teams and series first.');
  return { ...s, games: [...s.games, g], [g.winner]: { ...s[g.winner], wins: s[g.winner].wins + 1 } };
}
/** Takes game `i` off the list, and its win off the score. */
export function removeGame(s: Show, i: unknown): Show {
  const g = s.games[i as number];
  if (!g) throw new Error("That game isn't in the list any more.");
  return { ...s, games: s.games.filter((x) => x !== g), ...(s.bestOf === null ? {} : { [g.winner]: { ...s[g.winner], wins: s[g.winner].wins - 1 } }) };
}
/** Game `i` was won by the other team after all. */
export function turnGame(s: Show, i: unknown): Show {
  const g = s.games[i as number];
  if (!g) throw new Error("That game isn't in the list any more.");
  const to = other(g.winner);
  return {
    ...s, games: s.games.map((x) => (x === g ? { ...g, winner: to } : x)),
    ...(s.bestOf === null ? {} : { [g.winner]: { ...s[g.winner], wins: s[g.winner].wins - 1 }, [to]: { ...s[to], wins: s[to].wins + 1 } }),
  };
}

/** The last game's MVP, chosen by a person. */
export function setMvp(s: Show, v: unknown): Show {
  const g = s.games.at(-1);
  if (!g?.stats) throw new Error("MVP: the last game has no players' stats. Confirm a game with its stats under Game result first.");
  const mvp = pick(v, g.stats);
  if (!mvp) throw new Error("MVP: that player isn't in the last game.");
  return { ...s, games: [...s.games.slice(0, -1), { ...g, mvp }] };
}
function pick(v: unknown, stats: Record<Side, GameTeam>): Pick | null {
  const o = (v ?? {}) as Record<string, unknown>;
  if ((o.side !== 'amber' && o.side !== 'sapphire') || !Number.isInteger(o.player) || !stats[o.side].players[o.player as number]) return null;
  return { side: o.side, player: o.player as number };
}

const MAX_GAMES = 7;
const MAX_PLAYERS = 12;
const MAX_GAME_SEC = 10 * 3600;
export function parseGame(v: unknown): Game {
  const g = (v ?? {}) as Record<string, unknown>; const time = g.time ?? null;
  if (g.winner !== 'amber' && g.winner !== 'sapphire') throw new Error('Game: say who won.');
  if (time !== null && (typeof time !== 'number' || !(time >= 0 && time <= MAX_GAME_SEC))) throw new Error('Length: minutes and seconds, for example 38:05.');
  const stats = g.stats as Record<Side, unknown> | null | undefined;
  const read = stats ? { amber: gameTeam(stats.amber), sapphire: gameTeam(stats.sapphire) } : null;
  const story = read && parseStory(g.story); const builds = read && parseBuilds(g.builds);
  return { winner: g.winner, time, stats: read, mvp: read && pick(g.mvp, read), ...(story ? { story } : {}), ...(builds ? { builds } : {}) };
}
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
function gamePlayer(v: unknown): GamePlayer {
  const p = (v ?? {}) as Record<string, unknown>; const str = (x: unknown) => (typeof x === 'string' ? x.slice(0, 100) : null);
  return { name: str(p.name), heroId: num(p.heroId), hero: str(p.hero), kills: num(p.kills), deaths: num(p.deaths), assists: num(p.assists), heroDamage: num(p.heroDamage), souls: num(p.souls) };
}
function gameTeam(v: unknown): GameTeam {
  const t = v as Record<string, unknown> | null | undefined;
  if (!t || !Array.isArray(t.players) || t.players.length > MAX_PLAYERS) throw new Error("Game: its players can't be read.");
  return { souls: num(t.souls), kills: num(t.kills), players: t.players.map(gamePlayer) };
}

function keyPlayers(v: unknown): KeyPlayers | null {
  const k = v as Record<string, unknown> | null | undefined;
  return k?.amber && k.sapphire ? { time: num(k.time), amber: gamePlayer(k.amber), sapphire: gamePlayer(k.sapphire) } : null;
}

const KINDS: readonly StoryKind[] = ['fight', 'rejuv', 'steal', 'rift', 'urn', 'walker', 'base', 'shrine'];
/** A kept story; null for one that can't be drawn, which costs a scene and not the whole setup. */
function parseStory(v: unknown): Story | null {
  try {
    const s = v as Story; const n = (x: unknown) => { const r = num(x); if (r === null) throw new Error('not a number'); return r; };
    const of = (x: unknown): Side => { if (x !== 'amber' && x !== 'sapphire') throw new Error('not a side'); return x; };
    const both = <T>(o: Record<Side, unknown>, f: (x: any) => T): Record<Side, T> => ({ amber: f(o.amber), sapphire: f(o.sapphire) });
    if (s.points.length < 2 || s.points.length > 500 || s.marks.length > 20 || s.rejuv.length > 50) return null;
    return {
      time: n(s.time), winner: s.winner && of(s.winner), souls: both(s.souls, n), changes: n(s.changes), best: both(s.best, (b) => b && { lead: n(b.lead), t: n(b.t) }),
      points: s.points.map((p) => [n(p[0]), n(p[1])]), rejuv: s.rejuv.map((r) => ({ side: of(r.side), from: n(r.from), to: n(r.to) })),
      marks: s.marks.map((m) => {
        if (!KINDS.includes(m.kind)) throw new Error('not a moment');
        const p = m.player && gamePlayer(m.player);
        return { t: n(m.t), side: of(m.side), kind: m.kind, count: n(m.count), kills: m.kills && both(m.kills, n), player: p && { name: p.name, heroId: p.heroId, hero: p.hero }, playerKills: num(m.playerKills),
          sec: n(m.sec), before: n(m.before), after: n(m.after), gain: n(m.gain), top: m.top === true, last: m.last === true };
      }),
    };
  } catch { return null; }
}

const MAX_ITEMS = 24;
/** Kept builds; null for ones that can't be drawn, as with a story. */
function parseBuilds(v: unknown): Builds | null {
  try {
    const b = v as Builds; const n = (x: unknown) => { const r = num(x); if (r === null) throw new Error('not a number'); return r; };
    const text = (x: unknown) => { if (typeof x !== 'string') throw new Error('not text'); return x.slice(0, 100); };
    const team = (list: Build[]) => {
      if (list.length > MAX_PLAYERS || list.some((p) => p.items.length > MAX_ITEMS)) throw new Error('too many');
      return list.map((p): Build => ({ ...gamePlayer(p), spent: num(p.spent), items: p.items.map((i) => {
        if (!ITEM_KINDS.includes(i.kind)) throw new Error('not a kind');
        return { id: n(i.id), name: text(i.name), kind: i.kind, cost: n(i.cost), at: n(i.at), known: i.known === true, from: i.from === null ? null : text(i.from), kills: num(i.kills), damage: num(i.damage) };
      }) }));
    };
    const out: Builds = { time: n(b.time), amber: team(b.amber), sapphire: team(b.sapphire), versus: null, one: null };
    return { ...out, versus: pickVersus(b.versus, out), one: pickOne(b.one, out) };
  } catch { return null; }
}
/** A kept fight; null for one that can't be drawn, as with a story. */
function parseFight(v: unknown): Fight | null {
  try {
    const f = v as Fight; const n = (x: unknown) => { const r = num(x); if (r === null) throw new Error('not a number'); return r; };
    const team = (list: FightPlayer[]) => {
      if (list.length > MAX_PLAYERS) throw new Error('too many');
      return list.map((p): FightPlayer => { const { souls, ...rest } = gamePlayer(p); return { ...rest, ult: num(p.ult) }; });
    };
    const teams = { amber: team(f.amber), sapphire: team(f.sapphire) };
    const place = (x: unknown) => { const p = pickOne(x, teams); if (!p) throw new Error('not in it'); return p; };
    if (f.points.length < 2 || f.points.length > 200 || !f.kills.length || f.kills.length > 100 || (f.winner !== null && f.winner !== 'amber' && f.winner !== 'sapphire')) return null;
    return {
      ...teams, t: n(f.t), winner: f.winner, best: place(f.best), kills: f.kills.map((k) => ({ t: n(k.t), killer: place(k.killer), victim: place(k.victim) })),
      points: f.points.map((p) => [n(p[0]), n(p[1]), n(p[2])]), lead: f.lead && { before: n(f.lead.before), after: n(f.lead.after), later: num(f.lead.later) },
    };
  } catch { return null; }
}
/** Two players by place, one of each team; null when they aren't there. */
export function pickVersus(v: unknown, b: Record<Side, Build[]>): Builds['versus'] {
  const { amber, sapphire } = (v ?? {}) as Record<Side, number>;
  return b.amber[amber] && b.sapphire[sapphire] ? { amber, sapphire } : null;
}
export function pickOne(v: unknown, b: Record<Side, readonly unknown[]>): Pick | null {
  const { side, player } = (v ?? {}) as Pick;
  return (side === 'amber' || side === 'sapphire') && b[side][player] ? { side, player } : null;
}

export const MAX_CASTERS = 4;
/** The casters as typed; rows left empty are dropped. */
export function parseCasters(v: unknown): Caster[] {
  const list = v ?? [];
  if (!Array.isArray(list) || list.length > MAX_CASTERS) throw new Error(`Casters: at most ${MAX_CASTERS}.`);
  return list.flatMap((x, i) => {
    const c = (x ?? {}) as Record<string, unknown>; const label = `Caster ${i + 1}`;
    const name = line(c.name, label, 'the name', MAX_NAME); const role = line(c.role, label, 'the role', MAX_NAME);
    if (!name && role) throw new Error(`${label}: type the name too.`);
    return name ? [{ name, role, cam: c.cam !== false }] : [];
  });
}

function picture(v: unknown, label: string): string | null {
  const logo = v ?? null;
  if (logo === null) return null;
  if (typeof logo !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(logo)) throw new Error(`${label}: that logo isn't a picture this can show.`);
  if (logo.length > MAX_LOGO) throw new Error(`${label}: that logo is too large.`);
  return logo;
}
export function parseBrand(v: unknown): Brand {
  const b = (v ?? {}) as Record<string, unknown>; const list = b.sponsors ?? [];
  if (!Array.isArray(list) || list.length > MAX_SPONSORS) throw new Error(`Sponsors: at most ${MAX_SPONSORS} logos.`);
  return { logo: picture(b.logo, 'Tournament'), sponsors: list.flatMap((x, i) => picture(x, `Sponsor ${i + 1}`) ?? []), live: b.live !== false };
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
    const name = line(t.name, label, 'the team name', MAX_NAME); const logo = picture(t.logo, label); const colour = t.colour ?? null;
    if (colour !== null && (typeof colour !== 'string' || !/^#[0-9a-f]{6}$/i.test(colour))) throw new Error(`${label}: that isn't a colour.`);
    // Without a series there is no score to keep.
    const wins = bestOf === null ? 0 : t.wins ?? 0;
    if (typeof wins !== 'number' || !Number.isInteger(wins) || wins < 0 || wins > most) throw new Error(`${label}: games won must be 0 to ${most} in a best of ${bestOf}.`);
    return { name, logo, colour: colour && colour.toLowerCase(), wins };
  };
  const list = o.games ?? [];
  if (!Array.isArray(list) || list.length > MAX_GAMES) throw new Error("The list of games can't be read.");
  const show: Show = { event: line(o.event, 'Event', 'it', MAX_EVENT), round: line(o.round, 'Round', 'it', MAX_NAME), amber: team('amber'), sapphire: team('sapphire'), bestOf: bestOf as BestOf | null, games: list.map(parseGame), key: keyPlayers(o.key), story: parseStory(o.story), builds: parseBuilds(o.builds), fight: parseFight(o.fight), casters: parseCasters(o.casters), brand: parseBrand(o.brand) };
  if (most && show.amber.wins === most && show.sapphire.wins === most) throw new Error(`Only one team can win ${most} games in a best of ${bestOf}.`);
  if (bestOf === null) {
    if (show.games.length > 1) throw new Error(`${show.games.length} games are listed, so this is a series. New series clears them.`);
  } else for (const side of ['amber', 'sapphire'] as const) {
    const won = show.games.filter((g) => g.winner === side).length;
    if (won > show[side].wins) throw new Error(`${side === 'amber' ? 'Amber' : 'Sapphire'} side: the list of games has ${won} won. Remove one under Game result, or press New series.`);
  }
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
export const SCENES = ['live', 'soon', 'casters', 'matchup', 'key', 'break', 'result', 'story', 'fight', 'builds', 'versus', 'timeline', 'mvp', 'winner'] as const;
export type Scene = (typeof SCENES)[number];
/** The scenes with a countdown. */
const TIMED: readonly Scene[] = ['soon', 'break'];
/** Why a scene can't be shown with this setup, or null when it can. */
export function sceneProblem(scene: Scene, s: Show): string | null {
  if (scene === 'casters' && !s.casters.length) return 'Casters: type at least one name first.';
  if (scene === 'result' && !s.games.length) return 'Game result: confirm who won first.';
  if (scene === 'mvp' && !s.games.some((g) => g.mvp)) return 'MVP: choose the player first.';
  if (scene === 'key' && !s.key) return 'Key players: choose one from each team first.';
  if (scene === 'story' && !s.story?.marks.some((m) => m.top)) return 'Turning points: nothing has moved the souls lead yet.';
  if (scene === 'fight' && !s.fight) return 'Team fight: no fight of three kills or more has been on stream yet.';
  if (scene === 'builds' && !s.builds) return 'Builds: no items are known yet.';
  if (scene === 'versus' && !s.builds?.versus) return 'Build against build: choose one player from each team, once their items are known.';
  if (scene === 'timeline') {
    const one = s.builds?.one;
    if (!one) return 'Build timeline: choose a player, once their items are known.';
    if (!s.builds![one.side][one.player]!.items.some((i) => i.known)) return "Build timeline: this player hasn't bought anything since the observer joined the match.";
  }
  if (scene === 'winner' && !seriesWinner(s)) return s.bestOf === null ? 'Series winner: choose the series length in Teams and series first.' : "Series winner: nobody has won the series yet.";
  return null;
}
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
  return { scene: o.scene as Scene, endsAt: sec === null || !TIMED.includes(o.scene as Scene) ? null : now + sec * 1000, at: now };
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
