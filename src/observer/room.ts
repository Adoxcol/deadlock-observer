import { createHash } from 'node:crypto';
import { runCheck, type CheckFacts, type CheckItem } from './check.js';
import { CONTROL_ROOM, ControlServer, type ControlHandlers } from './control.js';
import { gameArt, portraitSource, type GameArt } from './portraits.js';
import type { MatchScore } from './overlay.js';
import { ReplayPage } from './replayPage.js';
import { addGame, emptyShow, liveStage, parseCasters, parseGame, parseShow, parseStage, removeGame, sceneProblem, setMvp, showVersion, stageLeft, swapGame, swapKey, swapSides, turnGame, type GameTeam, type Show, type Side, type Stage } from './show.js';

/** What a match's spectator adds to the room while it runs. */
export type RoomSession = Pick<ControlHandlers, 'state' | 'command'> & Required<Pick<ControlHandlers, 'obs' | 'overlay'>> & {
  /** The score at the moment the picture has reached; null when that isn't known. */
  score?: Score;
  /** What the pre-show check looks at during a match. */
  check?: () => CheckFacts;
};
/** What a match leaves behind until the next one starts: OBS and its clips, for replays between matches. */
export interface RoomKept { state(): object; command(line: string): string[]; close(): Promise<void> }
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
  /** What the pre-show check looks at between matches; `done` closes what it opened for that. */
  idleCheck?: () => Promise<{ facts: CheckFacts; done(): void }>;
}

const SCENE_NAMES = { live: 'Live match', soon: 'Starting soon', casters: 'Casters', matchup: 'Match-up', key: 'Key players', break: 'Break', result: 'Game result', mvp: 'MVP', winner: 'Series winner' } as const;
const LOOK_MS = 1000;
/** How long the strip with the casters' names stays over the match. */
const NAMES_MS = 12_000;
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const NOTHING = { bar: null, card: null, popups: [], feed: [], map: null, mapBase: null };

