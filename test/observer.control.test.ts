import { request } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepFresh } from '../web/control/fresh.js';
import { CONTROL_ROOM, ControlServer } from '../src/observer/control.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { type RunSummary, runSpectate } from '../src/observer/spectate.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

vi.mock('node:os', async (original) => {
  const os = await original<typeof import('node:os')>();
  return { ...os, networkInterfaces: vi.fn(os.networkInterfaces) };
});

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
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.auth === null ? {} : { authorization: `Bearer ${o.auth ?? TOKEN}` }), ...o.headers };
    const r = request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers }, (res) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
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
  it('protects internet guests with approval, controller epochs and host takeover', async () => {
    let port = 0; let exit = () => {}; const stop = vi.fn(async () => {}); const commands: string[] = [];
    const s = new ControlServer({ port: 0, token: TOKEN,
      tunnelFactory: async (p, onExit) => { port = p; exit = onExit; return {url:'https://test.trycloudflare.com',stop}; },
      handlers: {state: () => ({match: 'synthetic'}),command: (line) => { commands.push(line); return []; }},
    });
    servers.push(s); await s.start();
    const info = JSON.parse((await call(s.port, {path:'/api/internet',method:'POST'})).body);
    const headers = {host:'observer-remote.local',origin:info.internetUrl,'content-type':'application/json'};
    const api = (path: string, auth: string, data?: unknown) => call(port, {path,auth,headers,method:data ? 'POST':'GET',body:data ? JSON.stringify(data):undefined});
    const manage = async (id: string, action: string) => JSON.parse((await call(s.port,{path:'/api/participants',method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id,action})})).body);
    expect((await api('/api/state', TOKEN)).status).toBe(401);
    const a = JSON.parse((await api('/api/pair',info.code,{name:'Alice'})).body);
    const b = JSON.parse((await api('/api/pair',info.code,{name:'Bob'})).body);
    expect((await api('/api/poll',a.token)).status).toBe(403);
    expect(JSON.parse((await api('/api/session',a.token)).body).participants).toHaveLength(1);
    for (const path of ['/api/remote','/api/internet','/api/participants','/api/obs','/api/obs/setup']) expect((await api(path,a.token,{})).status).toBe(403);
    await manage(a.id,'approve'); await manage(b.id,'approve');
    expect((await api('/api/poll',a.token)).status).toBe(200);
    expect((await api('/api/command',a.token,{line:':take 3'})).status).toBe(403);
    let epoch = (await manage(a.id,'control')).epoch;
    expect((await api('/api/command',a.token,{line:':quit',epoch})).status).toBe(403);
    // Clips are for whoever has the camera, OBS itself for the host; the host's clips and scenes leave the camera with the guest.
    for (const line of [':scene Break',':clips auto off']) expect((await api('/api/command',a.token,{line,epoch})).status).toBe(403);
    for (const line of [':clip',':scene Break']) await call(s.port,{path:'/api/command',method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({line})});
    expect((await api('/api/command',a.token,{line:':clip',epoch})).status).toBe(200);
    expect((await api('/api/command',a.token,{line:':take 3',epoch})).status).toBe(200);
    await manage(b.id,'control');
    expect((await api('/api/command',a.token,{line:':pause',epoch})).status).toBe(403);
    epoch = (await manage(a.id,'control')).epoch;
    await call(s.port,{path:'/api/command',method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({line:':release'})});
    expect((await api('/api/command',a.token,{line:':pause',epoch})).status).toBe(403);
    await manage(a.id,'remove');
    expect((await api('/api/session',a.token)).status).toBe(401);
    expect(commands).toEqual([':clip',':scene Break',':clip',':take 3',':release']);
    exit(); await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    const ended = JSON.parse((await call(s.port,{path:'/api/remote'})).body);
    expect(ended.internetEnabled).toBe(false); expect(ended.participants).toEqual([]);
  });

  it('lets the guest with the camera play the newest clip only while the host allows it', async () => {
    let port = 0; const commands: string[] = [];
    const s = new ControlServer({ port: 0, token: TOKEN, tunnelFactory: async (p) => { port = p; return { url: 'https://test.trycloudflare.com', stop: async () => {} }; },
      handlers: { state: () => ({}), command: (line) => { commands.push(line); return []; } } });
    servers.push(s); await s.start();
    const host = async (path: string, data: unknown, method = 'POST') => { const r = await call(s.port, { path, method, headers: { 'content-type': 'application/json' }, ...(method === 'DELETE' ? {} : { body: JSON.stringify(data) }) }); return { status: r.status, body: JSON.parse(r.body) }; };
    expect((await host('/api/remote/replays', { on: true })).status).toBe(409);
    const info = (await host('/api/internet', {})).body; expect(info.replays).toBe(false);
    const api = (path: string, auth: string, data?: unknown) => call(port, { path, auth, headers: { host: 'observer-remote.local', origin: info.internetUrl, 'content-type': 'application/json' }, method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined });
    const join = async (name: string) => { const g = JSON.parse((await api('/api/pair', info.code, { name })).body); await host('/api/participants', { id: g.id, action: 'approve' }); return g as { id: string; token: string }; };
    const a = await join('Alice'); const b = await join('Bob');
    const { epoch } = (await host('/api/participants', { id: a.id, action: 'control' })).body;
    const run = async (auth: string, line: string) => (await api('/api/command', auth, { line, epoch })).status;
    for (const line of [':replay last', ':replay back']) expect(await run(a.token, line)).toBe(403);
    expect((await api('/api/remote/replays', a.token, { on: true })).status).not.toBe(200);
    expect((await host('/api/remote/replays', { on: 'yes' })).status).toBe(400);
    expect((await host('/api/remote/replays', { on: true })).body.replays).toBe(true);
    expect(JSON.parse((await api('/api/poll', a.token)).body).session.replays).toBe(true);
    for (const line of [':replay last', ':replay back']) expect(await run(a.token, line)).toBe(200);
    // Only the newest clip, only with the camera; making the scene and older clips stay with the host.
    for (const line of [':replay setup', ':replay 1', ':replay last slow', ':replay', ':reel play', ':reel all']) expect(await run(a.token, line)).toBe(403);
    expect(await run(b.token, ':replay last')).toBe(403);
    await host('/api/remote/replays', { on: false }); expect(await run(a.token, ':replay back')).toBe(403);
    expect(commands).toEqual([':replay last', ':replay back']);
    // Off again after sharing stops.
    await host('/api/remote/replays', { on: true }); await host('/api/internet', {}, 'DELETE');
    expect((await host('/api/internet', {})).body.replays).toBe(false);
  });

  it("gives guests file names without this PC's folders, and the host the full paths", async () => {
    let port = 0; const file = 'C:\\Users\\Pat Doe\\rec\\match.gz';
    const s = new ControlServer({ port: 0, token: TOKEN, tunnelFactory: async (p) => { port = p; return { url: 'https://test.trycloudflare.com', stop: async () => {} }; },
      handlers: { state: () => ({ note: `can't open ${file}` }), command: (line) => { if (line === ':help') throw new Error(`no ${file}`); return [`Telemetry: ${file}`]; } } });
    servers.push(s); await s.start(); s.log(`Recording to ${file}`);
    const host = async (path: string, data: unknown) => JSON.parse((await call(s.port, { path, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })).body);
    const info = await host('/api/internet', {});
    const api = async (path: string, auth: string, data?: unknown) => (await call(port, { path, auth, headers: { host: 'observer-remote.local', origin: info.internetUrl, 'content-type': 'application/json' }, method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined })).body;
    const g = JSON.parse(await api('/api/pair', info.code, { name: 'Alice' })); await host('/api/participants', { id: g.id, action: 'approve' });
    const got = [await api('/api/poll', g.token), await api('/api/state', g.token), await api('/api/command', g.token, { line: ':status' }), await api('/api/command', g.token, { line: ':help' })];
    for (const body of got) { expect(body).toContain('match.gz'); expect(body).not.toMatch(/Users|Pat|rec\\|C:/); }
    expect(JSON.parse(got[0]!).logs[0].line).toBe('Recording to match.gz');
    expect((await host('/api/command', { line: ':status' })).replies).toEqual([`Telemetry: ${file}`]);
    expect(JSON.parse((await call(s.port, { path: '/api/state' })).body).note).toContain(file);
  });

  it('cleans up when the tunnel exits before creation resolves', async () => {
    const stop = vi.fn(async () => {});
    const s = new ControlServer({port:0,token:TOKEN,handlers:{state:()=>null,command:()=>[]},
      tunnelFactory:async (_p,onExit)=>{ onExit(); return {url:'https://test.trycloudflare.com',stop}; }});
    servers.push(s); await s.start();
    const info = JSON.parse((await call(s.port,{path:'/api/internet',method:'POST'})).body);
    expect(info.internetEnabled).toBe(false); expect(stop).toHaveBeenCalledOnce();
  });

  it('keeps a shared join code when the other kind of access is turned on, and drops it with the last one', async () => {
    const s = new ControlServer({port:0,token:TOKEN,handlers:{state:()=>null,command:()=>[]},
      tunnelFactory:async()=>({url:'https://test.trycloudflare.com',stop:async()=>{}})});
    servers.push(s); await s.start();
    const internet = async (method: string) => JSON.parse((await call(s.port,{path:'/api/internet',method})).body);
    const { code } = await internet('POST');
    expect(code).toMatch(/^\d{8}$/);
    expect((await enablePhone(s)).code).toBe(code);
    expect((await internet('DELETE')).code).toBe(code);
    expect(JSON.parse((await call(s.port,{path:'/api/remote',method:'DELETE'})).body).code).toBe('');
    await internet('POST');
    expect((await internet('DELETE')).code).toBe('');
  });

  async function enablePhone(s: ControlServer) {
    vi.mocked(networkInterfaces).mockReturnValueOnce({ Ethernet: [{
      address: '192.168.1.40', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: '192.168.1.40/24',
    }] });
    const response = await call(s.port, { path: '/api/remote', method: 'POST' });
    expect(response.status).toBe(200);
    const info = JSON.parse(response.body) as { urls: string[]; code: string; enabled: boolean };
    const url = new URL(info.urls[0]!);
    return { ...info, port: Number(url.port), headers: { host: url.host } };
  }

  it('pairs a phone explicitly, keeps PC credentials separate, and revokes access', async () => {
    const commands: string[] = [];
    const s = await serve(commands);
    expect(JSON.parse((await call(s.port, { path: '/api/remote' })).body).enabled).toBe(false);
    expect((await call(s.port, { path: '/api/remote', method: 'POST', auth: null })).status).toBe(401);
    const phone = await enablePhone(s);
    expect(phone.code).toMatch(/^\d{8}$/);
    expect((await call(phone.port, { path: '/api/state', headers: phone.headers })).status).toBe(401);
    expect((await call(phone.port, { path: '/api/pair', method: 'POST', auth: phone.code, headers: { ...phone.headers, origin: 'http://evil.example' } })).status).toBe(403);
    expect((await call(phone.port, { path: '/api/pair', method: 'POST', auth: phone.code, headers: { host: `evil.example:${phone.port}` } })).status).toBe(403);
    const paired = await call(phone.port, { path: '/api/pair', method: 'POST', auth: phone.code, headers: { ...phone.headers, "content-type": "application/json" }, body: JSON.stringify({name: "Phone"}) });
    expect(paired.status).toBe(202);
    const auth = JSON.parse(paired.body).token as string;
    expect(auth).not.toBe(TOKEN);
    expect((await call(phone.port, { path: '/api/state', headers: phone.headers, auth })).status).toBe(403);
    const id = JSON.parse(paired.body).id;
    const manage = (action: string) => call(s.port, { path: '/api/participants', method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({id, action}) });
    await manage('approve');
    const epoch = JSON.parse((await manage('control')).body).epoch;
    expect((await call(phone.port, { path: '/api/state', headers: phone.headers, auth })).status).toBe(200);
    expect((await call(s.port, { path: '/api/state', auth })).status).toBe(401);
    expect((await call(phone.port, { path: '/api/remote', method: 'DELETE', headers: phone.headers, auth })).status).toBe(403);
    expect((await call(phone.port, { path: '/api/command', method: 'POST', headers: { ...phone.headers, 'content-type': 'application/json' }, auth, body: JSON.stringify({ line: ':take 3', epoch }) })).status).toBe(200);
    expect(commands).toEqual([':take 3']);
    expect((await call(s.port, { path: '/api/remote', method: 'DELETE' })).status).toBe(200);
    await expect(call(phone.port, { path: '/api/state', headers: phone.headers, auth })).rejects.toThrow();
    expect((await call(s.port, { path: '/api/state' })).status).toBe(200);
    const next = await enablePhone(s);
    expect((await call(next.port, { path: '/api/state', headers: next.headers, auth })).status).toBe(401);
  });

  it('limits pairing guesses and expires the code without expiring an established token', async () => {
    const s = await serve();
    const phone = await enablePhone(s);
    const pair = (code: string) => call(phone.port, { path: '/api/pair', method: 'POST', headers: phone.headers, auth: code });
    for (let i = 0; i < 10; i++) expect((await pair('00000000')).status).toBe(401);
    expect((await pair(phone.code)).status).toBe(429);
    await call(s.port, { path: '/api/remote', method: 'DELETE' });
    const next = await enablePhone(s);
    const paired = await call(next.port, { path: '/api/pair', method: 'POST', headers: { ...next.headers, 'content-type': 'application/json' }, auth: next.code, body: JSON.stringify({name: 'Phone'}) });
    const auth = JSON.parse(paired.body).token as string;
    await call(s.port, {path:'/api/participants',method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:JSON.parse(paired.body).id,action:'approve'})});
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    for (let minute = 4; minute <= 28; minute += 4) {
      clock.mockReturnValue(now + minute * 60_000);
      await call(next.port, {path:'/api/session',headers:next.headers,auth});
    }
    clock.mockReturnValue(now + 31 * 60_000);
    try {
      expect((await call(next.port, { path: '/api/pair', method: 'POST', headers: next.headers, auth: next.code })).status).toBe(429);
      expect((await call(next.port, { path: '/api/state', headers: next.headers, auth })).status).toBe(200);
    } finally { clock.mockRestore(); }
    await s.stop();
    await expect(call(next.port, { path: '/api/state', headers: next.headers, auth })).rejects.toThrow();
  });

  it('does not enable a remote without a private network address', async () => {
    const s = await serve();
    vi.mocked(networkInterfaces).mockReturnValueOnce({});
    expect((await call(s.port, { path: '/api/remote', method: 'POST' })).status).toBe(500);
    expect(JSON.parse((await call(s.port, { path: '/api/remote' })).body).enabled).toBe(false);
  });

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

  it('serves the control room page without the token, under a strict policy, and nothing else from its folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'observer-room-')); dirs.push(dir);
    writeFileSync(join(dir, 'index.html'), '<!doctype html><p>room</p>');
    writeFileSync(join(dir, 'app.js'), 'console.log(1)');
    writeFileSync(join(dir, 'secret.txt'), 'not served');
    const server = new ControlServer({ port: 0, token: TOKEN, pages: dir, handlers: { state: () => ({}), command: () => [] } });
    servers.push(server);
    await server.start();
    expect(server.roomUrl).toBe(`${server.url}/#token=${TOKEN}`);
    const page = await new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: server.port, path: '/' }, (res) => {
        let body = ''; res.setEncoding('utf8');
        res.on('data', (c: string) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      r.on('error', reject); r.end();
    });
    expect(page.status).toBe(200);
    expect(page.body).toBe('<!doctype html><p>room</p>');
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toMatch(/default-src 'none'.*script-src 'self'.*connect-src 'self'.*frame-ancestors 'none'/);
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect((await call(server.port, { path: '/app.js?v=2', auth: null })).body).toBe('console.log(1)');
    // The page's files only, and the API still needs the token.
    expect((await call(server.port, { path: '/secret.txt', auth: null })).status).toBe(401);
    expect((await call(server.port, { path: '/secret.txt' })).status).toBe(404);
    expect((await call(server.port, { path: '/index.html' })).status).toBe(404);
    expect((await call(server.port, { path: '/api/state', auth: null })).status).toBe(401);
    // A missing file says so; another host gets nothing, page or not.
    expect((await call(server.port, { path: '/style.css', auth: null })).status).toBe(404);
    expect((await call(server.port, { path: '/', auth: null, headers: { host: `evil.example:${server.port}` } })).status).toBe(403);
    // Without a page folder there is no page.
    const bare = await serve();
    expect((await call(bare.port, { path: '/', auth: null })).status).toBe(401);
    // The repository's own page is there to serve.
    for (const f of ['index.html', 'app.js', 'qr.js', 'auto.js', 'style.css']) expect(existsSync(join(CONTROL_ROOM, f))).toBe(true);
  });

  it('says which page files it has: the same after a restart, another after an update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'observer-room-')); dirs.push(dir); writeFileSync(join(dir, 'app.js'), 'old');
    const id = async (pages: string | null) => {
      const s = new ControlServer({ port: 0, token: TOKEN, pages, handlers: { state: () => ({}), command: () => [] } }); servers.push(s); await s.start();
      const of = (path: string) => fetch(`${s.url}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) => r.headers.get('X-Castlock-Pages'));
      const [page, state] = [await of('/app.js'), await of('/api/state')]; expect(page).toBe(state); return page;
    };
    const first = await id(dir); expect(first).toMatch(/^[\w-]{16}$/); expect(await id(dir)).toBe(first);
    writeFileSync(join(dir, 'app.js'), 'new'); expect(await id(dir)).not.toBe(first); expect(await id(null)).toBeNull();
  });

  it('has an open page load itself again after an update, once nobody is typing in it', () => {
    vi.useFakeTimers();
    try {
      let typing = true; const done: string[] = [];
      const answer = (id: string | null) => keepFresh(new Response('', { headers: id ? { 'X-Castlock-Pages': id } : {} }), { busy: () => typing, said: () => done.push('said'), reload: () => done.push('reload') });
      answer(null); answer('a'); answer('a'); answer(null); vi.advanceTimersByTime(5000); expect(done).toEqual([]);
      answer('b'); answer('b'); vi.advanceTimersByTime(5000); expect(done).toEqual(['said']);
      typing = false; vi.advanceTimersByTime(1000); expect(done).toEqual(['said', 'reload']);
    } finally { vi.useRealTimers(); }
  });

  it('serves hero portraits without the token, for this host only, and nothing else under /hero', async () => {
    const asked: string[] = [];
    const server = new ControlServer({
      port: 0, token: TOKEN, handlers: { state: () => ({}), command: () => [] },
      portraits: async (id, size) => {
        asked.push(`${id}/${size}`);
        if (id === 13) throw new Error('the API broke');
        return id === 7 ? { type: 'image/webp', body: Buffer.from(`RIFF${size}WEBP`) } : null;
      },
    });
    servers.push(server);
    await server.start();
    const icon = await call(server.port, { path: '/hero/7/icon', auth: null });
    expect(icon.status).toBe(200);
    expect(icon.body).toBe('RIFFiconWEBP');
    expect(icon.headers['content-type']).toBe('image/webp');
    expect(icon.headers['cache-control']).toBe('private, max-age=86400');
    expect(icon.headers['content-security-policy']).toBe("default-src 'none'");
    expect(icon.headers['x-content-type-options']).toBe('nosniff');
    expect((await call(server.port, { path: '/hero/7/card', auth: null })).body).toBe('RIFFcardWEBP');
    expect((await call(server.port, { path: '/hero/8/icon', auth: null })).status).toBe(404);
    expect((await call(server.port, { path: '/hero/13/icon', auth: null })).status).toBe(502);
    // Only that shape, and only GET: anything else is the API's, which wants the token.
    expect((await call(server.port, { path: '/hero/7/big', auth: null })).status).toBe(401);
    expect((await call(server.port, { path: '/hero/x/icon', auth: null })).status).toBe(401);
    expect((await call(server.port, { path: '/hero/123456/icon', auth: null })).status).toBe(401);
    expect((await call(server.port, { path: '/hero/7/icon', method: 'POST', auth: null })).status).toBe(401);
    expect((await call(server.port, { path: '/hero/7/icon', auth: null, headers: { host: `evil.example:${server.port}` } })).status).toBe(403);
    expect(asked).toEqual(['7/icon', '7/card', '8/icon', '13/icon']);
    // Without a portrait source there are none.
    const bare = await serve();
    expect((await call(bare.port, { path: '/hero/7/icon', auth: null })).status).toBe(404);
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
      expect(logs.some((l) => l.startsWith(`Control room: ${url}/#token=${token}`))).toBe(true);
      const api = (path: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
      const state = async () => (await api('/api/state')).json() as Promise<Record<string, any>>;
      const cmd = async (line: string) => ((await (await api('/api/command', { method: 'POST', body: JSON.stringify({ line }) })).json()) as { replies: string[] }).replies;
      await vi.waitFor(async () => expect((await state()).roster).toHaveLength(4), { timeout: 5000 });
      expect((await state()).roster[0]).toEqual({ controller: 1, slot: 1, name: 'Ana', heroId: null, hero: expect.any(String), team: 2 });
      // The control room's view: the newest hero state, the fights ahead of the picture, and no cue or take yet.
      const first = await state();
      expect(first.heroes).toHaveLength(4);
      expect(Object.keys(first.heroes[0]).sort()).toEqual(['alive', 'controller', 'diedAt', 'health', 'maxHealth', 'netWorth', 'team', 'ultReady']);
      expect(Array.isArray(first.upcoming)).toBe(true);
      expect(first).toMatchObject({ cue: null, manual: null, locked: false });
      // A cue needs a fight ahead of the picture.
      expect((await cmd(':cue 999'))[0]).toMatch(/^No fight 999 between the picture and the newest telemetry/);
      expect(await cmd(':cue off')).toEqual(['No cue.']);
      // A hero by controller (`#2`), as the control room sends it for heroes with no slot.
      expect((await cmd(':take #2')).join(' ')).toMatch(/take: Bo .* until :release/);
      expect((await state()).manual).toBe(2);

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

  it('sums the run up once a second for the desktop app, and stops with it', async () => {
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const outDir = mkdtempSync(join(tmpdir(), 'observer-summary-')); dirs.push(outDir);
    const input = new PassThrough();
    const summaries: RunSummary[] = [];
    const ac = new AbortController();
    const run = runSpectate({
      stream: { matchId: '42', broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir, syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'entity', offset: 0 }, leadSec: 0, anticipationSec: 1.5,
      playcast: false, tvDebug: false, signal: ac.signal, input, log: () => {}, onSummary: (s) => summaries.push(s),
    });
    try {
      await vi.waitFor(() => expect(summaries.length).toBeGreaterThan(0), { timeout: 5000 });
      expect(summaries[0]).toMatchObject({ match: '42', dry: true, aheadSec: null });
      input.write(':take Cy\n');
      await vi.waitFor(() => expect(summaries.at(-1)?.onAir).toMatchObject({ name: 'Cy' }), { timeout: 5000 });
      expect(summaries.at(-1)!.cuts).toBeGreaterThan(0);
      input.write(':pause\n');
      await vi.waitFor(() => expect(summaries.at(-1)?.camera).toBe('paused'), { timeout: 5000 });
      input.write(':quit\n');
      await run;
      const n = summaries.length;
      await new Promise((r) => setTimeout(r, 1200));
      expect(summaries.length).toBe(n); // none after the run
    } finally { ac.abort(); await run.catch(() => {}); }
  }, 15_000);
});
