import { createReadStream, createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { constants as zc, createGunzip, createGzip, type Gzip } from 'node:zlib';

/**
 * Raw live-events recordings for the Smart Observer Phase 0 test kit.
 *
 * Format: gzipped NDJSON, one object per line: `{"t": <local receipt time, epoch ms>, "e": "<SSE event name>", "d": <event data>}`.
 * `d` is the upstream JSON exactly as received when it is one line of valid JSON. Names starting
 * with `_` are notes written by the recorder (`_meta` first, `_reconnect`, `_sync`, `_end`), never upstream events.
 * Recordings contain Steam IDs and names: keep them private.
 */
export interface RecordedLine { t: number; e: string; d: unknown }
export const RECORDING_FORMAT = 'dbd-live-recording/1';

const pad = (n: number) => String(n).padStart(2, '0');
export function fileStamp(at: Date): string {
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}
export function recordingFileName(label: string, at = new Date()): string {
  const safe = label.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'recording';
  return `${safe}-${fileStamp(at)}.ndjson.gz`;
}

export class LiveRecorder {
  readonly path: string;
  /** Upstream events written (recorder notes excluded). */
  events = 0;
  private gz: Gzip;
  private file: WriteStream;
  private failed: Error | null = null;
  private closing: Promise<void> | null = null;
  private flusher: NodeJS.Timeout;

  constructor(dir: string, label: string, meta: Record<string, unknown> = {}, private now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, recordingFileName(label, new Date(now())));
    this.file = createWriteStream(this.path, { flags: 'wx' });
    this.gz = createGzip();
    this.gz.pipe(this.file);
    const fail = (e: Error) => {
      if (this.failed) return;
      this.failed = e;
      console.warn(`[recorder] ${this.path}: ${e.message}; recording stopped`);
      this.file.destroy();
    };
    this.file.on('error', fail); this.gz.on('error', fail);
    // A sync flush every few seconds keeps the file readable up to that point if the process dies.
    this.flusher = setInterval(() => { if (!this.failed && !this.closing) this.gz.flush(zc.Z_SYNC_FLUSH); }, 3000);
    this.flusher.unref();
    this.note('_meta', { format: RECORDING_FORMAT, startedAt: new Date(now()).toISOString(), ...meta });
  }

  get error(): Error | null { return this.failed; }

  /** Records one SSE event. One-line valid JSON is embedded verbatim; anything else is stored as a JSON string. */
  event(name: string, raw: string, at = this.now()): void {
    let d: string;
    try { JSON.parse(raw); d = /[\r\n]/.test(raw) ? JSON.stringify(JSON.parse(raw)) : raw; } catch { d = JSON.stringify(raw); }
    this.write(`{"t":${at},"e":${JSON.stringify(name)},"d":${d}}\n`);
    this.events++;
  }

  /** Writes a recorder note (`kind` should start with `_`). */
  note(kind: string, info: Record<string, unknown> = {}, at = this.now()): void {
    this.write(`${JSON.stringify({ t: at, e: kind, d: info })}\n`);
  }

  private write(s: string) { if (!this.failed && !this.closing) this.gz.write(s); }

  /** Writes `_end` and finishes the gzip stream. Safe to call more than once. */
  close(info: Record<string, unknown> = {}): Promise<void> {
    if (this.closing) return this.closing;
    clearInterval(this.flusher);
    this.note('_end', { events: this.events, ...info });
    this.closing = new Promise((resolve) => {
      if (this.file.closed) { resolve(); return; }
      this.file.once('close', () => resolve());
      if (this.failed) this.file.destroy(); else this.gz.end();
    });
    return this.closing;
  }
}

export interface ReadStats { lines: number; malformed: number; truncated: boolean }

/**
 * Reads a recording (`.ndjson.gz`, or plain `.ndjson`). Malformed lines are skipped and counted.
 * A truncated gzip (the recorder was killed) yields everything up to the last flush and sets `stats.truncated`.
 */
export async function* readRecording(path: string, stats: ReadStats = { lines: 0, malformed: 0, truncated: false }): AsyncGenerator<RecordedLine> {
  for await (const line of readRecordingLines(path, stats)) {
    if (!line.trim()) continue;
    stats.lines++;
    try {
      const o = JSON.parse(line) as Partial<RecordedLine>;
      if (typeof o.t === 'number' && typeof o.e === 'string') { yield { t: o.t, e: o.e, d: o.d }; continue; }
    } catch { /* counted below */ }
    stats.malformed++;
  }
}

/**
 * A recording's raw lines, unparsed (for scans of big recordings that only need a few fields). A file the recorder is
 * still writing reads up to its last flush, like a truncated one, and sets `stats.truncated`.
 */
export async function* readRecordingLines(path: string, stats: Pick<ReadStats, 'truncated'> = { truncated: false }): AsyncGenerator<string> {
  const input = createReadStream(path);
  let src: AsyncIterable<Buffer> = input;
  if (path.endsWith('.gz')) {
    const gunzip = createGunzip();
    input.on('error', (e) => gunzip.destroy(e));
    input.pipe(gunzip);
    src = gunzip;
  }
  const dec = new TextDecoder();
  let buf = '';
  try {
    for await (const chunk of src) {
      buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        yield line;
      }
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (!code.startsWith('Z_')) throw e;
    stats.truncated = true;
    buf = ''; // a partial last line after a cut-off gzip is not trustworthy
  } finally {
    input.destroy(); // also when the reader stops early
  }
  const rest = buf + dec.decode();
  if (rest) yield rest;
}
