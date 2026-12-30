// The spectator's control API: a small HTTP server on this PC that screens (the control room, a phone remote, later
// overlays) and scripts use to see the session and send it the same commands the terminal takes. Node's own http, no
// framework. Phone access is an opt-in second listener with separate credentials and short-lived pairing.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Portrait, PortraitSize, PortraitSource } from './portraits.js';
import { MAX_RENDER, RenderError, type HeroRenders } from './renders.js';
import { hidePaths } from './report.js';
import { RemoteSessions, type RemoteGuest, type RemoteTransport } from './remoteSessions.js';
import { startRemoteTunnel, TUNNEL_HOST, type RemoteTunnel, type TunnelFactory } from './tunnel.js';

/** What the server asks the session for. */
export interface ControlHandlers {
  /** A snapshot of the session, as JSON. It holds telemetry ahead of the picture: for staff screens only. */
  state(): unknown;
  /** Runs one command line in the terminal's language (`:take 3`, `:pause`, …) and returns what it answered. */
  command(line: string): string[];
  /** Connects OBS (`address` null disconnects it); throws what's wrong with the input. Only the PC's own screen can ask. */
  obs?(login: { address: string | null; password: string | null }): void;
  /** The still of a clip (clips.ts), as a JPEG. Host only. */
  clipPicture?(id: number): Buffer | null;
  /** Makes in OBS what a broadcast needs (obsSetup.ts); an empty login uses the one kept, or this PC's own OBS. Host only. */
  obsSetup?(login: { address: string | null; password: string | null }): Promise<unknown>;
  /** What the stream overlay draws (overlay.ts): only what the picture has already reached, since it goes on stream. */
  overlay?(): unknown;
  /** The match setup (show.ts): team names, logos, series score. `set` throws what's wrong with it. Host only. */
  show?: { get(): unknown; set(body: unknown): void };
  /** The setup as the overlay's page gets it, with what only the scene on stream needs; `show.get` when unset. */
  overlayShow?(): unknown;
  /** One finished game with its story and builds, for the match report; null for the match last shown. */
  report?(game: number | null): unknown;
  /** The pre-show check (check.ts). */
  check?(): Promise<unknown>;
  /** What the replay scene's page draws after `after`, once there is something new (replayPage.ts); null when too many ask. */
  replay?(after: string): Promise<unknown>;
  /** What the caster page draws: only what the picture has reached (room.ts). */
  caster?(): unknown;
  /** The match just shown, and the list of finished games (room.ts). `set` throws what's wrong. Host only. */
  game?: { get(): unknown; set(body: unknown): void };
  /** Puts a full-screen scene or the live match on stream (room.ts); throws what's wrong with it. Host only. */
  scene?(body: unknown): unknown;
}

export interface ControlOptions {
  /** Port on 127.0.0.1; 0 takes any free one (tests). */
  port: number;
  /** The bearer token clients send; a fresh random one per run when unset. */
  token?: string;
  /**
   * The stream overlay's own key, which reads `/api/overlay` and nothing else: it sits in OBS's settings, so it mustn't
   * drive the camera or see ahead of the picture. A fresh random one per run when unset.
   */
  overlayKey?: string;
  handlers: ControlHandlers;
  /** How often connected screens get the state (ms). */
  statePushMs?: number;
  /** The folder of the control room page (`CONTROL_ROOM`); null or unset serves no page. */
  pages?: string | null;
  /** Hero portraits for the page (`portraits.ts`); null or unset serves none, and the page shows letters instead. */
  portraits?: PortraitSource | null;
  /** The folder of large hero pictures (renders.ts), for the control room's Hero pictures; unset has none. */
  renders?: Pick<HeroRenders, 'list' | 'save' | 'remove' | 'open'> | null;
  /** Ability and item icons for the overlay's player card, by live-events ID; unset serves none. */
  icons?: (id: number) => Promise<Portrait | null>;
  /** The overlay's minimap picture; unset serves none. */
  map?: () => Promise<Portrait | null>;
  tunnelFactory?: TunnelFactory;
}

/**
 * The control room page's files: at `web/control` in the repository (the same from `src` and from `dist`), or where
 * `OBSERVER_CONTROL_PAGES` says (the desktop app, whose observer.exe is one file).
 */
