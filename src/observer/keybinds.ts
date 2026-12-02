import { join } from 'node:path';
import { TOPBAR_COMMAND } from './camera.js';

/**
 * The keybind fallback, for when the client's console takes no commands (gate G3: Deadlock opens no netcon port without
 * `-insecure`, which turns VAC off). observer.cfg binds numpad 1-9, 0, . and Enter to the top bar's heroes 1-12 (`citadel_spectate_topbar_player <n>`),
 * and numpad + to observer_cut.cfg, which a dry run rewrites with each cut. A person types `exec observer` once in the game's
 * console, runs the spectator as a dry run, and presses numpad + (or the key it prints) on each cut. observer_off.cfg unbinds
 * the same keys.
 *
 * The key names are the ones in Deadlock's own inputsystem.dll (KP_0 to KP_9, KP_ENTER, KP_PLUS, KP_DEL, KP_DECIMAL). It has no
 * KP_END or KP_INS style names. Deadlock's default binds leave the numpad free.
 * The top bar's places run 1 to 12, as telemetry's player slots do; whether they're in the same order is unverified (gate G4).
 * Binds typed in the console are kept with the player's key settings, which Steam Cloud syncs, until observer_off runs.
 */
export const KEYBINDS_CFG = 'observer.cfg';
export const UNBINDS_CFG = 'observer_off.cfg';
/**
 * The director's current cut, rewritten by a dry run on each cut. One key runs it (`exec` reads the file again each time), so
 * a person can press the same key on every cut instead of reading the slot. A community tool reports the same approach in
 * Deadlock (gustavijavi/deadlock-director), not verified here.
 */
export const CUT_CFG = 'observer_cut.cfg';
export const CUT_KEY = { label: 'numpad +', name: 'KP_PLUS' } as const;
/** The first line of every file this tool writes, so it never replaces a cfg someone else wrote. */
const MARK = '// dbd-observer keybinds';

/** One numpad key: the top bar's hero at `place` (1-12, left to right). */
export interface NumpadKey { place: number; label: string; names: readonly string[] }

export const NUMPAD_KEYS: readonly NumpadKey[] = [
  ...Array.from({ length: 9 }, (_, i) => ({ place: i + 1, label: `numpad ${i + 1}`, names: [`KP_${i + 1}`] })),
  { place: 10, label: 'numpad 0', names: ['KP_0'] },
  // The numpad's "." key: which of the two names Deadlock gives it is unverified, so both are bound.
  { place: 11, label: 'numpad .', names: ['KP_DEL', 'KP_DECIMAL'] },
  { place: 12, label: 'numpad Enter', names: ['KP_ENTER'] },
];

const placeCommand = (k: NumpadKey) => `${TOPBAR_COMMAND} ${k.place}`;

/** The key observer.cfg binds to `command`, if it binds one (top bar targeting only). */
export function keyFor(command: string): NumpadKey | null {
  return NUMPAD_KEYS.find((k) => placeCommand(k) === command.trim()) ?? null;
}

/** Deadlock's cfg folder, where `exec <name>` looks. */
export const cfgDir = (deadlockDir: string) => join(deadlockDir, 'game', 'citadel', 'cfg');

const SUMMARY = 'numpad 1-9 = top bar heroes 1-9, 0 = 10, . = 11, Enter = 12';

export function keybindsCfg(): string {
  return [
    `${MARK}: numpad keys for the Smart Observer's cuts (docs/OBSERVER_TEST_KIT.md section 6).`,
    '// Load once in the game console: exec observer        Remove: exec observer_off',
    '// The binds stay in your key settings (which Steam Cloud syncs) until observer_off removes them.',
    ...NUMPAD_KEYS.flatMap((k) => k.names.map((n) => `bind ${n} "${placeCommand(k)}"`)),
    `bind ${CUT_KEY.name} "exec ${CUT_CFG.replace(/\.cfg$/, '')}"`,
    `echo "dbd-observer: numpad binds set (${SUMMARY}, + = the director's current cut). exec observer_off removes them."`,
    '',
  ].join('\n');
}

export function unbindsCfg(): string {
  return [
    `${MARK}: removes the numpad binds that observer.cfg set.`,
    ...NUMPAD_KEYS.flatMap((k) => k.names.map((n) => `unbind ${n}`)),
    `unbind ${CUT_KEY.name}`,
    'echo "dbd-observer: numpad binds removed."',
    '',
  ].join('\n');
}

