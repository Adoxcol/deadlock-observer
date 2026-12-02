import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CUT_CFG, cfgDir, cfgState, cutCfg, installKeybinds, keybindsCfg, keybindsReady, keybindsStatus, keyFor, KEYBINDS_CFG, NUMPAD_KEYS,
  UNBINDS_CFG, unbindsCfg, writeCut, type CfgIo,
} from '../src/observer/keybinds.js';
import { dryRunLine, printAboveInput } from '../src/observer/spectate.js';

/** A cfg folder in memory. */
function folder(files: Record<string, string> = {}, dirs = [cfgDir('D')]) {
  const fs = new Map(Object.entries(files));
  const io: CfgIo = {
    exists: (p) => dirs.includes(p) || fs.has(p),
    readText: (p) => fs.get(p) ?? null,
    writeText: (p, t) => { fs.set(p, t); },
  };
  return { io, fs };
}
const CFG = join(cfgDir('D'), KEYBINDS_CFG);
const OFF = join(cfgDir('D'), UNBINDS_CFG);
const CUT = join(cfgDir('D'), CUT_CFG);

describe('observer keybinds', () => {
  it('binds a numpad key to every top bar place from 1 to 12, with the key names in Deadlock\'s input system', () => {
    expect(NUMPAD_KEYS.map((k) => k.place)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const binds = keybindsCfg().split('\n').filter((l) => l.startsWith('bind '));
    expect(binds).toContain('bind KP_1 "citadel_spectate_topbar_player 1"');
    expect(binds).toContain('bind KP_9 "citadel_spectate_topbar_player 9"');
    expect(binds).toContain('bind KP_0 "citadel_spectate_topbar_player 10"');
    expect(binds).toContain('bind KP_DEL "citadel_spectate_topbar_player 11"');
    expect(binds).toContain('bind KP_DECIMAL "citadel_spectate_topbar_player 11"');
    expect(binds).toContain('bind KP_ENTER "citadel_spectate_topbar_player 12"');
    expect(binds).toContain('bind KP_PLUS "exec observer_cut"');
    expect(binds).toHaveLength(14);
    // No CS:GO style names, which Deadlock's inputsystem.dll doesn't have.
    expect(keybindsCfg()).not.toMatch(/KP_(END|INS|HOME|PGUP|PGDN|SLASH)/);
    // observer_off unbinds exactly the keys observer.cfg binds.
    const unbinds = unbindsCfg().split('\n').filter((l) => l.startsWith('unbind ')).map((l) => l.slice(7));
    expect(unbinds).toEqual(binds.map((l) => l.split(' ')[1]));
  });

  it('names the key for a top bar command and none for spec_player', () => {
    expect(keyFor('citadel_spectate_topbar_player 4')?.label).toBe('numpad 4');
    expect(keyFor('citadel_spectate_topbar_player 10')?.label).toBe('numpad 0');
    expect(keyFor('citadel_spectate_topbar_player 12')?.label).toBe('numpad Enter');
    expect(keyFor('citadel_spectate_topbar_player 13')).toBeNull();
    expect(keyFor('spec_player 4')).toBeNull();
    expect(keyFor('spec_player "Someone"')).toBeNull();
    expect(dryRunLine('citadel_spectate_topbar_player 7')).toBe('DRY RUN, not sent: citadel_spectate_topbar_player 7   → press numpad 7');
    expect(dryRunLine('spec_player 7')).toBe('DRY RUN, not sent: spec_player 7');
    // With observer_cut.cfg written, the cut key works for any command.
    expect(dryRunLine('citadel_spectate_topbar_player 7', true)).toBe('DRY RUN, not sent: citadel_spectate_topbar_player 7   → press numpad + (or numpad 7)');
    expect(dryRunLine('spec_player "Someone"', true)).toBe('DRY RUN, not sent: spec_player "Someone"   → press numpad +');
  });

  it('rewrites the cut file whole, through a temporary file, and writes it straight when the rename fails', () => {
    const fs = new Map<string, string>(); const renames: string[][] = [];
    const io = { writeText: (p: string, t: string) => { fs.set(p, t); }, rename: (a: string, b: string) => { renames.push([a, b]); fs.set(b, fs.get(a)!); fs.delete(a); } };
    writeCut('C', 'spec_player 3', io);
    expect(renames).toEqual([['C.tmp', 'C']]);
    expect(fs.get('C')).toBe(cutCfg('spec_player 3'));
    expect(fs.get('C')!.split('\n')[1]).toBe('spec_player 3');
    expect(cutCfg(null)).toMatch(/echo "dbd-observer: no cut yet"/);
    const locked = { writeText: io.writeText, rename: () => { throw new Error('EPERM'); } };
    writeCut('C', 'spec_player 5', locked);
    expect(fs.get('C')).toBe(cutCfg('spec_player 5'));
  });

  it('tells its own files (also with Windows line ends) from someone else\'s', () => {
    expect(cfgState(null, keybindsCfg())).toBe('missing');
    expect(cfgState(keybindsCfg().replace(/\n/g, '\r\n'), keybindsCfg())).toBe('current');
    expect(cfgState(`${keybindsCfg().split('\n')[0]}\nbind KP_1 "spec_player 1"\n`, keybindsCfg())).toBe('outdated');
    expect(cfgState('bind KP_1 "say hi"\n', keybindsCfg())).toBe('foreign');
  });

  it('writes both files into the cfg folder, updates its own, and leaves someone else\'s alone unless forced', () => {
    const empty = folder();
    installKeybinds('D', empty.io);
    expect(empty.fs.get(CFG)).toBe(keybindsCfg());
    expect(empty.fs.get(OFF)).toBe(unbindsCfg());
    expect(empty.fs.get(CUT)).toBe(cutCfg(null));
    expect(keybindsReady(keybindsStatus('D', empty.io))).toBe(true);
    // A cut left in the file doesn't make the binds outdated, and installing again keeps it.
    empty.fs.set(CUT, cutCfg('spec_player 2'));
    expect(keybindsReady(keybindsStatus('D', empty.io))).toBe(true);
    installKeybinds('D', empty.io);
    expect(empty.fs.get(CUT)).toBe(cutCfg('spec_player 2'));

    const old = folder({ [CFG]: `${keybindsCfg().split('\n')[0]}\nbind KP_1 "spec_player 1"\n` });
    expect(installKeybinds('D', old.io).state).toBe('outdated');
    expect(old.fs.get(CFG)).toBe(keybindsCfg());

    const theirs = folder({ [CFG]: 'bind KP_1 "say hi"\n' });
    expect(() => installKeybinds('D', theirs.io)).toThrow(/wasn't written by this tool[\s\S]*--force/);
    expect(theirs.fs.get(CFG)).toBe('bind KP_1 "say hi"\n');
    expect(theirs.fs.has(OFF)).toBe(false);
    installKeybinds('D', theirs.io, true);
    expect(theirs.fs.get(CFG)).toBe(keybindsCfg());

    expect(() => installKeybinds('D', folder({}, []).io)).toThrow(/no cfg folder/);
    const theirCut = folder({ [CUT]: 'say hi\n' });
    expect(keybindsReady(keybindsStatus('D', theirCut.io))).toBe(false);
    expect(() => installKeybinds('D', theirCut.io)).toThrow(/observer_cut.cfg wasn't written by this tool/);
  });
});

describe('spectate: printing while someone types', () => {
  it('clears the typed line, prints above it, then draws the prompt and the typed text again', () => {
    const order: string[] = [];
    const out = { write: (s: string) => { order.push(JSON.stringify(s)); return true; } } as unknown as NodeJS.WritableStream;
    printAboveInput(out, { prompt: (keep?: boolean) => { order.push(`prompt(${String(keep)})`); } }, '15:20:42  [status] driving');
    // Erase the line, back to its start, the status line, then readline redraws "> " and what was typed (cursor kept).
    expect(order).toEqual([JSON.stringify('\x1b[2K'), JSON.stringify('\x1b[1G'), JSON.stringify('15:20:42  [status] driving\n'), 'prompt(true)']);
  });
});
