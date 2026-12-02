import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { isBroadcastHost } from './record.js';

/**
 * Download-ahead for live-events. live-events (deadlock-api's `live-events/`, through its `haste` crate) downloads a
 * broadcast one request at a time: `HEAD /sync` until the broadcast is live, `GET /sync`, `/<signup>/start`,
 * `/<n>/full`, then `/<n>/delta`, `/<n+1>/delta`… each only after the last arrived. From a PC far from Valve's relay each
 * 3 s fragment took about as long to download, so telemetry fell behind the picture (from 6 s to 37 s in 4 minutes on a
 * real match, November 2026), while 3 downloads at once ran at 2.6× real time (`observer fetchtest`).
 *
 * live-events accepts only Valve's broadcast addresses (*.steamcontent.com, *.valve.net), so nothing can stand in for the
 * relay at another address. This is an HTTP forward proxy instead: live-events' HTTP client sends its requests through
 * the proxy named in `HTTP_PROXY` (seen November 2026: every relay request of a container started with it arrived here,
 * by way of `host.docker.internal`). When live-events asks for fragment n, the proxy also downloads the next few, so they
 * are here when it asks. The answers are Valve's own bytes and headers, unchanged.
 *
 * It fetches only from Valve's broadcast hosts, only GET and HEAD over http, and listens on 127.0.0.1 only.
 */

export type FragmentKind = 'start' | 'full' | 'delta';
export interface FragmentRef { base: string; frag: number; kind: FragmentKind }

/** A broadcast fragment's address (`<broadcast>/<n>/start|full|delta`), or null. */
export function fragmentRef(url: URL): FragmentRef | null {
  const m = /^(.*)\/(\d{1,9})\/(start|full|delta)$/.exec(url.pathname);
  return m && !url.search ? { base: `${url.origin}${m[1]}`, frag: Number(m[2]), kind: m[3] as FragmentKind } : null;
}

const fragmentUrl = (base: string, frag: number, kind: FragmentKind) => `${base}/${frag}/${kind}`;

/** How long a fragment that wasn't there yet marks the live edge. */
export const EDGE_MS = 10_000;
/** How long a fragment that wasn't there yet isn't tried again ahead of live-events (live-events' own requests always go). */
const NOT_THERE_MS = 2_000;
const UPSTREAM_TIMEOUT_MS = 30_000;

/**
 * The deltas to download ahead once live-events has fragment `frag`: after a full snapshot it asks for the same
 * fragment's delta next, after a delta for the next one. Near the live edge (a delta wasn't there yet in the last 10 s)
 * only the first one not known to be missing is tried, so a live-events that has caught up costs Valve's relay one extra
 * request per fragment, not `ahead` of them.
 */
export function aheadOf(kind: 'full' | 'delta', frag: number, ahead: number, edge: { frag: number; at: number } | null, now: number): number[] {
  const first = kind === 'full' ? frag : frag + 1;
  let last = first + ahead - 1;
  if (edge && now - edge.at < EDGE_MS) last = Math.min(last, Math.max(edge.frag, first));
  const out: number[] = [];
  for (let f = first; f <= last; f++) out.push(f);
  return out;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** The headers that go on past a proxy: not the hop-by-hop ones, nor those the `Connection` header names. */
export function endToEnd(h: IncomingHttpHeaders, drop: string[] = []): OutgoingHttpHeaders {
  const named = String(h.connection ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k) || named.includes(k) || drop.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface RelayProxyOptions {
  /** Fragments downloaded ahead of the one live-events asks for; 0 only passes requests on. */
  ahead: number;
  /** 0 picks a free port. */
  port: number;
  host?: string;
  /** Which addresses it fetches; Valve's broadcast hosts over http by default (the tests use a relay on this PC). */
  allow?: (url: URL) => boolean;
  /** The most fragment bytes it keeps (64 MB by default; a fragment is about half a megabyte). */
  maxBytes?: number;
  now?: () => number;
}

export interface RelayProxyStats {
  ahead: number;
  /** Fragments live-events asked for. */
  asked: number;
  /** Of those: already downloaded, still downloading (it waited for the rest), or fetched only when asked. */
  ready: number;
  waited: number;
  fetched: number;
  /** Fragments downloaded ahead; of those, not there yet (Valve hadn't made them) or failed. */
  prefetched: number;
  early: number;
  failed: number;
  /** Bytes downloaded from Valve's relay. */
  bytes: number;
  /** The last minute: fragments asked for, and of those downloaded ahead (ready or waited). */
  recent: { asked: number; ahead: number };
}

export interface RelayProxy {
  readonly port: number;
  stats(): RelayProxyStats;
  close(): Promise<void>;
}

interface Fetched { status: number; headers: OutgoingHttpHeaders; body: Buffer }
interface Entry { at: number; done: Promise<Fetched | Error>; result?: Fetched }

function download(agent: http.Agent, url: string, method: 'GET' | 'HEAD', headers: OutgoingHttpHeaders): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: endToEnd(res.headers), body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => req.destroy(new Error(`no answer in ${UPSTREAM_TIMEOUT_MS / 1000} s`)));
    req.on('error', reject);
    req.end();
  });
}

