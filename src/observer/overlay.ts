import { TICKS_PER_SECOND, type CampFrame, type HeroStats, type KillEvent, type WorldFrame } from './frames.js';
import { fightRecap, fightsAt, type FightLog } from './fights.js';
import { buildsAt, itemPops, type ItemLog, type ItemPop } from './items.js';
import type { ObjectiveLog, Popup, Rejuv } from './objectives.js';
import type { AbilityKit, ItemKind, LanePath } from './portraits.js';
import type { Builds, Fight, GamePlayer, GameTeam, Side, Story } from './show.js';
import { matchStory, playerForm, type PlayerForm, type StoryLog, type TimeOf } from './story.js';
import type { SyncSource } from './sync.js';

/**
 * The stream overlay's data: the team bar, the player card, the kill feed, the minimap, the pop-ups for objective wins and dear items, and the recap of a fight (the page is `web/control/overlay.html`, a browser source in
 * OBS). Telemetry runs ahead of the picture, so everything here comes from the moment the picture has reached, never from
 * the newest telemetry: a viewer must not see a death or a health bar move before it happens on screen. When that moment
 * isn't known, nothing is shown.
 */

/** Hero state is kept this often, in game seconds, so the overlay is at most this much late on top of its margin. */
const STEP_SEC = 0.25;
/** How long it is kept. The picture has been measured up to 99 s behind telemetry (OBSERVER.md, sixth run). */
const KEEP_SEC = 300;
/** Kept state older than this at the picture's moment isn't shown: telemetry has a hole there, or trails the picture. */
const MAX_AGE_SEC = 5;

/** A kill stays in the feed this long, in game seconds, and this many show at once. */
export const FEED_SEC = 8;
const MAX_FEED = 5;

/** Shown this much later than the picture's clock says, by how far off that clock can be. */
export const BEHIND_ESTIMATED_SEC = 5;
export const BEHIND_UNSURE_SEC = 3;
export const BEHIND_LOG_SEC = 1.5;

/** A game pause that goes on this long gets the numbers to talk about in place of the small sign. */
export const PAUSE_STATS_SEC = 20;
/** They need this long to be read: with less of the pause left by then, the sign stays. */
export const PAUSE_READ_SEC = 5;
/** A lead known from this early on is the match's, not one since joining. */
const LEAD_FROM_SEC = 60;

export interface OverlayHero {
  controller: number; slot: number | null; name: string | null; team: number; heroId: number | null;
  alive: boolean; health: number | null; netWorth: number | null; ultReady: boolean | null; stats: HeroStats;
  position: [number, number, number] | null;
}
/** `kills`: the last few seconds', oldest first. */
export interface OverlayMoment { time: number; tick: number; heroes: OverlayHero[]; towers: OverlayTower[]; camps: readonly CampFrame[]; midBoss: [number, number] | null; kills: KillEvent[] }

/** The heroes' recent state by game time. */
export class OverlayHistory {
  private kept: Array<Omit<OverlayMoment, 'kills'>> = [];
  private kills: KillEvent[] = [];

