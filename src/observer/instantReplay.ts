// Instant replays: plays a saved clip, or several in a row (the reel), on stream from a scene of its own in OBS, then goes
// back to the scene before it.
// Only a person starts one. The scene is made when asked for, and no other scene is changed (docs/API_FEASIBILITY.md §9
// says what is documented by OBS and what was tried).

import type { ObsStatus } from './obs.js';
import type { ReplayCard, ReplayPage } from './replayPage.js';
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
/** The reel's second player: it opens the next clip unseen, while the first keeps its last picture on stream. */
const CLIP2 = 'Observer Replay clip 2';
const LABEL = 'Observer Replay label';
/** Our page over the clip: the replay's title, and the cover that wipes on and off (replayPage.ts). */
const TITLE = 'Observer Replay title';

/** Seconds shown before the fight begins. */
const LEAD_IN_SEC = 3;
/** Back to live this long after the clip should have ended, if OBS never says it did. */
const GRACE_MS = 5000;
/** A scene change may fade: the replay can still be seen this long after it. */
const FADE_MS = 1000;
const RETRY_MS = 3000;
/** The scene is on, with the user's own transition over (OBS fades for 300 ms unless set otherwise), before the cover wipes off. */
const UNCOVER_MS = 300;
/** How long the cover takes to wipe on (replay.css), and how long the page may take to say it has drawn something. */
const COVER_MS = 560;
const DRAW_MS = 300;
/** A page that doesn't answer is loaded again, and gets this long. The stream still shows the game. */
const RELOAD_MS = 1500;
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
  /** For its title on stream. */
  about?: Pick<ReplayCard, 'time' | 'team' | 'heroId'>;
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

/** Adds a source to the scene unless it's there; its item's number when it was added. */
type Add = (inputName: string, inputKind: string, inputSettings: Json, sceneItemEnabled?: boolean) => Promise<number | null>;

interface Run {
  id: number; title: string; slow: boolean;
  /** The player on stream, the reel's clips still to come, and which one of how many this is. */
  input: string; queue: ReplayClip[]; at: number; of: number;
  /** What the stream shows between the clip and the game, readied while the clip still hides it. */
  after: (() => Promise<unknown>) | null;
  /** The next clip is being opened. `ending`: someone went back meanwhile. */
  turning: boolean; ending: boolean;
  /** `opening`: OBS loads the clip and the stream still shows the game. */
  phase: 'opening' | 'air';
  /** The scene to go back to. */
  from: string;
  cancelled: boolean; leaving: boolean; warned: boolean;
  /** Our page is over the clip, and its cover hides it now. */
  titled: boolean; covered: boolean;
  /** When the clip is over, and when to go back whatever OBS says. */
  endsAt: number; backAt: number;
  checkAt: number;
}

