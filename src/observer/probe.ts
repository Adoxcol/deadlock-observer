import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readSync, statSync, type WriteStream } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { fileStamp } from '../live/recording.js';
import { BROADCAST_URL_RE, PLAYCAST_TICK_RE, type ProbeLine } from './analyze.js';

/**
 * `observer probe`: talks to the observer PC's own Deadlock client through its developer console.
 *
 *  - netcon mode (`--port`): plain-text TCP console opened by the `-netconport <port>` launch option.
 *    Retail Deadlock opens it only with `-insecure` too (gate G3, November 2026). Output is read and typed commands are sent.
 *  - tail mode (`--tail`): follows the console log written with `-condebug`. Read-only.
 *
 * Every console line, command, mark and slot-walk step is written with a timestamp to `probe-<stamp>.ndjson`
 * for `observer analyze --probe`. No injection, no memory access: it only uses the console the game exposes.
 */
export interface ProbeOptions {
  host: string;
  port: number | null;
  tail: string | null;
  fromStart: boolean;
  outDir: string;
  label?: string;
  allowRemote: boolean;
  input?: NodeJS.ReadableStream;
  log?: (line: string) => void;
  reconnectMs?: number;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
export const stripControl = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
const clock = (ms = Date.now()) => new Date(ms).toISOString().slice(11, 23);

export class ProbeLog {
  readonly path: string;
  private out: WriteStream;
  constructor(dir: string, label: string, private now: () => number = Date.now) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `${label}-${fileStamp(new Date(now()))}.ndjson`);
    this.out = createWriteStream(this.path, { flags: 'a' });
    this.out.on('error', (e) => console.warn(`[probe] log ${this.path}: ${e.message}`));
  }
  write(k: ProbeLine['k'], v: string, n?: number): ProbeLine {
    const line: ProbeLine = n === undefined ? { t: this.now(), k, v } : { t: this.now(), k, v, n };
    this.out.write(`${JSON.stringify(line)}\n`);
    return line;
  }
  close(): Promise<void> { return new Promise((r) => this.out.end(() => r())); }
}

export const PROBE_HELP = `Probe commands (anything else is sent to the game console in netcon mode):
  <Enter>                    mark "kill": press when the observer screen shows a kill
  :mark <label>              timestamped mark, e.g. ":mark slot3=Haze" or ":mark kill"
  :walk [from] [to] [sec]    send "spec_player n" for n = from..to (default 0 12 4); note who is followed
  :every <sec> <command>     send a command repeatedly, e.g. ":every 5 status_json"
  :stop                      stop :walk and :every
  :urls                      list broadcast URLs seen in the console
  :help                      this text
  :quit                      exit`;

