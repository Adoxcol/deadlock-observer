// "Set up OBS": one press makes in OBS what a broadcast needs. A scene with Deadlock and the overlay, the replay scene,
// and the replay buffer that clips come from. It only adds: no scene or source of the user's is moved, changed or
// removed, apart from an overlay source whose address is out of date. Pressed again, it adds only what is missing.
// What OBS does with each setting is in docs/API_FEASIBILITY.md §9.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findOverlay, GOOD_BUFFER_SEC, lookAtObs, onThisPc, type CheckItem } from './check.js';
import { REPLAY_SCENE, ReplayDesk } from './instantReplay.js';
import { type ObsClient } from './obs.js';
import type { ReplayPage } from './replayPage.js';

export const LIVE_SCENE = 'Castlock';
const GAME = 'Castlock game';
const OVERLAY = 'Castlock overlay';
/** OBS's own name for the game's window (title, class, program), matched by the program. */
const DEADLOCK = { capture_mode: 'window', window: 'Deadlock:SDL_app:deadlock.exe', priority: 2, capture_cursor: false };

export interface Login { address: string; password: string | null }
type Json = Record<string, unknown>;
type Ask = (type: string, data?: Json) => Promise<Json>;

/** `connected` false: OBS wasn't reached, and `items` says why. `refused`: it wants a password. */
export interface SetupResult { connected: boolean; refused: boolean; items: CheckItem[] }

/**
 * The address and password in the settings of the OBS on this PC, so nobody has to copy them; null when there are none or
 * its server is off. Only read when someone presses Set up OBS, and only sent to that OBS.
 */