/** observer_cut.cfg: the command for the director's current cut, or a note when there's none yet. */
export function cutCfg(command: string | null): string {
  return `${MARK}: the director's current cut, rewritten by the spectator's dry run.\n${command ?? 'echo "dbd-observer: no cut yet"'}\n`;
}

/**
 * Writes observer_cut.cfg whole: to a temporary file first, then renamed over it, so the game never reads half a file.
 * Falls back to a plain write if the rename fails (the game may have the file open for a moment).
 */
export function writeCut(path: string, command: string | null, io: { writeText(p: string, t: string): void; rename(from: string, to: string): void }): void {
  const text = cutCfg(command);
  try { io.writeText(`${path}.tmp`, text); io.rename(`${path}.tmp`, path); } catch { io.writeText(path, text); }
}

/** `current`: this tool's file as it writes it now. `outdated`: this tool's, from an older version. `foreign`: someone else's. */
export type CfgState = 'missing' | 'current' | 'outdated' | 'foreign';

export function cfgState(text: string | null, want: string): CfgState {
  if (text === null) return 'missing';
  const t = text.replace(/\r\n/g, '\n');
  if (t === want) return 'current';
  return t.startsWith(MARK) ? 'outdated' : 'foreign';
}

export interface CfgIo {
  exists(path: string): boolean;
  readText(path: string): string | null;
  writeText(path: string, text: string): void;
}

export interface KeybindsStatus {
  dir: string; cfg: string; off: string; cut: string;
  state: CfgState; offState: CfgState;
  /** observer_cut.cfg: `current` with no cut yet, `outdated` holding a cut (both this tool's). */
  cutState: CfgState;
}

export function keybindsStatus(deadlockDir: string, io: Pick<CfgIo, 'readText'>): KeybindsStatus {
  const dir = cfgDir(deadlockDir);
  const cfg = join(dir, KEYBINDS_CFG); const off = join(dir, UNBINDS_CFG); const cut = join(dir, CUT_CFG);
  return {
    dir, cfg, off, cut,
    state: cfgState(io.readText(cfg), keybindsCfg()), offState: cfgState(io.readText(off), unbindsCfg()), cutState: cfgState(io.readText(cut), cutCfg(null)),
  };
}

/** Whether observer.cfg and observer_off.cfg are there as this version writes them. */
export const keybindsReady = (s: KeybindsStatus) => s.state === 'current' && s.offState === 'current' && s.cutState !== 'foreign';

/** The files of these names that someone else wrote. */
export const foreignFiles = (s: KeybindsStatus) => [[s.cfg, s.state], [s.off, s.offState], [s.cut, s.cutState]].filter(([, st]) => st === 'foreign').map(([p]) => p!);

/**
 * Writes observer.cfg, observer_off.cfg and an empty observer_cut.cfg into Deadlock's cfg folder. Never replaces a file
 * someone else wrote unless `force`.
 */
export function installKeybinds(deadlockDir: string, io: CfgIo, force = false): KeybindsStatus {
  const s = keybindsStatus(deadlockDir, io);
  if (!io.exists(s.dir)) throw new Error(`There's no cfg folder at ${s.dir}. Is ${deadlockDir} Deadlock's folder?`);
  const theirs = foreignFiles(s);
  if (theirs.length && !force) throw new Error(`${theirs.join(' and ')} ${theirs.length > 1 ? "weren't" : "wasn't"} written by this tool, so ${theirs.length > 1 ? "they're" : "it's"} left alone. --force replaces ${theirs.length > 1 ? 'them' : 'it'}.`);
  io.writeText(s.cfg, keybindsCfg());
  io.writeText(s.off, unbindsCfg());
  if (s.cutState === 'missing' || s.cutState === 'foreign') io.writeText(s.cut, cutCfg(null));
  return s;
}

/** The table a person reads: which key cuts to which top bar place. */
export function keyTable(): string {
  return [
    ...NUMPAD_KEYS.map((k) => `  ${k.label.padEnd(13)} ${placeCommand(k).padEnd(34)} ${k.names.join(', ')}`),
    `  ${CUT_KEY.label.padEnd(13)} the director's current cut (exec ${CUT_CFG.replace(/\.cfg$/, '')}, which a dry run rewrites)   ${CUT_KEY.name}`,
  ].join('\n');
}
