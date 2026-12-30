import { createHash } from 'node:crypto';
import { AutoShow, autoDefaults, parseAuto, type AutoSettings } from './autoShow.js';
import { casterFacts } from './caster.js';
import { fightIn } from './fights.js';
import { runCheck, type CheckFacts, type CheckItem } from './check.js';
import { CONTROL_ROOM, ControlServer, type ControlHandlers } from './control.js';
import { gameArt, playableHeroes, portraitSource, type GameArt } from './portraits.js';
import { HeroRenders } from './renders.js';
import type { MatchScore } from './overlay.js';
import { OBS_DEFAULT_ADDRESS, obsAddress } from './obs.js';
import { notReached, reachObs, setUpObs, type Login, type SetupResult } from './obsSetup.js';
import { ReplayPage } from './replayPage.js';
import { addGame, bestPlayer, emptyShow, liveStage, other, parseCasters, parseGame, parseShow, parseStage, pickOne, pickVersus, removeGame, sceneProblem, seriesWinner, setMvp, showVersion, stageLeft, swapBuilds, swapFight, swapGame, swapKey, swapSides, swapStory, turnGame, withoutReports, type Builds, type Fight, type Game, type GameTeam, type Scene, type Show, type Side, type Stage, type Story } from './show.js';

/** What a match's spectator adds to the room while it runs. */
export type RoomSession = Pick<ControlHandlers, 'state' | 'command' | 'clipPicture'> & Required<Pick<ControlHandlers, 'obs' | 'overlay'>> & {
  /** The score at the moment the picture has reached; null when that isn't known. */
  score?: Score;
  /** What the pre-show check looks at during a match. */
  check?: () => CheckFacts;
};
/** What a match leaves behind until the next one starts: OBS and its clips, for replays between matches. */
export interface RoomKept { state(): object; command(line: string): string[]; clipPicture?(id: number): Buffer | null; close(): Promise<void> }
export type Score = (now: number) => MatchScore | null;

export interface RoomOptions {
  port: number;
  token?: string;
  overlayKey?: string;
  apiUrl: string;
  /** The folder with large hero pictures (portraits.ts); null or unset: none. */
  renders?: string | null;
  /** Prints for the person at the terminal: the address carries the token, so these lines don't go to the screens. */
  print: (line: string) => void;
  onOpen?: (url: string, token: string) => void;
  show?: Show;
  /** Called before a new setup is used, to keep it; throws when it can't be kept. */
  onShow?: (show: Show) => void;
  stage?: Stage;
  onStage?: (stage: Stage) => void;
  /** The automatic show's settings (autoShow.ts). It never starts by itself. */
  auto?: AutoSettings;
  onAuto?: (settings: AutoSettings) => void;
  /** What the pre-show check looks at between matches; `done` closes what it opened for that. */
  /** The OBS connection the launcher keeps, and the one in this PC's own OBS (obsSetup.ts), for Set up OBS. */
  obsLogin?: { kept(): Login | null; keep(login: Login): void; own(): Login | null };
  idleCheck?: () => Promise<{ facts: CheckFacts; done(): void }>;
}

const SCENE_NAMES = { live: 'Live match', soon: 'Starting soon', casters: 'Casters', matchup: 'Match-up', key: 'Key players', break: 'Break', result: 'Game result', story: 'Turning points', fight: 'Team fight', builds: 'Builds', versus: 'Build against build', timeline: 'Build timeline', mvp: 'MVP', winner: 'Series winner' } as const;
const LOOK_MS = 1000;
const AUTO_MS = 250;
/** How long the strip with the casters' names stays over the match. */
const NAMES_MS = 12_000;
/** How long the souls lead or the head to head stays over the match. */
const STRIP_MS = 20_000;
/** How long a fight replay shows its Team fight scene, once the overlay's page has had a moment to draw it. */
const FIGHT_MS = 12_000;
const DRAW_MS = 900;
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const NOTHING = { pause: null, bar: null, card: null, popups: [], items: [], fight: null, feed: [], map: null, mapBase: null, strip: null };
/** Over the live match for a while: the souls lead so far, two players side by side, or one player's items. */
type Strip = { kind: 'lead' } | { kind: 'build'; one: unknown } | ({ kind: 'duel' } & Record<Side, number>);

/**
 * The control room and the stream overlay's server, for as long as the launcher runs: match setup and the full-screen
 * scenes work between matches too. A match's spectator attaches while it runs. Only a person changes the scene, or the automatic
 * show a person started.
 */