  add(frame: Pick<WorldFrame, 'time' | 'tick' | 'heroes' | 'kills'> & Partial<Pick<WorldFrame, 'objectives' | 'camps'>>) {
    // Time went back (another match on the same stream): what was kept after this moment never happens.
    while (this.kept.length && this.kept[this.kept.length - 1]!.time > frame.time) this.kept.pop();
    while (this.kills.length && this.kills[this.kills.length - 1]!.time > frame.time) this.kills.pop();
    // Before the frames in between are skipped: a kill is in one frame only.
    this.kills.push(...frame.kills);
    const last = this.kept[this.kept.length - 1];
    if (last && frame.time - last.time < STEP_SEC) return;
    this.kept.push({
      time: frame.time, tick: frame.tick,
      heroes: frame.heroes.map((h) => ({
        controller: h.controller, slot: h.slot, name: h.name, team: h.team, heroId: h.heroId,
        // One who was already dead when the stream began has no place yet, and telemetry's first word on them is the respawn.
        alive: h.alive && h.position !== null, health: h.health, netWorth: h.netWorth, ultReady: h.ultReady, stats: h.stats, position: h.position,
      })),
      towers: (frame.objectives ?? []).flatMap((o) => {
        const kind = TOWERS[o.type];
        return kind && o.alive && o.position && (o.team === 2 || o.team === 3) ? [{ kind, team: o.team, x: o.position[0], y: o.position[1] }] : [];
      }),
      camps: frame.camps ?? [],
      midBoss: (frame.objectives ?? []).flatMap((o): Array<[number, number]> => (o.type === 'mid_boss' && o.alive && o.position ? [[o.position[0], o.position[1]]] : []))[0] ?? null,
    });
    const from = this.kept.findIndex((m) => m.time >= frame.time - KEEP_SEC);
    if (from > 0) this.kept.splice(0, from);
    while (this.kills.length && this.kills[0]!.time < frame.time - KEEP_SEC - FEED_SEC) this.kills.shift();
  }

  /** The newest moment kept. */
  get end(): number | null { return this.kept[this.kept.length - 1]?.time ?? null; }

  /** The newest state at or before game time `t`, never a later one; null without one from the last few seconds before it. */
  at(t: number): OverlayMoment | null {
    let lo = 0; let hi = this.kept.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.kept[mid]!.time <= t) lo = mid + 1; else hi = mid; }
    const m = this.kept[lo - 1];
    // Kills up to the same moment, so one shows together with its death on the bar. By ticks too: after a pause, the ones before it are old.
    return m && t - m.time <= MAX_AGE_SEC ? { ...m, kills: this.kills.filter((k) => k.time <= m.time && m.time - k.time <= FEED_SEC && m.tick - k.tick <= FEED_SEC * TICKS_PER_SECOND) } : null;
  }
}

/** A moment of the picture. `pausedSec`: how long the game had been paused by then; null while it's played. */
export interface Shown { time: number; pausedSec: number | null }

/** What the session knows about the picture now. */
export interface OverlayInput {
  /** The roster check is still running (or this PC plays): nothing may be shown. */
  gated: boolean;
  /** The picture is a lobby spectator slot, which runs ahead of telemetry. */
  lobby: boolean;
  /** The game time the picture shows, by its clock, and where that clock comes from. */
  clientTime: number | null; source: SyncSource | null;
  /** What the picture showed `backSec` ago (`PlaybackClock.shown`). Without it no pause is known. */
  shown?: (backSec: number) => Shown | null;
  /** The clock may be a few seconds off; it is placed by the client's log file (whole seconds). */
  unsure: boolean; coarse: boolean;
  /** The client's picture has stopped, so its clock runs on without it. */
  stopped: boolean;
  /** Telemetry stopped arriving. */
  stale: boolean;
  /** The hero the camera is on; null when unknown, or when it shows no single hero. */
  onAir: number | null;
}
export interface OverlaySwitches { teamBar: boolean; card: boolean; popups: boolean; items: boolean; fights: boolean; feed: boolean; map: boolean }

