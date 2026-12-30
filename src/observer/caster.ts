import type { MatchScore } from './overlay.js';
import { other, winsNeeded, type Build, type BuildItem, type Game, type GamePlayer, type Show, type Side } from './show.js';

/**
 * The caster page's facts to talk about. They are made only from the score the picture has reached (`matchScore`), so none can
 * give away what comes next, and one that needs something nobody saw (a match joined late, a hole in telemetry) isn't made.
 */

const SIDES = ['amber', 'sapphire'] as const;
export type FactKind = 'fight' | 'swing' | 'comeback' | 'item' | 'streak' | 'rejuv' | 'series' | 'rival' | 'share' | 'value' | 'nodeath' | 'part' | 'power' | 'changes' | 'fights' | 'turn' | 'rich' | 'mvp';
type Who = Pick<GamePlayer, 'name' | 'heroId' | 'hero'>;
/**
 * `big`: the number to read first, and `text` what it is. `id` stays the same until there is something new to say, so one that was
 * ticked off comes back only then. `side` null: about both teams.
 */
export interface Fact { id: string; kind: FactKind; side: Side | null; who: Who | null; big: string; text: string; item: Pick<BuildItem, 'id' | 'name' | 'kind'> | null }

/** The lead's change is told over this long, once it's this large. */
const SWING_SEC = 180;
const SWING_SOULS = 4000;
const COMEBACK_SOULS = 5000;
/** A fight or an item is news this long. An item waits a little first: a purchase can be undone at once (items.ts). */
const FIGHT_NEWS_SEC = 100;
const ITEM_NEWS_SEC = 75;
const ITEM_WAIT_SEC = 4;
const ITEM_COST = 6400;
const POWER_COST = 3200;
const MAX_FACTS = 10;
const EACH = 2;

