import type { WorldFrame } from './frames.js';
import type { FeedHero, OverlayCatalog, OverlayHero, OverlayMoment } from './overlay.js';
import type { ItemKind } from './portraits.js';
import type { Build, BuildItem, Builds, GamePlayer, Side } from './show.js';

/**
 * What each player has bought and when. Telemetry gives the items a hero holds with every update, so a purchase is an item that
 * wasn't there before. Like the rest of the overlay it is read at the picture's moment, never at the newest telemetry.
 */

/** After joining, or after a hole this long in the telemetry, what is new was bought at a time nobody saw (story.ts has the evidence). */
const HOLE_SEC = 5;
const SETTLE_SEC = 2;
/** An item back this soon was never gone: an upgrade was refunded, which gives back what it was made from. */
const BACK_SEC = 30;
/** What an upgrade is made from goes with the same update, or one close to it. */
const SAME_SEC = 1;

/** Only the dearest items pop up: about one every 40 s in the later part of a match. */
export const POP_COST = 6400;
/** A purchase can be undone at once (one was, 2 s later), so it shows only after this long, for `POP_SEC`. */
export const POP_WAIT_SEC = 4;
export const POP_SEC = 7;
const MAX_POPS = 3;

/** `known` false: it was there at `t`, bought some time before. */
interface Buy { id: number; t: number; known: boolean; gone: number | null; kills: number | null; damage: number | null }
/** The newest that fits. */
const newest = (list: readonly Buy[], fits: (b: Buy) => boolean) => { for (let i = list.length - 1; i >= 0; i--) if (fits(list[i]!)) return list[i]!; return null; };
type Holder = Pick<OverlayHero, 'controller' | 'stats'>;

export class ItemLog {
  private buys = new Map<number, Buy[]>();
  private seenT: number | null = null; private from = 0;

  add(f: Pick<WorldFrame, 'time'> & { heroes: readonly Holder[] }) {
    if (this.seenT !== null && f.time < this.seenT) {
      // Time went back: another match on the same stream (as in OverlayHistory).
      for (const [c, list] of this.buys) this.buys.set(c, list.filter((b) => b.t <= f.time).map((b) => (b.gone !== null && b.gone > f.time ? { ...b, gone: null } : b)));
    }
    if (this.seenT === null || f.time < this.seenT || f.time - this.seenT > HOLE_SEC) this.from = f.time + SETTLE_SEC;
    this.seenT = f.time;
    for (const h of f.heroes) {
      let list = this.buys.get(h.controller);
      if (!list) this.buys.set(h.controller, (list = []));
      for (const b of list) if (b.gone === null && !h.stats.items.includes(b.id)) b.gone = f.time;
      for (const id of h.stats.items) {
        const last = newest(list, (b) => b.id === id);
        if (last?.gone === null) continue;
        if (last && f.time - last.gone! <= BACK_SEC) last.gone = null;
        else list.push({ id, t: f.time, known: f.time >= this.from, gone: null, kills: h.stats.kills, damage: h.stats.heroDamage });
      }
    }
  }

  /** How a hero came by an item they hold at `t`. */
  buy(controller: number, id: number, t: number): Buy | null { return newest(this.buys.get(controller) ?? [], (b) => b.id === id && b.t <= t); }
  /** Which of `parts` went into an item bought at `t`. */
  parts(controller: number, parts: readonly number[], t: number): number[] {
    return parts.filter((id) => this.buys.get(controller)?.some((b) => b.id === id && b.gone !== null && Math.abs(b.gone - t) <= SAME_SEC));
  }
}

/** An item just bought, for the overlay. */
export interface ItemPop { id: string; who: FeedHero; item: { id: number; name: string; kind: ItemKind; cost: number } }

/** The dearest items bought a moment ago and still held, newest first. */
export function itemPops(log: ItemLog, m: OverlayMoment, catalog: OverlayCatalog, who: (controller: number) => FeedHero | null): ItemPop[] {
  return m.heroes.flatMap((h) => h.stats.items.flatMap((id) => {
    const b = log.buy(h.controller, id, m.time); const cost = catalog.itemCost(id); const kind = catalog.itemKind(id); const name = catalog.itemName(id); const hero = who(h.controller);
    if (!b?.known || cost === null || cost < POP_COST || !kind || !name || !hero) return [];
    const age = m.time - b.t;
    return age >= POP_WAIT_SEC && age < POP_WAIT_SEC + POP_SEC ? [{ t: b.t, pop: { id: `${h.controller}-${id}-${b.t}`, who: hero, item: { id, name, kind, cost } } }] : [];
  })).sort((a, b) => b.t - a.t).slice(0, MAX_POPS).map((x) => x.pop);
}

const since = (now: number | null, then: number | null) => (now === null || then === null ? null : Math.max(0, now - then));

/** Every player's items at game time `time`, in the order of `players`. Null while no item is known: nobody has bought one, or their names haven't loaded. */
export function buildsAt(log: ItemLog, time: number, catalog: OverlayCatalog, teams: Record<Side, Array<{ hero: OverlayHero; player: GamePlayer }>>): Builds | null {
  const build = ({ hero: h, player }: { hero: OverlayHero; player: GamePlayer }): Build => {
    let spent: number | null = 0;
    const items = h.stats.items.flatMap((id): BuildItem[] => {
      const name = catalog.itemName(id); const kind = catalog.itemKind(id); const cost = catalog.itemCost(id);
      // One that isn't in the list can't be drawn, and the sum would be too low without it.
      if (!name || !kind || cost === null) { spent = null; return []; }
      if (spent !== null) spent += cost;
      const b = log.buy(h.controller, id, time);
      const from = b?.known ? log.parts(h.controller, catalog.itemParts(id), b.t).flatMap((x) => catalog.itemName(x) ?? []) : [];
      return [{ id, name, kind, cost, at: b?.t ?? time, known: b?.known ?? false, from: from[0] ?? null,
        kills: b?.known ? since(h.stats.kills, b.kills) : null, damage: b?.known ? since(h.stats.heroDamage, b.damage) : null }];
    });
    return { ...player, spent, items };
  };
  const out: Builds = { time, amber: teams.amber.map(build), sapphire: teams.sapphire.map(build), versus: null, one: null };
  return [...out.amber, ...out.sapphire].some((p) => p.items.length) ? out : null;
}
