import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { stripControl } from './probe.js';

/**
 * A line-based link to the observer client's developer console over netcon: the plain-text TCP console that the
 * `-netconport <port>` launch option opens. It only uses the console the game exposes: no injection, no memory access.
 *
 * Retail Deadlock opens it only with `-insecure` too (gate G3, November 2026), and the link proves it while it runs.
 * After connecting it sends `echo <token>` and counts as verified only when a line that is exactly the token comes back.
 * The check repeats every `heartbeatMs`, and a missed answer (game hung, console gone) makes it unverified again. `send`
 * refuses commands unless the link is verified.
 */
export type NetconState = 'connecting' | 'unverified' | 'verified' | 'stopped';

export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const TOKEN_RE = /dbd-observer-[0-9a-f]{8}/;

export interface NetconOptions {
  host: string;
  port: number;
  /** netcon has no password, so anything but this PC is refused unless this is set. */
  allowRemote?: boolean;
  reconnectMs?: number;
  heartbeatMs?: number;
  /** How long the console has to answer a check. */
  answerMs?: number;
  /** Every console line except the link's own checks. */
  onLine?: (line: string, atMs: number) => void;
  onState?: (state: NetconState, note: string) => void;
  /** Every command written, the link's own checks included. */
  onSend?: (command: string, atMs: number) => void;
}

export class NetconLink {
  state: NetconState = 'connecting';
  note = 'connecting';
  private sock: net.Socket | null = null;
  private token: string | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private answerTimer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private o: NetconOptions) {
    if (!LOOPBACK.has(o.host) && !o.allowRemote) {
      throw new Error(`Refusing to connect to ${o.host}: netcon has no password and should only listen on this PC. Pass --allow-remote if you really mean it.`);
    }
  }

  get verified() { return this.state === 'verified'; }

  start() {
    this.connect();
    this.heartbeat = setInterval(() => this.check(), this.o.heartbeatMs ?? 10_000);
  }

  stop() {
    this.stopped = true;
    for (const t of [this.reconnectTimer, this.answerTimer]) if (t) clearTimeout(t);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.sock?.end(); this.sock = null;
    this.setState('stopped', 'stopped');
  }

  /** Sends one console command. Returns false, and sends nothing, unless the console has answered its check. */
  send(command: string): boolean {
    return this.verified && this.write(command);
  }

  private write(command: string): boolean {
    const clean = command.replace(/[\r\n]+/g, ' ').trim();
    if (!clean || !this.sock) return false;
    this.sock.write(`${clean}\n`);
    this.o.onSend?.(clean, Date.now());
    return true;
  }

  private setState(state: NetconState, note: string) {
    if (state === this.state && note === this.note) return;
    const changed = state !== this.state;
    this.state = state; this.note = note;
    if (changed || state !== 'verified') this.o.onState?.(state, note);
  }

  private connect() {
    if (this.stopped) return;
    const s = net.connect({ host: this.o.host, port: this.o.port });
    const dec = new StringDecoder('utf8'); let buf = '';
    s.on('connect', () => { this.sock = s; this.setState('unverified', 'connected; checking that the console answers'); this.check(); });
    s.on('data', (chunk: Buffer) => {
      buf += dec.write(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) { this.line(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    s.on('error', (e: NodeJS.ErrnoException) => {
      this.setState('connecting', e.code === 'ECONNREFUSED'
        ? `nothing listening on ${this.o.host}:${this.o.port}. Is Deadlock running with "-insecure -netconport ${this.o.port}"? (Deadlock opens it only with both)`
        : `netcon error: ${e.message}`);
    });
    s.on('close', () => {
      const wasOpen = this.sock === s;
      if (wasOpen) this.sock = null;
      if (buf) { this.line(buf); buf = ''; }
      if (this.stopped) return;
      if (wasOpen) this.setState('connecting', 'console disconnected; reconnecting');
      this.reconnectTimer = setTimeout(() => this.connect(), this.o.reconnectMs ?? 2000);
    });
  }

  /** Sends a fresh `echo <token>`; the link is verified only once that exact line comes back. */
  private check() {
    if (!this.sock) return;
    const token = `dbd-observer-${randomBytes(4).toString('hex')}`;
    this.token = token;
    this.write(`echo ${token}`);
    if (this.answerTimer) clearTimeout(this.answerTimer);
    const ms = this.o.answerMs ?? 3000;
    this.answerTimer = setTimeout(() => {
      if (this.token === token) this.setState('unverified', `the console didn't answer "echo" within ${ms / 1000} s, so commands are held`);
    }, ms);
  }

  private line(raw: string) {
    const line = stripControl(raw).trim();
    if (!line) return;
    if (this.token && line === this.token) {
      this.token = null;
      if (this.answerTimer) clearTimeout(this.answerTimer);
      this.setState('verified', 'the console answers, so commands go through');
      return;
    }
    if (TOKEN_RE.test(line)) return; // an earlier check, or the console echoing what was typed
    this.o.onLine?.(line, Date.now());
  }
}