export interface OverlayTeam {
  /** The heroes' sums; null while one hero's is unknown. */
  souls: number | null; kills: number | null;
  /** The team's Rejuvenator; null without one, or when it isn't known. */
  rejuv: Rejuv | null;
  heroes: Array<{ controller: number; heroId: number | null; hero: string | null; alive: boolean; hpRatio: number | null; ultReady: boolean }>;
}
/** `tier` null: not trained yet. The fourth is the ultimate. */
export interface OverlayAbility { id: number; tier: number | null }
export interface OverlayCard {
  controller: number; team: number; heroId: number | null; hero: string | null; name: string | null; alive: boolean;
  hpRatio: number | null; health: number | null;
  /** As the game's own badge counts it: one below the telemetry's level (seen on three pairs of pictures, live, December 2026). */
  level: number | null; souls: number | null;
  kills: number | null; deaths: number | null; assists: number | null; heroDamage: number | null; lastHits: number | null;
  ultReady: boolean; ultIn: number | null;
  /** The hero's four abilities in key order; null while it isn't known which they are. */
  abilities: OverlayAbility[] | null;
  items: Array<{ id: number; kind: ItemKind }>;
  /** What the hero's items cost, in souls, by kind; null while an item's kind or price isn't known. */
  spent: Record<ItemKind, number> | null;
}
/** The public game data the card needs (portraits.ts); null for what isn't loaded or known. */
export interface OverlayCatalog { kit(heroId: number): AbilityKit | null; itemKind(id: number): ItemKind | null; itemCost(id: number): number | null; itemName(id: number): string | null; itemParts(id: number): readonly number[]; mapRadius(): number | null; mapLanes(): LanePath[] }
export interface FeedHero { controller: number; team: number; heroId: number | null; hero: string | null; name: string | null }
/** `killer` null: no player got the kill (a guardian, a trooper), or it isn't known who did. */
export interface FeedKill { id: string; killer: FeedHero | null; assists: FeedHero[]; victim: FeedHero; firstBlood: boolean }
/** A living hero on the minimap, as shares of the map picture's width and height from its top left corner. */
export interface MapHero { controller: number; team: number; heroId: number | null; hero: string | null; x: number; y: number; onAir: boolean }
export type TowerKind = 'guardian' | 'walker' | 'shrine' | 'patron';
/** The buildings on the minimap, by their telemetry type. The three guardians in front of each base aren't in telemetry. */
const TOWERS: Record<string, TowerKind | undefined> = { trooper_boss: 'guardian', boss_tier2: 'walker', destroyable_building: 'shrine', boss_tier3: 'patron' };
/** A standing building, in world units. */
export interface OverlayTower { kind: TowerKind; team: 2 | 3; x: number; y: number }
/** What stands on the map besides heroes, in the map picture's shares. A lane's stretch is `team`'s up to its furthest standing tower, nobody's (null) between. */
export interface MapBase { camps: Array<{ x: number; y: number; size: CampFrame['size'] }>; midBoss: { x: number; y: number } | null; towers: OverlayTower[]; lanes: Array<{ team: 2 | 3 | null; points: LanePath }> }
/** What there is to say while the game is paused: numbers that stand still. */
export interface PauseStats {
  /** Kills in the last fight; null before the first. */
  fight: Record<Side, number> | null;
  /** Each team's biggest lead in souls (0: never ahead). `since`: the match was joined then, so it's not the whole match. */
  lead: (Record<Side, number> & { since: number | null }) | null;
  damage: Record<Side, number | null>;
  /** Who did the most damage to heroes. */
  best: Record<Side, GamePlayer | null>;
}
export interface OverlayView {
  /** The game is paused in the picture, for `sec` seconds so far. `stats`: only once it goes on (`PAUSE_STATS_SEC`). */
  pause: { sec: number; stats: PauseStats | null } | null;
  bar: { time: number; amber: OverlayTeam; sapphire: OverlayTeam } | null;
  card: OverlayCard | null;
  /** Objectives just won, newest first. */
  popups: Popup[];
  /** The dearest items just bought, newest first. */
  items: ItemPop[];
  /** The fight that has just ended, for a few seconds. */
  fight: Fight | null;
  /** The last kills, newest first. */
  feed: FeedKill[];
  /** The heroes on the minimap; null when it's off or the map's size isn't known. */
  map: MapHero[] | null;
  mapBase: MapBase | null;
}

/** Why the overlay has nothing to show, or null when it does. */
export function overlayHidden(i: OverlayInput): string | null {
  if (i.gated) return 'the roster check is still running';
  if (i.lobby) return 'a lobby spectator slot runs ahead of telemetry';
  if (i.clientTime === null || i.source === null || i.source === 'assumed') return 'the picture delay is unknown';
  if (i.stopped) return 'the picture has stopped';
  if (i.stale) return 'telemetry has stopped';
  return null;
}

