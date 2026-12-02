import { parseEntityEventName } from '../live/normalize.js';
import { LiveRecorder } from '../live/recording.js';
import { readSse } from '../live/sse.js';
import { gameClock } from './analyze.js';

/**
 * `observer record`: one live-events subscription written verbatim to a recording, plus `/sync` polls of the
 * broadcast. It reads only the public, delayed broadcast that the Watch tab uses; it never talks to the game.
 */
export interface RecordOptions {
  matchId?: string;
  broadcastUrl?: string;
  liveEventsUrl: string;
  apiUrl: string;
  apiKey?: string;
  outDir: string;
  label?: string;
  /** Comma-separated live-events entity types (`subscribed_entities`). Default: everything. */
  entities?: string;
  syncPoll: boolean;
  /** Consecutive failed connection attempts before giving up. */
  maxReconnects: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** Recording metadata `tool` (default `observer record`). */
  tool?: string;
  /** Every event as it is recorded, parsed, with its receipt time. The spectator agent feeds its director from here. */
  onEvent?: (name: string, data: Record<string, unknown>, receiptMs: number) => void;
  /** The broadcast URL, once known. */
  onBroadcastUrl?: (url: string) => void;
  /** Each `/sync` answer that is a JSON object, with its receipt time (needs `syncPoll` and a broadcast URL). */
  onSync?: (body: Record<string, unknown>, receiptMs: number) => void;
}

/** live-events only accepts broadcast URLs on these hosts (mirrors its validate_broadcast_url). */
export function isBroadcastHost(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && (u.hostname.endsWith('.steamcontent.com') || u.hostname.endsWith('.valve.net'));
  } catch { return false; }
}

export interface LiveUrlLookup { status: number | 'error'; url: string | null; keys: string[]; body: string }

