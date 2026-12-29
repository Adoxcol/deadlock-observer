import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Scene, Side } from './show.js';

/**
 * The automatic show: scenes that follow each other by themselves, in the order the crew set. It runs only after a person
 * starts it, a scene a person puts on always wins, and it never guesses who won. Pure apart from what the room does for it.
 *
 * No recording begins before the match clock runs (16 of them, the earliest at 1:03; every player and hero known within 6 s),
 * so what telemetry says before kickoff isn't known. The match-up therefore waits for the players on stream, and is left out
 * when the clock is past `EARLY_SEC` by then.
 */
const INTRO = ['matchup', 'key'] as const;
const AFTER = ['result', 'mvp', 'story'] as const;
type After = (typeof AFTER)[number];
export const AUTO_SCENES = ['soon', ...INTRO, ...AFTER, 'break', 'winner'] as const;
export type AutoScene = (typeof AUTO_SCENES)[number];
export interface AutoStep { on: boolean; sec: number }
/** `after`: the order after a game. `ask`: every change waits for a person. The live match and the series winner have no length. */
export interface AutoSettings { ask: boolean; after: After[]; steps: Record<AutoScene, AutoStep> }

export const EARLY_SEC = 120;
/** The Patron's fall stays on screen this long before the result. */
export const FALL_MS = 6000;
const MIN_SEC = 5; const MAX_SEC = 600; const MAX_COUNTDOWN_SEC = 7200;
const COUNTDOWNS: readonly Scene[] = ['soon', 'break'];

export const autoDefaults = (): AutoSettings => ({
  ask: false, after: [...AFTER],
  steps: { soon: { on: true, sec: 600 }, matchup: { on: true, sec: 20 }, key: { on: false, sec: 12 }, result: { on: true, sec: 25 }, mvp: { on: true, sec: 15 }, story: { on: true, sec: 20 }, break: { on: true, sec: 300 }, winner: { on: true, sec: 0 } },
});

