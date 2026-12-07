import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlServer } from '../src/observer/control.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { runSpectate } from '../src/observer/spectate.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only: a fake session behind the server, and the synthetic match (fixtures) for a dry run.

const TOKEN = 'test-token-0123456789abcdef';
const servers: ControlServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A raw HTTP request, so a test can send any Host or Origin. */
function call(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string; auth?: string | null }) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.auth === null ? {} : { authorization: `Bearer ${o.auth ?? TOKEN}` }), ...o.headers };
    const r = request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers }, (res) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    r.on('error', reject);
    r.end(o.body);
  });
}

async function serve(commands: string[] = []) {
  let n = 0;
  const server = new ControlServer({
    port: 0, token: TOKEN, statePushMs: 50,
    handlers: { state: () => ({ n: ++n }), command: (line) => { commands.push(line); return [`did ${line}`]; } },
  });
  servers.push(server);
  await server.start();
  return server;
}

describe('observer control API (control.ts)', () => {
  it('answers only with the token, for this host, and not to other sites', async () => {
    const s = await serve();
    expect(s.url).toBe(`http://127.0.0.1:${s.port}`);
    expect((await call(s.port, { path: '/api/state', auth: null })).status).toBe(401);
    expect((await call(s.port, { path: '/api/state', auth: 'test-token-0123456789abcdeX' })).status).toBe(401);
    expect((await call(s.port, { path: '/api/state', auth: 'short' })).status).toBe(401);
    const ok = await call(s.port, { path: '/api/state' });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ n: expect.any(Number) });
    // A name that points here from elsewhere (DNS rebinding), and a page on another site, are refused even with the token.
    expect((await call(s.port, { path: '/api/state', headers: { host: `evil.example:${s.port}` } })).status).toBe(403);
    expect((await call(s.port, { path: '/api/state', headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await call(s.port, { path: '/api/state', headers: { origin: `http://localhost:${s.port}`, host: `localhost:${s.port}` } })).status).toBe(200);
    expect((await call(s.port, { path: '/nope' })).status).toBe(404);
    expect((await call(s.port, { path: '/api/state', method: 'POST' })).status).toBe(405);
    // A random token per server when none is given.
    const other = new ControlServer({ port: 0, handlers: { state: () => null, command: () => [] } });
    expect(other.token).toMatch(/^[\w-]{32}$/);
    expect(() => new ControlServer({ port: 0, token: 'short', handlers: { state: () => null, command: () => [] } })).toThrow(/16 characters/);
  });

  it('runs one command line from JSON and answers with its replies', async () => {
    const got: string[] = [];
    const s = await serve(got);
    const post = (body: string, type = 'application/json') => call(s.port, { method: 'POST', path: '/api/command', headers: { 'content-type': type }, body });
    const r = await post(JSON.stringify({ line: '  :take 3  ' }));
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ replies: ['did :take 3'] });
    expect(got).toEqual([':take 3']);
    expect((await post(':take 3', 'text/plain')).status).toBe(415);
    expect((await post('{nope')).status).toBe(400);
    expect((await post(JSON.stringify({ line: ':take 3\n:quit' }))).status).toBe(400);
    expect((await post(JSON.stringify({ line: 3 }))).status).toBe(400);
    expect((await post(JSON.stringify({ line: 'x'.repeat(5000) }))).status).toBe(413);
    expect(got).toEqual([':take 3']);
  });

  it('streams the state and the run\'s log lines to a screen', async () => {
    const s = await serve();
    const text = await new Promise<string>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
        let buf = ''; res.setEncoding('utf8');
        res.on('data', (c: string) => {
          buf += c;
          if (buf.includes('event: state')) s.log('12:00:00.0  ON AIR  Cy');
          if (buf.includes('event: log')) { r.destroy(); resolve(buf); }
        });
      });
      r.on('error', reject);
      r.end();
    });
    expect(text).toMatch(/^retry: 2000\n\nevent: state\ndata: \{"n":\d+\}\n\n/);
    expect(text).toMatch(/event: log\ndata: \{"at":\d+,"line":"12:00:00.0  ON AIR  Cy"\}\n\n/);
  });

  it("drives a dry run like the terminal: take, pause and quit, with the terminal's limits", async () => {
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const outDir = mkdtempSync(join(tmpdir(), 'observer-control-')); dirs.push(outDir);
    const logs: string[] = [];
    let url = ''; let token = '';
    const ac = new AbortController();
    const run = runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir, syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 0, anticipationSec: 1.5,
      playcast: false, tvDebug: false, signal: ac.signal, input: new PassThrough(), log: (l) => logs.push(l),
      controlPort: 0, onControl: (u, t) => { url = u; token = t; },
    });
    try {
      await vi.waitFor(() => expect(url).not.toBe(''), { timeout: 5000 });
      // The token is printed for the person at the terminal, and isn't sent to the screens' log stream.
      expect(logs.some((l) => l.includes(token) && l.startsWith('Control API: '))).toBe(true);
      const api = (path: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
      const state = async () => (await api('/api/state')).json() as Promise<Record<string, any>>;
      const cmd = async (line: string) => ((await (await api('/api/command', { method: 'POST', body: JSON.stringify({ line }) })).json()) as { replies: string[] }).replies;
      await vi.waitFor(async () => expect((await state()).roster).toHaveLength(4), { timeout: 5000 });
      expect((await state()).roster[0]).toEqual({ controller: 1, slot: 1, name: 'Ana', heroId: null, hero: expect.any(String), team: 2 });

      const take = await cmd(':take Cy');
      expect(take.join('\n')).toMatch(/take: Cy .* until :release/);
      expect(logs.some((l) => l.includes('control API: :take Cy'))).toBe(true); // the terminal sees who sent it
      await vi.waitFor(async () => expect((await state()).onAir?.controller).toBe(3), { timeout: 5000 });
      // The terminal's limits: no raw console commands, and an empty line isn't a kill mark.
      expect(await cmd('!quit')).toEqual(['Raw console commands (!) are taken from the terminal only.']);
      expect(await cmd('')).toEqual(['An empty line does nothing here: :mark marks a kill on screen.']);
      // A question is answered to the screen only.
      expect((await cmd(':status'))[0]).toMatch(/^on air +Cy/);
      expect(logs.some((l) => l.includes('control API: :status'))).toBe(false);
      await cmd(':pause');
      await vi.waitFor(async () => expect((await state()).hold).toMatchObject({ reason: 'operator' }), { timeout: 5000 });
      await cmd(':quit');
      expect(await run).toMatchObject({ stoppedBy: 'operator' });
      await expect(fetch(`${url}/api/state`)).rejects.toThrow(); // the server closed with the run
    } finally { ac.abort(); await run.catch(() => {}); }
  }, 15_000);
});