export class Room {
  readonly art: GameArt;
  /** The replay scene's title and cover, in OBS (instantReplay.ts). */
  readonly replayPage = new ReplayPage();
  private server: ControlServer;
  private session: RoomSession | null = null;
  private kept: RoomKept | null = null;
  private isOpen = false;
  private show: Show; private showIs: string;
  private stage: Stage;
  /** Until when the casters' names show over the match, in ms since 1970. */
  private namesUntil = 0;
  private strip: Strip | null = null; private stripUntil = 0;
  /** A fight replay's Team fight scene, until the live match is back: over early once another scene is on. */
  private recap: { stage: Stage; until: number; timer: NodeJS.Timeout } | null = null;
  /** Reads the score: the match's while it runs, then what plays on in the picture after its telemetry ended. */
  private score: Score | null = null;
  /** The newest score the picture has shown, kept until another match has one. `recorded`: it's in the list of games. */
  private seen: { from: number; score: MatchScore; recorded: boolean } | null = null;
  /** When `seen` was last read from the picture, in ms since 1970. */
  private seenAt = 0;
  private match = 0;
  /** The match whose game was added to the list, also without its stats. */
  private counted: number | null = null;
  private readonly auto: AutoShow; private autoTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** When the overlay's page last asked for something to draw. */
  private overlayAsked: number | null = null;
  private checking: Promise<CheckItem[]> | null = null;
  private settingUp = false;