export interface ReplayDeskOptions {
  obs: () => ReplayObs | null;
  log: (line: string) => void;
  /** The page with the title and the cover; null or without an address: replays have the plain label and no transition. */
  page?: () => ReplayPage | null;
  /** How long OBS may take to open a clip. */
  openMs?: number;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ReplayDesk {
  private run: Run | null = null;
  private building = false;
  /** The page didn't answer, so the label shows in its place until the replay is over. */
  private plain = false;
  /** The last scene in OBS that wasn't the replay scene. */
  private live: string | null = null;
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
  /** Something made from the replay still hides the game: the replay isn't over for the clips until that is. */
  stillHides(now: number) { this.shownUntil = Math.max(this.shownUntil ?? 0, now + FADE_MS); }
  /** As cleanAt, but only for replays before the one that is about to start. */
  dirty(now: number, bufferSec: number): boolean { return this.shownUntil !== null && this.shownUntil + bufferSec * 1000 > now; }
  /** Seconds since the last replay left the stream; null when there was none. */
  sinceSec(now: number): number | null { return this.shownUntil === null ? null : Math.max(0, (now - this.shownUntil) / 1000); }

  private see(scene: unknown) { if (typeof scene === 'string' && scene && scene !== REPLAY_SCENE) this.live = scene; }

  view(now: number) {
    const r = this.run; this.see(this.o.obs()?.status.scene);
    return {
      scene: REPLAY_SCENE, ready: this.o.obs()?.status.scenes.includes(REPLAY_SCENE) ?? false,
      playing: r && { id: r.id, title: r.title, slow: r.slow, opening: r.phase === 'opening', left: r.phase === 'air' ? Math.max(0, Math.round((r.endsAt - now) / 1000)) : null, reel: r.of > 1 ? { at: r.at, of: r.of } : null, fight: !!r.after },
    };
  }

  /** Makes the replay scene in OBS, or what is missing of it. */
  async setup() {
    if (this.building || this.run) throw new Error(this.run ? 'A replay is on stream.' : 'The replay scene is already being made.');
    this.building = true;
    try { await this.build(this.obs()); } finally { this.building = false; }
  }

  /**
   * Puts a clip on stream, or several in a row. `before` runs last before that, while the stream still shows the game; `after` once the
   * last clip has played to its end, before the stream goes back. Not when someone goes back early.
   */
  async play(clips: ReplayClip | ReplayClip[], before: () => Promise<unknown> = async () => {}, after: (() => Promise<unknown>) | null = null) {
    const queue = [clips].flat(); let c = queue.shift();
    if (!c) throw new Error('The reel has no clips.');
    if (this.run) throw new Error(`Replay #${this.run.id} is ${this.onAir ? 'on stream' : 'being opened'}. Go back to live first.`);
    if (this.building) throw new Error('The replay scene is still being made.');
    const obs = this.obs();
    if (!obs.status.scenes.includes(REPLAY_SCENE)) throw new Error('OBS has no replay scene yet. Set up replays first.');
    const run: Run = this.run = { id: c.id, title: c.title, slow: c.slow ?? false, input: CLIP, queue, at: 1, of: queue.length + 1, after, turning: false, ending: false, phase: 'opening', from: '', cancelled: false, leaving: false, warned: false, titled: false, covered: false, endsAt: 0, backAt: 0, checkAt: 0 };
    const cancelled = () => run.cancelled || this.run !== run;
    try {
      // Puts back a part someone deleted.
      await this.build(obs, run.of > 1);
      run.from = await this.programScene(obs);
      if (run.from === REPLAY_SCENE) {
        // Someone chose the replay scene by hand. Back to the game first: a replay comes and goes from there.
        if (this.live === null || !obs.status.scenes.includes(this.live)) throw new Error(`OBS shows the scene "${REPLAY_SCENE}". Choose the scene with your game in OBS, then try again: replays switch scenes by themselves.`);
        if (cancelled()) { if (this.run === run) this.run = null; return; }
        run.from = this.live; await obs.setScene(run.from);
      }
      // Asked while OBS opens the clip, so it takes no time of its own when all is well.
      const first = c; const titled = this.cover(obs, first, run).catch(() => false);
      await this.show(obs, CLIP);
      const aired = async () => {
        if (run.phase === 'air') return;
        run.titled = run.covered = await titled;
        if (cancelled()) return;
        if (run.titled && c && c !== first) this.tell(c, run, true); // the first one didn't open
        run.phase = 'air'; run.endsAt = run.backAt = Infinity; run.checkAt = Infinity;
        await Promise.race([before(), wait(3000)]);
      };
      let left = 0;
      for (;;) {
        try { left = await this.cue(obs, CLIP, c, run.slow, cancelled, aired); break; }
        catch (e) {
          const next = cancelled() ? undefined : queue.shift();
          if (!next) throw e;
          this.skipped(c, e as Error);
          c = next; run.id = c.id; run.title = c.title; run.at++;
          if (run.titled) this.tell(c, run, true);
        }
      }
      if (cancelled()) { if (this.run === run) this.run = null; return; }
      try { await obs.setScene(REPLAY_SCENE); }
      catch (e) { run.endsAt = run.backAt = Date.now(); throw e; } // it may have switched all the same: go back
      const now = Date.now();
      run.endsAt = now + left * 1000; run.backAt = run.endsAt + GRACE_MS; run.checkAt = now + 1000;
      this.o.log(`REPLAY  #${c.id} on stream: ${c.title} (${Math.round(left)} s${run.slow ? ' at half speed' : ''}${run.of > 1 ? `, ${run.at} of ${run.of} in the reel` : ''}, then back to "${run.from}")`);
      if (cancelled()) await this.back();
      else if (run.titled) void this.uncover(c, run);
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
    run.ending = true; run.queue = [];
    await this.leave(run, 'ended early');
  }

  /** What OBS said (obs.ts passes its events on). */
  event(type: string, d: Json) {
    if (type === 'CurrentProgramSceneChanged') this.see(d.sceneName);
    const run = this.run;
    if (!run || run.phase !== 'air' || run.backAt === Infinity) return;
    // Someone chose another scene: it stays.
    if (type === 'CurrentProgramSceneChanged' && !run.leaving && d.sceneName !== REPLAY_SCENE) this.over(run, `another scene was chosen in OBS ("${String(d.sceneName)}"), which stays`);
    else if (type === 'MediaInputPlaybackEnded' && d.inputName === run.input) void this.check(run);
  }

  /** Goes back when the clip is over, also when OBS never says so or was gone meanwhile. */
  tick(now: number) {
    this.see(this.o.obs()?.status.scene);
    const run = this.run;
    if (!run || run.phase !== 'air' || run.leaving || (run.turning && !run.ending)) return;
    if (now >= run.backAt) void this.next(run);
    else if (now >= run.checkAt) { run.checkAt = now + 1000; void this.check(run); }
  }

  /** The run ends: the stream doesn't stay on a replay. */
  async close(waitMs = 3000) {
    const run = this.run;
    if (!run) return;
    run.cancelled = run.ending = true; run.queue = [];
    if (run.phase === 'air' && run.backAt !== Infinity) await Promise.race([this.leave(run, 'the match ended'), wait(waitMs)]);
  }

  /** Another OBS, or none: this one's replay is no longer ours to end. */
  forget() { this.live = null; if (this.run) this.over(this.run); }

  private obs(): ReplayObs {
    const obs = this.o.obs();
    if (!obs || obs.status.state !== 'connected') throw new Error('OBS is not connected.');
    return obs;
  }

  private async programScene(obs: ReplayObs): Promise<string> {
    const r = await obs.ask('GetCurrentProgramScene');
    return String(r.sceneName ?? r.currentProgramSceneName ?? '');
  }

  private skipped(c: ReplayClip, e: Error) { this.o.log(`REPLAY  #${c.id} left out of the reel: ${e.message}`); }

  /** The reel's next clip, or back to live after the last. */
  private async next(run: Run) {
    if (run.turning || run.leaving || this.run !== run) return;
    if (!run.queue.length) return this.leave(run, 'over');
    const gone = () => this.run !== run || run.ending || run.leaving;
    run.turning = true;
    try {
      for (let c = run.queue.shift(); c && !gone(); c = run.queue.shift()) {
        const input = run.input === CLIP ? CLIP2 : CLIP;
        try {
          const obs = this.obs();
          const left = await this.cue(obs, input, c, run.slow, gone);
          if (gone()) return;
          await this.show(obs, input);
          if (gone()) return;
          const now = Date.now();
          run.input = input; run.id = c.id; run.title = c.title; run.at = run.of - run.queue.length;
          run.endsAt = now + left * 1000; run.backAt = run.endsAt + GRACE_MS; run.checkAt = now + 1000;
          this.o.log(`REPLAY  #${c.id} on stream: ${c.title} (${Math.round(left)} s${run.slow ? ' at half speed' : ''}, ${run.at} of ${run.of} in the reel)`);
          if (run.titled) { run.covered = false; this.tell(c, run, false); }
          return;
        } catch (e) { if (gone()) return; this.skipped(c, e as Error); }
      }
    } finally { run.turning = false; }
    if (!gone()) await this.leave(run, 'over');
  }

  /** Has a player play a clip from the fight on; the seconds it takes. `opened` runs once OBS has the file. */
  private async cue(obs: ReplayObs, input: string, c: ReplayClip, slow: boolean, cancelled: () => boolean, opened: () => Promise<unknown> = async () => {}): Promise<number> {
    // Stopped first, so that "playing" below means this clip. OBS answers before it has done so.
    await this.media(obs, input, 'STOP').catch(() => {});
    for (let i = 0; i < 20 && (await this.at(obs, input)).state === PLAYING; i++) await wait(50);
    await obs.ask('SetInputMute', { inputName: input, inputMuted: true });
    // Emptied before the same file again: cut off while it played, OBS 33.0.3 didn't play it from the place asked for.
    await obs.ask('SetInputSettings', { inputName: input, inputSettings: { ...PLAYER, local_file: '' }, overlay: true });
    await wait(100);
    await obs.ask('SetInputSettings', { inputName: input, inputSettings: { ...PLAYER, local_file: c.path, speed_percent: slow ? SLOW * 100 : 100 }, overlay: true });
    const sec = await this.opened(obs, input, cancelled);
    if (cancelled()) return 0;
    await opened();
    return await this.seek(obs, input, sec, replayStart(sec, c)) / (slow ? SLOW : 1);
  }

  /** Shows one of the two players: first on, then the other off, so the scene is never empty. */
  private async show(obs: ReplayObs, input: string) {
    for (const [sourceName, sceneItemEnabled] of [[input, true], [input === CLIP ? CLIP2 : CLIP, false]] as const) {
      const id = await this.item(obs, sourceName);
      if (id !== null) await obs.ask('SetSceneItemEnabled', { sceneName: REPLAY_SCENE, sceneItemId: id, sceneItemEnabled });
    }
  }
  private item(obs: ReplayObs, sourceName: string) { return obs.ask('GetSceneItemId', { sceneName: REPLAY_SCENE, sourceName }).then((r) => Number(r.sceneItemId), () => null); }

  private media(obs: ReplayObs, inputName: string, action: string) { return obs.ask('TriggerMediaInputAction', { inputName, mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${action}` }); }

  /** Waits until OBS plays the clip, and says how long it is. */
  private async opened(obs: ReplayObs, input: string, cancelled: () => boolean): Promise<number> {
    const t0 = Date.now(); let restarted = false;
    while (Date.now() - t0 < (this.o.openMs ?? 5000) && !cancelled()) {
      const s = await this.at(obs, input);
      if (s.state === PLAYING && s.sec > 0) return s.sec;
      // The same clip as last time may not start again by itself.
      if (!restarted && Date.now() - t0 > 600) { restarted = true; await this.media(obs, input, 'RESTART').catch(() => {}); }
      await wait(50);
    }
    if (cancelled()) return 0;
    throw new Error("OBS couldn't open the clip. Was its file moved or deleted?");
  }

  /** Goes to `start` and waits until OBS plays from there; the seconds left of the clip. */
  private async seek(obs: ReplayObs, inputName: string, sec: number, start: number): Promise<number> {
    for (let i = 0; i < 20; i++) {
      if (i % 8 === 0) await obs.ask('SetMediaInputCursor', { inputName, mediaCursor: Math.round(start * 1000) });
      await wait(50);
      const s = await this.at(obs, inputName);
      if (s.state === PLAYING && s.sec > 0 && s.cursor >= start - KEYFRAME_SEC - 0.5 && s.cursor <= start + 3) return sec - s.cursor;
      if (i % 8 === 6 && OVER.has(s.state)) await this.media(obs, inputName, 'RESTART');
    }
    throw new Error("OBS opened the clip but didn't play it from the fight on.");
  }

  private async at(obs: ReplayObs, inputName: string) {
    const s = await obs.ask('GetMediaInputStatus', { inputName });
    return { state: String(s.mediaState), sec: (Number(s.mediaDuration) || 0) / 1000, cursor: (Number(s.mediaCursor) || 0) / 1000 };
  }

  private async check(run: Run) {
    const { input } = run;
    try {
      const s = await this.at(this.obs(), input);
      if (this.run !== run || run.leaving || run.turning || run.input !== input) return;
      if (OVER.has(s.state)) await this.next(run);
      else if (s.state === PLAYING && s.sec > 0 && !run.warned) { run.endsAt = Date.now() + (s.sec - s.cursor) / (run.slow ? SLOW : 1) * 1000; run.backAt = run.endsAt + GRACE_MS; }
    } catch { /* tick goes back in the end */ }
  }

  private async leave(run: Run, why: string) {
    if (run.leaving || this.run !== run) return;
    run.leaving = true;
    try {
      const obs = this.obs();
      const { after } = run; run.after = null;
      const readied = after && why === 'over' && await this.programScene(obs) === REPLAY_SCENE
        ? after().catch((e: Error) => this.o.log(`REPLAY  #${run.id}: straight back to live: ${e.message}`)) : null;
      const page = this.page();
      if (run.titled && !run.covered && !run.warned && page) {
        if (this.card) page.show({ ...this.card, cover: true });
        run.covered = true;
        // Without an answer it goes back at once: the way back to live waits for nothing.
        if (await page.reached(DRAW_MS)) await wait(COVER_MS);
      }
      await readied;
      // Someone may have changed the scene unseen, while OBS was gone.
      if (await this.programScene(obs) !== REPLAY_SCENE) { this.over(run, 'OBS shows another scene already, which stays'); return; }
      await obs.setScene(run.from);
      this.over(run, `${why}, back to "${run.from}"`);
    } catch (e) {
      if (this.run !== run) return;
      if (run.covered && this.card) { run.covered = false; this.page()?.show({ ...this.card, cover: false }); }
      if (!run.warned) this.o.log(`REPLAY  #${run.id}: OBS did not go back to "${run.from}": ${(e as Error).message}. Trying again; you can also switch the scene in OBS.`);
      run.warned = true; run.backAt = Date.now() + RETRY_MS;
    } finally { run.leaving = false; }
  }

  private over(run: Run, line = '') {
    if (this.run !== run) return;
    this.run = null; this.shownUntil = Date.now() + FADE_MS;
    if (line) this.o.log(`REPLAY  #${run.id}: ${line}`);
    // Not played on unseen, once the fade is over. The page waits with its cover on, so the next replay starts with that.
    const obs = this.o.obs();
    setTimeout(() => {
      if (this.run) return;
      this.page()?.show(null);
      if (!obs) return;
      for (const input of [CLIP, CLIP2]) this.media(obs, input, 'STOP').catch(() => {});
      if (this.plain) this.usePage(obs, true).catch(() => {});
    }, FADE_MS).unref();
  }

  private page(): ReplayPage | null { const p = this.o.page?.() ?? null; return p?.url ? p : null; }
  /** What the page was last told, for the cover over it. */
  private card: ReplayCard | null = null;
  private tell(c: ReplayClip, run: Run, cover: boolean) {
    this.card = { title: c.title, time: c.about?.time ?? null, team: c.about?.team ?? null, heroId: c.about?.heroId ?? null, slow: run.slow, reel: run.of > 1 ? { at: run.at, of: run.of } : null, cover };
    this.page()?.show(this.card);
  }

  /** Readies our page with the cover on; false when it can't be used, and the plain label shows. */
  private async cover(obs: ReplayObs, c: ReplayClip, run: Run): Promise<boolean> {
    const page = this.page(); const id = page && await this.item(obs, TITLE);
    if (!page || id === null) return false;
    // Switched off in OBS by hand: no title and no transition are wanted.
    const { sceneItemEnabled } = await obs.ask('GetSceneItemEnabled', { sceneName: REPLAY_SCENE, sceneItemId: id });
    if (sceneItemEnabled === false && !this.plain) return false;
    this.tell(c, run, true);
    let there = await page.reached(DRAW_MS);
    if (!there) {
      // OBS was opened before the observer, say, so the page never loaded.
      await obs.ask('PressInputPropertiesButton', { inputName: TITLE, propertyName: 'refreshnocache' }).catch(() => {});
      there = await page.reached(RELOAD_MS);
    }
    if (there !== !this.plain) await this.usePage(obs, there);
    if (!there) this.o.log('REPLAY  the title page did not answer in OBS, so this replay has the plain REPLAY label and no transition');
    return there;
  }

  /** Our page, or the label in its place. A label someone deleted stays away. */
  private async usePage(obs: ReplayObs, on: boolean) {
    this.plain = !on;
    for (const [name, sceneItemEnabled] of [[TITLE, on], [LABEL, !on]] as const) {
      const sceneItemId = await this.item(obs, name);
      if (sceneItemId !== null) await obs.ask('SetSceneItemEnabled', { sceneName: REPLAY_SCENE, sceneItemId, sceneItemEnabled });
    }
  }

  private async uncover(c: ReplayClip, run: Run) {
    await wait(UNCOVER_MS);
    if (this.run !== run || run.leaving || !run.covered) return;
    run.covered = false; this.tell(c, run, false);
  }

  private async build(obs: ReplayObs, reel = false) {
    const scenes = (await obs.ask('GetSceneList')).scenes as Array<{ sceneName?: unknown }>;
    const fresh = !scenes.some((s) => s.sceneName === REPLAY_SCENE);
    if (fresh) await obs.ask('CreateScene', { sceneName: REPLAY_SCENE });
    const inputs = (await obs.ask('GetInputList')).inputs as Array<{ inputName?: unknown; inputKind?: unknown }>;
    const add: Add = async (inputName, inputKind, inputSettings, sceneItemEnabled = true) => {
      const had = inputs.find((i) => i.inputName === inputName);
      if (!had) return Number((await obs.ask('CreateInput', { sceneName: REPLAY_SCENE, inputName, inputKind, inputSettings, sceneItemEnabled })).sceneItemId);
      if (inputName !== LABEL && had.inputKind !== inputKind) throw new Error(`OBS has another source called "${inputName}". Rename it, then set up replays again.`);
      return await this.item(obs, inputName) === null ? Number((await obs.ask('CreateSceneItem', { sceneName: REPLAY_SCENE, sourceName: inputName, sceneItemEnabled })).sceneItemId) : null;
    };
    const place = (sceneItemId: number, sceneItemTransform: Json) => obs.ask('SetSceneItemTransform', { sceneName: REPLAY_SCENE, sceneItemId, sceneItemTransform });
    for (const input of reel ? [CLIP, CLIP2] : [CLIP]) {
      const clip = await add(input, 'ffmpeg_source', PLAYER, input === CLIP);
      if (clip === null) continue;
      // Under the label and whatever else the scene holds.
      if (input === CLIP2) await obs.ask('SetSceneItemIndex', { sceneName: REPLAY_SCENE, sceneItemId: clip, sceneItemIndex: Number((await obs.ask('GetSceneItemIndex', { sceneName: REPLAY_SCENE, sceneItemId: await this.item(obs, CLIP) })).sceneItemIndex) });
      const v = await obs.ask('GetVideoSettings');
      await place(clip, { positionX: 0, positionY: 0, alignment: 5, boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0, boundsWidth: Number(v.baseWidth), boundsHeight: Number(v.baseHeight) });
      await obs.ask('SetInputMute', { inputName: input, inputMuted: true });
    }
    if (fresh) await this.label(obs, add, place);
    // Replays work without it.
    await this.addPage(obs, inputs.some((i) => i.inputName === TITLE), add).catch((e: Error) => this.o.log(`OBS: replays have no title and no transition: ${e.message}`));
    if (fresh) this.o.log(`OBS: made the scene "${REPLAY_SCENE}" for replays. Your other scenes are as they were.`);
  }

  /** Puts our page over the clip, or its address right. It takes the label's place once, when it is new. */
  private async addPage(obs: ReplayObs, had: boolean, add: Add) {
    const url = this.page()?.url;
    if (!url) return;
    if (had) {
      const now = (await obs.ask('GetInputSettings', { inputName: TITLE })).inputSettings as Json | undefined;
      if (now?.url !== url) await obs.ask('SetInputSettings', { inputName: TITLE, inputSettings: { url }, overlay: true });
    } else if (!((await obs.ask('GetInputKindList')).inputKinds as string[]).includes('browser_source')) return;
    const v = await obs.ask('GetVideoSettings');
    // Loaded also while the scene isn't on stream, so the cover is there at once.
    if (await add(TITLE, 'browser_source', { url, width: Number(v.baseWidth), height: Number(v.baseHeight), shutdown: false, restart_when_active: false }) === null) return;
    await this.usePage(obs, true);
  }

  /** Made with the scene only: whoever deletes it later doesn't want it. */
  private async label(obs: ReplayObs, add: Add, place: (sceneItemId: number, sceneItemTransform: Json) => Promise<Json>) {
    const kinds = ((await obs.ask('GetInputKindList')).inputKinds as string[]).filter((k) => /^text_(gdiplus|ft2_source)/.test(k)).sort();
    const kind = kinds.filter((k) => k.startsWith('text_gdiplus')).at(-1) ?? kinds.at(-1);
    if (!kind) return;
    const k = Number((await obs.ask('GetVideoSettings')).baseHeight) / 1080 || 1;
    const font = { face: 'Arial', style: 'Bold', size: Math.round(56 * k), flags: 1 };
    // Colours are blue-green-red here: white on the overlay's red.
    const label = await add(LABEL, kind, kind.startsWith('text_gdiplus') ? { text: ' REPLAY ', font, color: 0xffffff, opacity: 100, bk_color: 0x202ad4, bk_opacity: 100 } : { text: ' REPLAY ', font, color1: 0xffffffff, color2: 0xffffffff });
    // Under the left half of the overlay's team bar, which the clip shows too.
    if (label !== null) await place(label, { positionX: Math.round(48 * k), positionY: Math.round(112 * k), alignment: 5 });
  }
}
