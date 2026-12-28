// Instant replays: plays a saved clip on stream from a scene of its own in OBS, then goes back to the scene before it.
// Only a person starts one. The scene is made when asked for, and no other scene is changed (docs/API_FEASIBILITY.md §9
// says what is documented by OBS and what was tried).

import type { ObsStatus } from './obs.js';
import type { UpcomingFight } from './upcoming.js';

type Json = Record<string, unknown>;

/** What a replay needs of the OBS client (obs.ts). */
export interface ReplayObs {
  readonly status: Readonly<ObsStatus>;
  ask(requestType: string, requestData?: Json): Promise<Json>;
  setScene(name: string): Promise<void>;
}

/** Names of our own, so nothing the user made is touched. */
export const REPLAY_SCENE = 'Observer Replay';
const CLIP = 'Observer Replay clip';
const LABEL = 'Observer Replay label';

/** Seconds shown before the fight begins. */
const LEAD_IN_SEC = 3;
/** Back to live this long after the clip should have ended, if OBS never says it did. */
const GRACE_MS = 5000;
/** A scene change may fade: the replay can still be seen this long after it. */
const FADE_MS = 1000;
const RETRY_MS = 3000;
/** OBS starts at the video keyframe before the place asked for: up to 250 frames, 8.3 s at 30 fps (seen with OBS 33.0.3). */
const KEYFRAME_SEC = 8.5;

/** Plays as soon as it's set, on stream or not, and keeps its last frame for the fade back. */
const PLAYER = { is_local_file: true, looping: false, restart_on_activate: false, close_when_inactive: false, clear_on_media_end: false, speed_percent: 100 };
const SLOW = 0.5;
const PLAYING = 'OBS_MEDIA_STATE_PLAYING';
const OVER = new Set(['OBS_MEDIA_STATE_ENDED', 'OBS_MEDIA_STATE_STOPPED', 'OBS_MEDIA_STATE_ERROR']);

export interface ReplayClip {
  id: number;
  title: string;
  path: string;
  /** Seconds from the clip's end back to where the fight began; null when unknown. */
  fightSec: number | null;
  /** Seconds at the clip's end that hold no earlier replay; null when all of it is clean. */
  cleanSec: number | null;
  /** At half speed: it takes twice as long. */
  slow?: boolean;
}

/** The most seconds a clip's replay takes at full speed, before OBS has said how long the file is. */
export function replayTakes(c: Pick<ReplayClip, 'fightSec' | 'cleanSec'>, bufferSec: number): number {
  return Math.ceil(Math.min(bufferSec, c.fightSec === null ? Infinity : c.fightSec + LEAD_IN_SEC + KEYFRAME_SEC, c.cleanSec ?? Infinity));
}

/** How long the picture stays without a fight: until one that telemetry shows coming, or as far as telemetry reaches. */
export interface Quiet { sec: number; fight: boolean; estimated: boolean }
/** Advice before a replay, or null when it can't be told: the picture's delay is unknown, or telemetry is hardly ahead. */
export function quietFor(fights: readonly Pick<UpcomingFight, 'startsIn'>[], showing: number | null, telemetry: number | null, delayFrom: string | null): Quiet | null {
  if (showing === null || telemetry === null || delayFrom === null || delayFrom === 'assumed') return null;
  // Telemetry stopped, or the picture caught up with it: its last fight says nothing about now.
  if (telemetry - showing < 1) return null;
  const estimated = delayFrom === 'estimated';
  if (fights.length) return { sec: Math.max(0, Math.floor(Math.min(...fights.map((f) => f.startsIn)))), fight: true, estimated };
  const sec = Math.floor(telemetry - showing);
  return sec >= 3 ? { sec, fight: false, estimated } : null;
}

/** Where in a clip of `sec` seconds a replay is asked to start; OBS may start it up to KEYFRAME_SEC earlier. */
export function replayStart(sec: number, c: Pick<ReplayClip, 'fightSec' | 'cleanSec'>): number {
  const from = c.fightSec === null ? 0 : sec - c.fightSec - LEAD_IN_SEC;
  return Math.max(0, from, c.cleanSec === null ? 0 : sec - c.cleanSec + KEYFRAME_SEC);
}

interface Run {
  id: number; title: string; slow: boolean;
  /** `opening`: OBS loads the clip and the stream still shows the game. */
  phase: 'opening' | 'air';
  /** The scene to go back to. */
  from: string;
  cancelled: boolean; leaving: boolean; warned: boolean;
  /** When the clip is over, and when to go back whatever OBS says. */
  endsAt: number; backAt: number;
  checkAt: number;
}