/** Settings from the page or the file over `was`; throws what's wrong. */
export function parseAuto(v: unknown, was = autoDefaults()): AutoSettings {
  const o = (v ?? {}) as { ask?: unknown; after?: unknown; steps?: Record<string, { on?: unknown; sec?: unknown } | undefined> };
  const steps = { ...was.steps };
  for (const s of AUTO_SCENES) {
    const { on = steps[s].on, sec = steps[s].sec } = o.steps?.[s] ?? {}; const most = COUNTDOWNS.includes(s) ? MAX_COUNTDOWN_SEC : MAX_SEC;
    if (typeof on !== 'boolean') throw new Error('Automatic show: a scene is on or off.');
    if (s !== 'winner' && (typeof sec !== 'number' || !(sec >= MIN_SEC && sec <= most))) throw new Error(`Automatic show: ${MIN_SEC} seconds to ${most / 60} minutes.`);
    steps[s] = { on, sec: s === 'winner' ? 0 : sec as number };
  }
  const after = o.after ?? was.after; const ask = o.ask ?? was.ask;
  if (!Array.isArray(after) || after.length !== AFTER.length || !AFTER.every((s) => after.includes(s))) throw new Error('Automatic show: the order after a game has each scene once.');
  if (typeof ask !== 'boolean') throw new Error('Automatic show: asking is on or off.');
  return { ask, after: [...after], steps };
}
export function loadAuto(path: string): AutoSettings { try { return parseAuto(JSON.parse(readFileSync(path, 'utf8'))); } catch { return autoDefaults(); } }
export function saveAuto(path: string, s: AutoSettings) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(s, null, 2)}\n`); }

/** The match as the picture shows it. `id` is another one for every match the room follows. `ready`: both teams' players and heroes are known. */
export interface AutoMatch { id: number; time: number; ready: boolean; ended: boolean; winner: Side | null }
/** What the room tells the show, and does for it. */
export interface AutoRoom {
  match(): AutoMatch | null;
  /** The game that ended is in the list of games. */
  counted(): boolean;
  /** Whether a scene after the game, or the key players, has something to show. */
  can(scene: Scene): boolean;
  /** Whether the series is won, with the game that just ended. */
  won(): boolean;
  /** A replay is on stream: a change would not be seen. */
  busy(): boolean;
  onStream(): Scene;
  put(scene: Scene, sec: number | null): void;
  /** Adds the game that ended to the list; `winner` when a person said it. */
  record(winner: Side | null): void;
  say(line: string): void;
}

/** What a change waits for: the players of a match on stream, the Patron's fall, or the time the scene before it has. */
type Wait = 'match' | 'over' | 'time';
interface Next { scene: Scene; by: Wait }
export interface AutoStatus {
  on: boolean; mode: 'run' | 'hold' | 'you'; settings: AutoSettings;
  /** The scene the show itself is at; null: what was on when it started. */
  step: Scene | null;
  /** `left`: seconds until it comes, null while that isn't known. `ready`: Go now works. */
  next: (Next & { left: number | null; ready: boolean }) | null;
  /** `who`: it can't tell who won. `show`: it asks before a change. */
  question: 'who' | 'show' | null;
  /** What Carry on puts on stream, after a person took over. */
  resume: Scene | null;
  canSkip: boolean; busy: boolean; problem: string | null;
  match: { time: number; ended: boolean; winner: Side | null } | null;
  order: Array<{ scene: Scene; by: Wait | 'start' | 'series' | 'more'; sec: number | null; is: 'done' | 'missed' | 'now' | 'next' | '' }>;
}

export class AutoShow {
  private on = false;
  private mode: 'run' | 'hold' | 'you' = 'run';
  private step: Scene | null = null;
  /** The scene this round of the show opened with: Starting soon, or the break before this game. */
  private opener: Scene | null = null;
  /** When the scene's time is up; on hold `left` keeps what it had. */
  private due: number | null = null; private left: number | null = null;
  private fell: number | null = null;
  private skipped = new Set<Scene>();
  /** What this round has shown. */
  private shown = new Set<Scene>();
  /** A person said Not now to this one. */
  private declined: Scene | null = null;
  /** The match whose game is over. */
  private done: number | null = null;
  private problem: string | null = null;

  constructor(private readonly room: AutoRoom, public settings: AutoSettings) {}
  get running() { return this.on; }

  start(now: number) {
    if (this.on) throw new Error('The automatic show is running already.');
    const m = this.room.match();
    this.reset(); this.done = m?.ended ? m.id : null;
    const scene: Scene | null = m && !m.ended ? 'live' : this.room.onStream() === 'break' ? 'break' : this.settings.steps.soon.on ? 'soon' : null;
    // Already there: its countdown goes on.
    if (scene && this.room.onStream() !== scene) this.room.put(scene, this.length(scene));
    this.on = true; this.step = scene; this.opener = scene === 'live' ? null : scene; if (scene) this.shown.add(scene);
    this.room.say(`automatic show: started${this.settings.ask ? ', asking before each change' : ''}`);
    this.tick(now);
  }
  stop() { if (!this.on) return; this.reset(); this.on = false; this.room.say('automatic show: stopped, scenes stay as they are'); }
  private reset() { this.mode = 'run'; this.step = this.opener = this.due = this.left = this.fell = this.declined = this.problem = null; this.skipped.clear(); this.shown.clear(); }

  hold(now: number) {
    this.running_();
    if (this.mode === 'hold') return;
    if (this.mode === 'run') this.left = this.due === null ? null : Math.max(0, this.due - now);
    this.mode = 'hold'; this.room.say('automatic show: on hold');
  }
  /** A person put a scene on. */
  tookOver(now: number) {
    if (!this.on) return;
    if (this.mode === 'run') this.left = this.due === null ? null : Math.max(0, this.due - now);
    if (this.mode !== 'you') this.room.say('automatic show: waits, a person put a scene on');
    this.mode = 'you'; this.problem = null;
  }
  carryOn(now: number) {
    this.running_();
    const was = this.mode; this.problem = null;
    if (was === 'run') return;
    const n = this.next();
    if (was === 'you') {
      if (n && this.ready(n)) return this.go(n.scene, now);
      if (this.step && this.room.onStream() !== this.step) this.room.put(this.step, this.length(this.step));
    }
    this.mode = 'run'; this.due = this.left === null ? null : now + this.left; this.left = null;
    this.room.say('automatic show: goes on');
  }
  /** `scene`: the one the person saw as next. */
  goNow(scene: unknown, now: number) {
    this.running_(); const n = this.expect(scene);
    if (this.asksWho()) throw new Error('Say who won first.');
    if (!this.ready(n)) throw new Error(n.by === 'over' ? 'The match is still running on stream.' : 'The players of the next match are not on stream yet.');
    this.go(n.scene, now);
  }
  skip(scene: unknown) {
    this.running_(); const n = this.expect(scene);
    if (!this.skippable(n)) throw new Error("The live match can't be skipped.");
    this.skipped.add(n.scene); this.declined = null;
  }
  notNow(scene: unknown) { this.running_(); this.declined = this.expect(scene).scene; }
  /** The person says who won. */
  won(side: unknown, now: number) {
    this.running_();
    if (side !== 'amber' && side !== 'sapphire') throw new Error('Say which team won.');
    if (!this.asksWho()) throw new Error('The winner is known already.');
    this.room.record(side);
    const n = this.next(); if (this.mode === 'run' && n) this.go(n.scene, now);
  }

  tick(now: number) {
    if (!this.on) return;
    const m = this.room.match();
    this.fell = this.step === 'live' && m?.ended ? this.fell ?? now : null;
    if (this.mode !== 'run') return;
    const n = this.next();
    if (!n || !this.isDue(n, now) || this.asksWho() || this.settings.ask || this.room.busy()) return;
    try { this.go(n.scene, now); } catch { /* on hold now, with why */ }
  }

  status(now: number): AutoStatus {
    const n = this.on ? this.next() : null; const m = this.on ? this.room.match() : null;
    const ready = !!n && !this.asksWho() && this.ready(n); const due = !!n && this.isDue(n, now);
    const left = !n ? null : this.mode !== 'run' ? (n.by === 'time' && this.left !== null ? this.left / 1000 : null)
      : n.by === 'time' ? Math.max(0, (this.due! - now) / 1000) : n.by === 'over' && this.fell !== null && !this.asksWho() ? Math.max(0, (this.fell + FALL_MS - now) / 1000) : null;
    return {
      on: this.on, mode: this.mode, settings: this.settings, step: this.step, problem: this.problem, next: n && { ...n, left, ready },
      question: this.mode !== 'run' ? null : this.on && this.asksWho() ? 'who' : this.settings.ask && due && this.declined !== n!.scene ? 'show' : null,
      resume: this.mode === 'you' ? (n && this.ready(n) ? n.scene : this.step) : null,
      canSkip: !!n && this.skippable(n), busy: this.mode === 'run' && due && !this.settings.ask && this.room.busy(),
      match: m && { time: m.time, ended: m.ended, winner: m.winner }, order: this.order(n),
    };
  }

  private running_() { if (!this.on) throw new Error('The automatic show is not running.'); }
  private expect(scene: unknown): Next { const n = this.next(); if (!n || n.scene !== scene) throw new Error('The show has moved on. Look again.'); return n; }
  private skippable(n: Next) { return n.scene !== 'live' && n.scene !== 'winner'; }
  private uses(s: Scene) { return s === 'live' || (this.settings.steps[s as AutoScene].on && !this.skipped.has(s)); }
  /** The match ended, it isn't in the list yet, and its data doesn't say who won. */
  private asksWho() { const m = this.room.match(); return this.step === 'live' && !!m?.ended && m.winner === null && !this.room.counted(); }
  private newMatch() { const m = this.room.match(); return !!m && m.ready && !m.ended && m.id !== this.done; }

  /** What comes after the scene the show is at. Null: nothing more, the series is won. */
  private next(): Next | null {
    const { step } = this; const i = (INTRO as readonly Scene[]).indexOf(step!);
    const live = { scene: 'live', by: 'time' } as const;
    if (i >= 0) return INTRO.slice(i + 1).map((scene) => ({ scene, by: 'time' as const })).find((n) => this.uses(n.scene) && this.has(n.scene)) ?? live;
    // A match on stream comes first, whatever is left of the last one.
    if (step !== 'live' && this.newMatch()) return this.opening();
    if (step === 'live' || (AFTER as readonly Scene[]).includes(step!)) {
      const by = step === 'live' ? 'over' : 'time'; const all = this.settings.after;
      const rest = all.slice(step === 'live' ? 0 : all.indexOf(step as After) + 1).find((s) => this.uses(s) && (step === 'live' && !this.room.match()?.ended || this.room.can(s)));
      if (rest) return { scene: rest, by };
      const end = this.ending(); if (end && this.uses(end)) return { scene: end, by };
      if (step === 'live') return { scene: 'live', by: 'over' }; // nothing is on for after a game
    }
    if (this.done !== null && this.room.won()) return null;
    return this.opening();
  }
  private opening(): Next {
    const m = this.room.match(); const late = this.newMatch() && m!.time > EARLY_SEC;
    return { scene: late ? 'live' : INTRO.find((s) => this.uses(s) && this.has(s)) ?? 'live', by: 'match' };
  }
  private has(s: Scene) { return s !== 'key' || !this.newMatch() || this.room.can(s); }
  private ending(): Scene { return this.room.won() ? 'winner' : 'break'; }

  /** Go now works: what it waits for has happened, or it only waits for time. */
  private ready(n: Next) { return n.by === 'time' || (n.by === 'match' ? this.newMatch() : !!this.room.match()?.ended && !this.asksWho()); }
  private isDue(n: Next, now: number) { return n.by === 'time' ? this.due !== null && now >= this.due : n.by === 'match' ? this.newMatch() : this.fell !== null && now >= this.fell + FALL_MS; }
  private length(s: Scene) { return s === 'live' || s === 'winner' ? null : this.settings.steps[s as AutoScene].sec; }

  private go(scene: Scene, now: number) {
    const m = this.room.match();
    try {
      // The game counts with the first scene after it, which shows the new score.
      if (this.step === 'live' && m?.ended) { if (!this.room.counted()) this.room.record(null); this.done = m.id; }
      if (scene !== 'live' || this.room.onStream() !== 'live') this.room.put(scene, this.length(scene));
    } catch (e) {
      this.left = this.due === null ? null : 0; this.mode = 'hold'; this.problem = (e as Error).message;
      this.room.say(`automatic show: on hold. ${this.problem}`);
      throw e;
    }
    // A match after anything but the scene this round opened with, such as one with the break off, opens a new one.
    const opens = (scene === 'live' || (INTRO as readonly Scene[]).includes(scene)) && this.step !== 'live' && !(INTRO as readonly Scene[]).includes(this.step!);
    if (opens && this.step !== this.opener) { this.opener = null; this.shown.clear(); }
    if (scene === 'live') this.skipped.clear();
    // Nothing is on for after a game: the picture stays, and the next match starts a new round.
    this.step = scene === 'live' && m?.ended ? null : scene;
    if (scene === 'break') { this.opener = 'break'; this.skipped.clear(); this.shown.clear(); }
    this.shown.add(scene);
    this.mode = 'run'; this.left = this.fell = this.declined = this.problem = null;
    const sec = this.length(scene);
    this.due = sec === null || COUNTDOWNS.includes(scene) ? null : now + sec * 1000;
  }

  private order(n: Next | null): AutoStatus['order'] {
    const { steps, after } = this.settings; const use = (s: Scene) => s === this.step || this.uses(s);
    const list: AutoStatus['order'] = []; const add = (scene: Scene, by: AutoStatus['order'][number]['by']) => { list.push({ scene, by, sec: this.length(scene), is: '' }); };
    const first = this.on ? this.opener : steps.soon.on ? 'soon' : null;
    if (first) add(first, first === 'break' ? 'more' : 'start');
    INTRO.filter(use).forEach((s, i) => add(s, i ? 'time' : 'match'));
    add('live', list.some((s) => s.scene === 'matchup' || s.scene === 'key') ? 'time' : 'match');
    const ended = this.on && !!this.room.match()?.ended && this.step !== null && !COUNTDOWNS.includes(this.step);
    after.filter((s) => use(s) && (!ended || s === this.step || this.room.can(s))).forEach((s, i) => add(s, i ? 'time' : 'over'));
    const end = this.on && ended ? this.ending() : 'break';
    if (use(end)) add(end, end === 'winner' ? 'series' : 'more');
    if (!this.on) return list;
    // The opener can be there twice, as this game's break and the next one's: a round starts at the first.
    const at = this.step === null ? -1 : this.step === first ? 0 : list.findIndex((s, i) => s.scene === this.step && i >= (first ? 1 : 0));
    const to = n ? list.findIndex((s, i) => i > at && s.scene === n.scene) : -1;
    return list.map((s, i) => ({ ...s, is: i < at || (to > 0 && i < to && i !== at) ? (this.shown.has(s.scene) ? 'done' : 'missed') : i === at ? 'now' : i === to ? 'next' : '' }));
  }
}
