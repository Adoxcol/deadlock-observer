// A small obs-websocket v5 client (built into OBS 28 and later; docs/API_FEASIBILITY.md §9 has the evidence): it saves
// OBS's replay buffer and switches scenes. Node's own WebSocket, no library. OBS being closed, refusing the password or
// dropping out never stops the spectator: the client says so and tries again.

import { createHash } from 'node:crypto';

export const OBS_DEFAULT_ADDRESS = '127.0.0.1:4455';

/** `host`, `host:port` or `ws://host:port` as `host:port` (port 4455 when unset); null when it isn't one. */
export function obsAddress(text: string): string | null {
  const m = /^(?:ws:\/\/)?([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?\/?$/i.exec(text.trim());
  if (!m) return null;
  const port = m[2] === undefined ? 4455 : Number(m[2]);
  return port >= 1 && port <= 65535 ? `${m[1]}:${port}` : null;
}

/** The `Identify` answer to OBS's challenge: the password itself is never sent. */
export function obsAuth(password: string, salt: string, challenge: string): string {
  const hash = (s: string) => createHash('sha256').update(s).digest('base64');
  return hash(hash(password + salt) + challenge);
}

export interface ObsStatus {
  /** `refused`: OBS wants another password; it isn't tried again until the settings change. */
  state: 'connecting' | 'connected' | 'closed' | 'refused';
  /** Why, in words, for `closed` and `refused`. */
  note: string;
  /** `unavailable`: the replay buffer is turned off in OBS's output settings. Null while unknown. */
  buffer: 'active' | 'stopped' | 'unavailable' | null;
  /** How many seconds the replay buffer holds; null when it couldn't be read. A running buffer keeps the length it started with. */
  bufferSec: number | null;
  /** Another length set in OBS while the buffer runs: it counts once the buffer is stopped and started. */
  bufferNextSec: number | null;
  scene: string | null;
  scenes: string[];
}

export interface ObsOptions {
  /** `host:port`. */
  address: string;
  password: string | null;
  log: (line: string) => void;
  /** Every event OBS sends, after this client has taken it in. */
  onEvent?: (type: string, data: Record<string, unknown>) => void;
  /** False leaves a stopped replay buffer alone (check.ts). */
  startBuffer?: boolean;
  retryMs?: number;
  pollMs?: number;
  /** How long a request, and the handshake, may take. */
  requestMs?: number;
  /** How long OBS may take to write a saved replay. */
  saveMs?: number;
}

type Json = Record<string, unknown>;
interface Pending { resolve: (data: Json) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

const AUTH_FAILED = 4009;
/** General (1), Scenes (4), Outputs (64) and MediaInputs (256) events. */
const EVENTS = 1 | 4 | 64 | 256;
/** `RequestStatus::InvalidResourceState`: "Replay buffer is not available." */
const NOT_AVAILABLE = 604;

class ObsError extends Error { constructor(message: string, readonly code: number | null = null) { super(message); } }

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export class ObsClient {
  private ws: WebSocket | null = null;
  private stopped = true;
  private identified = false;
  private nextId = 0;
  private pending = new Map<string, Pending>();
  private retryTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private saved: { resolve: (path: string) => void; reject: (e: Error) => void } | null = null;
  private saves: Promise<unknown> = Promise.resolve();
  private said = '';
  private startedBuffer = false;
  /** Counts the replay buffer's starts and stops, so a slow answer about an earlier one is dropped. */
  private bufferTurn = 0;
  private s: ObsStatus = { state: 'connecting', note: '', buffer: null, bufferSec: null, bufferNextSec: null, scene: null, scenes: [] };

  constructor(private o: ObsOptions) {}

  get status(): Readonly<ObsStatus> { return this.s; }

  start() { if (this.stopped) { this.stopped = false; this.connect(); } }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.dropped('the spectator closed the connection');
    ws?.close();
  }

  /** Saves the replay buffer (one save at a time) and returns the file OBS wrote, as OBS names it. */
  saveReplay(): Promise<string> {
    const run = this.saves.then(() => this.saveNow());
    this.saves = run.catch(() => {});
    return run;
  }

  async setScene(sceneName: string) {
    await this.request('SetCurrentProgramScene', { sceneName });
    this.s.scene = sceneName;
  }

  /** What OBS shows now, as a small JPEG: for the clips' pictures. Null when it has none to give. */
  async still(width = 640): Promise<Buffer | null> {
    if (!this.identified || !this.s.scene) return null;
    const r = await this.request('GetSourceScreenshot', { sourceName: this.s.scene, imageFormat: 'jpg', imageWidth: width, imageCompressionQuality: 75 });
    const m = /^data:image\/jpe?g;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(r.imageData ?? ''));
    const body = m ? Buffer.from(m[1]!, 'base64') : null;
    return body && body[0] === 0xff && body[1] === 0xd8 ? body : null;
  }

  /** Any other request (instantReplay.ts). */
  ask(requestType: string, requestData?: Json): Promise<Json> { return this.request(requestType, requestData); }

  private async saveNow(): Promise<string> {
    this.ready();
    if (this.s.buffer !== 'active') throw new ObsError(this.s.buffer === 'unavailable' ? BUFFER_OFF : "OBS's replay buffer isn't running");
    let timer: NodeJS.Timeout | undefined;
    // Listened for before asking: OBS can finish writing before its answer is read.
    const done = new Promise<string>((resolve, reject) => {
      this.saved = { resolve, reject };
      timer = setTimeout(() => reject(new ObsError("OBS didn't say it saved the replay")), this.o.saveMs ?? 20_000);
    });
    done.catch(() => {});
    try {
      await this.request('SaveReplayBuffer');
      return await done;
    } finally { clearTimeout(timer); this.saved = null; }
  }

  private ready() { if (!this.identified) throw new ObsError('OBS is not connected'); }

  private request(requestType: string, requestData?: Json): Promise<Json> {
    return new Promise((resolve, reject) => {
      if (!this.identified || !this.ws) { reject(new ObsError('OBS is not connected')); return; }
      const requestId = String(++this.nextId);
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new ObsError(`OBS didn't answer ${requestType}`)); }, this.o.requestMs ?? 8000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } }));
    });
  }

  private connect() {
    this.retryTimer = null;
    let ws: WebSocket;
    try { ws = new WebSocket(`ws://${this.o.address}`); } catch (e) { this.closed((e as Error).message); return; }
    this.ws = ws;
    const mine = (f: () => void) => { if (this.ws === ws) f(); };
    this.handshakeTimer = setTimeout(() => mine(() => { this.closed(`nothing at ${this.o.address} answered as OBS`); ws.close(); }), this.o.requestMs ?? 8000);
    ws.addEventListener('message', (e: { data: unknown }) => mine(() => {
      let m: { op?: unknown; d?: Json };
      try { m = JSON.parse(String(e.data)) as typeof m; } catch { return; }
      if (m && typeof m === 'object' && m.d && typeof m.d === 'object') this.message(Number(m.op), m.d);
    }));
    ws.addEventListener('close', (e: { code: number }) => mine(() => {
      if (e.code === AUTH_FAILED) {
        this.dropped('');
        this.say('refused', this.o.password ? 'OBS refused the password' : 'OBS asks for a password');
      } else this.closed(this.identified ? 'the connection to OBS closed' : `OBS isn't reachable at ${this.o.address} (is it open, with its WebSocket server on?)`);
    }));
    // A failed connection also fires `close`, which handles it.
    ws.addEventListener('error', () => {});
  }

  private message(op: number, d: Json) {
    if (op === 0) {
      const a = d.authentication as { salt?: unknown; challenge?: unknown } | undefined;
      const authentication = a ? obsAuth(this.o.password ?? '', String(a.salt), String(a.challenge)) : undefined;
      this.ws!.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: EVENTS, ...(authentication ? { authentication } : {}) } }));
    } else if (op === 2) {
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
      this.identified = true; this.startedBuffer = false;
      this.say('connected', '');
      void this.poll();
    } else if (op === 5) this.event(String(d.eventType), (d.eventData ?? {}) as Json);
    else if (op === 7) {
      const p = this.pending.get(String(d.requestId));
      if (!p) return;
      this.pending.delete(String(d.requestId)); clearTimeout(p.timer);
      const st = (d.requestStatus ?? {}) as { result?: unknown; code?: unknown; comment?: unknown };
      if (st.result === true) p.resolve((d.responseData ?? {}) as Json);
      else p.reject(new ObsError(`OBS refused ${String(d.requestType)}: ${text(st.comment) ?? `code ${String(st.code)}`}`, Number(st.code)));
    }
  }

  private event(type: string, d: Json) {
    if (type === 'ReplayBufferSaved') this.saved?.resolve(text(d.savedReplayPath) ?? '');
    else if (type === 'ReplayBufferStateChanged') void this.bufferChanged(d.outputActive === true);
    else if (type === 'CurrentProgramSceneChanged') this.s.scene = text(d.sceneName);
    else if (type === 'SceneListChanged') this.setScenes(d.scenes);
    this.o.onEvent?.(type, d);
  }

  /** OBS lists scenes from the bottom up. */
  private setScenes(v: unknown) {
    if (Array.isArray(v)) this.s.scenes = v.map((x) => text((x as Json | null)?.sceneName)).filter((x): x is string => x !== null).reverse();
  }

  /** The buffer started or stopped. A start takes the length set at that moment, which the last poll may not have seen. */
  private async bufferChanged(active: boolean) {
    const turn = ++this.bufferTurn; const ws = this.ws;
    if (!active) { this.setBuffer('stopped'); return; }
    let sec = this.s.bufferNextSec ?? this.s.bufferSec;
    try { sec = await this.lengthSet(); } catch { /* the poll notices a dead connection */ }
    if (this.ws !== ws || this.bufferTurn !== turn) return;
    this.s.bufferSec = sec; this.s.bufferNextSec = null;
    this.setBuffer('active');
  }

  /** What OBS's settings say now. A running buffer goes on with its own length, so for that one this is only the next. */
  private setLength(sec: number | null) {
    if (this.s.buffer !== 'active' || this.s.bufferSec === null || sec === null) { this.s.bufferSec = sec ?? this.s.bufferSec; this.s.bufferNextSec = null; return; }
    const next = sec === this.s.bufferSec ? null : sec;
    if (next !== null && next !== this.s.bufferNextSec) this.o.log(`OBS: the replay buffer still holds ${this.s.bufferSec} s. Stop and start it in OBS to use the new length, ${next} s`);
    this.s.bufferNextSec = next;
  }

  private async lengthSet(): Promise<number | null> {
    const mode = await this.profile('Output', 'Mode');
    const sec = Number(await this.profile(mode === 'Advanced' ? 'AdvOut' : 'SimpleOutput', 'RecRBTime'));
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  }

  private setBuffer(b: 'active' | 'stopped' | 'unavailable') {
    if (this.s.buffer === b) return;
    this.s.buffer = b;
    if (b === 'active') this.o.log(`OBS: the replay buffer is running${this.s.bufferSec === null ? '' : ` (it holds up to the last ${this.s.bufferSec} s)`}`);
    else this.o.log(`OBS: ${b === 'unavailable' ? BUFFER_OFF : 'the replay buffer is stopped, so no clips are saved'}`);
  }

  /** Reads what events don't tell (settings changes) every few seconds, which also notices a dead connection. */
  private async poll() {
    const ws = this.ws;
    try {
      const turn = this.bufferTurn;
      const sec = await this.lengthSet();
      const scenes = await this.request('GetSceneList');
      if (this.ws !== ws) return;
      this.s.scene = text(scenes.currentProgramSceneName); this.setScenes(scenes.scenes);
      let active: boolean | null = null;
      try { active = (await this.request('GetReplayBufferStatus')).outputActive === true; }
      catch (e) { if ((e as ObsError).code !== NOT_AVAILABLE) throw e; }
      if (this.ws !== ws) return;
      // A start or stop meanwhile has said it better than these answers.
      if (this.bufferTurn === turn) {
        this.setLength(sec);
        this.setBuffer(active === null ? 'unavailable' : active ? 'active' : 'stopped');
      }
      // Started once per connection: whoever stops it in OBS afterwards means it.
      if (active === false && !this.startedBuffer && this.o.startBuffer !== false) { this.o.log('OBS: starting the replay buffer'); await this.request('StartReplayBuffer'); }
      if (active !== null) this.startedBuffer = true;
    } catch (e) {
      if (this.ws !== ws) return;
      // Refusals (OBS is still loading, say) are asked again; no answer at all means the connection is dead.
      if ((e as ObsError).code === null) { this.closed((e as Error).message); ws?.close(); return; }
    }
    if (this.ws === ws && !this.stopped) this.pollTimer = setTimeout(() => void this.poll(), this.o.pollMs ?? 5000);
  }

  private async profile(parameterCategory: string, parameterName: string): Promise<string | null> {
    const r = await this.request('GetProfileParameter', { parameterCategory, parameterName });
    return text(r.parameterValue) ?? text(r.defaultParameterValue);
  }

  /** Forgets the connection: whatever waited on it fails. */
  private dropped(why: string) {
    this.ws = null; this.identified = false;
    for (const t of [this.pollTimer, this.handshakeTimer]) if (t) clearTimeout(t);
    this.pollTimer = this.handshakeTimer = null;
    const e = new ObsError(why || 'the connection to OBS closed');
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); }
    this.pending.clear();
    this.saved?.reject(e);
    Object.assign(this.s, { buffer: null, bufferSec: null, bufferNextSec: null, scene: null, scenes: [] });
  }

  private closed(why: string) {
    this.dropped(why);
    if (this.stopped) return;
    this.say('closed', why);
    this.retryTimer = setTimeout(() => this.connect(), this.o.retryMs ?? 5000);
  }

  /** Said once per change, not on every retry. */
  private say(state: ObsStatus['state'], note: string) {
    this.s.state = state; this.s.note = note;
    if (this.said === state + note) return;
    this.said = state + note;
    this.o.log(`OBS: ${state === 'connected' ? `connected (${this.o.address})` : state === 'refused' ? `${note}: set it again to connect` : `${note}; trying again until it answers`}`);
  }
}

const BUFFER_OFF = 'the replay buffer is turned off. Turn it on in OBS under Settings > Output > Replay Buffer';
