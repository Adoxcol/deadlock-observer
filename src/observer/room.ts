import { CONTROL_ROOM, ControlServer, type ControlHandlers } from './control.js';
import { gameArt, portraitSource, type GameArt } from './portraits.js';
import { emptyShow, liveStage, parseShow, parseStage, showVersion, stageLeft, type Show, type Stage } from './show.js';

/** What a match's spectator adds to the room while it runs. */
export type RoomSession = Pick<ControlHandlers, 'state' | 'command'> & Required<Pick<ControlHandlers, 'obs' | 'overlay'>>;

export interface RoomOptions {
  port: number;
  token?: string;
  overlayKey?: string;
  apiUrl: string;
  /** Prints for the person at the terminal: the address carries the token, so these lines don't go to the screens. */
  print: (line: string) => void;
  onOpen?: (url: string, token: string) => void;
  show?: Show;
  /** Called before a new setup is used, to keep it; throws when it can't be kept. */
  onShow?: (show: Show) => void;
  stage?: Stage;
  onStage?: (stage: Stage) => void;
}

const SCENE_NAMES = { live: 'Live match', soon: 'Starting soon', break: 'Break' } as const;
const NOTHING = { bar: null, card: null, popups: [], feed: [] };

/**
 * The control room and the stream overlay's server, for as long as the launcher runs: match setup and the full-screen
 * scenes work between matches too. A match's spectator attaches while it runs. Only a person changes the scene.
 */
export class Room {
  readonly art: GameArt;
  private server: ControlServer;
  private session: RoomSession | null = null;
  private isOpen = false;
  private show: Show; private showIs: string;
  private stage: Stage;

  constructor(readonly o: RoomOptions) {
    this.art = gameArt(o.apiUrl);
    this.show = o.show ?? emptyShow(); this.showIs = showVersion(this.show);
    this.stage = o.stage ?? liveStage();
    this.server = new ControlServer({
      port: o.port, token: o.token, overlayKey: o.overlayKey, pages: CONTROL_ROOM,
      // Fetched from deadlock-api only when a screen shows a hero.
      portraits: portraitSource(o.apiUrl), icons: this.art.icon,
      handlers: {
        state: () => ({ ...(this.session ? this.session.state() as object : { at: Date.now(), gate: null, idle: true }), stage: this.stageNow() }),
        // Under a full-screen scene nothing of the match is sent at all.
        overlay: () => ({ ...(this.session && this.stage.scene === 'live' ? this.session.overlay() as object : NOTHING), show: this.showIs, stage: this.stageNow() }),
        command: (line) => (this.session ? this.session.command(line) : ['No match is being observed right now.']),
        obs: (login) => { if (!this.session) throw new Error('OBS connects once a match is being observed.'); this.session.obs(login); },
        show: { get: () => this.show, set: (body) => { this.setShow(body); this.say(this.setupLine()); } },
        scene: (body) => this.putOn(body as Record<string, unknown>),
      },
    });
  }

  /** Starts listening; false when it can't. Safe to call again. */
  async open(): Promise<boolean> {
    if (this.isOpen) return true;
    try {
      const url = await this.server.start();
      this.isOpen = true;
      this.o.print(`Control room: ${this.server.roomUrl}  (open it in a browser on this PC; the address carries the token, so keep it to the staff)`);
      this.o.print(`Control API: ${url}/api (this PC only). Scripts send the header "Authorization: Bearer ${this.server.token}".`);
      this.o.onOpen?.(url, this.server.token);
      return true;
    } catch (e) {
      this.o.print(`Control API not started: ${(e as Error).message}. Is another spectator using port ${this.o.port}?`);
      return false;
    }
  }

  async close() { this.session = null; this.isOpen = false; await this.server.stop(); }

  attach(session: RoomSession) { this.session = session; }
  /**
   * The match is over. Remote guests go with it, as they always have: one approved for this match may play in the next,
   * and the state runs ahead of the picture.
   */
  async detach() { this.session = null; await this.server.endMatch(); }

  /** A line for the connected screens. */
  log(line: string) { this.server.log(line); }

  private say(line: string) { const l = `${new Date().toTimeString().slice(0, 8)}  ${line}`; this.o.print(l); this.log(l); }

  private stageNow() { return { scene: this.stage.scene, left: stageLeft(this.stage) }; }

  private setShow(body: unknown) {
    // Each form sends its own fields only: the setup's leaves the event and round as they are, and the scenes' the teams.
    const next = parseShow({ ...this.show, ...(body as object) });
    this.o.onShow?.(next);
    this.show = next; this.showIs = showVersion(next);
  }

  private setupLine() {
    const { amber, sapphire, bestOf } = this.show;
    return `match setup: ${amber.name ?? 'Amber'} (Amber) against ${sapphire.name ?? 'Sapphire'} (Sapphire)${bestOf ? `, ${amber.wins}-${sapphire.wins} in a best of ${bestOf}` : ''}`;
  }

  private putOn(body: Record<string, unknown>) {
    const next = parseStage(body);
    const { event, round } = body;
    if (event !== undefined || round !== undefined) this.setShow({ ...(event === undefined ? {} : { event }), ...(round === undefined ? {} : { round }) });
    this.o.onStage?.(next);
    this.stage = next;
    const left = stageLeft(next);
    this.say(`on stream: ${SCENE_NAMES[next.scene]}${left === null ? '' : `, ${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, '0')} on the countdown`}`);
    return this.stageNow();
  }
}