export interface ReplayDeskOptions {
  obs: () => ReplayObs | null;
  log: (line: string) => void;
  /** How long OBS may take to open a clip. */
  openMs?: number;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ReplayDesk {
  private run: Run | null = null;
  private building = false;
  /** Until when a replay was on stream, in ms since 1970. */
  private shownUntil: number | null = null;

  constructor(private o: ReplayDeskOptions) {}

  /** The stream shows a replay, or is about to. */
  get onAir(): boolean { return this.run?.phase === 'air'; }

  /** From when on a clip of the last `bufferSec` seconds holds nothing of a replay; null when it holds none now. */
  cleanAt(now: number, bufferSec: number): number | null {
    if (this.onAir) return Infinity;
    const at = this.shownUntil === null ? null : this.shownUntil + bufferSec * 1000;
    return at !== null && at > now ? at : null;
  }
  /** As cleanAt, but only for replays before the one that is about to start. */
  dirty(now: number, bufferSec: number): boolean { return this.shownUntil !== null && this.shownUntil + bufferSec * 1000 > now; }
  /** Seconds since the last replay left the stream; null when there was none. */
  sinceSec(now: number): number | null { return this.shownUntil === null ? null : Math.max(0, (now - this.shownUntil) / 1000); }

  view(now: number) {
    const r = this.run;
    return {
      scene: REPLAY_SCENE, ready: this.o.obs()?.status.scenes.includes(REPLAY_SCENE) ?? false,
      playing: r && { id: r.id, title: r.title, slow: r.slow, opening: r.phase === 'opening', left: r.phase === 'air' ? Math.max(0, Math.round((r.endsAt - now) / 1000)) : null },
    };
  }

  /** Makes the replay scene in OBS, or what is missing of it. */
  async setup() {
    if (this.building || this.run) throw new Error(this.run ? 'A replay is on stream.' : 'The replay scene is already being made.');
    this.building = true;
    try { await this.build(this.obs()); } finally { this.building = false; }
  }

  /** Puts a clip on stream. `before` runs last before that, while the stream still shows the game. */
  async play(c: ReplayClip, before: () => Promise<unknown> = async () => {}) {
    if (this.run) throw new Error(`Replay #${this.run.id} is ${this.onAir ? 'on stream' : 'being opened'}. Go back to live first.`);
    if (this.building) throw new Error('The replay scene is still being made.');
    const obs = this.obs();
    if (!obs.status.scenes.includes(REPLAY_SCENE)) throw new Error('OBS has no replay scene yet. Set up replays first.');
    const run: Run = this.run = { id: c.id, title: c.title, slow: c.slow ?? false, phase: 'opening', from: '', cancelled: false, leaving: false, warned: false, endsAt: 0, backAt: 0, checkAt: 0 };
    const cancelled = () => run.cancelled || this.run !== run;
    try {
      // Puts back a part someone deleted.
      await this.build(obs);
      run.from = await this.programScene(obs);
      if (run.from === REPLAY_SCENE) throw new Error('OBS is on the replay scene already. Switch to the game first.');
      // Stopped first, so that "playing" below means this clip. OBS answers before it has done so.
      await this.media(obs, 'STOP').catch(() => {});
      for (let i = 0; i < 20 && (await this.at(obs)).state === PLAYING; i++) await wait(50);
      await obs.ask('SetInputMute', { inputName: CLIP, inputMuted: true });
      // Emptied before the same file again: cut off while it played, OBS 33.0.3 didn't play it from the place asked for.
      await obs.ask('SetInputSettings', { inputName: CLIP, inputSettings: { ...PLAYER, local_file: '' }, overlay: true });
      await wait(100);
      await obs.ask('SetInputSettings', { inputName: CLIP, inputSettings: { ...PLAYER, local_file: c.path, speed_percent: run.slow ? SLOW * 100 : 100 }, overlay: true });
      const sec = await this.opened(obs, cancelled);
      if (cancelled()) { if (this.run === run) this.run = null; return; }
      run.phase = 'air'; run.endsAt = run.backAt = Infinity; run.checkAt = Infinity;
      await Promise.race([before(), wait(3000)]);
      const start = replayStart(sec, c);
      const left = await this.seek(obs, sec, start) / (run.slow ? SLOW : 1);
      if (cancelled()) { if (this.run === run) this.run = null; return; }
      try { await obs.setScene(REPLAY_SCENE); }
      catch (e) { run.endsAt = run.backAt = Date.now(); throw e; } // it may have switched all the same: go back
      const now = Date.now();
      run.endsAt = now + left * 1000; run.backAt = run.endsAt + GRACE_MS; run.checkAt = now + 1000;
      this.o.log(`REPLAY  #${c.id} on stream: ${c.title} (${Math.round(left)} s${run.slow ? ' at half speed' : ''}, then back to "${run.from}")`);
      if (cancelled()) await this.back();
    } catch (e) {
      if (this.run === run && run.backAt !== 0 && run.backAt !== Infinity) void this.leave(run, 'it could not be shown');
      else if (this.run === run) this.run = null;
      throw e;
    }
  }

  /** Back to the scene before the replay. */
  async back() {
    const run = this.run;
    if (!run) throw new Error('No replay is on stream.');
    // Not switched yet: play() stops there.
    if (run.phase === 'opening' || run.backAt === Infinity) { run.cancelled = true; return; }
    await this.leave(run, 'ended early');
  }

  /** What OBS said (obs.ts passes its events on). */
  event(type: string, d: Json) {
    const run = this.run;
    if (!run || run.phase !== 'air' || run.backAt === Infinity) return;
    // Someone chose another scene: it stays.
    if (type === 'CurrentProgramSceneChanged' && !run.leaving && d.sceneName !== REPLAY_SCENE) this.over(run, `another scene was chosen in OBS ("${String(d.sceneName)}"), which stays`);
    else if (type === 'MediaInputPlaybackEnded' && d.inputName === CLIP) void this.check(run);
  }

  /** Goes back when the clip is over, also when OBS never says so or was gone meanwhile. */
  tick(now: number) {
    const run = this.run;
    if (!run || run.phase !== 'air' || run.leaving) return;
    if (now >= run.backAt) void this.leave(run, 'over');
    else if (now >= run.checkAt) { run.checkAt = now + 1000; void this.check(run); }
  }

  /** The run ends: the stream doesn't stay on a replay. */
  async close(waitMs = 3000) {
    const run = this.run;
    if (!run) return;
    run.cancelled = true;
    if (run.phase === 'air' && run.backAt !== Infinity) await Promise.race([this.leave(run, 'the match ended'), wait(waitMs)]);
  }

  /** Another OBS, or none: this one's replay is no longer ours to end. */
  forget() { if (this.run) this.over(this.run); }

  private obs(): ReplayObs {
    const obs = this.o.obs();
    if (!obs || obs.status.state !== 'connected') throw new Error('OBS is not connected.');
    return obs;
  }

  private async programScene(obs: ReplayObs): Promise<string> {
    const r = await obs.ask('GetCurrentProgramScene');
    return String(r.sceneName ?? r.currentProgramSceneName ?? '');
  }

  private media(obs: ReplayObs, action: string) { return obs.ask('TriggerMediaInputAction', { inputName: CLIP, mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${action}` }); }

  /** Waits until OBS plays the clip, and says how long it is. */
  private async opened(obs: ReplayObs, cancelled: () => boolean): Promise<number> {
    const t0 = Date.now(); let restarted = false;
    while (Date.now() - t0 < (this.o.openMs ?? 5000) && !cancelled()) {
      const s = await this.at(obs);
      if (s.state === PLAYING && s.sec > 0) return s.sec;
      // The same clip as last time may not start again by itself.
      if (!restarted && Date.now() - t0 > 600) { restarted = true; await this.media(obs, 'RESTART').catch(() => {}); }
      await wait(50);
    }
    if (cancelled()) return 0;
    throw new Error("OBS couldn't open the clip. Was its file moved or deleted?");
  }

  /** Goes to `start` and waits until OBS plays from there; the seconds left of the clip. */
  private async seek(obs: ReplayObs, sec: number, start: number): Promise<number> {
    for (let i = 0; i < 20; i++) {
      if (i % 8 === 0) await obs.ask('SetMediaInputCursor', { inputName: CLIP, mediaCursor: Math.round(start * 1000) });
      await wait(50);
      const s = await this.at(obs);
      if (s.state === PLAYING && s.sec > 0 && s.cursor >= start - KEYFRAME_SEC - 0.5 && s.cursor <= start + 3) return sec - s.cursor;
      if (i % 8 === 6 && OVER.has(s.state)) await this.media(obs, 'RESTART');
    }
    throw new Error("OBS opened the clip but didn't play it from the fight on.");
  }

  private async at(obs: ReplayObs) {
    const s = await obs.ask('GetMediaInputStatus', { inputName: CLIP });
    return { state: String(s.mediaState), sec: (Number(s.mediaDuration) || 0) / 1000, cursor: (Number(s.mediaCursor) || 0) / 1000 };
  }

  private async check(run: Run) {
    try {
      const s = await this.at(this.obs());
      if (this.run !== run || run.leaving) return;
      if (OVER.has(s.state)) await this.leave(run, 'over');
      else if (s.state === PLAYING && s.sec > 0 && !run.warned) { run.endsAt = Date.now() + (s.sec - s.cursor) / (run.slow ? SLOW : 1) * 1000; run.backAt = run.endsAt + GRACE_MS; }
    } catch { /* tick goes back in the end */ }
  }

  private async leave(run: Run, why: string) {
    if (run.leaving || this.run !== run) return;
    run.leaving = true;
    try {
      const obs = this.obs();
      // Someone may have changed the scene unseen, while OBS was gone.
      if (await this.programScene(obs) !== REPLAY_SCENE) { this.over(run, 'OBS shows another scene already, which stays'); return; }
      await obs.setScene(run.from);
      this.over(run, `${why}, back to "${run.from}"`);
    } catch (e) {
      if (this.run !== run) return;
      if (!run.warned) this.o.log(`REPLAY  #${run.id}: OBS did not go back to "${run.from}": ${(e as Error).message}. Trying again; you can also switch the scene in OBS.`);
      run.warned = true; run.backAt = Date.now() + RETRY_MS;
    } finally { run.leaving = false; }
  }

  private over(run: Run, line = '') {
    if (this.run !== run) return;
    this.run = null; this.shownUntil = Date.now() + FADE_MS;
    if (line) this.o.log(`REPLAY  #${run.id}: ${line}`);
    // Not played on unseen, once the fade is over.
    const obs = this.o.obs();
    if (obs) setTimeout(() => { if (!this.run) this.media(obs, 'STOP').catch(() => {}); }, FADE_MS).unref();
  }

  private async build(obs: ReplayObs) {
    const inScene = async (sourceName: string) => obs.ask('GetSceneItemId', { sceneName: REPLAY_SCENE, sourceName }).then((r) => Number(r.sceneItemId), () => null);
    const scenes = (await obs.ask('GetSceneList')).scenes as Array<{ sceneName?: unknown }>;
    const fresh = !scenes.some((s) => s.sceneName === REPLAY_SCENE);
    if (fresh) await obs.ask('CreateScene', { sceneName: REPLAY_SCENE });
    const inputs = (await obs.ask('GetInputList')).inputs as Array<{ inputName?: unknown; inputKind?: unknown }>;
    /** Adds a source to the scene unless it's there; its item's number when it was added. */
    const add = async (inputName: string, inputKind: string, inputSettings: Json): Promise<number | null> => {
      const had = inputs.find((i) => i.inputName === inputName);
      if (!had) return Number((await obs.ask('CreateInput', { sceneName: REPLAY_SCENE, inputName, inputKind, inputSettings, sceneItemEnabled: true })).sceneItemId);
      if (inputName === CLIP && had.inputKind !== inputKind) throw new Error(`OBS has another source called "${inputName}". Rename it, then set up replays again.`);
      return await inScene(inputName) === null ? Number((await obs.ask('CreateSceneItem', { sceneName: REPLAY_SCENE, sourceName: inputName })).sceneItemId) : null;
    };
    const place = (sceneItemId: number, sceneItemTransform: Json) => obs.ask('SetSceneItemTransform', { sceneName: REPLAY_SCENE, sceneItemId, sceneItemTransform });
    const clip = await add(CLIP, 'ffmpeg_source', PLAYER);
    if (clip !== null) {
      const v = await obs.ask('GetVideoSettings');
      await place(clip, { positionX: 0, positionY: 0, alignment: 5, boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0, boundsWidth: Number(v.baseWidth), boundsHeight: Number(v.baseHeight) });
      await obs.ask('SetInputMute', { inputName: CLIP, inputMuted: true });
    }
    // The label is made with the scene only: whoever deletes it later doesn't want it.
    if (!fresh) return;
    const kinds = ((await obs.ask('GetInputKindList')).inputKinds as string[]).filter((k) => /^text_(gdiplus|ft2_source)/.test(k)).sort();
    const kind = kinds.filter((k) => k.startsWith('text_gdiplus')).at(-1) ?? kinds.at(-1);
    if (!kind) { this.o.log('OBS: replay scene made, without its REPLAY label: this OBS has no text source'); return; }
    const k = Number((await obs.ask('GetVideoSettings')).baseHeight) / 1080 || 1;
    const font = { face: 'Arial', style: 'Bold', size: Math.round(56 * k), flags: 1 };
    // Colours are blue-green-red here: white on the overlay's red.
    const label = await add(LABEL, kind, kind.startsWith('text_gdiplus') ? { text: ' REPLAY ', font, color: 0xffffff, opacity: 100, bk_color: 0x202ad4, bk_opacity: 100 } : { text: ' REPLAY ', font, color1: 0xffffffff, color2: 0xffffffff });
    // Under the left half of the overlay's team bar, which the clip shows too.
    if (label !== null) await place(label, { positionX: Math.round(48 * k), positionY: Math.round(112 * k), alignment: 5 });
    this.o.log(`OBS: made the scene "${REPLAY_SCENE}" for replays. Your other scenes are as they were.`);
  }
}