export function ownObsLogin(appData: string | undefined): Login | null {
  if (!appData) return null;
  try {
    const c = JSON.parse(readFileSync(join(appData, 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json'), 'utf8')) as Json;
    const port = Number(c.server_port ?? 4455);
    if (c.server_enabled !== true || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { address: `127.0.0.1:${port}`, password: c.auth_required !== false && typeof c.server_password === 'string' ? c.server_password : null };
  } catch { return null; }
}

/** Tries each login in turn. The client is the caller's to stop. */
export async function reachObs(logins: Login[]): Promise<{ obs: ObsClient; login: Login } | { refused: boolean }> {
  let refused = false;
  for (const login of logins) {
    const obs = await lookAtObs(login);
    if (obs.status.state === 'connected') return { obs, login };
    refused ||= obs.status.state === 'refused';
    obs.stop();
  }
  return { refused };
}

export const notReached = (refused: boolean): SetupResult => ({
  connected: false, refused,
  items: [{ id: 'obs', name: 'OBS', state: 'bad', ...(refused
    ? { text: 'OBS wants its password.', fix: 'In OBS: Tools > WebSocket Server Settings > Show Connect Info. Copy the password into the box below.' }
    : { text: "OBS doesn't answer.", fix: 'Open OBS. Under Tools > WebSocket Server Settings, turn on Enable WebSocket server and press OK. Then press Set up OBS again.' }) }],
});

export interface SetupOptions { overlayUrl: string; page: ReplayPage; log: (line: string) => void }

export async function setUpObs(obs: ObsClient, address: string, o: SetupOptions): Promise<SetupResult> {
  const ask: Ask = (type, data) => obs.ask(type, data);
  const items: CheckItem[] = [{ id: 'obs', name: 'OBS', state: 'ok', text: 'Connected. It is kept for the next time.' }];
  /** One part failing leaves the others: the list says which. */
  const part = async (id: string, name: string, f: () => Promise<Omit<CheckItem, 'id' | 'name'>>) => {
    try { const r = await f(); items.push({ id, name, ...r }); return r.state !== 'bad'; }
    catch (e) { items.push({ id, name, state: 'bad', text: `${(e as Error).message}.`, fix: 'Press Set up OBS again. If it says the same, add this one by hand.' }); return false; }
  };
  const here = onThisPc(address);
  let ours = false;
  if (here) {
    await part('scene', 'Match scene', async () => { const r = await matchScene(ask, o.overlayUrl); ours = r.ours; return r.item; });
  } else items.push({ id: 'scene', name: 'Match scene', state: 'off', text: "OBS runs on another PC, which can't open the overlay or see the game." });
  await part('replays', 'Replay scene', async () => {
    const had = obs.status.scenes.includes(REPLAY_SCENE);
    await new ReplayDesk({ obs: () => obs, log: o.log, page: () => (here ? o.page : null) }).setup();
    return { state: 'ok', text: had ? `"${REPLAY_SCENE}" is ready. Anything it lacked was added.` : `Added "${REPLAY_SCENE}". It plays saved clips, then goes back to your scene.` };
  });
  await part('buffer', 'Clip saving', () => clipSaving(ask));
  if (ours) await part('stage', 'Scene in OBS now', () => putOn(ask));
  o.log(`OBS: set up. ${items.map((i) => `${i.name}: ${i.state === 'ok' ? 'ready' : i.text}`).join('; ')}`);
  return { connected: true, refused: false, items };
}

/** Deadlock with the overlay over it. Somebody whose own scene has the overlay already keeps using that. */
async function matchScene(ask: Ask, url: string): Promise<{ ours: boolean; item: Omit<CheckItem, 'id' | 'name'> }> {
  const { scenes } = await ask('GetSceneList') as { scenes: Array<{ sceneName: string }> };
  const had = scenes.some((s) => s.sceneName === LIVE_SCENE);
  const kinds = (await ask('GetInputKindList')).inputKinds as string[];
  if (!kinds.includes('browser_source')) return { ours: false, item: { state: 'bad', text: 'This OBS has no Browser source, which the overlay needs.', fix: 'Install OBS from obsproject.com, which has it.' } };
  let overlay = await findOverlay(ask, url);
  const old = overlay.found === 'other';
  if (old) { await ask('SetInputSettings', { inputName: overlay.name, inputSettings: { url }, overlay: true }); overlay = { found: 'hidden', name: overlay.name }; }
  if (!had && overlay.name) {
    let where = 'Your own scene';
    for (const { sceneName } of scenes) {
      const { sceneItems } = await ask('GetSceneItemList', { sceneName }) as { sceneItems: Array<{ sourceName: string }> };
      if (sceneItems.some((i) => i.sourceName === overlay.name)) { where = `Your scene "${sceneName}"`; break; }
    }
    return { ours: false, item: { state: 'ok', text: `${where} has the overlay already, so keep using it.${old ? ' Its old address was put right.' : ''}` } };
  }

  if (!had) await ask('CreateScene', { sceneName: LIVE_SCENE });
  const { inputs } = await ask('GetInputList') as { inputs: Array<{ inputName: string; inputKind: string }> };
  const { baseWidth, baseHeight } = await ask('GetVideoSettings');
  const itemOf = async (sourceName: string) => ask('GetSceneItemId', { sceneName: LIVE_SCENE, sourceName }).then((r) => Number(r.sceneItemId), () => null);
  /** Adds the source where it is missing, filling the picture; the id of what was added, or null. */
  const add = async (name: string, inputKind: string, inputSettings: Json) => {
    const there = inputs.find((i) => i.inputName === name);
    if (there && there.inputKind !== inputKind) throw new Error(`OBS has another source called "${name}"`);
    if (there && await itemOf(name) !== null) return null;
    const { sceneItemId } = there ? await ask('CreateSceneItem', { sceneName: LIVE_SCENE, sourceName: name })
      : await ask('CreateInput', { sceneName: LIVE_SCENE, inputName: name, inputKind, inputSettings });
    await ask('SetSceneItemTransform', { sceneName: LIVE_SCENE, sceneItemId, sceneItemTransform: { positionX: 0, positionY: 0, alignment: 5, boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsAlignment: 0, boundsWidth: Number(baseWidth), boundsHeight: Number(baseHeight) } });
    return Number(sceneItemId);
  };
  const canCapture = kinds.includes('game_capture');
  if (canCapture) {
    // The user's own Deadlock source is used again: two captures of one game get in each other's way.
    const game = await add(await deadlockSource(ask, inputs) ?? GAME, 'game_capture', DEADLOCK);
    if (game !== null) await ask('SetSceneItemIndex', { sceneName: LIVE_SCENE, sceneItemId: game, sceneItemIndex: 0 });
  }
  await add(overlay.name ?? OVERLAY, 'browser_source', { url, width: 1920, height: 1080, shutdown: false, restart_when_active: false });
  if (!canCapture) return { ours: true, item: { state: 'warn', text: `"${LIVE_SCENE}" has the overlay, but this OBS can't capture games.`, fix: `Add Deadlock's picture to "${LIVE_SCENE}" by hand, below the overlay.` } };
  return { ours: true, item: { state: 'ok', text: had ? `"${LIVE_SCENE}" was there already, with Deadlock and the overlay.` : `Added "${LIVE_SCENE}", with Deadlock and the overlay.` } };
}

async function deadlockSource(ask: Ask, inputs: Array<{ inputName: string; inputKind: string }>): Promise<string | null> {
  for (const { inputName, inputKind } of inputs) {
    if (inputKind !== 'game_capture') continue;
    const s = (await ask('GetInputSettings', { inputName })).inputSettings as Json;
    if (s.capture_mode === 'window' && /:deadlock\.exe$/i.test(String(s.window))) return inputName;
  }
  return null;
}

/** The replay buffer, on and long enough. OBS makes it only while starting, so turning it on needs one restart of OBS. */
async function clipSaving(ask: Ask): Promise<Omit<CheckItem, 'id' | 'name'>> {
  const get = async (parameterCategory: string, parameterName: string) => {
    const r = await ask('GetProfileParameter', { parameterCategory, parameterName });
    return String(r.parameterValue ?? r.defaultParameterValue ?? '');
  };
  const advanced = await get('Output', 'Mode') === 'Advanced'; const cat = advanced ? 'AdvOut' : 'SimpleOutput';
  const set = (parameterName: string, parameterValue: string) => ask('SetProfileParameter', { parameterCategory: cat, parameterName, parameterValue });
  // How it is now, not as the last poll had it.
  const active = async () => (await ask('GetReplayBufferStatus')).outputActive === true;
  const there = await active().then(() => true, (e: { code?: unknown }) => { if (e.code === 604) return false; throw e; });
  if (!there && (advanced ? await get(cat, 'RecType') === 'FFmpeg' : await get(cat, 'RecQuality') === 'Lossless')) {
    return { state: 'warn', text: "OBS can't keep replays with your recording settings.", fix: `In OBS, under Settings > Output, choose another recording ${advanced ? 'type than Custom Output (FFmpeg)' : 'quality than Lossless'}. Then press Set up OBS again.` };
  }
  const was = Number(await get(cat, 'RecRBTime')) || 0; const sec = Math.max(was, GOOD_BUFFER_SEC);
  if (sec !== was) await set('RecRBTime', String(sec));
  if (!there) {
    await set('RecRB', 'true');
    return { state: 'warn', text: `Turned on, for the last ${sec} s. OBS starts using it after a restart.`, fix: 'Close OBS and open it once.' };
  }
  // A running buffer keeps the length it started with.
  if (sec !== was && await active()) {
    await ask('StopReplayBuffer');
    for (let i = 0; i < 50 && await active(); i++) await new Promise((r) => { setTimeout(r, 100); });
    await ask('StartReplayBuffer');
  }
  return { state: 'ok', text: sec === was ? `Keeps the last ${sec} s.` : `Keeps the last ${sec} s now, so long fights fit.` };
}

/** Shows the new scene, unless somebody is watching or recording what is on now. */
async function putOn(ask: Ask): Promise<Omit<CheckItem, 'id' | 'name'>> {
  if ((await ask('GetCurrentProgramScene')).currentProgramSceneName === LIVE_SCENE) return { state: 'ok', text: `"${LIVE_SCENE}" is on.` };
  const busy = (await ask('GetStreamStatus')).outputActive === true ? 'streaming' : (await ask('GetRecordStatus')).outputActive === true ? 'recording' : null;
  if (busy) return { state: 'warn', text: `OBS is ${busy}, so the scene on now was left on.`, fix: `Switch to "${LIVE_SCENE}" in OBS when you are ready.` };
  await ask('SetCurrentProgramScene', { sceneName: LIVE_SCENE });
  return { state: 'ok', text: `Switched OBS to "${LIVE_SCENE}".` };
}