/** The moment to show: the picture's, less a margin for how sure its clock is. Null when nothing may be shown. */
export function overlayShown(i: OverlayInput): Shown | null {
  if (overlayHidden(i) !== null) return null;
  const behind = i.source === 'estimated' ? BEHIND_ESTIMATED_SEC : i.unsure ? BEHIND_UNSURE_SEC : i.coarse ? BEHIND_LOG_SEC : 0;
  return i.shown ? i.shown(behind) : { time: i.clientTime! - behind, pausedSec: null };
}
export function overlayTime(i: OverlayInput): number | null { return overlayShown(i)?.time ?? null; }
/** The picture's clock can step back this far between telemetry's bursts while its delay isn't measured (4.9 s at most in three recordings, with 5 s of carrying forward). */
const STEP_BACK_SEC = 10;
/**
 * Keeps to one pause: a clock that steps back around its start or its end would put the sign on and off again. It starts once,
 * its seconds only go up, and once play has gone on it's over.
 */
export class PauseWatch {
  private at: number | null = null;
  private sec = 0;
  private over: number | null = null;

  see(s: Shown): Shown {
    // Further back than the clock steps: another match on the same stream.
    if (this.over !== null && s.time < this.over - STEP_BACK_SEC) this.over = null;
    if (this.at !== null && s.time < this.at - STEP_BACK_SEC) this.at = null;
    if (s.pausedSec !== null) {
      if (s.time === this.over) return { time: s.time, pausedSec: null };
      if (this.at !== s.time) { this.at = s.time; this.sec = 0; }
      this.sec = Math.max(this.sec, s.pausedSec);
    } else if (this.at === null || s.time >= this.at) {
      if (this.at !== null) { this.over = this.at; this.at = null; }
      return s;
    }
    return { time: this.at, pausedSec: this.sec };
  }
}

/** The state to show. */
export function overlayMoment(history: OverlayHistory, i: OverlayInput): OverlayMoment | null {
  const t = overlayTime(i);
  return t === null ? null : history.at(t);
}

/** How the match stands at a moment, for the match-up and the game's result. `ended`: the Patron has fallen, to `winner`. `story`: how it got there. `builds`: what everyone has bought. `fights`: the ones that are over, oldest first. `form`: how each player is doing, in the teams' order. */
export interface MatchScore extends Record<Side, GameTeam> { time: number; ended: boolean; winner: Side | null; story?: Story | null; builds?: Builds | null; fights?: Fight[]; /** When the fight that isn't over yet began. */ fighting?: number | null; form?: Record<Side, PlayerForm[]>; /** The game is paused at this moment, for so long. */ pausedSec?: number | null }

/**
 * The score at game time `t`. Telemetry goes on for about 40 s after the Patron falls, so from then on it's the score at
 * the fall: in two recorded matches its kills, deaths and assists were the official ones for all 24 players. `timeOf`: without it, no pause is
 * expected between two ticks.
 */
