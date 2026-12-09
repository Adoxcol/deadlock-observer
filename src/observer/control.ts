// The spectator's control API: a small HTTP server on this PC that screens (the control room, a phone remote, later
// overlays) and scripts use to see the session and send it the same commands the terminal takes. Node's own http, no
// framework. It never listens beyond this PC: a phone remote comes later, with pairing (docs/OBSERVER.md §7).

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PortraitSize, PortraitSource } from './portraits.js';

/** What the server asks the session for. */
export interface ControlHandlers {
  /** A snapshot of the session, as JSON. It holds telemetry ahead of the picture: for staff screens only. */
  state(): unknown;
  /** Runs one command line in the terminal's language (`:take 3`, `:pause`, …) and returns what it answered. */
  command(line: string): string[];
}

export interface ControlOptions {
  /** Port on 127.0.0.1; 0 takes any free one (tests). */
  port: number;
  /** The bearer token clients send; a fresh random one per run when unset. */
  token?: string;
  handlers: ControlHandlers;
  /** How often connected screens get the state (ms). */
  statePushMs?: number;
  /** The folder of the control room page (`CONTROL_ROOM`); null or unset serves no page. */
  pages?: string | null;
  /** Hero portraits for the page (`portraits.ts`); null or unset serves none, and the page shows letters instead. */
  portraits?: PortraitSource | null;
}

/**
 * The control room page's files: at `web/control` in the repository (the same from `src` and from `dist`), or where
 * `OBSERVER_CONTROL_PAGES` says (the desktop app, whose observer.exe is one file).
 */
export const CONTROL_ROOM = process.env.OBSERVER_CONTROL_PAGES?.trim() || fileURLToPath(new URL('../../web/control/', import.meta.url));
/** The control room's address, with the token after `#`, which the browser keeps to itself. */
export const controlRoomUrl = (serverUrl: string, token: string) => `${serverUrl}/#token=${token}`;
/** The page's files: what each path serves. Nothing else in the folder is served. */
const PAGES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};
/** The page loads only its own files and talks only to this server. */
const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** A hero's portrait: `/hero/<hero id>/icon` or `/hero/<hero id>/card`. */
const PORTRAIT_PATH = /^\/hero\/(\d{1,4})\/(icon|card)$/;

/** It listens here only: the API carries telemetry ahead of the picture, which must not reach the players. */
export const CONTROL_HOST = '127.0.0.1';
/** Command bodies are a line of text; anything longer is refused. */
const MAX_BODY = 4096;
const MAX_LINE = 200;
/** Event streams open at once; more are refused (a screen that reconnects in a loop can't pile them up). */
const MAX_STREAMS = 8;
/** A stream that stops reading falls this far behind (bytes) before it's dropped. */
const MAX_BACKLOG = 1 << 20;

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
 * - `GET /hero/<id>/icon|card`: a hero's portrait (`portraits`), also without the token. An `<img>` can't send one, and
 *   a portrait is the same public art for everyone.
 */
export class ControlServer {
  readonly token: string;
  private server: Server | null = null;
  private streams = new Set<ServerResponse>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private boundPort = 0;

  constructor(private o: ControlOptions) {
    this.token = o.token ?? randomBytes(24).toString('base64url');
    if (this.token.length < 16) throw new Error('control token: at least 16 characters');
  }

  get port(): number { return this.boundPort; }
  get url(): string { return `http://${CONTROL_HOST}:${this.boundPort}`; }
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
  log(line: string) { if (this.streams.size) this.push('log', { at: Date.now(), line }); }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.streams) s.end();
    this.streams.clear();
    const server = this.server; this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const local = [`${CONTROL_HOST}:${this.boundPort}`, `localhost:${this.boundPort}`];
    if (!local.includes(req.headers.host ?? '')) return this.json(res, 403, { error: 'wrong host' });
    const origin = req.headers.origin;
    if (origin !== undefined && !local.some((h) => origin === `http://${h}`)) return this.json(res, 403, { error: 'requests from other sites are refused' });
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const page = PAGES[path];
    if (page && this.o.pages && req.method === 'GET') return this.page(res, this.o.pages, page);
    const hero = PORTRAIT_PATH.exec(path);
    if (hero && req.method === 'GET') return this.portrait(res, Number(hero[1]), hero[2] as PortraitSize);
    if (!this.authorized(req.headers.authorization)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return this.json(res, 401, { error: 'send the token the spectator printed: Authorization: Bearer <token>' });
    }
    if (path === '/api/state' && req.method === 'GET') return this.json(res, 200, this.safeState());
    if (path === '/api/events' && req.method === 'GET') return this.openStream(res);
    if (path === '/api/command' && req.method === 'POST') return this.command(req, res);
    if (path === '/api/state' || path === '/api/events' || path === '/api/command') return this.json(res, 405, { error: `not with ${req.method}` });
    return this.json(res, 404, { error: 'not found' });
  }

  private authorized(header: string | undefined): boolean {
    const m = /^Bearer (\S+)$/.exec(header ?? '');
    if (!m) return false;
    const got = Buffer.from(m[1]!); const want = Buffer.from(this.token);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private command(req: IncomingMessage, res: ServerResponse) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return this.json(res, 415, { error: 'send JSON: {"line": ":take 3"}' });
    let body = ''; let size = 0; let over = false;
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      size += Buffer.byteLength(c);
      if (size > MAX_BODY) { over = true; return; }
      body += c;
    });
    req.on('end', () => {
      if (over) return this.json(res, 413, { error: `at most ${MAX_BODY} bytes` });
      let line: unknown;
      try { line = (JSON.parse(body) as { line?: unknown } | null)?.line; } catch { return this.json(res, 400, { error: 'not JSON' }); }
      if (typeof line !== 'string' || line.length > MAX_LINE || /[\r\n]/.test(line)) return this.json(res, 400, { error: `"line": one line of text, at most ${MAX_LINE} characters` });
      try { this.json(res, 200, { replies: this.o.handlers.command(line.trim()) }); } catch (e) { this.json(res, 500, { error: (e as Error).message }); }
    });
  }

  private openStream(res: ServerResponse) {
    if (this.streams.size >= MAX_STREAMS) return this.json(res, 503, { error: `at most ${MAX_STREAMS} event streams at once` });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    this.streams.add(res);
    res.on('close', () => this.streams.delete(res));
    this.write(res, 'state', this.safeState());
  }

  private page(res: ServerResponse, dir: string, p: { file: string; type: string }) {
    let body: Buffer;
    try { body = readFileSync(join(dir, p.file)); } catch { return this.json(res, 404, { error: `the control room page is missing (${p.file})` }); }
    res.writeHead(200, { 'Content-Type': p.type, 'Content-Security-Policy': PAGE_POLICY, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    res.end(body);
  }

  private portrait(res: ServerResponse, heroId: number, size: PortraitSize) {
    const source = this.o.portraits;
    if (!source) return this.json(res, 404, { error: 'no hero portraits on this server' });
    source(heroId, size).then((p) => {
      if (!p) return this.json(res, 404, { error: `no portrait for hero ${heroId}` });
      if (res.headersSent) return;
      // The browser keeps it for the run, so a log full of heroes doesn't ask again for each line.
      res.writeHead(200, {
        'Content-Type': p.type, 'Content-Length': p.body.length, 'Cache-Control': 'private, max-age=86400',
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
    res.end(JSON.stringify(body));
  }
}