export const CONTROL_ROOM = process.env.OBSERVER_CONTROL_PAGES?.trim() || fileURLToPath(new URL('../../web/control/', import.meta.url));
/** The control room's address, with the token after `#`, which the browser keeps to itself. */
export const controlRoomUrl = (serverUrl: string, token: string) => `${serverUrl}/#token=${token}`;
/** The stream overlay's address, for a browser source in OBS on this PC. */
export const overlayUrl = (serverUrl: string, key: string) => `${serverUrl}/overlay#key=${key}`;
/** The replay scene's page (replayPage.ts), which the observer puts in OBS itself. */
const replayUrl = (serverUrl: string, key: string) => `${serverUrl}/overlay/replay#key=${key}`;
/** The page's files: what each path serves. Nothing else in the folder is served. */
const PAGES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/qr.js': { file: 'qr.js', type: 'text/javascript; charset=utf-8' },
  '/fresh.js': { file: 'fresh.js', type: 'text/javascript; charset=utf-8' },
  '/auto.js': { file: 'auto.js', type: 'text/javascript; charset=utf-8' },
  '/look.js': { file: 'look.js', type: 'text/javascript; charset=utf-8' },
  '/report.js': { file: 'report.js', type: 'text/javascript; charset=utf-8' },
  '/report.css': { file: 'report.css', type: 'text/css; charset=utf-8' },
  '/tour.js': { file: 'tour.js', type: 'text/javascript; charset=utf-8' },
  '/heroes.js': { file: 'heroes.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/overlay': { file: 'overlay.html', type: 'text/html; charset=utf-8' },
  '/overlay.js': { file: 'overlay.js', type: 'text/javascript; charset=utf-8' },
  '/overlay.css': { file: 'overlay.css', type: 'text/css; charset=utf-8' },
  '/overlay/replay': { file: 'replay.html', type: 'text/html; charset=utf-8' },
  '/overlay/replay.js': { file: 'replay.js', type: 'text/javascript; charset=utf-8' },
  '/overlay/replay.css': { file: 'replay.css', type: 'text/css; charset=utf-8' },
  '/caster': { file: 'caster.html', type: 'text/html; charset=utf-8' },
  '/caster.js': { file: 'caster.js', type: 'text/javascript; charset=utf-8' },
  '/caster.css': { file: 'caster.css', type: 'text/css; charset=utf-8' },
  '/scenes.js': { file: 'scenes.js', type: 'text/javascript; charset=utf-8' },
  '/scenes.css': { file: 'scenes.css', type: 'text/css; charset=utf-8' },
};
/** Which page files a server has: another after an update, the same after a restart. A page left open loads itself again by it (fresh.js). */
function pagesId(dir: string): string {
  const all = createHash('sha256');
  for (const { file } of Object.values(PAGES)) {
    all.update(`${file}\0`);
    try { all.update(readFileSync(join(dir, file))); } catch { /* a missing file counts as an empty one */ }
  }
  return all.digest('base64url').slice(0, 16);
}
/** The page loads only its own files and talks only to this server. */
const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** A hero's portrait: `/hero/<hero id>/icon`, `card`, `gloat` or `render`. */
const PORTRAIT_PATH = /^\/hero\/(\d{1,4})\/(icon|card|gloat|render)$/;

/** A clip's still: `/api/obs/clips/<clip number>/picture`. */
const CLIP_PICTURE = /^\/api\/obs\/clips\/(\d{1,6})\/picture$/;

/** One hero's large picture: `/api/renders/<hero id>`, and `/remove` after it. */
const RENDER_PATH = /^\/api\/renders\/(\d{1,4})(\/remove)?$/;

/** An ability's or item's icon: `/icon/<id>`. */
const ICON_PATH = /^\/icon\/(\d{1,10})$/;

/** The desktop API stays local even when the separate phone listener is enabled. */
export const CONTROL_HOST = '127.0.0.1';
/** Command bodies are a line of text; anything longer is refused. */
const MAX_BODY = 4096;
/** The match setup's, which holds two logos. */
const MAX_SHOW_BODY = 1 << 22;
const MAX_LINE = 200;
/** How long a join code (and the invite link carrying it) lets people ask to join. The host still approves each one. */
const JOIN_CODE_MS = 30 * 60_000;
/** Event streams open at once; more are refused (a screen that reconnects in a loop can't pile them up). */
const MAX_STREAMS = 8;
/** A stream that stops reading falls this far behind (bytes) before it's dropped. */
const MAX_BACKLOG = 1 << 20;

/** Only private IPv4 LANs are offered; no public interfaces or DNS names. */
export function privateAddress(address: string): boolean {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
}

function lanAddresses(): string[] {
  // Virtual adapters (WSL, Hyper-V, VMs) go last: a phone on the Wi-Fi usually can't reach them.
  const virtual = (name: string) => Number(/vEthernet|WSL|Hyper-V|VirtualBox|VMware|docker/i.test(name));
  return [...new Set(Object.entries(networkInterfaces()).sort(([a], [b]) => virtual(a) - virtual(b)).flatMap(([, rows]) =>
    (rows ?? []).filter((r) => r.family === 'IPv4' && !r.internal && privateAddress(r.address)).map((r) => r.address)))];
}