export function matchScore(history: OverlayHistory, wins: ObjectiveLog, t: number, heroName: (id: number) => string, log: StoryLog | null = null, bought: { log: ItemLog; catalog: OverlayCatalog } | null = null, fights: FightLog | null = null, timeOf?: TimeOf): MatchScore | null {
  const now = history.at(t);
  if (!now?.heroes.length) return null;
  const fell = wins.patron(now.tick);
  // To a tenth, as a tick is 0.016 s: 25:00 must not read as 24:59.
  const time = fell ? Math.round((timeOf?.(fell.tick) ?? now.time - (now.tick - fell.tick) / TICKS_PER_SECOND) * 10) / 10 : now.time;
  const m = fell ? history.at(time) ?? now : now;
  const ofTeam = (n: number) => m.heroes.filter((h) => h.team === n).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99) || a.controller - b.controller);
  const player = (h: OverlayHero): GamePlayer => ({
    name: h.name, heroId: h.heroId, hero: h.heroId === null ? null : heroName(h.heroId),
    kills: h.stats.kills, deaths: h.stats.deaths, assists: h.stats.assists, heroDamage: h.stats.heroDamage, souls: h.netWorth,
  });
  const team = (n: number): GameTeam => {
    const heroes = ofTeam(n);
    return { souls: total(heroes, (h) => h.netWorth), kills: total(heroes, (h) => h.stats.kills), players: heroes.map(player) };
  };
  const score: MatchScore = { time, ended: fell !== null, winner: fell && (fell.team === 2 ? 'amber' : 'sapphire'), amber: team(2), sapphire: team(3) };
  if (bought) { const both = (n: number) => ofTeam(n).map((hero) => ({ hero, player: player(hero) })); score.builds = buildsAt(bought.log, time, bought.catalog, { amber: both(2), sapphire: both(3) }); }
  const players = m.heroes.map((h) => ({ controller: h.controller, team: h.team, name: h.name, heroId: h.heroId, hero: h.heroId === null ? null : heroName(h.heroId), souls: h.netWorth }));
  if (fights) { score.fights = fightsAt(fights, { time, ended: score.ended, players }); score.fighting = fights.going({ time, ended: score.ended }); }
  if (!log) return score;
  const form = (n: number) => { const foes = ofTeam(5 - n).map((h) => h.controller); return ofTeam(n).map((h) => playerForm(log, time, { controller: h.controller, alive: h.alive, ult: ultUp(h), kills: h.stats.kills, deaths: h.stats.deaths }, foes)); };
  score.form = { amber: form(2), sapphire: form(3) };
  return { ...score, story: matchStory(log, wins, { time, tick: fell?.tick ?? m.tick, souls: { amber: score.amber.souls, sapphire: score.sapphire.souls }, winner: score.winner, players, timeOf }) };
}

/** The numbers for a pause. The last fight may still be going on: its kills so far. */
export function pauseStats(s: MatchScore, last: Fight | null): PauseStats {
  const kills = (side: Side) => last!.kills.filter((k) => k.killer.side === side).length;
  const damage = (side: Side) => s[side].players.reduce<number | null>((a, p) => (a === null || p.heroDamage === null ? null : a + p.heroDamage), s[side].players.length ? 0 : null);
  const best = (side: Side) => s[side].players.filter((p) => p.heroDamage).sort((a, b) => b.heroDamage! - a.heroDamage!)[0] ?? null;
  const from = s.story?.points[0]?.[0] ?? 0;
  return {
    fight: last && { amber: kills('amber'), sapphire: kills('sapphire') },
    lead: s.story ? { amber: s.story.best.amber?.lead ?? 0, sapphire: s.story.best.sapphire?.lead ?? 0, since: from > LEAD_FROM_SEC ? from : null } : null,
    damage: { amber: damage('amber'), sapphire: damage('sapphire') }, best: { amber: best('amber'), sapphire: best('sapphire') },
  };
}

/** A team's sum. With a hero missing it would be a wrong number, not an old one: null then. */
const total = (heroes: OverlayHero[], of: (h: OverlayHero) => number | null) => heroes.reduce<number | null>((a, h) => { const v = of(h); return a === null || v === null ? null : a + v; }, heroes.length ? 0 : null);

