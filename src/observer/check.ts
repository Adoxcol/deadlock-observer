// The pre-show check: what a broadcast needs, item by item, with how to put a missing one right. It only looks: nothing
// is started, changed or sent, except the `echo` that asks whether the game's console answers (start.ts).

import { REPLAY_SCENE } from './instantReplay.js';
import { ObsClient, type ObsStatus } from './obs.js';

/** `off`: it doesn't count now, or can't be told yet. */
export interface CheckItem { id: string; name: string; state: 'ok' | 'warn' | 'bad' | 'off'; text: string; fix?: string }

export interface CheckFacts {
  /** A match is being observed; before one, some things can't be told yet. */
  match: boolean;
  game: 'ok' | 'dry' | 'playing' | 'silent' | 'closed' | 'connecting' | 'stopped';
  /** The launch options that open the game's console, when known. */
  launchOptions?: string;
  delay: { sec: number | null; from: string | null } | null;
  /** OBS and where it is; null: no OBS is set. `ask` sends it a request. */
  obs: { status: ObsStatus; address: string; ask(type: string, data?: Record<string, unknown>): Promise<Record<string, unknown>> } | null;
  autoClips: boolean;
}

/** The overlay in OBS: `other` has an old address, `hidden` isn't in the scene on stream. */
export interface OverlaySource { found: 'yes' | 'other' | 'hidden' | 'no' | 'unknown'; name?: string }

/** The Connect OBS dialog advises it too. */
const GOOD_BUFFER_SEC = 45;
/** The overlay's page asks four times a second; one OBS has hidden, more slowly. */
const SEEN_MS = 10_000;
const LOCAL = /^(127\.0\.0\.1|localhost)(:|$)/i;
export const onThisPc = (address: string) => LOCAL.test(address);

/** Looks for the overlay's browser source. The address holds the overlay's key, so it goes no further than here. */
export async function findOverlay(ask: NonNullable<CheckFacts['obs']>['ask'], url: string): Promise<OverlaySource> {
  const { inputs } = await ask('GetInputList', { inputKind: 'browser_source' });
  const found: OverlaySource[] = [];
  for (const { inputName: name } of inputs as Array<{ inputName: string }>) {
    const settings = (await ask('GetInputSettings', { inputName: name })).inputSettings as { url?: unknown };
    let at: URL;
    try { at = new URL(String(settings.url)); } catch { continue; }
    if (!onThisPc(at.host) || at.pathname !== '/overlay') continue;
    if (at.href.replace('//localhost', '//127.0.0.1') !== new URL(url).href) { found.push({ found: 'other', name }); continue; }
    if ((await ask('GetSourceActive', { sourceName: name })).videoActive === true) return { found: 'yes', name };
    found.push({ found: 'hidden', name });
  }
  return found.find((f) => f.found === 'hidden') ?? found[0] ?? { found: 'no' };
}

/** Connects to OBS for one check and waits until it has said what there is to know, or why not. The caller stops it. */
export async function lookAtObs(login: { address: string; password: string | null }, waitMs = 4000): Promise<ObsClient> {
  const obs = new ObsClient({ ...login, log: () => {}, startBuffer: false });
  obs.start();
  const until = Date.now() + waitMs;
  while (Date.now() < until && (obs.status.state === 'connecting' || (obs.status.state === 'connected' && obs.status.buffer === null))) await new Promise((r) => { setTimeout(r, 25); });
  return obs;
}

function gameItem(f: CheckFacts): CheckItem {
  const item = (state: CheckItem['state'], text: string, fix?: string): CheckItem => ({ id: 'game', name: 'Deadlock', state, text, fix });
  if (f.game === 'ok') return item('ok', 'The console answers, so the camera can be moved.');
  if (f.game === 'dry') return item('off', 'Dry run: camera commands are only printed.');
  if (f.game === 'playing') return item('off', 'Not asked: this PC may be playing in the match it is in.');
  if (f.game === 'connecting') return item('warn', 'The console has not answered yet.', 'Wait a few seconds and check again.');
  if (f.game === 'silent') return item('bad', 'Something answers on its port, but not like the console.', 'Close Deadlock, then start it from the observer.');
  return item('bad', "The console isn't open, so the camera can't be moved.", `Close Deadlock, then start it from the observer${f.launchOptions ? `, or with the launch options ${f.launchOptions}` : ''}.`);
}

function delayItem(f: CheckFacts): CheckItem {
  const item = (state: CheckItem['state'], text: string, fix?: string): CheckItem => ({ id: 'delay', name: 'Picture delay', state, text, fix });
  if (!f.match) return item('off', 'Measured once a match plays.');
  const sec = f.delay?.sec ?? null; const from = f.delay?.from;
  if (sec === null) return item('warn', 'Not known yet, so cuts and the overlay wait.', 'Wait until the match plays on screen, then check again.');
  if (from === 'assumed' || from === 'estimated') return item('warn', `About ${Math.round(sec)} s, a guess. Cuts and the overlay can be a few seconds off.`, 'Press Kill on screen when a kill appears on screen.');
  return item('ok', `${Math.round(sec)} s, ${from === 'fixed' ? 'as you set it' : 'measured'}.`);
}