/**
 * The control API. Every request needs `Authorization: Bearer <token>`; requests naming another host (DNS rebinding) or
 * coming from another site's page (an `Origin` that isn't this server) are refused, and there are no CORS headers, so a
 * web page elsewhere can't drive the camera through the browser.
 *
 * - `GET /api/state`: the session snapshot (`ControlHandlers.state`).
 * - `POST /api/command` with JSON `{"line": ":take 3"}`: runs it, answers `{"replies": [...]}`.
 * - `GET /api/events`: server-sent events, `state` every `statePushMs` and `log` for each line the run prints.
 * - `GET /`: the control room page (`pages`). It holds no data and needs no token: it reads the token from the address's
 *   `#token=` part, which the browser never sends to a server, and sends it with each request.
 * - `GET /overlay`: the stream overlay's page, for OBS on this PC, and `GET /api/overlay` what it draws. That takes the
 *   overlay's own key instead of the token, and the key opens nothing else. `GET /api/overlay/link`: its address (token).
 * - `GET /overlay/replay` and `GET /api/overlay/replay?after=<version>` (the overlay's key): the replay scene's page.
 * - `GET /caster` and `GET /api/caster`: the casters' page and what it draws, with a key of its own that opens nothing else. It
 *   also works over the remote listeners while the host has them on. `GET /api/caster/link` (token, this PC only): its addresses.
 * - `POST /api/check` (token, this PC only): the pre-show check, check.ts.
 * - `GET /api/overlay/show` (the overlay's key), `GET` and `POST /api/show` (token, this PC only): the match setup, show.ts.
 * - `GET` and `POST /api/game` (token, this PC only): the match just shown, and the list of finished games, room.ts.
 * - `POST /api/scene` (token, this PC only): the full-screen scene on stream, room.ts.
 * - `GET /icon/<id>`: an ability's or item's icon (`icons`), without the token like the portraits below; this PC only.
 * - `GET /map`: the minimap's picture (`map`), the same way.
 * - `GET /hero/<id>/icon|card|gloat|render`: a hero's portrait (`portraits`), also without the token. An `<img>` can't send one, and
 *   a portrait is the same public art for everyone.
 */
export class ControlServer {
  readonly token: string;
  private readonly overlayKey: string;
  /** The caster page's: it is given to people elsewhere, so it reads `/api/caster` and nothing else. New with every run. */
  private readonly casterKey = randomBytes(24).toString('base64url');
  private server: Server | null = null;
  private streams = new Set<ServerResponse>();
  /** Answers to remote screens: guests get file names, never this PC's folders. */
  private remoteAnswers = new WeakSet<ServerResponse>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private boundPort = 0;
  private remote: Server | null = null;
  private remoteHosts: string[] = [];
  private internet: Server | null = null;
  private tunnel: RemoteTunnel | null = null;
  private internetError = '';
  private guests = new RemoteSessions();
  /** The host lets the guest with camera control play the newest clip on stream. Off again once sharing stops. */
  private phoneReplays = false;
  private logSequence = 0;
  private logs: Array<{ seq: number; at: number; line: string }> = [];
  private pairCode = '';
  private pairUntil = 0;
  private pairAttempts = 0;
  private remoteBusy = false;
  private stopping = false;

  private remoteInfo() {
    return { enabled: this.remote !== null, urls: this.remoteHosts.map((h) => `http://${h}`),
      internetEnabled: this.tunnel !== null, internetUrl: this.tunnel?.url ?? null, internetError: this.internetError,
      code: this.pairCode, expiresAt: this.pairUntil, replays: this.phoneReplays, ...this.guests.view() };
  }

  private guestView(guest: RemoteGuest) { return { ...this.guests.view(guest), replays: this.phoneReplays }; }

  private renewPairing() {
    this.pairCode = String(randomInt(10000000, 100000000));
    this.pairUntil = Date.now() + JOIN_CODE_MS; this.pairAttempts = 0;
  }

  /** Turning on the second kind of access keeps a join code the host may already have shared. */
  private ensurePairing() {
    if (!this.pairCode || Date.now() > this.pairUntil || this.pairAttempts >= 10) this.renewPairing();
  }