/** What the overlay page draws. `heroName`: a hero's name by id. `wins`: the objectives (objectives.ts), when they're read. `bought`: the purchases (items.ts). `fights`: the fights (fights.ts). `pause`: the game is paused in the picture; its numbers are made only when they're shown, null when it ends too soon for them. */
export function overlayView(m: OverlayMoment | null, onAir: number | null, on: OverlaySwitches, heroName: (id: number) => string, catalog: OverlayCatalog, wins: ObjectiveLog | null = null, bought: ItemLog | null = null, fights: FightLog | null = null, pause: { sec: number; stats: () => PauseStats | null } | null = null): OverlayView {
  if (!m) return { pause: null, bar: null, card: null, popups: [], items: [], fight: null, feed: [], map: null, mapBase: null };
  const rejuv = wins?.rejuv(m.tick, m.time);
  const named = (id: number | null) => (id === null ? null : heroName(id));
  const team = (n: number, rejuv: Rejuv | null): OverlayTeam => {
    const heroes = m.heroes.filter((h) => h.team === n).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99) || a.controller - b.controller);
    return {
      souls: total(heroes, (h) => h.netWorth), kills: total(heroes, (h) => h.stats.kills), rejuv,
      heroes: heroes.map((h) => ({ controller: h.controller, heroId: h.heroId, hero: named(h.heroId), alive: h.alive, hpRatio: life(h).hpRatio, ultReady: ultUp(h) })),
    };
  };
  // What was news when the game stopped goes as it always does. The pop-ups go at once: the sign takes their place.
  const old = pause !== null && pause.sec > FEED_SEC;
  const h = on.card && onAir !== null ? m.heroes.find((x) => x.controller === onAir) : undefined;
  return {
    // It hangs under the bar's clock and says why that stands still.
    pause: pause && on.teamBar && m.heroes.length ? { sec: pause.sec, stats: pause.sec >= PAUSE_STATS_SEC ? pause.stats() : null } : null,
    bar: on.teamBar && m.heroes.length ? { time: m.time, amber: team(2, rejuv?.amber ?? null), sapphire: team(3, rejuv?.sapphire ?? null) } : null,
    card: h ? card(h, named(h.heroId), catalog) : null,
    popups: on.popups && wins && !pause ? wins.popups(m.tick, (c) => m.heroes.find((x) => x.controller === c)?.team ?? null) : [],
    items: on.items && bought && !old ? itemPops(bought, m, catalog, feedHero(m, named)) : [],
    fight: on.fights && fights && !old ? fightRecap(fights, { time: m.time, ended: false, players: m.heroes.map((x) => ({ controller: x.controller, team: x.team, name: x.name, heroId: x.heroId, hero: named(x.heroId) })) }) : null,
    feed: on.feed && !old ? feed(m, named) : [],
    map: on.map && m.heroes.length ? minimap(m, onAir, named, catalog.mapRadius()) : null,
    mapBase: on.map && m.heroes.length ? mapBase(m, catalog.mapRadius(), catalog.mapLanes()) : null,
  };
}

/**
 * The map picture covers `radius` world units each way from the world's centre, with +x to the right and +y up. Checked on a
 * live match (API_FEASIBILITY.md). The dead aren't on it: their pawn stays where they fell.
 */
/** A place in the world, in one direction, as a share of the picture. */
const share = (v: number, radius: number) => Math.round(Math.max(0, Math.min(1, 0.5 + v / (2 * radius))) * 1e4) / 1e4;
/** The game's own map draws a Patron inside the base, further back than telemetry has them (measured on a picture of it, December 2026). */
const PATRON_Y = 9060;

function mapBase({ towers, camps, midBoss }: OverlayMoment, radius: number | null, lanes: LanePath[]): MapBase | null {
  if (radius === null) return null;
  /** How far along each team has a tower standing, counted in points from Amber's end. */
  const reach = lanes.map((l) => ({ amber: 0, sapphire: l.length - 1 }));
  for (const o of towers) {
    if (o.kind !== 'guardian' && o.kind !== 'walker') continue;
    let best = { d: Infinity, lane: 0, at: 0 };
    lanes.forEach((l, lane) => l.forEach(([x, y], at) => { const d = Math.hypot(x - o.x, y - o.y); if (d < best.d) best = { d, lane, at }; }));
    const r = reach[best.lane];
    if (!r) continue;
    if (o.team === 2) r.amber = Math.max(r.amber, best.at); else r.sapphire = Math.min(r.sapphire, best.at);
  }
  const place = (x: number, y: number): [number, number] => [share(x, radius), share(-y, radius)];
  const at = (x: number, y: number) => { const p = place(x, y); return { x: p[0], y: p[1] }; };
  return {
    camps: camps.map((c) => ({ ...at(c.x, c.y), size: c.size })), midBoss: midBoss && at(...midBoss),
    towers: towers.map((o) => { const [x, y] = place(o.x, o.kind === 'patron' ? Math.sign(o.y) * PATRON_Y : o.y); return { ...o, x, y }; }),
    lanes: lanes.flatMap((l, i) => {
      const { amber, sapphire } = reach[i]!;
      const cut = (team: 2 | 3 | null, from: number, to: number) => (to > from ? [{ team, points: l.slice(from, to + 1).map(([x, y]) => place(x, y)) }] : []);
      return [...cut(null, amber, sapphire), ...cut(2, 0, amber), ...cut(3, sapphire, l.length - 1)];
    }),
  };
}

