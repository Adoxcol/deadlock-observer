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
  /** Sources by name, and each scene's sources: what the client made. */
  inputs = new Map<string, { kind: string; settings: Record<string, unknown>; muted: boolean }>();
  items = new Map<string, string[]>();
  transforms: Record<string, unknown>[] = [];
  /** How long a clip lasts (ms), files OBS can't open, and whether it says when a clip ends. */
  clipMs = 10_000; missing: string[] = []; saysEnded = true;
  /** Settings changed through the client, by `category/name`; they win over the ones above. `busy`: streaming or recording. */
  profile: Record<string, string> = {}; busy: 'stream' | 'record' | null = null;
  /** What a screenshot of it holds: the start of a JPEG is enough. */
  still = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  /** Requests that are refused. */
  refuses: string[] = [];
  cursor = 0; // ms, as last set
  /** Source kinds it has, buttons pressed, and what a pressed button or a browser source's address sets off. */
  kinds = ['image_source', 'ffmpeg_source', 'text_gdiplus_v3', 'text_ft2_source_v2', 'browser_source', 'game_capture'];
  pressed: string[] = []; onPage: (url: string) => void = () => {};
  /** The sources on stream now. */
  active: string[] = [];
  /** As the real one: a seek lands on the keyframe before it, and media requests are answered before they are done. */
  keyframeMs = 1;
  private players = new Map<string, { state: string; from: number; at: number; endTimer?: NodeJS.Timeout }>();
  private player(name: string) { let p = this.players.get(name); if (!p) this.players.set(name, p = { state: 'OBS_MEDIA_STATE_NONE', from: 0, at: 0 }); return p; }
  /** Sources switched off, and what the replay scene showed each time that changed. */
  off = new Set<string>(); shown: string[] = [];
  private later(f: () => void) { setTimeout(f, 30); }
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
  async stop() { for (const p of this.players.values()) clearTimeout(p.endTimer); this.drop(); await new Promise((r) => this.server.close(r)); }
  event(eventType: string, eventData: unknown) { for (const s of this.socks) this.send(s, { op: 5, d: { eventType, eventIntent: 64, eventData } }); }

  switchTo(sceneName: string) { this.scene = sceneName; this.event('CurrentProgramSceneChanged', { sceneName }); }
  /** How fast the clip plays, as last set. */
  get speed() { return this.speedOf('Observer Replay clip'); }
  private speedOf(name: string) { return Number(this.inputs.get(name)?.settings.speed_percent ?? 100) / 100; }
  private playFrom(name: string, ms: number) {
    const p = this.player(name); clearTimeout(p.endTimer); Object.assign(p, { state: 'OBS_MEDIA_STATE_PLAYING', from: ms, at: Date.now() });
    p.endTimer = setTimeout(() => { p.state = 'OBS_MEDIA_STATE_ENDED'; if (this.saysEnded) this.event('MediaInputPlaybackEnded', { inputName: name }); }, Math.max(0, this.clipMs - ms) / this.speedOf(name));
  }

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
    if (this.refuses.includes(type)) refuse(600, 'made up to fail');
    else if (type === 'GetProfileParameter' && `${q.parameterCategory}/${q.parameterName}` in this.profile) answer({ parameterValue: this.profile[`${q.parameterCategory}/${q.parameterName}`], defaultParameterValue: null });
    else if (type === 'SetProfileParameter') { this.profile[`${q.parameterCategory}/${q.parameterName}`] = q.parameterValue; answer(); }
    else if (type === 'GetSceneItemList') answer({ sceneItems: (this.items.get(q.sceneName) ?? []).map((sourceName) => ({ sourceName })) });
    else if (type === 'GetStreamStatus') answer({ outputActive: this.busy === 'stream' });
    else if (type === 'GetRecordStatus') answer({ outputActive: this.busy === 'record' });
    else if (type === 'StopReplayBuffer') { this.buffer = 'stopped'; answer(); this.event('ReplayBufferStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' }); }
    else if (type === 'GetProfileParameter') answer({ parameterValue: q.parameterName === 'Mode' ? 'Advanced' : q.parameterCategory === 'AdvOut' ? this.bufferSec : '20', defaultParameterValue: null });
    else if (type === 'GetSceneList') answer({ currentProgramSceneName: this.scene, scenes: this.scenes.map((sceneName) => ({ sceneName })) });
    else if (type === 'GetSourceScreenshot') answer({ imageData: `data:image/jpg;base64,${this.still.toString('base64')}` });
    else if (type === 'GetReplayBufferStatus') this.buffer === 'unavailable' ? refuse(604, 'Replay buffer is not available.') : answer({ outputActive: this.buffer === 'active' });
    else if (type === 'StartReplayBuffer') { this.buffer = 'active'; answer(); this.event('ReplayBufferStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' }); }
    else if (type === 'SetCurrentProgramScene') { this.scene = q.sceneName; answer(); this.event('CurrentProgramSceneChanged', { sceneName: this.scene }); }
    else if (type === 'GetCurrentProgramScene') answer({ sceneName: this.scene, currentProgramSceneName: this.scene });
    else if (type === 'CreateScene') { this.scenes.push(q.sceneName); this.items.set(q.sceneName, []); answer({}); this.event('SceneListChanged', { scenes: this.scenes.map((sceneName) => ({ sceneName })) }); }
    else if (type === 'GetInputList') answer({ inputs: [...this.inputs].map(([inputName, i]) => ({ inputName, inputKind: i.kind })) });
    else if (type === 'GetInputKindList') answer({ inputKinds: this.kinds });
    else if (type === 'GetVideoSettings') answer({ baseWidth: 1920, baseHeight: 1080 });
    else if (type === 'CreateInput') { this.inputs.set(q.inputName, { kind: q.inputKind, settings: q.inputSettings, muted: false }); this.items.get(q.sceneName)!.push(q.inputName); if (q.sceneItemEnabled === false) this.off.add(q.inputName); answer({ sceneItemId: this.items.get(q.sceneName)!.length }); if (q.inputKind === 'browser_source') this.onPage(q.inputSettings.url); }
    else if (type === 'GetInputSettings') answer({ inputSettings: this.inputs.get(q.inputName)!.settings, inputKind: this.inputs.get(q.inputName)!.kind });
    else if (type === 'PressInputPropertiesButton') { this.pressed.push(`${q.inputName} ${q.propertyName}`); answer(); this.onPage(String(this.inputs.get(q.inputName)!.settings.url)); }
    else if (type === 'GetSourceActive') answer({ videoActive: this.active.includes(q.sourceName), videoShowing: this.active.includes(q.sourceName) });
    else if (type === 'GetSceneItemEnabled') answer({ sceneItemEnabled: !this.off.has(this.items.get(q.sceneName)![q.sceneItemId - 1]!) });
    else if (type === 'CreateSceneItem') { this.items.get(q.sceneName)!.push(q.sourceName); answer({ sceneItemId: this.items.get(q.sceneName)!.length }); }
    else if (type === 'GetSceneItemId') { const n = (this.items.get(q.sceneName) ?? []).indexOf(q.sourceName); n < 0 ? refuse(600, 'No scene items were found') : answer({ sceneItemId: n + 1 }); }
    else if (type === 'GetSceneItemIndex') answer({ sceneItemIndex: q.sceneItemId - 1 });
    else if (type === 'SetSceneItemIndex') answer();
    else if (type === 'SetSceneItemEnabled') {
      const name = this.items.get(q.sceneName)![q.sceneItemId - 1]!; q.sceneItemEnabled ? this.off.delete(name) : this.off.add(name);
      this.shown.push(this.items.get(q.sceneName)!.filter((x) => x.includes('clip') && !this.off.has(x)).map((x) => `${String(this.inputs.get(x)!.settings.local_file)} ${this.player(x).state.replace('OBS_MEDIA_STATE_', '')}`).join(' + ')); answer();
    }
    else if (type === 'SetSceneItemTransform') { this.transforms.push(q); answer(); }
    else if (type === 'SetInputMute') { this.inputs.get(q.inputName)!.muted = q.inputMuted; answer(); }
    else if (type === 'SetInputSettings' && this.inputs.get(q.inputName)!.kind === 'browser_source') { Object.assign(this.inputs.get(q.inputName)!.settings, q.inputSettings); answer(); this.onPage(q.inputSettings.url); }
    else if (type === 'SetInputSettings') {
      const i = this.inputs.get(q.inputName)!; const same = i.settings.local_file === q.inputSettings.local_file;
      Object.assign(i.settings, q.inputSettings); answer();
      if (!same && !q.inputSettings.local_file) this.later(() => { const p = this.player(q.inputName); clearTimeout(p.endTimer); p.state = 'OBS_MEDIA_STATE_NONE'; });
      else if (!same) { if (!this.missing.includes(q.inputSettings.local_file)) this.later(() => this.playFrom(q.inputName, 0)); }
    } else if (type === 'GetMediaInputStatus') { const p = this.player(q.inputName); answer({ mediaState: p.state, mediaDuration: p.state === 'OBS_MEDIA_STATE_NONE' ? null : this.clipMs, mediaCursor: p.state === 'OBS_MEDIA_STATE_PLAYING' ? p.from + (Date.now() - p.at) * this.speedOf(q.inputName) : 0 }); }
    else if (type === 'TriggerMediaInputAction') {
      if (q.mediaAction.endsWith('_STOP')) this.later(() => { const p = this.player(q.inputName); clearTimeout(p.endTimer); p.state = 'OBS_MEDIA_STATE_STOPPED'; });
      else if (!this.missing.includes(String(this.inputs.get(q.inputName)!.settings.local_file))) this.later(() => this.playFrom(q.inputName, 0));
      answer();
    } else if (type === 'SetMediaInputCursor') { this.cursor = q.mediaCursor; this.later(() => this.playFrom(q.inputName, Math.floor(q.mediaCursor / this.keyframeMs) * this.keyframeMs)); answer(); }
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