/** The items in the order to put them right in. `overlayAsked`: when the overlay's page last asked for something to draw. */
export function checkItems(f: CheckFacts, overlay: OverlaySource, overlayAsked: number | null, now: number): CheckItem[] {
  const s = f.obs?.status; const on = s?.state === 'connected';
  const needs = (id: string, name: string): CheckItem => ({ id, name, state: 'off', text: 'Needs OBS connected first.' });
  const obs = (): CheckItem => {
    const base = { id: 'obs', name: 'OBS' };
    if (!s) return { ...base, state: 'bad', text: 'Not set up.', fix: f.match ? 'Press Connect OBS under Clips.' : 'Once a match is being observed, press Connect OBS under Clips. It is kept for the next time.' };
    if (on) return { ...base, state: 'ok', text: 'Connected.' };
    if (s.state === 'refused') return { ...base, state: 'bad', text: `${s.note}.`, fix: 'Type the password from OBS under Tools > WebSocket Server Settings into OBS settings here, under Clips.' };
    return { ...base, state: 'bad', text: "OBS doesn't answer.", fix: 'Open OBS, and turn on its server under Tools > WebSocket Server Settings.' };
  };
  const buffer = (): CheckItem => {
    const base = { id: 'buffer', name: 'Replay buffer' };
    if (!s || !on) return needs(base.id, base.name);
    if (s.buffer === null) return { ...base, state: 'warn', text: "OBS hasn't said how it is yet.", fix: 'Check again in a few seconds.' };
    if (s.buffer === 'unavailable') return { ...base, state: 'bad', text: 'Turned off, so no clips can be saved.', fix: 'In OBS: Settings > Output > Replay Buffer.' };
    if (s.buffer === 'stopped' && f.match) return { ...base, state: 'bad', text: 'Stopped, so no clips are saved.', fix: 'Press Start Replay Buffer in OBS.' };
    const starts = s.buffer === 'stopped' ? 'Starts with the match. ' : '';
    if (s.bufferNextSec !== null) return { ...base, state: 'warn', text: `Still holds ${s.bufferSec} s; ${s.bufferNextSec} s is set.`, fix: 'Stop and start the replay buffer in OBS.' };
    if (s.bufferSec !== null && s.bufferSec < GOOD_BUFFER_SEC) return { ...base, state: 'warn', text: `${starts}Holds ${s.bufferSec} s, so long fights lose their start.`, fix: `In OBS, set ${GOOD_BUFFER_SEC} s or more under Settings > Output > Replay Buffer.` };
    return { ...base, state: 'ok', text: `${starts || 'Running. '}${s.bufferSec === null ? '' : `Holds ${s.bufferSec} s.`}`.trim() };
  };
  const replays = (): CheckItem => {
    const base = { id: 'replays', name: 'Replays' };
    if (!s || !on) return needs(base.id, base.name);
    if (s.scenes.includes(REPLAY_SCENE)) return { ...base, state: 'ok', text: 'The replay scene is in OBS.' };
    return { ...base, state: 'warn', text: "OBS has no replay scene, so clips can't play on stream.", fix: `${f.match ? 'Press' : 'Once a match is being observed, press'} Set up replays under Clips.` };
  };
  const layer = (): CheckItem => {
    const base = { id: 'overlay', name: 'Overlay' };
    if (!f.obs || !on) return needs(base.id, base.name);
    if (!onThisPc(f.obs.address)) return { ...base, state: 'off', text: 'OBS runs on another PC, which can\'t open the overlay.' };
    if (overlay.found === 'unknown') return { ...base, state: 'warn', text: "OBS didn't say what is in it.", fix: 'Check again.' };
    const link = 'Press Copy OBS link';
    if (overlay.found === 'no') return { ...base, state: 'bad', text: 'Not in OBS.', fix: `${link}, then add a Browser source with it, 1920 wide and 1080 high.` };
    if (overlay.found === 'other') return { ...base, state: 'bad', text: `"${overlay.name}" has an old address.`, fix: `${link} and paste it into "${overlay.name}" in OBS.` };
    if (overlayAsked === null || now - overlayAsked > SEEN_MS) return { ...base, state: 'bad', text: `"${overlay.name}" is in OBS, but its page isn't loaded.`, fix: `In OBS, open "${overlay.name}" and press Refresh cache of current page.` };
    if (overlay.found === 'hidden') return { ...base, state: 'warn', text: `"${overlay.name}" isn't showing on stream now.`, fix: `In OBS, switch to the scene that has it, or turn it on in${s!.scene ? ` "${s!.scene}"` : ' the scene on stream'}.` };
    return { ...base, state: 'ok', text: 'On stream.' };
  };
  const clips: CheckItem = { id: 'clips', name: 'Fight clips', ...(f.autoClips ? { state: 'ok', text: 'Fights on camera are saved by themselves.' } : { state: 'warn', text: "Fights aren't saved by themselves.", fix: `${f.match ? 'Press' : 'Once a match is being observed, press'} Clip fights under Clips.` }) };
  return [gameItem(f), delayItem(f), obs(), layer(), buffer(), clips, replays()];
}

/** Looks at everything once. */
export async function runCheck(f: CheckFacts, overlayUrl: string, overlayAsked: () => number | null): Promise<CheckItem[]> {
  const { obs } = f;
  const overlay: OverlaySource = obs?.status.state === 'connected' && onThisPc(obs.address)
    ? await findOverlay((t, d) => obs.ask(t, d), overlayUrl).catch(() => ({ found: 'unknown' as const })) : { found: 'unknown' };
  return checkItems(f, overlay, overlayAsked(), Date.now());
}