  constructor(readonly o: RoomOptions) {
    this.art = gameArt(o.apiUrl);
    this.show = o.show ?? emptyShow(); this.showIs = showVersion(this.show);
    this.stage = o.stage ?? liveStage();
    // The setup's file is gone or was changed: a break says nothing wrong, and doesn't show the game.
    if (sceneProblem(this.stage.scene, this.show)) this.stage = { ...this.stage, scene: 'break' };
    this.auto = new AutoShow({
      match: () => {
        const { seen } = this; if (!seen) return null;
        const { time, ended, winner, amber, sapphire } = seen.score;
        // The one before this: over for the show, unless its picture still plays on.
        if (!ended && (seen.from !== this.match || !this.session && !this.score)) return null;
        return { id: seen.from, time, ended, winner, ready: [amber, sapphire].every((t) => t.players.length > 0 && t.players.every((p) => p.heroId !== null)) };
      },
      counted: () => !!this.seen && (this.seen.recorded || this.counted === this.seen.from),
      can: (scene) => this.autoCan(scene), won: () => this.autoWon(),
      busy: () => this.recapOn || !!((this.session ? this.session.state() : this.kept?.state()) as { obs?: { replay?: { playing?: unknown } } } | undefined)?.obs?.replay?.playing,
      onStream: () => this.stage.scene, put: (scene, sec) => this.autoPut(scene, sec),
      record: (winner) => { const s = this.seen!.score; this.setGames({ winner: winner ?? s.winner, time: s.time, stats: true }); },
      say: (l) => this.say(l),
    }, o.auto ?? autoDefaults());
    this.server = new ControlServer({
      port: o.port, token: o.token, overlayKey: o.overlayKey, pages: CONTROL_ROOM,
      // Fetched from deadlock-api only when a screen shows a hero.
      portraits: portraitSource(o.apiUrl, undefined, undefined, o.renders ?? null), icons: this.art.icon, map: this.art.map,
      renders: o.renders ? new HeroRenders(o.renders, playableHeroes(o.apiUrl)) : null,
      handlers: {
        state: () => ({ ...(this.session ? this.session.state() as object : { at: Date.now(), gate: null, idle: true, obsSet: !!this.o.obsLogin?.kept(), ...this.kept?.state() }), stage: this.stageAuto() }),
        // Under a full-screen scene nothing of the match is sent at all.
        overlay: () => { this.overlayAsked = Date.now(); return { ...(this.session && this.stage.scene === 'live' ? { ...this.session.overlay() as object, strip: this.stripNow() } : NOTHING), show: this.version(), stage: this.stageNow() }; },
        check: () => (this.checking ??= this.check().finally(() => { this.checking = null; })),
        overlayShow: () => ({ ...withoutReports(this.show), lineup: this.stage.scene === 'matchup' ? this.lineup() : null }),
        replay: (after) => this.replayPage.next(after),
        caster: () => this.caster(),
        command: (line) => {
          if (this.recapOn && /^:replay\s+back\s*$/.test(line)) { this.endRecap(); return ['Back to the live match.']; }
          const fight = /^:replay\s+(last|#?\d+)\s+fight\s*$/.test(line);
          if (fight && this.stage.scene !== 'live') return [`${SCENE_NAMES[this.stage.scene]} is on stream. Put Live match on before a replay.`];
          if (!this.session) return this.kept?.command(line) ?? ['No match is being observed right now.'];
          // A replay would take the full-screen scene off the stream. A reel is made for that: a break, or after a game.
          if (this.stage.scene !== 'live' && /^:replay\s+(last|#?\d+)(\s+slow)?\s*$/.test(line)) return [`${SCENE_NAMES[this.stage.scene]} is on stream. Put Live match on before a replay.`];
          return this.session.command(line);
        },
        clipPicture: (id) => (this.session ?? this.kept)?.clipPicture?.(id) ?? null,
        obs: (login) => { if (!this.session) throw new Error('OBS connects once a match is being observed.'); this.session.obs(login); },
        obsSetup: (login) => this.setUpObs(login),
        show: { get: () => withoutReports(this.show), set: (body) => { this.setShow(body); this.say(this.setupLine()); } },
        report: (game) => this.report(game),
        game: { get: () => this.games(), set: (body) => this.setGames(body as Record<string, unknown>) },
        scene: (body) => this.byPerson(body as Record<string, unknown>),
      },
    });
  }

  /** Starts listening; false when it can't. Safe to call again. */
  async open(): Promise<boolean> {
    if (this.isOpen) return true;
    try {
      const url = await this.server.start();
      const { builds } = this.show; if (builds) this.art.warm([...builds.amber, ...builds.sapphire].flatMap((p) => p.items.map((i) => i.id)));
      this.isOpen = true; this.replayPage.url = this.server.replayUrl;
      this.o.print(`Control room: ${this.server.roomUrl}  (open it in a browser on this PC; the address carries the token, so keep it to the staff)`);
      this.o.print(`Control API: ${url}/api (this PC only). Scripts send the header "Authorization: Bearer ${this.server.token}".`);
      this.o.onOpen?.(url, this.server.token);
      return true;
    } catch (e) {
      this.o.print(`Control API not started: ${(e as Error).message}. Is another spectator using port ${this.o.port}?`);
      return false;
    }
  }

  async close() { this.auto.stop(); if (this.recap) clearTimeout(this.recap.timer); this.recap = null; const { kept } = this; this.kept = null; await kept?.close(); this.session = null; this.score = null; if (this.timer) clearInterval(this.timer); this.timer = null; if (this.autoTimer) clearInterval(this.autoTimer); this.autoTimer = null; this.isOpen = false; this.replayPage.url = null; await this.server.stop(); }

  attach(session: RoomSession) {
    // A reel still on stream ends here: the next match brings its own OBS connection and clips.
    void this.kept?.close().catch(() => {}); this.kept = null;
    this.stripUntil = 0; this.session = session; this.score = session.score ?? null; this.match++;
    // Also with no page open: a match that ended is still there to confirm.
    this.timer ??= setInterval(() => this.look(), LOOK_MS).unref();
  }
  /**
   * The match is over. Remote guests go with it, as they always have: one approved for this match may play in the next,
   * and the state runs ahead of the picture. `after` goes on with the score while the picture plays to the end;
   * 'forget' (this PC plays in the match) drops what was seen of it. `kept` stays until the next match.
   */
  async detach(after: Score | 'forget' | null = null, kept: RoomKept | null = null) {
    this.session = null; this.kept = kept;
    if (after === 'forget') { this.score = null; if (this.seen?.from === this.match) this.seen = null; }
    else this.score = after;
    await this.server.endMatch();
  }

  /** A fight replay's scene is on stream. */
  get recapOn(): boolean { return !!this.recap && this.recap.stage === this.stage; }
  /** When the fight between these two kills of this match began, once the Team fight scene has it; null before that and without one. */
  fightOf(kills: readonly [number, number] | null): number | null {
    if (!kills || this.seen?.from !== this.match) return null;
    const { fights = [], fighting = null } = this.seen.score;
    // One in the clip isn't over: wait for its numbers, and don't show an earlier one in its place.
    return fighting !== null && fighting <= kills[1] + 0.5 ? null : fightIn(fights, kills)?.t ?? null;
  }
  /** Puts that fight's scene on for a few seconds, then the live match again. Not kept: after a restart the match is on. */
  async showFight(fight: number) {
    if (this.stage.scene !== 'live') throw new Error(`${SCENE_NAMES[this.stage.scene]} is on stream.`);
    this.putOn({ scene: 'fight', fight }, false);
    if (this.recap) clearTimeout(this.recap.timer);
    const ms = DRAW_MS + FIGHT_MS;
    this.recap = { stage: this.stage, until: Date.now() + ms, timer: setTimeout(() => this.endRecap(), ms).unref() };
    await new Promise((r) => setTimeout(r, DRAW_MS));
  }
  private endRecap() {
    const on = this.recapOn; if (this.recap) clearTimeout(this.recap.timer); this.recap = null;
    if (on) this.putOn({ scene: 'live' }, false);
  }

  private look(now = Date.now()) {
    const s = this.score?.(now);
    if (!s) return;
    this.seenAt = now;
    this.seen = { from: this.match, score: s, recorded: this.seen?.from === this.match && this.seen.recorded };
    if (!this.session && s.ended) this.score = null;
  }

  /** A press in the control room: a scene, or `{"auto": "start"}` and the others (autoShow.ts). */
  private byPerson(body: Record<string, unknown>) {
    const { auto, scene } = body; const now = Date.now();
    if (auto === undefined) {
      // Ending a fight replay early is no other scene: the show was at the live match all along.
      const was = this.recapOn ? 'live' : this.stage.scene; const next = this.putOn(body);
      if (body.scene !== undefined && this.stage.scene !== was) { this.auto.tookOver(now); }
      return { ...next, auto: this.auto.status(now) };
    }
    if (auto === 'set') { const next = parseAuto(body.settings, this.auto.settings); this.o.onAuto?.(next); this.auto.settings = next; return this.stageAuto(); }
    this.look(now);
    if (auto === 'start') { this.auto.start(now); this.autoTimer ??= setInterval(() => this.auto.tick(Date.now()), AUTO_MS).unref(); }
    else if (auto === 'stop') { this.auto.stop(); if (this.autoTimer) clearInterval(this.autoTimer); this.autoTimer = null; }
    else if (auto === 'hold') this.auto.hold(now);
    else if (auto === 'on') this.auto.carryOn(now);
    else if (auto === 'go') this.auto.goNow(scene, now);
    else if (auto === 'skip') this.auto.skip(scene);
    else if (auto === 'no') this.auto.notNow(scene);
    else if (auto === 'won') this.auto.won(body.side, now);
    else throw new Error('auto: "start", "stop", "hold", "on", "go", "skip", "no", "won" or "set".');
    return this.stageAuto();
  }
  /** Puts a scene on for the automatic show, with the players its stats suggest. */
  private autoPut(scene: Scene, seconds: number | null) {
    const pick: Record<string, unknown> = {};
    if (scene === 'mvp') { const g = this.show.games.at(-1); if (g?.stats && !g.mvp) pick.mvp = { side: g.winner, player: bestPlayer(g.stats[g.winner].players) }; }
    if (scene === 'key') { const pool = this.pool()!; pick.key = { amber: bestPlayer(pool.amber.players), sapphire: bestPlayer(pool.sapphire.players) }; }
    this.putOn({ scene, seconds: scene === 'soon' || scene === 'break' ? seconds : null, ...pick });
  }
  private autoCan(scene: Scene): boolean {
    const { seen } = this;
    if (scene === 'mvp') return this.counted === seen?.from ? !!this.show.games.at(-1)?.stats : !!seen;
    if (scene === 'story') return !!(seen ? seen.score.story : this.show.story)?.marks.some((m) => m.top);
    if (scene === 'key') return !!seen && seen.score.amber.players.length > 0 && seen.score.sapphire.players.length > 0;
    return true;
  }
  /** With the game that just ended, also before it's in the list. */
  private autoWon(): boolean {
    const s = this.seen; const side = s?.score.ended && !s.recorded && this.counted !== s.from ? s.score.winner : null;
    if (seriesWinner(this.show) || !side || this.show.bestOf === null) return !!seriesWinner(this.show);
    return !!seriesWinner({ ...this.show, [side]: { ...this.show[side], wins: this.show[side].wins + 1 } });
  }

  /** The players of the match on stream, for the match-up; null without one. Not the last match's: heroes change. */
  private lineup(): Record<Side, Array<{ name: string | null; heroId: number | null; hero: string | null }>> | null {
    this.look();
    if (!this.session || this.seen?.from !== this.match || this.seen.score.ended) return null;
    const of = (side: Side) => this.seen!.score[side].players.map(({ name, heroId, hero }) => ({ name, heroId, hero }));
    return { amber: of('amber'), sapphire: of('sapphire') };
  }
  /** The players only change what the match-up shows. */
  private version() { return this.stage.scene === 'matchup' ? this.showIs + createHash('sha256').update(JSON.stringify(this.lineup())).digest('base64url').slice(0, 8) : this.showIs; }

  /** Whom key players are chosen from: the match last shown, as the picture has it, or after a restart the last game listed. */
  private pool(): ({ time: number | null } & Record<Side, GameTeam>) | null {
    this.look();
    const g = this.show.games.at(-1); const from = this.seen?.score ?? (g?.stats && { time: g.time, ...g.stats });
    return from ? { time: from.time, amber: from.amber, sapphire: from.sapphire } : null;
  }
  /** `{"amber": 2, "sapphire": 0}`: their places in the pool. Their numbers stay as they are now. */
  private keyPlayers(v: unknown) {
    const pool = this.pool(); const o = (v ?? {}) as Record<string, unknown>;
    const amber = pool?.amber.players[o.amber as number]; const sapphire = pool?.sapphire.players[o.sapphire as number];
    if (!amber || !sapphire) throw new Error('Key players: choose one from each team, once a match has been shown.');
    return { time: pool!.time, amber, sapphire };
  }

  /** Everyone's items: the match last shown, or after a restart the one last put on stream. */
  private buildsNow(): Builds | null { this.look(); return this.seen ? this.seen.score.builds ?? null : this.show.builds; }

  /** What the strip over the live match shows, as the picture has it; null without one, or while that isn't known. */
  private stripNow(now = Date.now()) {
    const s = this.strip && now < this.stripUntil ? this.score?.(now) : null;
    if (!s) return null;
    if (this.strip!.kind === 'lead') return s.story ? { kind: 'lead', story: s.story } : null;
    if (this.strip!.kind === 'build') {
      const one = s.builds ? pickOne(this.strip!.one, s.builds) : null;
      return one ? { kind: 'build', side: one.side, player: s.builds![one.side][one.player]! } : null;
    }
    const { amber, sapphire } = this.strip as Record<Side, number>; const a = s.amber.players[amber]; const b = s.sapphire.players[sapphire];
    return a && b ? { kind: 'duel', time: s.time, amber: a, sapphire: b, kills: { amber: s.amber.kills, sapphire: s.sapphire.kills } } : null;
  }

  /** How the match went, for Turning points: the one last shown, or after a restart the one last put on stream. */
  private storyNow(): Story | null { this.look(); return this.seen ? this.seen.score.story ?? null : this.show.story; }

  /** The fights to choose from: those of the match last shown, or after a restart the one last put on stream. */
  private fightsNow(): Fight[] { this.look(); return this.seen ? this.seen.score.fights ?? [] : this.show.fight ? [this.show.fight] : []; }

  private games() {
    const lineup = this.lineup();
    return { show: withoutReports(this.show), lineup, pool: this.pool(), builds: this.buildsNow(), fights: this.fightsNow(), seen: this.seen && { ...this.seen.score, builds: undefined, fights: undefined, fighting: undefined, form: undefined, recorded: this.seen.recorded } };
  }

  /**
   * The caster page (caster.ts): the match last shown, and only as far as the picture has got. Never the session's own state, which
   * runs ahead of it. `state`: 'live', 'waiting' while the moment on screen isn't known (the numbers are the last ones it showed),
   * 'over', or 'none'.
   */
  private caster(now = Date.now()) {
    const { event, round, bestOf } = this.show; const { seen } = this;
    const team = (side: Side) => { const { name, colour, wins } = this.show[side]; return { name, colour, wins }; };
    const base = { event, round, bestOf, amber: team('amber'), sapphire: team('sapphire'), stage: { scene: SCENE_NAMES[this.stage.scene], live: this.stage.scene === 'live', left: stageLeft(this.stage) } };
    // The last match's numbers go once the next one runs.
    if (!seen || (this.session && seen.from !== this.match)) return { ...base, state: this.session ? 'waiting' : 'none', match: null };
    const { score: s } = seen; const games = seen.recorded ? this.show.games.slice(0, -1) : this.show.games;
    const side = (x: Side) => ({ souls: s[x].souls, kills: s[x].kills, players: s[x].players.map((p, i) => ({ ...p, ...(s.form?.[x][i] ?? { alive: true, ult: false, streak: null }), victim: undefined, items: s.builds?.[x][i]?.items ?? [] })) });
    return {
      ...base, state: s.ended || !this.session && !this.score ? 'over' : now - this.seenAt < 4 * LOOK_MS ? 'live' : 'waiting',
      // `paused`: how long the game has been paused, by the picture.
      match: { id: seen.from, time: s.time, paused: s.pausedSec == null || s.ended || now - this.seenAt >= 4 * LOOK_MS ? null : s.pausedSec + (now - this.seenAt) / 1000, winner: s.winner, amber: side('amber'), sapphire: side('sapphire'), story: s.story ?? null, facts: casterFacts(s, this.show, games) },
    };
  }

  /** One game with all the match report shows: number `game` of the list, or the match last shown. */
  private report(game: number | null) {
    if (game !== null) { const g = this.show.games[game]; if (!g) throw new Error('That game is no longer in the list.'); return g; }
    this.look();
    if (!this.seen) throw new Error('No match has been shown since the observer started.');
    const { winner, time, amber, sapphire, story, builds } = this.seen.score;
    return { winner, time, stats: { amber, sapphire }, mvp: null, story, builds };
  }

  /**
   * `{"winner": "amber", "time": 2285, "stats": true}` adds a finished game (`stats`: with the players of the match just
   * shown), `{"remove": 0}` takes one off and `{"turn": 0}` gives it to the other team.
   */
  private setGames(body: Record<string, unknown>) {
    const name = (side: Side) => this.show[side].name ?? (side === 'amber' ? 'Amber' : 'Sapphire');
    if (body.remove !== undefined) { this.keep(removeGame(this.show, body.remove)); if (this.seen) this.seen.recorded = false; this.say(`games: one removed. ${this.setupLine()}`); return; }
    if (body.turn !== undefined) { this.keep(turnGame(this.show, body.turn)); this.say(`games: the winner changed. ${this.setupLine()}`); return; }
    this.look();
    const { seen } = this;
    if (body.stats && !seen) throw new Error('No match has been shown since the observer started, so there are no stats to add.');
    const game = parseGame({ winner: body.winner, time: body.time, stats: body.stats ? { amber: seen!.score.amber, sapphire: seen!.score.sapphire } : null, ...(body.stats ? { story: seen!.score.story, builds: seen!.score.builds } : {}) });
    this.keep(addGame(this.show, game));
    if (seen && body.stats) seen.recorded = true;
    if (seen && (body.stats || seen.score.ended)) this.counted = seen.from;
    this.say(`games: ${name(game.winner)} won${game.time === null ? '' : ` in ${mmss(game.time)}`}. ${this.setupLine()}`);
  }

  private async check(): Promise<CheckItem[]> {
    const look = (f: CheckFacts) => runCheck(f, this.server.overlayUrl, () => this.overlayAsked);
    if (this.session?.check) return look(this.session.check());
    if (this.session || !this.o.idleCheck) throw new Error('nothing to look at');
    const { facts, done } = await this.o.idleCheck();
    try { return await look(facts); } finally { done(); }
  }

  /** Set up OBS: over a connection of its own, so it works between matches too. */
  private async setUpObs({ address, password }: { address: string | null; password: string | null }): Promise<SetupResult> {
    const now = () => (this.session ? this.session.state() : this.kept?.state()) as { gate?: unknown; obs?: { replay?: { playing?: unknown } } } | undefined;
    if (this.settingUp) throw new Error('OBS is being set up already.');
    if (now()?.gate) throw new Error('Wait for the roster check.');
    if (now()?.obs?.replay?.playing) throw new Error('A replay is on stream. Go back to live first.');
    const at = address === null ? null : obsAddress(address);
    if (address !== null && !at) throw new Error('Type the address as host:port, for example 127.0.0.1:4455.');
    this.settingUp = true;
    try {
      const kept = this.o.obsLogin?.kept() ?? null; const own = this.o.obsLogin?.own() ?? null;
      // Typed ones first. Only a password: for the OBS that was asked before, which is the one kept or this PC's own.
      const where = at ?? kept?.address ?? own?.address ?? OBS_DEFAULT_ADDRESS;
      const tries: Login[] = password !== null ? [{ address: where, password }] : [kept, own].filter((l): l is Login => !!l && (at === null || l.address === at));
      if (!tries.length) tries.push({ address: where, password: null });
      const got = await reachObs(tries);
      if (!('obs' in got)) return notReached(got.refused);
      const { obs, login } = got;
      try {
        this.o.obsLogin?.keep(login);
        const result = await setUpObs(obs, login.address, { overlayUrl: this.server.overlayUrl, page: this.replayPage, log: (l) => this.say(l) });
        // The match's own connection is left alone when it is this one already.
        const used = this.session?.check?.().obs;
        if (this.session && !(used?.status.state === 'connected' && used.address === login.address)) this.session.obs(login);
        return result;
      } finally { obs.stop(); }
    } finally { this.settingUp = false; }
  }

  /** A line for the connected screens. */
  log(line: string) { this.server.log(line); }

  private say(line: string) { const l = `${new Date().toTimeString().slice(0, 8)}  ${line}`; this.o.print(l); this.log(l); }

  private stageNow() { return { scene: this.stage.scene, left: stageLeft(this.stage), names: this.stage.scene === 'live' && Date.now() < this.namesUntil, casters: this.show.casters.length, match: !!this.session, strip: this.stage.scene === 'live' && this.session && Date.now() < this.stripUntil ? this.strip?.kind ?? null : null }; }
  /** For the control room; the overlay's page has no use for the show. */
  private stageAuto() { return { ...this.stageNow(), recap: this.recapOn ? Math.max(0, Math.round((this.recap!.until - Date.now()) / 1000)) : null, auto: this.auto.status(Date.now()) }; }

  private setShow(body: unknown) {
    // Each form sends its own fields only: the setup's leaves the event and round as they are, and the scenes' the teams.
    // `swapped`: the teams changed sides, so the games they won change with them.
    const { swapped, ...typed } = body as Record<string, unknown>;
    // A team sent without a colour keeps the one it has, on whichever side it had it.
    for (const side of ['amber', 'sapphire'] as const) {
      const t = typed[side];
      if (t && typeof t === 'object' && !('colour' in t)) typed[side] = { ...t, colour: this.show[swapped ? other(side) : side].colour };
    }
    const games = swapped ? this.show.games.map(swapGame) : this.show.games;
    // Answers leave the match report's part of each game out, so a list that comes back gets it back.
    if (Array.isArray(typed.games)) typed.games = typed.games.map((g: Partial<Game> | null) => {
      const own = games.find((x) => x.winner === g?.winner && x.time === g.time && !!x.stats === !!g.stats);
      return own ? { ...(own.story ? { story: own.story } : {}), ...(own.builds ? { builds: own.builds } : {}), ...g } : g;
    });
    this.keep({ ...this.show, ...(swapped ? { games, key: swapKey(this.show.key), story: swapStory(this.show.story), builds: swapBuilds(this.show.builds), fight: swapFight(this.show.fight) } : {}), ...typed });
    // Between matches the last one's score belongs to the teams as they were; during one the setup is put right for it.
    if (swapped && !this.session) { this.look(); this.score = null; }
    if (swapped && this.seen && (!this.session || this.seen.from !== this.match)) this.seen = { ...this.seen, score: { ...swapSides(this.seen.score), story: swapStory(this.seen.score.story ?? null), builds: swapBuilds(this.seen.score.builds ?? null), fights: this.seen.score.fights?.map((f) => swapFight(f)!), form: this.seen.score.form && { amber: this.seen.score.form.sapphire, sapphire: this.seen.score.form.amber } } };
  }
  /** `scene`: the one that will be on stream with it. */
  private keep(show: unknown, scene = this.stage.scene) {
    const next = parseShow(show);
    if (sceneProblem(scene, next)) throw new Error(`${SCENE_NAMES[this.stage.scene]} is on stream and needs this. Put another scene on first.`);
    this.o.onShow?.(next);
    this.show = next; this.showIs = showVersion(next);
  }

  private setupLine() {
    const { amber, sapphire, bestOf } = this.show;
    return `match setup: ${amber.name ?? 'Amber'} (Amber) against ${sapphire.name ?? 'Sapphire'} (Sapphire)${bestOf ? `, ${amber.wins}-${sapphire.wins} in a best of ${bestOf}` : ''}`;
  }

  /** `{"names": true}` shows the casters' names over the match for a while; false takes them off. */
  private putNames(on: boolean) {
    if (on && this.stage.scene !== 'live') throw new Error('Caster names show over the live match. Put Live match on first.');
    if (on && !this.show.casters.length) throw new Error('Casters: type at least one name first.');
    this.namesUntil = on ? Date.now() + NAMES_MS : 0; if (on) this.stripUntil = 0; // they share the place
    this.say(on ? `on stream: caster names, ${NAMES_MS / 1000} s` : 'on stream: caster names off');
    return this.stageNow();
  }

  /** `{"strip": "lead"}`, `{"strip": "duel", "key": {"amber": 0, "sapphire": 2}}`, `{"strip": "build", "one": {"side": "amber", "player": 0}}` or `{"strip": null}`. */
  private putStrip(body: Record<string, unknown>) {
    if (body.strip === null) { this.stripUntil = 0; this.say('on stream: the strip is off'); return this.stageNow(); }
    if (body.strip !== 'lead' && body.strip !== 'duel' && body.strip !== 'build') throw new Error('strip: "lead", "duel", "build" or null.');
    if (this.stage.scene !== 'live' || !this.session) throw new Error('This shows over the live match. Put Live match on during a match first.');
    const { amber, sapphire } = (body.key ?? {}) as Record<Side, number>;
    const next: Strip = body.strip === 'lead' ? { kind: 'lead' } : body.strip === 'build' ? { kind: 'build', one: body.one } : { kind: 'duel', amber, sapphire }; const was = [this.strip, this.stripUntil] as const;
    this.strip = next; this.stripUntil = Date.now() + STRIP_MS;
    // Never a press that shows nothing.
    if (!this.stripNow()) {
      [this.strip, this.stripUntil] = was;
      throw new Error(!this.score?.(Date.now()) ? "The moment on screen isn't known right now, so there are no numbers to show." : next.kind === 'lead' ? 'The souls lead has not been known for long enough yet.' : next.kind === 'build' ? "Player's build: choose a player, once their items are known." : 'Head to head: choose one player from each team.');
    }
    this.namesUntil = 0;
    this.say(`on stream: ${next.kind === 'lead' ? 'souls lead' : next.kind === 'build' ? "a player's build" : 'head to head'}, ${STRIP_MS / 1000} s`);
    return this.stageNow();
  }

  /** `keep`: also after a restart. */
  private putOn(body: Record<string, unknown>, keep = true) {
    if (body.strip !== undefined) return this.putStrip(body);
    if (typeof body.names === 'boolean') return this.putNames(body.names);
    const next = parseStage(body);
    const { event, round, mvp, key, casters } = body;
    let show = this.show;
    if (next.scene === 'mvp' && mvp !== undefined) show = setMvp(show, mvp);
    if (next.scene === 'key' && key !== undefined) show = { ...show, key: this.keyPlayers(key) };
    if (next.scene === 'casters' && casters !== undefined) show = { ...show, casters: parseCasters(casters) };
    if (next.scene === 'builds' || next.scene === 'versus' || next.scene === 'timeline') {
      const now = this.buildsNow();
      // Nothing chosen: put back on what was shown there last.
      const again = next.scene === 'versus' ? body.versus === undefined : next.scene === 'timeline' && body.one === undefined;
      if (!again) show = { ...show, builds: now && { ...now, versus: next.scene === 'versus' ? pickVersus(body.versus, now) : null, one: next.scene === 'timeline' ? pickOne(body.one, now) : null } };
    }
    if (next.scene === 'fight') {
      // `fight`: when it began, as in the list. Without it, the newest.
      const all = this.fightsNow(); const fight = body.fight === undefined ? all.at(-1) ?? show.fight : all.find((f) => f.t === body.fight) ?? null;
      if (!fight && body.fight !== undefined) throw new Error("Team fight: that fight isn't in the list any more. Choose another.");
      show = { ...show, fight };
    }
    if (next.scene === 'story') show = { ...show, story: this.storyNow() };
    const problem = sceneProblem(next.scene, show);
    if (problem) throw new Error(problem);
    if (event !== undefined || round !== undefined || show !== this.show) this.keep({ ...show, ...(event === undefined ? {} : { event }), ...(round === undefined ? {} : { round }) }, next.scene);
    if (keep) this.o.onStage?.(next);
    this.stage = next; this.namesUntil = 0; this.stripUntil = 0;
    const left = stageLeft(next);
    this.say(`on stream: ${SCENE_NAMES[next.scene]}${left === null ? '' : `, ${mmss(left)} on the countdown`}`);
    return this.stageNow();
  }
}