  private async enableInternet() {
    if (this.tunnel) return;
    this.internetError = '';
    const server = createServer((req, res) => {
      try { this.handle(req, res, 'internet'); } catch { this.json(res, 500, { error: 'remote error' }); }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, CONTROL_HOST, () => { server.off('error', reject); resolve(); });
    });
    this.internet = server;
    let exited = false;
    try {
      this.tunnel = await (this.o.tunnelFactory ?? startRemoteTunnel)((server.address() as AddressInfo).port, () => {
        exited = true;
        this.internetError = 'Internet link disconnected. Create a new link and invite people again.';
        void this.disableInternet();
      });
      if (this.stopping || exited || this.internet !== server) { await this.disableInternet(); return; }
      this.ensurePairing();
    } catch (e) { await this.disableInternet(); throw e; }
  }

  private async disableInternet() {
    const tunnel = this.tunnel; this.tunnel = null;
    const server = this.internet; this.internet = null;
    this.guests.clear('internet');
    if (!this.remote) { this.pairCode = ''; this.pairUntil = 0; this.phoneReplays = false; }
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await tunnel?.stop();
  }

  private async enableRemote() {
    if (this.remote) return;
    const addresses = lanAddresses();
    if (!addresses.length) throw new Error('Connect this PC to a private Wi-Fi or Ethernet network first.');
    const server = createServer((req, res) => {
      try { this.handle(req, res, 'lan'); } catch { this.json(res, 500, { error: 'remote error' }); }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', () => { server.off('error', reject); resolve(); });
    });
    this.remote = server;
    if (this.stopping) { await this.disableRemote(); return; }
    const port = (server.address() as AddressInfo).port;
    this.remoteHosts = addresses.map((a) => `${a}:${port}`);
    this.ensurePairing();
  }

  private async disableRemote() {
    const server = this.remote; this.remote = null;
    this.remoteHosts = []; this.pairCode = ''; this.pairUntil = 0;
    this.guests.clear();
    await this.disableInternet();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async manageRemote(req: IncomingMessage, res: ServerResponse, internet = false) {
    if (req.method === 'GET') return this.json(res, 200, this.remoteInfo());
    if (req.method !== 'POST' && req.method !== 'DELETE') return this.json(res, 405, { error: 'use GET, POST or DELETE' });
    if (this.remoteBusy || this.stopping) return this.json(res, 409, { error: 'Phone remote is changing; try again.' });
    this.remoteBusy = true;
    try {
      if (req.method === 'POST') { if (internet) await this.enableInternet(); else await this.enableRemote(); }
      else { if (internet) await this.disableInternet(); else await this.disableRemote(); }
      this.json(res, 200, this.remoteInfo());
    } catch (e) { this.json(res, 500, { error: (e as Error).message }); }
    finally { this.remoteBusy = false; }
  }

  private readonly pagesId: string | null;

  constructor(private o: ControlOptions) {
    this.pagesId = o.pages ? pagesId(o.pages) : null;
    this.token = o.token ?? randomBytes(24).toString('base64url');
    if (this.token.length < 16) throw new Error('control token: at least 16 characters');
    this.overlayKey = o.overlayKey ?? randomBytes(24).toString('base64url');
    if (this.overlayKey.length < 16 || this.overlayKey === this.token) throw new Error('overlay key: at least 16 characters, and not the control token');
  }

  get port(): number { return this.boundPort; }
  get url(): string { return `http://${CONTROL_HOST}:${this.boundPort}`; }
  get replayUrl(): string { return replayUrl(this.url, this.overlayKey); }
  get overlayUrl(): string { return overlayUrl(this.url, this.overlayKey); }
  /** The control room's address, with the token after `#`, which the browser keeps to itself. */
  get roomUrl(): string { return controlRoomUrl(this.url, this.token); }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      try { this.handle(req, res); } catch (e) { this.json(res, 500, { error: (e as Error).message }); }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.o.port, CONTROL_HOST, () => { server.off('error', reject); resolve(); });
    });
    this.server = server;
    this.boundPort = (server.address() as AddressInfo).port;
    this.timer = setInterval(() => { if (this.streams.size) this.push('state', this.safeState()); }, this.o.statePushMs ?? 1000);
    return this.url;
  }

  /** A line the run printed, to every connected screen. */
  log(line: string) {
    this.logs.push({ seq: ++this.logSequence, at: Date.now(), line });
    if (this.logs.length > 200) this.logs.shift();
    if (this.streams.size) this.push('log', { at: Date.now(), line });
  }

  /** A match ended and this server goes on: its guests and its log lines go. */
  async endMatch() { this.logs = []; await this.disableRemote(); }

  async stop() {
    this.stopping = true;
    await this.disableRemote();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.streams) s.end();
    this.streams.clear();
    const server = this.server; this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handle(req: IncomingMessage, res: ServerResponse, remote?: RemoteTransport) {
    if (remote) this.remoteAnswers.add(res);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (this.pagesId) res.setHeader('X-Castlock-Pages', this.pagesId);
    const local = remote === 'internet' ? [TUNNEL_HOST] : remote ? this.remoteHosts : [`${CONTROL_HOST}:${this.boundPort}`, `localhost:${this.boundPort}`];
    const peer = req.socket.remoteAddress ?? '';
    if (remote === 'internet' && peer !== CONTROL_HOST) return this.json(res, 403, { error: 'local tunnel only' });
    if (remote === 'lan' && peer !== CONTROL_HOST && !privateAddress(peer)) return this.json(res, 403, { error: 'private network only' });
    if (!local.includes(req.headers.host ?? '')) return this.json(res, 403, { error: 'wrong host' });
    const origin = req.headers.origin;
    const origins = remote === 'internet' ? [this.tunnel?.url] : local.map((h) => `http://${h}`);
    if (origin !== undefined && !origins.includes(origin)) return this.json(res, 403, { error: 'requests from other sites are refused' });
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    if (remote && (path.startsWith('/api/remote') || path === '/api/internet' || path === '/api/participants' || path.startsWith('/api/obs') || path === '/api/show' || path === '/api/game' || path === '/api/report' || path.startsWith('/api/renders') || path === '/api/scene' || path === '/api/check' || path.startsWith('/overlay') || path.startsWith('/icon/') || path === '/map' || path.startsWith('/api/overlay'))) return this.json(res, 403, { error: 'Only the host PC can change this.' });
    if (remote && path === '/api/pair' && req.method === 'POST') {
      if (Date.now() > this.pairUntil || this.pairAttempts >= 10) return this.json(res, 429, { error: 'Join code expired or locked. Ask the host for a new code.' });
      if (!this.pairCode || req.headers.authorization !== `Bearer ${this.pairCode}`) { this.pairAttempts++; return this.json(res, 401, { error: 'Incorrect pairing code.' }); }
      return this.readJson(req, res, (body) => {
        if (this.stopping || (remote === 'internet' ? !this.tunnel : !this.remote)) return this.json(res, 403, { error: 'Remote access is off.' });
        if (Date.now() > this.pairUntil || this.pairAttempts >= 10 || req.headers.authorization !== `Bearer ${this.pairCode}`) return this.json(res, 403, { error: 'Join code changed or expired. Ask the host for a new code.' });
        try {
          const guest = this.guests.join(body.name, remote);
          this.json(res, 202, { token: guest.token, id: guest.id, approved: false });
        } catch (e) { this.json(res, 400, { error: (e as Error).message }); }
      });
    }
    const page = PAGES[path];
    if (page && this.o.pages && req.method === 'GET') return this.page(res, this.o.pages, page);
    const hero = PORTRAIT_PATH.exec(path);
    if (hero && req.method === 'GET') {
      const source = this.o.portraits;
      return this.picture(res, source ? source(Number(hero[1]), hero[2] as PortraitSize) : null, `portrait for hero ${hero[1]}`, hero[2] === 'render' ? req.headers['if-none-match'] ?? '' : null);
    }
    const icon = ICON_PATH.exec(path);
    if (icon && req.method === 'GET') return this.picture(res, this.o.icons?.(Number(icon[1])) ?? null, `icon ${icon[1]}`);
    if (path === '/map' && req.method === 'GET') return this.picture(res, this.o.map?.() ?? null, 'map');
    if (path === '/api/overlay' && this.o.handlers.overlay) {
      if (req.method !== 'GET') return this.json(res, 405, { error: `not with ${req.method}` });
      if (!this.authorized(req.headers.authorization, this.overlayKey)) return this.json(res, 401, { error: "send the overlay's key" });
      return this.json(res, 200, this.o.handlers.overlay());
    }
    if (path === '/api/overlay/show' && this.o.handlers.show) {
      if (req.method !== 'GET') return this.json(res, 405, { error: `not with ${req.method}` });
      if (!this.authorized(req.headers.authorization, this.overlayKey)) return this.json(res, 401, { error: "send the overlay's key" });
      return this.json(res, 200, (this.o.handlers.overlayShow ?? this.o.handlers.show.get)());
    }
    if (path === '/api/overlay/replay' && this.o.handlers.replay) {
      if (req.method !== 'GET') return this.json(res, 405, { error: `not with ${req.method}` });
      if (!this.authorized(req.headers.authorization, this.overlayKey)) return this.json(res, 401, { error: "send the overlay's key" });
      this.o.handlers.replay(new URL(req.url ?? '/', 'http://localhost').searchParams.get('after') ?? '').then(
        (next) => { if (!res.destroyed) this.json(res, next ? 200 : 503, next ?? { error: 'too many pages ask' }); },
        () => { if (!res.destroyed) this.json(res, 500, { error: 'no answer' }); });
      return;
    }
    if (path === '/api/caster' && this.o.handlers.caster) {
      if (req.method !== 'GET') return this.json(res, 405, { error: `not with ${req.method}` });
      if (!this.authorized(req.headers.authorization, this.casterKey)) return this.json(res, 401, { error: "send the caster page's key" });
      return this.json(res, 200, this.o.handlers.caster());
    }
    const guest = remote ? this.guests.authenticate(req.headers.authorization, remote) : null;
    if (remote ? !guest : !this.authorized(req.headers.authorization, this.token)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return this.json(res, 401, { error: 'send the token the spectator printed: Authorization: Bearer <token>' });
    }
    if (guest && path === '/api/session' && req.method === 'GET') {
      this.guests.heartbeat(guest);
      return this.json(res, 200, this.guestView(guest));
    }
    if (guest && path === '/api/leave' && req.method === 'POST') {
      this.guests.remove(guest.id); return this.json(res, 200, { left: true });
    }
    if (guest && !guest.approved) return this.json(res, 403, { error: 'Waiting for host approval.' });
    if (!remote && (path === '/api/remote' || path === '/api/internet')) { void this.manageRemote(req, res, path === '/api/internet'); return; }
    if (!remote && path === '/api/overlay/link' && this.o.handlers.overlay && req.method === 'GET') return this.json(res, 200, { url: this.overlayUrl });
    if (path === '/api/caster/link' && this.o.handlers.caster) {
      if (remote) return this.json(res, 403, { error: 'Only the host PC can change this.' });
      if (req.method !== 'GET') return this.json(res, 405, { error: `not with ${req.method}` });
      const page = (base: string) => `${base}/caster#key=${this.casterKey}`;
      return this.json(res, 200, { url: page(this.url), internet: this.tunnel ? page(this.tunnel.url) : null, wifi: this.remoteHosts.map((h) => page(`http://${h}`)) });
    }
    const kept = path === '/api/show' ? this.o.handlers.show : path === '/api/game' ? this.o.handlers.game : undefined;
    if (!remote && kept) {
      if (req.method === 'GET') return this.json(res, 200, kept.get());
      if (req.method !== 'POST') return this.json(res, 405, { error: `not with ${req.method}` });
      return this.readJson(req, res, (body) => {
        try { kept.set(body); this.json(res, 200, kept.get()); } catch (e) { this.json(res, 400, { error: (e as Error).message }); }
      }, MAX_SHOW_BODY);
    }
    if (!remote && path === '/api/report' && this.o.handlers.report) {
      if (req.method !== 'GET') return this.json(res, 405, { error: `not with ${req.method}` });
      const game = new URL(req.url ?? '/', 'http://localhost').searchParams.get('game');
      try { return this.json(res, 200, this.o.handlers.report(game === null ? null : Number(game))); } catch (e) { return this.json(res, 404, { error: (e as Error).message }); }
    }
    if (!remote && path === '/api/check' && this.o.handlers.check) {
      if (req.method !== 'POST') return this.json(res, 405, { error: `not with ${req.method}` });
      this.o.handlers.check().then((items) => { if (!res.destroyed) this.json(res, 200, { items }); },
        (e: Error) => { if (!res.destroyed) this.json(res, 500, { error: `The check did not finish: ${e.message}` }); });
      return;
    }
    const scene = this.o.handlers.scene;
    if (!remote && path === '/api/scene' && scene) {
      if (req.method !== 'POST') return this.json(res, 405, { error: `not with ${req.method}` });
      return this.readJson(req, res, (body) => {
        try { this.json(res, 200, scene(body)); } catch (e) { this.json(res, 400, { error: (e as Error).message }); }
      });
    }
    if (!remote && path === '/api/remote/renew' && req.method === 'POST') { this.renewPairing(); return this.json(res, 200, this.remoteInfo()); }
    if (!remote && path === '/api/remote/replays' && req.method === 'POST') return this.readJson(req, res, ({ on }) => {
      if (typeof on !== 'boolean') return this.json(res, 400, { error: 'send {"on": true} or {"on": false}' });
      if (on && !this.remote && !this.tunnel) return this.json(res, 409, { error: 'Open the remote room first.' });
      this.phoneReplays = on; this.json(res, 200, this.remoteInfo());
    });
    if (!remote && path === '/api/participants' && req.method === 'POST') return this.readJson(req, res, (body) => {
      try { this.guests.manage(String(body.id ?? ''), String(body.action)); this.json(res, 200, this.remoteInfo()); }
      catch (e) { this.json(res, 400, { error: (e as Error).message }); }
    });
    if (!remote && path.startsWith('/api/renders')) return this.renders(req, res, path);
    if (!remote && path === '/api/obs' && req.method === 'POST') return this.readJson(req, res, ({ address, password }) => {
      if (!this.o.handlers.obs) return this.json(res, 404, { error: 'not found' });
      if ((address !== null && typeof address !== 'string') || (password !== undefined && typeof password !== 'string')) return this.json(res, 400, { error: 'send {"address": "host:port", "password": "…"}, or "address": null to disconnect' });
      try { this.o.handlers.obs({ address, password: password ?? null }); this.json(res, 200, { ok: true }); }
      catch (e) { this.json(res, 400, { error: (e as Error).message }); }
    });
    const still = remote ? null : CLIP_PICTURE.exec(path);
    if (still && req.method === 'GET') {
      const body = this.o.handlers.clipPicture?.(Number(still[1])) ?? null;
      // Clip numbers start again with each match, so the browser keeps none.
      return this.picture(res, Promise.resolve(body && { type: 'image/jpeg', body }), `picture for clip ${still[1]}`, '');
    }
    if (!remote && path === '/api/obs/setup' && this.o.handlers.obsSetup) {
      if (req.method !== 'POST') return this.json(res, 405, { error: `not with ${req.method}` });
      return this.readJson(req, res, ({ address, password }) => {
        if ((address !== undefined && typeof address !== 'string') || (password !== undefined && typeof password !== 'string')) return this.json(res, 400, { error: 'send {} or {"address": "host:port", "password": "…"}' });
        this.o.handlers.obsSetup!({ address: address || null, password: password || null }).then((r) => { if (!res.destroyed) this.json(res, 200, r); },
          (e: Error) => { if (!res.destroyed) this.json(res, 400, { error: e.message }); });
      });
    }
    if (guest && path === '/api/control/request' && req.method === 'POST') {
      this.guests.requestControl(guest); return this.json(res, 200, this.guestView(guest));
    }
    if (guest && path === '/api/poll' && req.method === 'GET') {
      this.guests.heartbeat(guest);
      const after = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('after') ?? 0);
      return this.json(res, 200, { session: this.guestView(guest), state: this.safeState(),
        logs: this.logs.filter((l) => l.seq > after), cursor: this.logSequence });
    }
    if (path === '/api/state' && req.method === 'GET') return this.json(res, 200, this.safeState());
    if (path === '/api/events' && req.method === 'GET') return remote ? this.json(res, 405, { error: 'Remote screens use /api/poll.' }) : this.openStream(res);
    if (path === '/api/command' && req.method === 'POST') return this.command(req, res, guest);
    if (path === '/api/state' || path === '/api/events' || path === '/api/command') return this.json(res, 405, { error: `not with ${req.method}` });
    return this.json(res, 404, { error: 'not found' });
  }

  private authorized(header: string | undefined, token: string): boolean {
    const m = /^Bearer (\S+)$/.exec(header ?? '');
    if (!m) return false;
    const got = Buffer.from(m[1]!); const want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private readJson(req: IncomingMessage, res: ServerResponse, action: (body: Record<string, unknown>) => void, max = MAX_BODY) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return this.json(res, 415, { error: 'send JSON: {"line": ":take 3"}' });
    let body = ''; let size = 0; let over = false;
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      size += Buffer.byteLength(c);
      if (size > max) { over = true; return; }
      body += c;
    });
    req.on('end', () => {
      if (over) return this.json(res, 413, { error: `at most ${max} bytes` });
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { return this.json(res, 400, { error: 'not JSON' }); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return this.json(res, 400, { error: 'send a JSON object' });
      action(parsed as Record<string, unknown>);
    });
  }

  private command(req: IncomingMessage, res: ServerResponse, guest: RemoteGuest | null) {
    this.readJson(req, res, (body) => {
      const line = body.line;
      if (typeof line !== 'string' || line.length > MAX_LINE || /[\r\n]/.test(line)) return this.json(res, 400, { error: `"line": one line of text, at most ${MAX_LINE} characters` });
      const quiet = /^:(status|roster|help)$/.test(line.trim());
      if (guest) {
        if (this.guests.authenticate(req.headers.authorization, guest.transport) !== guest || !guest.approved) return this.json(res, 403, { error: 'Access was revoked.' });
        const replay = /^:replay (last|back)$/.test(line.trim());
        if (replay && !this.phoneReplays) return this.json(res, 403, { error: 'The host has not allowed replays from here.' });
        if (!replay && !/^:(take|cue|pause|resume|lock|unlock|release|overview|frame|mark|cuts|stay|clip|status|roster|help)(\s|$)/.test(line.trim())) return this.json(res, 403, { error: 'This command is host-only.' });
        if (!quiet && !this.guests.canControl(guest, body.epoch)) return this.json(res, 403, { error: 'Ask the host for camera control.' });
        // Clips, replays, scenes and the overlay don't move the camera, so a guest who has it keeps it.
      } else if (!quiet && !/^:(clips?|replay|reel|scene|overlay|gamehud)(\s|$)/.test(line.trim())) this.guests.takeBack();
      try { this.json(res, 200, { replies: this.o.handlers.command(line.trim()) }); } catch (e) { this.json(res, 500, { error: (e as Error).message }); }
    });
  }

  private openStream(res: ServerResponse) {
    if (this.streams.size >= MAX_STREAMS) return this.json(res, 503, { error: `at most ${MAX_STREAMS} event streams at once` });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    this.streams.add(res);
    res.on('close', () => { this.streams.delete(res); });
    this.write(res, 'state', this.safeState());
  }

  private page(res: ServerResponse, dir: string, p: { file: string; type: string }) {
    let body: Buffer;
    try { body = readFileSync(join(dir, p.file)); } catch { return this.json(res, 404, { error: `the control room page is missing (${p.file})` }); }
    res.writeHead(200, { 'Content-Type': p.type, 'Content-Security-Policy': PAGE_POLICY, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    res.end(body);
  }

  /** The Hero pictures screen: what is there, one more, one less, or the folder itself. */
  private renders(req: IncomingMessage, res: ServerResponse, path: string) {
    const { renders } = this.o; const one = RENDER_PATH.exec(path);
    if (!renders || (path !== '/api/renders' && path !== '/api/renders/open' && !one)) return this.json(res, 404, { error: 'not found' });
    if (req.method !== (path === '/api/renders' ? 'GET' : 'POST')) return this.json(res, 405, { error: `not with ${req.method}` });
    const answer = (work: Promise<unknown>) => work.then(async () => { const list = await renders.list(); if (!res.destroyed) this.json(res, 200, list); }, (e: Error) => {
      if (!res.destroyed) this.json(res, e instanceof RenderError ? e.status : 500, { error: e instanceof RenderError ? e.message : `The picture folder could not be changed: ${e.message}` });
    }).catch((e: Error) => { if (!res.destroyed && !res.headersSent) this.json(res, e instanceof RenderError ? e.status : 500, { error: e.message }); });
    if (path === '/api/renders') return void answer(Promise.resolve());
    if (path === '/api/renders/open') return void answer(renders.open());
    if (one![2]) return void answer(renders.remove(Number(one![1])));
    // A picture's own type: a page elsewhere can't send one without asking first, which is refused.
    if (!/^image\/(png|webp|jpeg)$/i.test(req.headers['content-type'] ?? '')) return this.json(res, 415, { error: 'send a PNG, WebP or JPEG picture' });
    const parts: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_RENDER) parts.push(c); else parts.length = 0; });
    req.on('end', () => {
      if (size > MAX_RENDER) return this.json(res, 413, { error: 'That picture is over 12 MB.' });
      void answer(renders.save(Number(one![1]), Buffer.concat(parts), new URL(req.url ?? '/', 'http://localhost').searchParams.get('replace') === '1'));
    });
  }

  /** `known`: the version the browser has, for a picture that can change while the page is open; null for one that can't. */
  private picture(res: ServerResponse, from: Promise<Portrait | null> | null, what: string, known: string | null = null) {
    if (!from) return this.json(res, 404, { error: 'no pictures on this server' });
    from.then((p) => {
      if (!p) return this.json(res, 404, { error: `no ${what}` });
      if (res.headersSent) return;
      const tag = known === null ? null : `"${createHash('sha1').update(p.body).digest('base64url')}"`;
      if (tag) { res.setHeader('ETag', tag); if (known === tag) { res.writeHead(304, { 'Cache-Control': 'private, no-cache' }); return res.end(); } }
      // The browser keeps it for the run, so a log full of heroes doesn't ask again for each line.
      res.writeHead(200, {
        'Content-Type': p.type, 'Content-Length': p.body.length, 'Cache-Control': tag ? 'private, no-cache' : 'private, max-age=86400',
        'Content-Security-Policy': "default-src 'none'",
      });
      res.end(p.body);
    }, (e: unknown) => this.json(res, 502, { error: (e as Error).message }));
  }

  private safeState(): unknown {
    try { return this.o.handlers.state(); } catch (e) { return { error: (e as Error).message }; }
  }

  private push(event: string, data: unknown) { for (const s of this.streams) this.write(s, event, data); }

  private write(s: ServerResponse, event: string, data: unknown) {
    if (s.writableLength > MAX_BACKLOG) { s.destroy(); this.streams.delete(s); return; }
    s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private json(res: ServerResponse, status: number, body: unknown) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body, this.remoteAnswers.has(res) ? (_key, v: unknown) => typeof v === 'string' ? hidePaths(v) : v : undefined));
  }
}
