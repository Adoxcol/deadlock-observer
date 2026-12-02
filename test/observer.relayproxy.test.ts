import http, { type IncomingHttpHeaders } from 'node:http';
import net from 'node:net';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { aheadNote, aheadOf, fragmentRef, startRelayProxy, type RelayProxy, type RelayProxyOptions } from '../src/observer/relayproxy.js';

// A fake Valve relay on this PC: /tv/1_2/sync, and /tv/1_2/<n>/start|full|delta up to `edge` (404 above it, as when
// Valve hasn't made the fragment yet). Nothing here reaches the internet.

const B = '/tv/1_2';

function relay(o: { edge: number; delayMs?: number } = { edge: 1000 }) {
  const hits = new Map<string, number>();
  const got: { path: string; headers: IncomingHttpHeaders }[] = [];
  const state = { edge: o.edge, delayMs: o.delayMs ?? 0 };
  const server = http.createServer((req, res) => {
    const path = req.url ?? '';
    hits.set(path, (hits.get(path) ?? 0) + 1);
    got.push({ path, headers: req.headers });
    const gz = /gzip/.test(String(req.headers['accept-encoding'] ?? ''));
    const answer = (status: number, text: string, extra: Record<string, string> = {}) => {
      const body = gz ? gzipSync(text) : Buffer.from(text);
      res.writeHead(status, { 'content-type': 'application/octet-stream', 'content-length': body.length, 'x-relay': 'fake', ...(gz ? { 'content-encoding': 'gzip' } : {}), ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    setTimeout(() => {
      if (path === `${B}/sync`) return answer(200, JSON.stringify({ tick: 6000, endtick: 6200, maxtick: 7600, rtdelay: 1, rcvage: 0.2, fragment: 10, signup_fragment: 2, tps: 64, keyframe_interval: 3, map: 'dl_streets', protocol: 6 }), { connection: 'keep-alive' });
      const m = /^\/tv\/1_2\/(\d+)\/(start|full|delta)$/.exec(path);
      if (m && Number(m[1]) <= state.edge) return answer(200, `${m[2]} ${m[1]}`);
      return answer(404, '{"error":"not found"}');
    }, state.delayMs);
  });
  return { server, hits, got, state, hit: (p: string) => hits.get(`${B}${p}`) ?? 0 };
}

const servers: { close(): unknown }[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

async function setup(r = relay(), opts: Partial<RelayProxyOptions> = {}) {
  await new Promise<void>((done) => r.server.listen(0, '127.0.0.1', done));
  servers.push({ close: () => new Promise((done) => { r.server.closeAllConnections(); r.server.close(done); }) });
  const origin = `http://127.0.0.1:${(r.server.address() as net.AddressInfo).port}`;
  const proxy = await startRelayProxy({ ahead: 3, port: 0, allow: (u) => u.hostname === '127.0.0.1', ...opts });
  servers.push(proxy);
  return { r, proxy, url: (p: string) => `${origin}${B}${p}` };
}

interface Got { status: number; body: Buffer; headers: IncomingHttpHeaders }
/** A request as live-events sends it to its proxy: the whole address on the request line. */
function via(proxy: RelayProxy, url: string, o: { method?: string; headers?: Record<string, string> } = {}): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: o.method ?? 'GET', path: url, headers: { host: url.startsWith('http') ? new URL(url).host : '127.0.0.1', accept: '*/*', ...o.headers }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}
const text = (g: Got) => g.body.toString();

async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!ok()) throw new Error(`timed out waiting for ${what}`);
}

describe('download-ahead: what to fetch', () => {
  it('reads fragment addresses', () => {
    expect(fragmentRef(new URL('http://dist1-ord1.steamcontent.com/tv/41234567_1000000001/57/delta'))).toEqual({ base: 'http://dist1-ord1.steamcontent.com/tv/41234567_1000000001', frag: 57, kind: 'delta' });
    expect(fragmentRef(new URL('http://h.steamcontent.com/tv/1/2/start'))).toMatchObject({ frag: 2, kind: 'start' });
    expect(fragmentRef(new URL('http://h.steamcontent.com/tv/1/sync'))).toBeNull();
    expect(fragmentRef(new URL('http://h.steamcontent.com/tv/1/5/delta?x=1'))).toBeNull();
  });

  it('downloads the next deltas, only one past the newest near the live edge, and none when off', () => {
    expect(aheadOf('delta', 20, 3, null, 0)).toEqual([21, 22, 23]);
    // After a full snapshot live-events asks for the same fragment's delta.
    expect(aheadOf('full', 20, 3, null, 0)).toEqual([20, 21, 22]);
    expect(aheadOf('delta', 20, 3, { frag: 22, at: 0 }, 5_000)).toEqual([21, 22]);
    expect(aheadOf('delta', 22, 3, { frag: 22, at: 0 }, 5_000)).toEqual([23]);
    // The edge is forgotten 10 s after a fragment was last missing.
    expect(aheadOf('delta', 22, 3, { frag: 22, at: 0 }, 10_000)).toEqual([23, 24, 25]);
    expect(aheadOf('delta', 20, 0, null, 0)).toEqual([]);
  });
});

describe('download-ahead: the proxy (a fake relay on this PC)', () => {
  it("refuses everything but GET and HEAD of Valve's broadcast hosts over http, before fetching anything", async () => {
    const { r, proxy: open, url } = await setup();
    const strict = await startRelayProxy({ ahead: 3, port: 0 });
    servers.push(strict);
    const refused = await via(strict, url('/sync'));
    expect(refused.status).toBe(403);
    expect(text(refused)).toMatch(/Only Valve's broadcast hosts/);
    expect((await via(strict, 'https://dist1-ord1.steamcontent.com/tv/1/sync')).status).toBe(403);
    expect((await via(open, `${B}/sync`)).status).toBe(400);
    expect((await via(open, url('/sync'), { method: 'POST' })).status).toBe(405);
    // CONNECT (an https tunnel) can't be looked into, so it's refused too.
    const answer = await new Promise<string>((resolve) => {
      const s = net.connect(strict.port, '127.0.0.1', () => s.write('CONNECT dist1-ord1.steamcontent.com:443 HTTP/1.1\r\nHost: dist1-ord1.steamcontent.com:443\r\n\r\n'));
      let buf = ''; s.on('data', (c) => { buf += c.toString(); }); s.on('end', () => resolve(buf)); s.on('error', () => resolve(buf));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 403/);
    expect(r.hits.size).toBe(0);
  });

  it('passes /sync and HEAD on unchanged, keeping its own hop-by-hop headers', async () => {
    const { r, proxy, url } = await setup(relay(), { ahead: 0 });
    const head = await via(proxy, url('/sync'), { method: 'HEAD', headers: { 'proxy-connection': 'keep-alive' } });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    const sync = await via(proxy, url('/sync'));
    expect(JSON.parse(text(sync))).toMatchObject({ fragment: 10, signup_fragment: 2 });
    expect(sync.headers['x-relay']).toBe('fake');
    expect(r.got[0]!.headers['proxy-connection']).toBeUndefined();
    expect(r.got[0]!.headers.accept).toBe('*/*');
    expect((await via(proxy, url('/40/delta'))).status).toBe(200);
    // Off: nothing is downloaded ahead.
    expect([...r.hits.keys()]).toEqual([`${B}/sync`, `${B}/40/delta`]);
  });

  it('downloads the next fragments when live-events asks for one, and answers the next asks from them', async () => {
    const { r, proxy, url } = await setup();
    expect(text(await via(proxy, url('/20/delta')))).toBe('delta 20');
    await until(() => r.hit('/21/delta') + r.hit('/22/delta') + r.hit('/23/delta') === 3, 'three fragments ahead');
    // As live-events does: one fragment after the other.
    for (let f = 21; f <= 30; f++) expect(text(await via(proxy, url(`/${f}/delta`)))).toBe(`delta ${f}`);
    for (let f = 20; f <= 30; f++) expect(r.hit(`/${f}/delta`)).toBe(1);
    const s = proxy.stats();
    expect(s).toMatchObject({ ahead: 3, asked: 11, fetched: 1, early: 0, failed: 0 });
    expect(s.ready + s.waited).toBe(10);
    expect(s.recent).toEqual({ asked: 11, ahead: 10 });
    expect(aheadNote(s, false)).toBe('downloaded ahead 10/11 fragments in the last minute');
    expect(aheadNote(s, true)).toMatch(/^10 of the 11 fragments live-events asked for in the last minute were downloaded ahead; 10 of 11 since the start · 0 tried before Valve had them · /);
  });

  it('waits for a fragment that is still downloading instead of fetching it twice', async () => {
    const { r, proxy, url } = await setup(relay({ edge: 1000, delayMs: 80 }));
    await via(proxy, url('/20/delta'));
    expect(text(await via(proxy, url('/21/delta')))).toBe('delta 21');
    expect(r.hit('/21/delta')).toBe(1);
    expect(proxy.stats()).toMatchObject({ asked: 2, fetched: 1 });
  });

  it('at the live edge tries one fragment ahead, not three, and always asks Valve for what live-events asks', async () => {
    let t = 0;
    const { r, proxy, url } = await setup(relay({ edge: 21 }), { now: () => t });
    await via(proxy, url('/20/delta'));
    await until(() => proxy.stats().early === 2, '22 and 23 not there yet');
    expect([r.hit('/21/delta'), r.hit('/22/delta'), r.hit('/23/delta')]).toEqual([1, 1, 1]);

    t = 5_000; r.state.edge = 22;
    expect(text(await via(proxy, url('/21/delta')))).toBe('delta 21');
    await until(() => r.hit('/22/delta') === 2, '22 tried again');
    expect(text(await via(proxy, url('/22/delta')))).toBe('delta 22');
    await until(() => r.hit('/23/delta') === 2, '23 tried again');
    expect(r.hit('/24/delta')).toBe(0);
    // Not there for live-events either: Valve's 404 goes to it, and its next ask goes to Valve again.
    expect((await via(proxy, url('/23/delta'))).status).toBe(404);
    t = 8_000; r.state.edge = 23;
    expect(text(await via(proxy, url('/23/delta')))).toBe('delta 23');
    await until(() => r.hit('/24/delta') === 1, '24 tried');
    // The relay counts the ask before its 404 reaches the proxy; the clock moves on only once the proxy has it.
    await until(() => proxy.stats().early === 4, '24 not there yet');
    expect(r.hit('/25/delta')).toBe(0);

    // Behind again, with no fragment missing for 10 s: three ahead.
    t = 20_000; r.state.edge = 40;
    await via(proxy, url('/24/delta'));
    await until(() => r.hit('/25/delta') + r.hit('/26/delta') + r.hit('/27/delta') === 3, 'three ahead again');
  });

  it("starts a new stream's start, full and first deltas together when /sync answers, gzipped or not", async () => {
    const { r, proxy, url } = await setup();
    const gz = { 'accept-encoding': 'gzip' };
    const sync = await via(proxy, url('/sync'), { headers: gz });
    expect(sync.headers['content-encoding']).toBe('gzip');
    expect(JSON.parse(gunzipSync(sync.body).toString())).toMatchObject({ fragment: 10 });
    await until(() => ['/2/start', '/10/full', '/10/delta', '/11/delta', '/12/delta'].every((p) => r.hit(p) === 1), 'the stream start');
    for (const p of ['/2/start', '/10/full', '/10/delta']) {
      const g = await via(proxy, url(p), { headers: gz });
      expect(gunzipSync(g.body).toString()).toBe(p.split('/').reverse().join(' ').trim());
    }
    expect(proxy.stats()).toMatchObject({ asked: 3, fetched: 0 });
    expect(r.hit('/10/full')).toBe(1);
    // Asked without gzip, the same address is a different answer: fetched for it.
    expect(text(await via(proxy, url('/10/full')))).toBe('full 10');
    expect(r.hit('/10/full')).toBe(2);
  });

  it('keeps no more than its byte budget', async () => {
    const { r, proxy, url } = await setup(relay(), { maxBytes: 20 });
    await via(proxy, url('/20/delta'));
    await until(() => r.hit('/23/delta') === 1, 'three ahead');
    await until(() => proxy.stats().bytes >= 32, 'all downloaded');
    // The oldest were dropped to keep the newest (8 bytes each, 32 in all).
    await via(proxy, url('/20/delta'));
    expect(r.hit('/20/delta')).toBe(2);
  });

  it('frees its port when closed', async () => {
    const { proxy } = await setup();
    const port = proxy.port;
    await proxy.close();
    servers.splice(servers.indexOf(proxy), 1);
    const again = await startRelayProxy({ ahead: 1, port });
    servers.push(again);
    expect(again.port).toBe(port);
  });
});
