import type { WorldFrame } from './frames.js';
import type { SyncSource } from './sync.js';

/**
 * The stream overlay's data: the team bar and the player card (the page is `web/control/overlay.html`, a browser source in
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

/** Shown this much later than the picture's clock says, by how far off that clock can be. */
export const BEHIND_ESTIMATED_SEC = 5;
export const BEHIND_UNSURE_SEC = 3;
export const BEHIND_LOG_SEC = 1.5;

export interface OverlayHero {
  controller: number; slot: number | null; name: string | null; team: number; heroId: number | null;
  alive: boolean; hpRatio: number | null; netWorth: number | null; ultReady: boolean | null;
}
export interface OverlayMoment { time: number; heroes: OverlayHero[] }

/** The heroes' recent state by game time. */
export class OverlayHistory {
  private kept: OverlayMoment[] = [];

  add(frame: Pick<WorldFrame, 'time' | 'heroes'>) {
    // Time went back (another match on the same stream): what was kept after this moment never happens.
    while (this.kept.length && this.kept[this.kept.length - 1]!.time > frame.time) this.kept.pop();
    const last = this.kept[this.kept.length - 1];
    if (last && frame.time - last.time < STEP_SEC) return;
    this.kept.push({
      time: frame.time,
      heroes: frame.heroes.map((h) => ({
        controller: h.controller, slot: h.slot, name: h.name, team: h.team, heroId: h.heroId,
        alive: h.alive, hpRatio: h.hpRatio, netWorth: h.netWorth, ultReady: h.ultReady,
      })),
    });
    const from = this.kept.findIndex((m) => m.time >= frame.time - KEEP_SEC);
    if (from > 0) this.kept.splice(0, from);
  }

  /** The newest state at or before game time `t`, never a later one; null without one from the last few seconds before it. */
  at(t: number): OverlayMoment | null {
    let lo = 0; let hi = this.kept.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.kept[mid]!.time <= t) lo = mid + 1; else hi = mid; }
    const m = this.kept[lo - 1];
    return m && t - m.time <= MAX_AGE_SEC ? m : null;
  }
}

/** What the session knows about the picture now. */
export interface OverlayInput {
  /** The roster check is still running (or this PC plays): nothing may be shown. */
  gated: boolean;
  /** The picture is a lobby spectator slot, which runs ahead of telemetry. */
  lobby: boolean;
  /** The game time the picture shows, by its clock, and where that clock comes from. */
  clientTime: number | null; source: SyncSource | null;
  /** The clock may be a few seconds off; it is placed by the client's log file (whole seconds). */
  unsure: boolean; coarse: boolean;
  /** The client's picture has stopped, so its clock runs on without it. */
  stopped: boolean;
  /** Telemetry stopped arriving. */
  stale: boolean;
  /** The hero the camera is on; null when unknown, or when it shows no single hero. */
  onAir: number | null;
}
export interface OverlaySwitches { teamBar: boolean; card: boolean }

export interface OverlayTeam { souls: number | null; heroes: Array<{ controller: number; heroId: number | null; hero: string | null; alive: boolean }> }
export interface OverlayView {
  bar: { time: number; amber: OverlayTeam; sapphire: OverlayTeam } | null;
  card: { controller: number; team: number; heroId: number | null; hero: string | null; name: string | null; alive: boolean; hpRatio: number | null; souls: number | null; ultReady: boolean } | null;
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

/** The state to show: the picture's moment, less a margin for how sure its clock is. */
export function overlayMoment(history: OverlayHistory, i: OverlayInput): OverlayMoment | null {
  if (overlayHidden(i) !== null) return null;
  const behind = i.source === 'estimated' ? BEHIND_ESTIMATED_SEC : i.unsure ? BEHIND_UNSURE_SEC : i.coarse ? BEHIND_LOG_SEC : 0;
  return history.at(i.clientTime! - behind);
}

/** What the overlay page draws. `heroName`: a hero's name by id. */
export function overlayView(m: OverlayMoment | null, onAir: number | null, on: OverlaySwitches, heroName: (id: number) => string): OverlayView {
  if (!m) return { bar: null, card: null };
  const named = (id: number | null) => (id === null ? null : heroName(id));
  const team = (n: number): OverlayTeam => {
    const heroes = m.heroes.filter((h) => h.team === n).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99) || a.controller - b.controller);
    // A sum with a hero missing would be a wrong number, not an old one.
    const souls = heroes.length && heroes.every((h) => h.netWorth !== null) ? heroes.reduce((a, h) => a + h.netWorth!, 0) : null;
    return { souls, heroes: heroes.map((h) => ({ controller: h.controller, heroId: h.heroId, hero: named(h.heroId), alive: h.alive })) };
  };
  const h = on.card && onAir !== null ? m.heroes.find((x) => x.controller === onAir) : undefined;
  return {
    bar: on.teamBar && m.heroes.length ? { time: m.time, amber: team(2), sapphire: team(3) } : null,
    card: h ? {
      controller: h.controller, team: h.team, heroId: h.heroId, hero: named(h.heroId), name: h.name,
      alive: h.alive, hpRatio: h.alive ? h.hpRatio : 0, souls: h.netWorth, ultReady: h.alive && h.ultReady === true,
    } : null,
  };
}