/**
 * The control room and the stream overlay's server, for as long as the launcher runs: match setup and the full-screen
 * scenes work between matches too. A match's spectator attaches while it runs. Only a person changes the scene.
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
  /** Reads the score: the match's while it runs, then what plays on in the picture after its telemetry ended. */
  private score: Score | null = null;
  /** The newest score the picture has shown, kept until another match has one. `recorded`: it's in the list of games. */
  private seen: { from: number; score: MatchScore; recorded: boolean } | null = null;
  private match = 0;
  private timer: NodeJS.Timeout | null = null;
  /** When the overlay's page last asked for something to draw. */
  private overlayAsked: number | null = null;
  private checking: Promise<CheckItem[]> | null = null;

  constructor(readonly o: RoomOptions) {
    this.art = gameArt(o.apiUrl);
    this.show = o.show ?? emptyShow(); this.showIs = showVersion(this.show);
    this.stage = o.stage ?? liveStage();
    // The setup's file is gone or was changed: a break says nothing wrong, and doesn't show the game.
    if (sceneProblem(this.stage.scene, this.show)) this.stage = { ...this.stage, scene: 'break' };
    this.server = new ControlServer({
      port: o.port, token: o.token, overlayKey: o.overlayKey, pages: CONTROL_ROOM,
      // Fetched from deadlock-api only when a screen shows a hero.
      portraits: portraitSource(o.apiUrl, undefined, undefined, o.renders ?? null), icons: this.art.icon, map: this.art.map,
      handlers: {
        state: () => ({ ...(this.session ? this.session.state() as object : { at: Date.now(), gate: null, idle: true, ...this.kept?.state() }), stage: this.stageNow() }),
        // Under a full-screen scene nothing of the match is sent at all.
        overlay: () => { this.overlayAsked = Date.now(); return { ...(this.session && this.stage.scene === 'live' ? this.session.overlay() as object : NOTHING), show: this.version(), stage: this.stageNow() }; },
        check: () => (this.checking ??= this.check().finally(() => { this.checking = null; })),
        overlayShow: () => ({ ...this.show, lineup: this.stage.scene === 'matchup' ? this.lineup() : null }),
        replay: (after) => this.replayPage.next(after),
        command: (line) => {
          if (!this.session) return this.kept?.command(line) ?? ['No match is being observed right now.'];
          // A replay would take the full-screen scene off the stream. A reel is made for that: a break, or after a game.
          if (this.stage.scene !== 'live' && /^:replay\s+(last|#?\d+)(\s+slow)?\s*$/.test(line)) return [`${SCENE_NAMES[this.stage.scene]} is on stream. Put Live match on before a replay.`];
          return this.session.command(line);
        },
        obs: (login) => { if (!this.session) throw new Error('OBS connects once a match is being observed.'); this.session.obs(login); },
        show: { get: () => this.show, set: (body) => { this.setShow(body); this.say(this.setupLine()); } },
        game: { get: () => this.games(), set: (body) => this.setGames(body as Record<string, unknown>) },
        scene: (body) => this.putOn(body as Record<string, unknown>),
      },
    });
  }

  /** Starts listening; false when it can't. Safe to call again. */
  async open(): Promise<boolean> {
    if (this.isOpen) return true;
    try {
      const url = await this.server.start();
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

  async close() { const { kept } = this; this.kept = null; await kept?.close(); this.session = null; this.score = null; if (this.timer) clearInterval(this.timer); this.timer = null; this.isOpen = false; this.replayPage.url = null; await this.server.stop(); }

  attach(session: RoomSession) {
    // A reel still on stream ends here: the next match brings its own OBS connection and clips.
    void this.kept?.close().catch(() => {}); this.kept = null;
    this.session = session; this.score = session.score ?? null; this.match++;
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

  private look(now = Date.now()) {
    const s = this.score?.(now);
    if (!s) return;
    this.seen = { from: this.match, score: s, recorded: this.seen?.from === this.match && this.seen.recorded };
    if (!this.session && s.ended) this.score = null;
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

  private games() {
    const lineup = this.lineup();
    return { show: this.show, lineup, pool: this.pool(), seen: this.seen && { ...this.seen.score, recorded: this.seen.recorded } };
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
    const game = parseGame({ winner: body.winner, time: body.time, stats: body.stats ? { amber: seen!.score.amber, sapphire: seen!.score.sapphire } : null });
    this.keep(addGame(this.show, game));
    if (seen && body.stats) seen.recorded = true;
    this.say(`games: ${name(game.winner)} won${game.time === null ? '' : ` in ${mmss(game.time)}`}. ${this.setupLine()}`);
  }

  private async check(): Promise<CheckItem[]> {
    const look = (f: CheckFacts) => runCheck(f, this.server.overlayUrl, () => this.overlayAsked);
    if (this.session?.check) return look(this.session.check());
    if (this.session || !this.o.idleCheck) throw new Error('nothing to look at');
    const { facts, done } = await this.o.idleCheck();
    try { return await look(facts); } finally { done(); }
  }

  /** A line for the connected screens. */
  log(line: string) { this.server.log(line); }

  private say(line: string) { const l = `${new Date().toTimeString().slice(0, 8)}  ${line}`; this.o.print(l); this.log(l); }

  private stageNow() { return { scene: this.stage.scene, left: stageLeft(this.stage), names: this.stage.scene === 'live' && Date.now() < this.namesUntil, casters: this.show.casters.length }; }

  private setShow(body: unknown) {
    // Each form sends its own fields only: the setup's leaves the event and round as they are, and the scenes' the teams.
    // `swapped`: the teams changed sides, so the games they won change with them.
    const { swapped, ...typed } = body as Record<string, unknown>;
    this.keep({ ...this.show, ...(swapped ? { games: this.show.games.map(swapGame), key: swapKey(this.show.key) } : {}), ...typed });
    // Between matches the last one's score belongs to the teams as they were; during one the setup is put right for it.
    if (swapped && !this.session) { this.look(); this.score = null; }
    if (swapped && this.seen && (!this.session || this.seen.from !== this.match)) this.seen = { ...this.seen, score: swapSides(this.seen.score) };
  }
  private keep(show: unknown) {
    const next = parseShow(show);
    if (sceneProblem(this.stage.scene, next)) throw new Error(`${SCENE_NAMES[this.stage.scene]} is on stream and needs this. Put another scene on first.`);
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
    this.namesUntil = on ? Date.now() + NAMES_MS : 0;
    this.say(on ? `on stream: caster names, ${NAMES_MS / 1000} s` : 'on stream: caster names off');
    return this.stageNow();
  }

  private putOn(body: Record<string, unknown>) {
    if (typeof body.names === 'boolean') return this.putNames(body.names);
    const next = parseStage(body);
    const { event, round, mvp, key, casters } = body;
    let show = this.show;
    if (next.scene === 'mvp' && mvp !== undefined) show = setMvp(show, mvp);
    if (next.scene === 'key' && key !== undefined) show = { ...show, key: this.keyPlayers(key) };
    if (next.scene === 'casters' && casters !== undefined) show = { ...show, casters: parseCasters(casters) };
    const problem = sceneProblem(next.scene, show);
    if (problem) throw new Error(problem);
    if (event !== undefined || round !== undefined || show !== this.show) this.keep({ ...show, ...(event === undefined ? {} : { event }), ...(round === undefined ? {} : { round }) });
    this.o.onStage?.(next);
    this.stage = next; this.namesUntil = 0;
    const left = stageLeft(next);
    this.say(`on stream: ${SCENE_NAMES[next.scene]}${left === null ? '' : `, ${mmss(left)} on the countdown`}`);
    return this.stageNow();
  }
}