function reply(res: ServerResponse, status: number, text: string) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function send(res: ServerResponse, r: Fetched, head: boolean) {
  res.writeHead(r.status, head ? r.headers : { ...r.headers, 'content-length': r.body.length });
  res.end(head ? undefined : r.body);
}

/** `/sync`'s answer: the fragment a new viewer starts at, and the signup fragment for `/start`. */
function syncFragments(r: Fetched): { fragment: number; signup: number } | null {
  try {
    const raw = /gzip/i.test(String(r.headers['content-encoding'] ?? '')) ? gunzipSync(r.body) : r.body;
    const j = JSON.parse(raw.toString('utf8')) as { fragment?: unknown; signup_fragment?: unknown };
    const ok = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
    return ok(j.fragment) && ok(j.signup_fragment) ? { fragment: j.fragment, signup: j.signup_fragment } : null;
  } catch { return null; }
}

export async function startRelayProxy(o: RelayProxyOptions): Promise<RelayProxy> {
  const allow = o.allow ?? ((u: URL) => u.protocol === 'http:' && isBroadcastHost(u.href));
  const now = o.now ?? Date.now;
  const maxBytes = o.maxBytes ?? 64 * 1024 * 1024;
  const ahead = Math.max(0, Math.floor(o.ahead));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  const entries = new Map<string, Entry>();
  let kept = 0;
  const missing = new Map<string, number>();
  const bases = new Map<string, { newest: number; edge: { frag: number; at: number } | null }>();
  const st = { asked: 0, ready: 0, waited: 0, fetched: 0, prefetched: 0, early: 0, failed: 0, bytes: 0 };
  const recent: { at: number; ahead: boolean }[] = [];

  const baseOf = (base: string) => {
    let b = bases.get(base);
    if (!b) { b = { newest: -1, edge: null }; bases.set(base, b); }
    return b;
  };
  // The same address can come back gzipped or not, depending on what was asked for.
  const keyOf = (url: string, headers: OutgoingHttpHeaders) => `${url} ${String(headers['accept-encoding'] ?? '')}`;

  const keep = (e: Entry, r: Fetched) => {
    e.result = r; kept += r.body.length;
    const old = now() - 10 * 60_000;
    for (const [k, x] of entries) {
      if (kept <= maxBytes && x.at >= old) break;
      if (x.result && x !== e) { entries.delete(k); kept -= x.result.body.length; }
    }
  };
  const notThere = (key: string, ref: FragmentRef) => {
    const t = now();
    missing.set(key, t);
    if (missing.size > 500) for (const [k, at] of missing) if (t - at > NOT_THERE_MS) missing.delete(k);
    if (ref.kind !== 'delta') return;
    const b = baseOf(ref.base);
    // The lowest delta Valve doesn't have yet is the live edge; once live-events has it, the next one missing is.
    if (!b.edge || t - b.edge.at >= EDGE_MS || ref.frag <= b.edge.frag || b.edge.frag <= b.newest) b.edge = { frag: ref.frag, at: t };
    else b.edge.at = t;
  };

  const fetchInto = (key: string, url: string, ref: FragmentRef, headers: OutgoingHttpHeaders, early: boolean): Entry => {
    const e: Entry = { at: now(), done: Promise.resolve(new Error('not started')) };
    const drop = () => { if (entries.get(key) === e) entries.delete(key); };
    e.done = download(agent, url, 'GET', headers).then((r) => {
      st.bytes += r.body.length;
      if (r.status === 200) {
        if (ref.kind === 'delta') { const b = baseOf(ref.base); b.newest = Math.max(b.newest, ref.frag); }
        keep(e, r);
        return r;
      }
      drop();
      if (r.status === 404) { notThere(key, ref); if (early) st.early++; } else if (early) st.failed++;
      return r;
    }, (err: Error) => { drop(); if (early) st.failed++; return err; });
    entries.set(key, e);
    return e;
  };

  const prefetch = (base: string, frags: number[], kind: FragmentKind, headers: OutgoingHttpHeaders) => {
    for (const f of frags) {
      const url = fragmentUrl(base, f, kind); const key = keyOf(url, headers);
      if (entries.has(key)) continue;
      const m = missing.get(key);
      if (m !== undefined && now() - m < NOT_THERE_MS) continue;
      st.prefetched++;
      fetchInto(key, url, { base, frag: f, kind }, headers, true);
    }
  };
  const after = (ref: FragmentRef, headers: OutgoingHttpHeaders) => {
    if (ref.kind === 'start' || !ahead) return;
    prefetch(ref.base, aheadOf(ref.kind, ref.frag, ahead, baseOf(ref.base).edge, now()), 'delta', headers);
  };

  async function handle(req: http.IncomingMessage, res: ServerResponse) {
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch {
      return reply(res, 400, 'This is the observer\'s download-ahead proxy for live-events: it takes absolute http:// addresses of Valve broadcasts.\n');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Only GET and HEAD.\n');
    if (url.protocol !== 'http:' || !allow(url)) return reply(res, 403, `Only Valve's broadcast hosts (*.steamcontent.com, *.valve.net) over http, not ${url.protocol}//${url.host}.\n`);
    const headers = endToEnd(req.headers, ['host']);
    const head = req.method === 'HEAD';
    const ref = head ? null : fragmentRef(url);

    if (!ref) {
      const r = await download(agent, url.href, head ? 'HEAD' : 'GET', headers).catch((e: Error) => e);
      if (r instanceof Error) return reply(res, 502, `Couldn't reach ${url.host}: ${r.message}\n`);
      st.bytes += r.body.length;
      send(res, r, head);
      // A new live-events stream reads /sync and then needs start, full and the deltas after it: all at once, not in turn.
      if (!head && ahead && r.status === 200 && url.pathname.endsWith('/sync')) {
        const s = syncFragments(r);
        const base = `${url.origin}${url.pathname.slice(0, -'/sync'.length)}`;
        if (s) {
          prefetch(base, [s.signup], 'start', headers);
          prefetch(base, [s.fragment], 'full', headers);
          prefetch(base, aheadOf('full', s.fragment, ahead, baseOf(base).edge, now()), 'delta', headers);
        }
      }
      return;
    }

    st.asked++;
    const key = keyOf(url.href, headers);
    const e = entries.get(key);
    let how: 'ready' | 'waited' | 'fetched' = e?.result ? 'ready' : e ? 'waited' : 'fetched';
    if (e) after(ref, headers);
    let r = e ? await e.done : null;
    if (!r || r instanceof Error || r.status !== 200) {
      // Not there when it was fetched ahead (or that failed): live-events' own request always goes to Valve.
      how = 'fetched';
      r = await fetchInto(key, url.href, ref, headers, false).done;
      if (!(r instanceof Error) && r.status === 200) after(ref, headers);
    }
    st[how]++;
    const t = now();
    recent.push({ at: t, ahead: how !== 'fetched' });
    while (recent.length && t - recent[0]!.at > 60_000) recent.shift();
    if (r instanceof Error) return reply(res, 502, `Couldn't download ${url.href}: ${r.message}\n`);
    send(res, r, false);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => { if (!res.headersSent) reply(res, 502, `${(e as Error).message}\n`); else res.destroy(); });
  });
  // live-events keeps its connection; closing it while idle makes its next request fail and wait for a retry.
  server.keepAliveTimeout = 65_000;
  server.on('clientError', (_e, sock) => sock.destroy());
  server.on('connect', (_req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host ?? '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });

  return {
    port: (server.address() as AddressInfo).port,
    stats: () => {
      const t = now();
      const last = recent.filter((x) => t - x.at <= 60_000);
      return { ahead, ...st, recent: { asked: last.length, ahead: last.filter((x) => x.ahead).length } };
    },
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
      agent.destroy();
    }),
  };
}

const mb = (n: number) => `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} MB`;

/** For the spectator's status line (`long` false) and its :status. */
export function aheadNote(s: RelayProxyStats, long: boolean): string {
  if (!s.asked) return long ? `download-ahead (${s.ahead} fragments) is on; live-events hasn't asked it for a fragment yet` : 'download-ahead: nothing asked yet';
  const r = s.recent;
  if (!long) return `downloaded ahead ${r.ahead}/${r.asked} fragments in the last minute`;
  const lastMinute = r.asked
    ? `${r.ahead} of the ${r.asked} fragments live-events asked for in the last minute were downloaded ahead`
    : 'live-events asked for no fragment in the last minute';
  return `${lastMinute}; ${s.ready + s.waited} of ${s.asked} since the start · ${s.early} tried before Valve had them${s.failed ? ` · ${s.failed} failed` : ''} · ${mb(s.bytes)} from Valve's relay`;
}
