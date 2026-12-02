import { join } from 'node:path';

/**
 * What the observer launcher reads from this PC's Steam install: where Deadlock is (for its console log) and which Steam
 * accounts use this PC (so the spectator never runs for a match one of them plays in). Read only; nothing is changed.
 */

export interface SteamReader {
  /** Runs a program and returns its exit code and output (`reg query` on Windows). */
  exec(cmd: string, args: string[]): { code: number | null; stdout: string };
  readText(path: string): string | null;
  exists(path: string): boolean;
  platform: NodeJS.Platform;
  home?: string;
}

/** Steam's install folder: the registry on Windows, the usual folders elsewhere. */
export function steamRoot(r: SteamReader): string | null {
  if (r.platform === 'win32') {
    const q = r.exec('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']);
    const m = q.code === 0 ? /SteamPath\s+REG_SZ\s+(.+)/.exec(q.stdout) : null;
    if (m) return m[1]!.trim();
    const def = 'C:\\Program Files (x86)\\Steam';
    return r.exists(def) ? def : null;
  }
  for (const p of r.home ? [join(r.home, '.steam', 'steam'), join(r.home, '.local', 'share', 'Steam'), join(r.home, 'Library', 'Application Support', 'Steam')] : []) {
    if (r.exists(p)) return p;
  }
  return null;
}

const vdfUnescape = (s: string) => s.replace(/\\(.)/g, '$1');

/** Steam library folders (`steamapps/libraryfolders.vdf`), the install folder first. */
export function steamLibraries(root: string, r: SteamReader): string[] {
  const libs = [root];
  const vdf = r.readText(join(root, 'steamapps', 'libraryfolders.vdf')) ?? '';
  for (const m of vdf.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) {
    const p = vdfUnescape(m[1]!);
    if (!libs.some((l) => l.toLowerCase().replace(/[\\/]+$/, '') === p.toLowerCase().replace(/[\\/]+$/, ''))) libs.push(p);
  }
  return libs;
}

/** Deadlock's install folder (the one holding `game/citadel`), or null. */
export function findDeadlock(r: SteamReader): string | null {
  const root = steamRoot(r);
  if (!root) return null;
  for (const lib of steamLibraries(root, r)) {
    const dir = join(lib, 'steamapps', 'common', 'Deadlock');
    if (r.exists(join(dir, 'game', 'citadel'))) return dir;
  }
  return null;
}

/** The game's console log. Deadlock writes it only when started with `-condebug`, and starts it afresh at every launch. */
export const consoleLogPath = (deadlockDir: string) => join(deadlockDir, 'game', 'citadel', 'console.log');

export interface PcAccounts {
  /** SteamID64s of the accounts that have signed in to Steam on this PC. */
  ids: string[];
  /** Their Steam names (persona names). */
  names: string[];
}

/** The Steam accounts that use this PC (`config/loginusers.vdf`). */
export function pcAccounts(r: SteamReader): PcAccounts {
  const root = steamRoot(r);
  const vdf = root ? r.readText(join(root, 'config', 'loginusers.vdf')) ?? '' : '';
  const ids: string[] = []; const names: string[] = [];
  for (const m of vdf.matchAll(/"(\d{17})"\s*\{([^}]*)\}/g)) {
    ids.push(m[1]!);
    const n = /"PersonaName"\s+"((?:[^"\\]|\\.)*)"/.exec(m[2]!);
    if (n && n[1]!.trim()) names.push(vdfUnescape(n[1]!));
  }
  return { ids, names };
}

const STEAM64_BASE = 76561197960265728n;

/**
 * Whether a telemetry `steam_id` is this SteamID64. The telemetry may carry a 32-bit account ID or a SteamID64; a SteamID64
 * sent as a JSON number has lost its last bits (it's above 2^53), so that case is compared within the rounding error.
 * A false match only ever stops the spectator, never lets it run.
 */
export function sameAccount(telemetryId: unknown, steamId64: string): boolean {
  if (!/^\d{17}$/.test(steamId64)) return false;
  const ours = BigInt(steamId64);
  const account = ours - STEAM64_BASE;
  if (typeof telemetryId === 'string' && /^\d{1,20}$/.test(telemetryId)) {
    const t = BigInt(telemetryId);
    return t === ours || t === account;
  }
  if (typeof telemetryId === 'number' && Number.isFinite(telemetryId) && telemetryId > 0) {
    if (telemetryId < 2 ** 32) return BigInt(Math.trunc(telemetryId)) === account;
    return Math.abs(telemetryId - Number(ours)) <= 16;
  }
  return false;
}