export async function runProbe(o: ProbeOptions): Promise<{ path: string }> {
  const log = o.log ?? ((s: string) => console.log(s));
  if (o.port === null && o.tail === null) throw new Error('Give --port <netcon port> (with -netconport in the launch options) and/or --tail <path to console.log>');
  if (o.port !== null && !LOOPBACK.has(o.host) && !o.allowRemote) {
    throw new Error(`Refusing to connect to ${o.host}: netcon has no password and should only listen on this PC. Pass --allow-remote if you really mean it.`);
  }
  const plog = new ProbeLog(o.outDir, o.label ?? 'probe');
  const info = (s: string) => { plog.write('info', s); log(`${clock()} ** ${s}`); };
  log(`Probe log: ${plog.path}`);
  log(PROBE_HELP);

  const urls = new Set<string>();
  let tickLines = 0;
  const onConsoleLine = (raw: string) => {
    const line = stripControl(raw).trimEnd();
    if (!line) return;
    plog.write('out', line);
    log(`${clock()}  ${line}`);
    for (const m of line.matchAll(BROADCAST_URL_RE)) {
      const u = m[0].replace(/[.,;)]+$/, '');
      if (urls.has(u)) continue;
      urls.add(u); plog.write('url', u);
      log(`${clock()} >> broadcast URL candidate: ${u}\n             record it with: npm run observer -- record --broadcast-url "${u}"`);
    }
    if (PLAYCAST_TICK_RE.test(line) && ++tickLines === 1) info('playcast tick lines are being printed: analyze --probe can measure the lead automatically');
  };

  // ---- netcon ----
  let sock: net.Socket | null = null;
  let quitting = false;
  let lastErr = '';
  let reconnectTimer: NodeJS.Timeout | null = null;
  const connect = () => {
    if (o.port === null || quitting) return;
    const s = net.connect({ host: o.host, port: o.port });
    const dec = new StringDecoder('utf8'); let buf = '';
    s.on('connect', () => { sock = s; lastErr = ''; info(`netcon connected to ${o.host}:${o.port}`); });
    s.on('data', (chunk: Buffer) => {
      buf += dec.write(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) { onConsoleLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    s.on('error', (e: NodeJS.ErrnoException) => {
      const msg = e.code === 'ECONNREFUSED' ? `nothing listening on ${o.host}:${o.port}. Is Deadlock running with "-netconport ${o.port}"? (unverified; retrying every ${(o.reconnectMs ?? 2000) / 1000} s)` : `netcon error: ${e.message}`;
      if (msg !== lastErr) { lastErr = msg; info(msg); }
    });
    s.on('close', () => {
      if (sock === s) { sock = null; if (!quitting) info('netcon disconnected'); }
      if (buf) { onConsoleLine(buf); buf = ''; }
      if (!quitting) reconnectTimer = setTimeout(connect, o.reconnectMs ?? 2000);
    });
  };
  connect();

  // ---- console.log tail ----
  let tailTimer: NodeJS.Timeout | null = null;
  if (o.tail !== null) {
    const path = o.tail;
    let pos = !o.fromStart && existsSync(path) ? statSync(path).size : 0;
    const dec = new StringDecoder('utf8'); let buf = ''; let missing = false;
    info(`tailing ${path} from ${pos === 0 ? 'the start' : `byte ${pos} (new lines only)`}`);
    tailTimer = setInterval(() => {
      let size: number;
      try { size = statSync(path).size; missing = false; } catch { if (!missing) { missing = true; info(`${path} not found yet; launch Deadlock with -condebug`); } return; }
      if (size < pos) { pos = 0; info('console log was truncated or replaced; reading from the start'); }
      while (pos < size) {
        const len = Math.min(size - pos, 1 << 20); const b = Buffer.alloc(len);
        const fd = openSync(path, 'r');
        try { readSync(fd, b, 0, len, pos); } finally { closeSync(fd); }
        pos += len; buf += dec.write(b);
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) { onConsoleLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
      }
    }, 150);
  }

  // ---- operator commands ----
  let walking = false;
  let everyTimer: NodeJS.Timeout | null = null;
  let marks = 0;
  const send = (cmd: string, kind: 'cmd' | 'walk' = 'cmd', n?: number): boolean => {
    if (!sock) { info(o.port === null ? 'tail mode is read-only: type commands in the game console or use keybinds' : 'not connected to netcon; command not sent'); return false; }
    sock.write(`${cmd}\n`);
    plog.write(kind, cmd, n);
    return true;
  };
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const walk = async (from: number, to: number, sec: number) => {
    if (walking) { info('a walk is already running (:stop to cancel)'); return; }
    walking = true;
    const step = from <= to ? 1 : -1;
    for (let n = from; walking && (step > 0 ? n <= to : n >= to); n += step) {
      if (!send(`spec_player ${n}`, 'walk', n)) break;
      log(`${clock()} -> spec_player ${n}: note who the observer follows now, e.g. ":mark slot${n}=<hero or name>"`);
      await wait(sec * 1000);
    }
    if (walking) info('walk finished');
    walking = false;
  };

  return new Promise((resolve) => {
    const rl = createInterface({ input: o.input ?? process.stdin });
    const quit = async () => {
      if (quitting) return;
      quitting = true; walking = false;
      if (everyTimer) clearInterval(everyTimer);
      if (tailTimer) clearInterval(tailTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      sock?.end(); sock = null;
      rl.close();
      await plog.close();
      log(`Probe log saved: ${plog.path}`);
      resolve({ path: plog.path });
    };
    rl.on('close', () => void quit());
    rl.on('line', (raw) => {
      const line = raw.trim();
      if (!line) { marks++; plog.write('mark', 'kill'); log(`${clock()} mark #${marks} kill`); return; }
      if (!line.startsWith(':')) { send(line); return; }
      const [cmd, ...args] = line.slice(1).split(/\s+/);
      switch (cmd) {
        case 'mark': case 'm': { marks++; const label = args.join(' ') || 'kill'; plog.write('mark', label); log(`${clock()} mark #${marks} ${label}`); break; }
        case 'walk': {
          const [a = 0, b = 12, c = 4] = args.map(Number);
          if (![a, b, c].every(Number.isFinite) || c <= 0) { info('usage: :walk [from] [to] [seconds]'); break; }
          void walk(a, b, c); break;
        }
        case 'every': {
          const sec = Number(args[0]); const command = args.slice(1).join(' ');
          if (!Number.isFinite(sec) || sec < 1 || !command) { info('usage: :every <seconds ≥ 1> <command>'); break; }
          if (everyTimer) clearInterval(everyTimer);
          send(command); everyTimer = setInterval(() => send(command), sec * 1000);
          info(`sending "${command}" every ${sec} s (:stop to cancel)`); break;
        }
        case 'stop': walking = false; if (everyTimer) { clearInterval(everyTimer); everyTimer = null; } info('stopped walk/every'); break;
        case 'urls': log(urls.size ? [...urls].join('\n') : 'no broadcast URLs seen yet'); break;
        case 'help': log(PROBE_HELP); break;
        case 'quit': case 'q': void quit(); break;
        default: info(`unknown command :${cmd ?? ''} (:help)`);
      }
    });
  });
}