const k = (n: number) => (Math.abs(n) >= 1000 ? `${(Math.abs(n) / 1000).toFixed(1)}k` : String(Math.round(Math.abs(n))));
const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const minutes = (sec: number) => { const m = Math.max(1, Math.round(sec / 60)); return m === 1 ? 'a minute' : `${m} minutes`; };
const called = (p: Who) => p.name ?? p.hero ?? 'This player';
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** `games`: the ones before this match. Best first. */
export function casterFacts(s: MatchScore, show: Pick<Show, Side | 'bestOf'>, games: readonly Game[] = []): Fact[] {
  const out: Array<Fact & { weight: number }> = []; const { time } = s;
  const team = (side: Side) => show[side].name ?? (side === 'amber' ? 'Amber' : 'Sapphire');
  const add = (weight: number, kind: FactKind, key: string | number, side: Side | null, who: Who | null, big: string, text: string, item: BuildItem | null = null) =>
    out.push({ weight, id: `${kind}:${key}`, kind, side, who: who && { name: who.name, heroId: who.heroId, hero: who.hero }, big, text, item: item && { id: item.id, name: item.name, kind: item.kind } });

  // ---- both teams
  const { story } = s; const fights = s.fights ?? [];
  if (story) {
    const lead = story.souls.amber - story.souls.sapphire; const ahead: Side = lead >= 0 ? 'amber' : 'sapphire'; const mine = (n: number, side: Side) => (side === 'amber' ? n : -n);
    const { points } = story; const since = time - SWING_SEC; const at = points.findIndex(([t]) => t >= since);
    if (at > 0 && !s.ended) {
      const [a, b] = [points[at - 1]!, points[at]!]; const then = a[1] + ((b[1] - a[1]) * (since - a[0])) / (b[0] - a[0] || 1); const by = lead - then; const side: Side = by > 0 ? 'amber' : 'sapphire';
      if (Math.abs(by) >= SWING_SOULS) {
        const was = mine(then, side); const now = mine(lead, side);
        add(90, 'swing', `${side}${Math.floor(time / SWING_SEC)}`, side, null, `+${k(by)}`, was >= 0 ? `souls for ${team(side)} in 3 minutes: their lead went from ${k(was)} to ${k(now)}`
          : now > 0 ? `souls for ${team(side)} in 3 minutes: from ${k(was)} behind to ${k(now)} ahead` : `souls for ${team(side)} in 3 minutes: from ${k(was)} behind to only ${k(now)}`);
      }
    }
    const behind = story.best[other(ahead)];
    if (behind && behind.lead >= COMEBACK_SOULS && Math.abs(lead) >= 1000) add(88, 'comeback', ahead, ahead, null, k(behind.lead), `souls behind at ${clock(behind.t)}, and now ${team(ahead)} lead by ${k(lead)}`);
    if (story.changes >= 3) add(56, 'changes', story.changes, null, null, String(story.changes), 'times the souls lead has changed hands');
    // Held already when the match was joined: for how long isn't known.
    const held = s.ended ? undefined : story.rejuv.find((r) => r.to >= time - 0.5 && r.from > story.points[0]![0]);
    if (held) add(76, 'rejuv', `${held.side}${Math.round(held.from)}`, held.side, null, clock(time - held.from), `${team(held.side)} have had the Rejuvenator for this long`);
    const top = story.marks.filter((m) => m.top && m.gain > 0 && time - m.t > FIGHT_NEWS_SEC).sort((a, b) => b.gain - a.gain)[0];
    if (top) add(50, 'turn', Math.round(top.t), top.side, top.player, clock(top.t), `the biggest turn so far: ${team(top.side)} gained ${k(top.gain)} souls in ${minutes(top.sec)}`);
  }
  if (fights.length) {
    const score = (f: (typeof fights)[number], side: Side) => f.kills.filter((x) => x.killer.side === side).length; const last = fights[fights.length - 1]!;
    if (last.winner && time - last.t <= FIGHT_NEWS_SEC) {
      const star = last[last.best.side][last.best.player]!; const w = last.winner;
      add(95, 'fight', Math.round(last.t), w, star, `${score(last, w)}–${score(last, other(w))}`, `${team(w)} win the last fight. ${called(star)} had ${[star.kills && count(star.kills, 'kill'), star.assists && count(star.assists, 'assist')].filter(Boolean).join(' and ') || 'the most to do in it'}${star.heroDamage ? `, with ${k(star.heroDamage)} damage` : ''}`);
    }
    let row = 0; const runner = last.winner; while (runner && row < fights.length && fights[fights.length - 1 - row]!.winner === runner) row++;
    const won = (side: Side) => fights.filter((f) => f.winner === side).length;
    if (runner && row >= 3) add(74, 'fights', `row${runner}${row}`, runner, null, String(row), `team fights won in a row by ${team(runner)}`);
    else if (won('amber') + won('sapphire') >= 5 && won('amber') !== won('sapphire')) { const m: Side = won('amber') > won('sapphire') ? 'amber' : 'sapphire'; add(48, 'fights', `all${m}`, m, null, `${won(m)} of ${won('amber') + won('sapphire')}`, `team fights with a winner went to ${team(m)}`); }
  }
  if (show.bestOf !== null && show.bestOf > 1 && !s.ended) {
    const need = winsNeeded(show.bestOf); const point = SIDES.filter((x) => show[x].wins === need - 1);
    const game = `Game ${show.amber.wins + show.sapphire.wins + 1}`;
    if (point.length === 2) add(72, 'series', 'last', null, null, game, 'decides the series: whoever wins this takes it');
    else if (point.length === 1 && show[other(point[0]!)].wins < need) add(72, 'series', point[0]!, point[0]!, null, game, `${team(point[0]!)} win the series with this one`);
  }
  const before = games[games.length - 1]; const star = before?.mvp && before.stats?.[before.mvp.side].players[before.mvp.player];

  // ---- one player
  const all = SIDES.flatMap((side) => s[side].players.map((p, i) => ({ side, p, i, form: s.form?.[side][i] ?? null, build: s.builds?.[side][i] as Build | undefined })));
  const rich = all.every((x) => x.p.souls !== null) ? [...all].sort((a, b) => b.p.souls! - a.p.souls!) : [];
  if (rich.length > 2 && rich[0]!.p.souls! >= rich[1]!.p.souls! * 1.12) { const x = rich[0]!; const by = x.p.souls! - rich[1]!.p.souls!; add(52, 'rich', `${x.side}${x.i}`, x.side, x.p, k(x.p.souls!), `souls, the most in the game and ${k(by)} ahead of the next`); }
  for (const side of SIDES) {
    const mates = all.filter((x) => x.side === side); const { kills } = s[side];
    if (mates.length > 1 && mates.every((x) => x.p.heroDamage !== null)) {
      const sum = mates.reduce((a, x) => a + x.p.heroDamage!, 0); const [x] = [...mates].sort((a, b) => b.p.heroDamage! - a.p.heroDamage!); const share = sum ? x!.p.heroDamage! / sum : 0;
      const poorer = mates.filter((m) => (m.p.souls ?? 0) > (x!.p.souls ?? Infinity)).length;
      if (sum >= 10_000 && poorer >= 3) add(64, 'value', `${side}${x!.i}`, side, x!.p, k(x!.p.heroDamage!), `damage, the most for ${team(side)}, with ${poorer === mates.length - 1 ? 'the fewest' : `only the ${poorer + 1}th most`} souls on the team`);
      else if (sum >= 10_000 && share >= 1.6 / mates.length) add(66, 'share', `${side}${x!.i}`, side, x!.p, `${Math.round(share * 100)}%`, `of all ${team(side)}'s damage to heroes: ${k(x!.p.heroDamage!)}`);
    }
    if (kills !== null && kills >= 8) {
      const part = mates.flatMap((x) => (x.p.kills === null || x.p.assists === null ? [] : [{ x, v: (x.p.kills + x.p.assists) / kills }])).sort((a, b) => b.v - a.v)[0];
      if (part && part.v >= 0.7 && part.v <= 1) add(58, 'part', `${side}${part.x.i}`, side, part.x.p, `${Math.round(part.v * 100)}%`, `of ${team(side)}'s kills had them in it: ${count(part.x.p.kills!, 'kill')} and ${count(part.x.p.assists!, 'assist')}`);
    }
  }
  for (const { side, p, i, form, build } of all) {
    const key = `${side}${i}`;
    if (p.deaths === 0 && time >= 600) add(70, 'nodeath', key, side, p, '0', `deaths in ${Math.floor(time / 60)} minutes${p.kills ? `, with ${count(p.kills, 'kill')}` : ''}`);
    else if (form?.streak != null && form.streak >= 4) add(78 + Math.min(form.streak, 9), 'streak', `${key}-${form.streak >> 1}`, side, p, String(form.streak), 'kills since they last died');
    if (form?.victim && form.victim.kills >= 4) { const v = s[other(side)].players[form.victim.player]!; add(68 + Math.min(form.victim.kills, 8), 'rival', `${key}-${form.victim.kills}`, side, p, `${form.victim.kills}×`, `they have killed ${called(v)}${v.name && v.hero ? ` (${v.hero})` : ''} ${form.victim.since === null ? 'this game' : `since ${clock(form.victim.since)}`}`); }
    const items = build?.items.filter((x) => x.known) ?? [];
    for (const x of items) if (x.cost >= ITEM_COST && time - x.at >= ITEM_WAIT_SEC && time - x.at <= ITEM_NEWS_SEC) add(84, 'item', `${key}-${x.id}`, side, p, k(x.cost), `souls just spent on ${x.name}`, x);
    const power = items.filter((x) => x.cost >= POWER_COST && time - x.at > ITEM_NEWS_SEC && x.kills !== null && x.kills >= 4).sort((a, b) => b.kills! / (time - b.at) - a.kills! / (time - a.at))[0];
    if (power && power.kills! / ((time - power.at) / 60) >= 0.5) add(60 + Math.min(power.kills!, 8), 'power', `${key}-${power.id}-${Math.floor(power.kills! / 3)}`, side, p, count(power.kills!, 'kill'), `in ${minutes(time - power.at)} with ${power.name}`, power);
    if (star?.name && star.name === p.name) add(54, 'mvp', key, side, p, 'MVP', `of the last game${star.hero ? `, on ${star.hero}` : ''}: ${[star.kills, star.deaths, star.assists].map((n) => n ?? '–').join(' / ')}`);
  }

  const each = new Map<string, number>(); const kinds = new Map<FactKind, number>();
  return out.sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id)).filter((f) => {
    // A page about one player, or of one sort of fact, has little to talk about.
    const who = f.who ? `${f.side}${called(f.who)}` : null; const n = who ? each.get(who) ?? 0 : 0; const m = kinds.get(f.kind) ?? 0;
    if (n >= EACH || m >= EACH) return false;
    if (who) each.set(who, n + 1);
    kinds.set(f.kind, m + 1); return true;
  }).slice(0, MAX_FACTS).map(({ weight, ...f }) => f);
}