/** One call to deadlock-api `/v1/matches/{id}/live/url`. Rate limited upstream (about 6 per hour anonymous). */
export async function lookupBroadcastUrl(apiUrl: string, matchId: string, apiKey: string | undefined, f: typeof fetch = fetch): Promise<LiveUrlLookup> {
  try {
    const res = await f(`${apiUrl.replace(/\/$/, '')}/v1/matches/${encodeURIComponent(matchId)}/live/url`, { headers: apiKey ? { 'X-API-Key': apiKey } : {}, signal: AbortSignal.timeout(20_000) });
    const body = await res.text();
    let parsed: Record<string, unknown> = {};
    try { const j: unknown = JSON.parse(body); if (j && typeof j === 'object' && !Array.isArray(j)) parsed = j as Record<string, unknown>; } catch { /* not JSON */ }
    const url = res.ok && typeof parsed.broadcast_url === 'string' ? parsed.broadcast_url : null;
    return { status: res.status, url, keys: Object.keys(parsed), body: body.slice(0, 400) };
  } catch (e) {
    return { status: 'error', url: null, keys: [], body: (e as Error).message };
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export interface RecordResult { path: string; events: number; ended: boolean; reason: string }

export async function runRecord(o: RecordOptions): Promise<RecordResult> {
  const log = o.log ?? ((s: string) => console.log(s));
  const f = o.fetchImpl ?? fetch;
  const liveEvents = o.liveEventsUrl.replace(/\/$/, '');
  let broadcastUrl = o.broadcastUrl ?? null;
  let lookup: LiveUrlLookup | null = null;

  if (!broadcastUrl && o.matchId) {
    log(`Asking ${o.apiUrl} for the broadcast URL of match ${o.matchId} (rate limited: about 6 lookups per hour without an API key)…`);
    lookup = await lookupBroadcastUrl(o.apiUrl, o.matchId, o.apiKey, f);
    if (lookup.url) { broadcastUrl = lookup.url; log(`  ${lookup.status}: broadcast URL found (response fields: ${lookup.keys.join(', ')})`); }
    else log(`  ${lookup.status}: no broadcast URL. Response: ${lookup.body || '(empty)'}\n  Falling back to live-events' own lookup for this match id.`);
  }
  if (broadcastUrl && !isBroadcastHost(broadcastUrl)) throw new Error(`live-events only accepts *.steamcontent.com or *.valve.net broadcast URLs, got ${broadcastUrl}`);
  if (broadcastUrl) { log(`\nObserver client: run this in the Deadlock console to watch the same broadcast:\n  playcast "${broadcastUrl}"\n`); o.onBroadcastUrl?.(broadcastUrl); }

  const qs = new URLSearchParams();
  if (o.entities) qs.set('subscribed_entities', o.entities);
  let streamUrl: string;
  if (broadcastUrl) { qs.set('broadcast_url', broadcastUrl); streamUrl = `${liveEvents}/v1/live/demo/events?${qs.toString()}`; }
  else if (o.matchId) streamUrl = `${liveEvents}/v1/matches/${encodeURIComponent(o.matchId)}/live/demo/events${qs.toString() ? `?${qs.toString()}` : ''}`;
  else throw new Error('Give --match <deadlock match id> or --broadcast-url <url>');

  const rec = new LiveRecorder(o.outDir, o.label ?? (o.matchId ? `match-${o.matchId}` : 'broadcast'), {
    tool: o.tool ?? 'observer record', matchId: o.matchId ?? null, broadcastUrl, streamUrl, entities: o.entities ?? null,
    liveUrlLookup: lookup ? { status: lookup.status, keys: lookup.keys, found: lookup.url !== null, body: lookup.url ? undefined : lookup.body } : null,
  });
  log(`Recording to ${rec.path}\nStop with Ctrl+C; the file stays readable.`);

  const ac = new AbortController();
  o.signal?.addEventListener('abort', () => ac.abort(), { once: true });
  let lastTick: number | null = null; let lastGt: number | null = null; let kills = 0; let lastEventAt: number | null = null; let ended = false;
  const players = new Set<number>();

  const status = setInterval(() => {
    const ago = lastEventAt === null ? 'none yet' : `${((Date.now() - lastEventAt) / 1000).toFixed(1)} s ago`;
    log(`[${new Date().toISOString().slice(11, 19)}] ${rec.events} events · tick ${lastTick ?? '?'} · clock ${gameClock(lastGt)} · ${players.size} players · ${kills} kills · last event ${ago}`);
  }, 10_000);
  status.unref();

  let syncTimer: NodeJS.Timeout | null = null;
  if (broadcastUrl && o.syncPoll) {
    const syncUrl = `${broadcastUrl.replace(/\/$/, '')}/sync`;
    const poll = async () => {
      const started = Date.now();
      try {
        const r = await f(syncUrl, { signal: AbortSignal.timeout(4000) });
        const text = await r.text();
        let body: unknown = text.slice(0, 500);
        try { body = JSON.parse(text); } catch { /* keep text */ }
        rec.note('_sync', { status: r.status, ms: Date.now() - started, body });
        if (r.ok && body && typeof body === 'object' && !Array.isArray(body) && o.onSync) {
          try { o.onSync(body as Record<string, unknown>, Date.now()); } catch (e) { log(`sync handler failed: ${(e as Error).message}`); }
        }
      } catch (e) { rec.note('_sync', { status: 'error', ms: Date.now() - started, error: (e as Error).message }); }
    };
    void poll();
    syncTimer = setInterval(() => void poll(), 5000);
    syncTimer.unref();
  }

  let failures = 0; let reason = 'stopped by operator';
  while (!ended && !ac.signal.aborted) {
    try {
      const res = await f(streamUrl, { signal: ac.signal, headers: { Accept: 'text/event-stream' } });
      if (!res.ok || !res.body) { const text = await res.text().catch(() => ''); throw new Error(`live-events answered ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`); }
      log(failures ? 'Reconnected.' : 'Connected to live-events; waiting for events (live-events waits for the broadcast to start)…');
      await readSse(res.body as unknown as AsyncIterable<Uint8Array>, (ev, data) => {
        rec.event(ev, data);
        lastEventAt = Date.now(); failures = 0;
        let d: Record<string, unknown> = {};
        try { d = JSON.parse(data) as Record<string, unknown>; } catch { /* recorded as a string */ }
        if (typeof d.tick === 'number') lastTick = d.tick;
        if (typeof d.game_time === 'number') lastGt = d.game_time;
        if (ev === 'hero_killed') kills++;
        else if (ev === 'error') log(`live-events sent an error event: ${data.slice(0, 300)}`);
        else if (ev === 'end') { ended = true; ac.abort(); }
        else if (parseEntityEventName(ev)?.type === 'player_controller' && typeof d.entity_index === 'number') players.add(d.entity_index);
        if (o.onEvent) { try { o.onEvent(ev, d, lastEventAt); } catch (e) { log(`event handler failed: ${(e as Error).message}`); } }
      });
      if (!ended) throw new Error('stream closed before the end event');
    } catch (e) {
      if (ended || ac.signal.aborted) break;
      failures++;
      const msg = (e as Error).message;
      if (failures > o.maxReconnects) { reason = `gave up after ${o.maxReconnects} failed attempts: ${msg}`; log(reason); break; }
      const wait = Math.min(30_000, 1000 * 2 ** (failures - 1));
      log(`Stream problem: ${msg}. Retrying in ${wait / 1000} s (attempt ${failures}/${o.maxReconnects}).`);
      rec.note('_reconnect', { attempt: failures, error: msg, waitMs: wait });
      await sleep(wait, ac.signal);
    }
  }
  if (ended) reason = 'end event';
  clearInterval(status);
  if (syncTimer) clearInterval(syncTimer);
  await rec.close({ ended, reason });
  log(`\nStopped (${reason}). ${rec.events} events in ${rec.path}`);
  return { path: rec.path, events: rec.events, ended, reason };
}