function minimap(m: OverlayMoment, onAir: number | null, named: (id: number | null) => string | null, radius: number | null): MapHero[] | null {
  if (radius === null) return null;
  return m.heroes.flatMap((h) => (h.alive && h.position
    ? [{ controller: h.controller, team: h.team, heroId: h.heroId, hero: named(h.heroId), x: share(h.position[0], radius), y: share(-h.position[1], radius), onAir: h.controller === onAir }] : []));
}

const feedHero = (m: OverlayMoment, named: (id: number | null) => string | null) => (controller: number | null): FeedHero | null => {
  const h = m.heroes.find((x) => x.controller === controller);
  return h ? { controller: h.controller, team: h.team, heroId: h.heroId, hero: named(h.heroId), name: h.name } : null;
};
function feed(m: OverlayMoment, named: (id: number | null) => string | null): FeedKill[] {
  const who = feedHero(m, named);
  return m.kills.slice().reverse().flatMap((k) => {
    const victim = who(k.victim);
    if (!victim) return [];
    const killer = k.attacker === k.victim ? null : who(k.attacker);
    return [{ id: `${k.tick}-${victim.controller}`, killer, assists: k.assisters.flatMap((c) => who(c) ?? []), victim, firstBlood: k.firstBlood }];
  }).slice(0, MAX_FEED);
}

const ultUp = (h: OverlayHero) => h.alive && h.ultReady === true;
/** Health, and its share of the highest seen (`healthPeak`). A dead hero's pawn can still report some. */
function life(h: OverlayHero) {
  const health = h.alive ? h.health : 0; const peak = h.stats.healthPeak;
  return { health, hpRatio: health === null || !peak ? null : Math.max(0, Math.min(1, health / peak)) };
}

function card(h: OverlayHero, hero: string | null, catalog: OverlayCatalog): OverlayCard {
  const { level, kills, deaths, assists, heroDamage, lastHits, ultIn } = h.stats;
  const kit = h.heroId === null ? null : catalog.kit(h.heroId);
  return {
    controller: h.controller, team: h.team, heroId: h.heroId, hero, name: h.name, alive: h.alive,
    ...life(h), level: level === null ? null : Math.max(0, level - 1), souls: h.netWorth,
    kills, deaths, assists, heroDamage, lastHits, ultReady: ultUp(h), ultIn,
    abilities: kit && kit.map((id) => ({ id, tier: h.stats.abilities.find((a) => a.id === id)?.tier ?? null })),
    items: h.stats.items.flatMap((id) => { const kind = catalog.itemKind(id); return kind ? [{ id, kind }] : []; }),
    spent: spent(h.stats.items, catalog),
  };
}

function spent(items: readonly number[], catalog: OverlayCatalog): Record<ItemKind, number> | null {
  const sum = { weapon: 0, vitality: 0, spirit: 0 };
  for (const id of items) {
    const kind = catalog.itemKind(id); const cost = catalog.itemCost(id);
    if (kind === null || cost === null) return null;
    sum[kind] += cost;
  }
  return sum;
}
