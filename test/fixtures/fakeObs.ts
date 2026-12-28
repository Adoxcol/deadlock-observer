import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { obsAuth } from '../../src/observer/obs.js';

/** A made-up OBS: enough of obs-websocket v5 over a hand-written WebSocket server to test the client. Not real OBS. */
export class FakeObs {
  port = 0;
  password: string | null = null;
  buffer: 'active' | 'stopped' | 'unavailable' = 'stopped';
  bufferSec = '45';
  scene = 'Game';
  /** Bottom up, as OBS lists them. */
  scenes = ['Break', 'Game'];
  /** False: a save is accepted but nothing is ever written. */
  writes = true;
  saves = 0;
  saving = 0; mostAtOnce = 0;
  requests: string[] = [];
  connections = 0;
  private socks = new Set<Duplex>();
  private server: Server = createServer();

  async start(port = 0) {
    this.server.on('upgrade', (req, sock) => this.open(req.headers['sec-websocket-key']!, sock));
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }
  get address() { return `127.0.0.1:${this.port}`; }
  drop() { for (const s of this.socks) s.destroy(); }
  async stop() { this.drop(); await new Promise((r) => this.server.close(r)); }
  event(eventType: string, eventData: unknown) { for (const s of this.socks) this.send(s, { op: 5, d: { eventType, eventIntent: 64, eventData } }); }

  private open(key: string, sock: Duplex) {
    this.connections++; this.socks.add(sock);
    sock.on('close', () => this.socks.delete(sock)); sock.on('error', () => {});
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const salt = randomBytes(8).toString('base64'); const challenge = randomBytes(8).toString('base64');
    this.send(sock, { op: 0, d: { obsStudioVersion: '0.0.0-fake', obsWebSocketVersion: '5.0.0', rpcVersion: 1, ...(this.password === null ? {} : { authentication: { salt, challenge } }) } });
    let buf = Buffer.alloc(0);
    sock.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      for (;;) {
        if (buf.length < 6) return;
        let len = buf[1]! & 127; let at = 2;
        if (len === 126) { len = buf.readUInt16BE(2); at = 4; }
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4); const data = Buffer.from(buf.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]!);
        const op = buf[0]! & 15; buf = buf.subarray(at + 4 + len);
        if (op === 8) { sock.end(Buffer.from([0x88, 0])); return; }
        if (op === 1) this.message(sock, JSON.parse(Buffer.from(data).toString()) as { op: number; d: any }, salt, challenge);
      }
    });
  }

  private message(sock: Duplex, m: { op: number; d: any }, salt: string, challenge: string) {
    if (m.op === 1) {
      if (this.password !== null && m.d.authentication !== obsAuth(this.password, salt, challenge)) { const b = Buffer.from([0x88, 2, 0, 0]); b.writeUInt16BE(4009, 2); sock.end(b); return; }
      this.send(sock, { op: 2, d: { negotiatedRpcVersion: 1 } });
      return;
    }
    const { requestType: type, requestId, requestData: q } = m.d;
    this.requests.push(type);
    const answer = (responseData?: unknown) => this.send(sock, { op: 7, d: { requestType: type, requestId, requestStatus: { result: true, code: 100 }, responseData } });
    const refuse = (code: number, comment: string) => this.send(sock, { op: 7, d: { requestType: type, requestId, requestStatus: { result: false, code, comment } } });
    if (type === 'GetProfileParameter') answer({ parameterValue: q.parameterName === 'Mode' ? 'Advanced' : q.parameterCategory === 'AdvOut' ? this.bufferSec : '20', defaultParameterValue: null });
    else if (type === 'GetSceneList') answer({ currentProgramSceneName: this.scene, scenes: this.scenes.map((sceneName) => ({ sceneName })) });
    else if (type === 'GetReplayBufferStatus') this.buffer === 'unavailable' ? refuse(604, 'Replay buffer is not available.') : answer({ outputActive: this.buffer === 'active' });
    else if (type === 'StartReplayBuffer') { this.buffer = 'active'; answer(); this.event('ReplayBufferStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }); }
    else if (type === 'SetCurrentProgramScene') { this.scene = q.sceneName; answer(); this.event('CurrentProgramSceneChanged', { sceneName: this.scene }); }
    else if (type === 'SaveReplayBuffer') {
      const n = ++this.saves; this.saving++; this.mostAtOnce = Math.max(this.mostAtOnce, this.saving);
      answer();
      if (this.writes) setTimeout(() => { this.saving--; this.event('ReplayBufferSaved', { savedReplayPath: `C:/Users/Someone/Videos/Replay ${n}.mkv` }); }, 20);
    } else refuse(204, 'unknown');
  }

  private send(sock: Duplex, m: unknown) {
    const data = Buffer.from(JSON.stringify(m));
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
    if (!sock.destroyed) sock.write(Buffer.concat([head, data]));
  }
}
