import { describe, expect, it, vi } from 'vitest';
import { mountUpdater } from '../app/ui/updater.js';
import { updateManifest } from '../app/scripts/update-manifest.mjs';
import { CHANGELOG, feedNotes, isNewer } from '../app/ui/changelog.js';
import { readFileSync } from 'node:fs';

// Synthetic UI/backend only: tests never fetch or install a real update.
/** An element's text, its children's included. */
const text = (e: any): string => [e.textContent, ...(e.children ?? []).map(text)].filter(Boolean).join('\n');
const element = () => ({ textContent: '', children: [] as any[], append(...c: any[]) { this.children.push(...c); }, replaceChildren(...c: any[]) { this.children = c; } });
function setup(o: { seen?: string; offer?: boolean } = {}) {
  const store = new Map<string, string>(o.seen ? [['observer.changelog.seen', o.seen]] : []);
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  const elements = new Map<string, any>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      ...element(), hidden: false, disabled: false, events: {}, showModal: vi.fn(), close: vi.fn(),
      addEventListener(name: string, fn: unknown) { this.events[name] = fn; },
    });
    return elements.get(id)!;
  };
  let running = false;
  const invoke = vi.fn(async (name: string): Promise<any> => name === 'check_update' && o.offer !== false ? { version: '0.2.0', notes: '<script>test</script>' } : null);
  const setBusy = vi.fn();
  const ui = mountUpdater({ invoke, listen: vi.fn(async () => () => {}), isRunning: () => running, setBusy, storage, document: { getElementById: get, createElement: element } });
  return { ui, store, invoke, setBusy, get, setRunning(value: boolean) { running = value; ui.refresh(); } };
}

describe('desktop updates', () => {
  it('checks automatically, renders release notes as text, and prevents installation during a run', async () => {
    const s = setup();
    await vi.waitFor(() => expect(s.get('update-btn').textContent).toBe('Update 0.2.0'));
    expect(text(s.get('update-notes'))).toBe("What's new in 0.2.0\n<script>test</script>");
    expect(s.invoke).toHaveBeenCalledExactlyOnceWith('check_update');
    s.setRunning(true);
    expect(s.get('update-install').disabled).toBe(true);
    await s.get('update-install').events.click();
    expect(s.invoke).not.toHaveBeenCalledWith('install_update');
    s.setRunning(false);
    await s.get('update-install').events.click();
    expect(s.invoke).toHaveBeenCalledWith('install_update');
  });

  it('prevents duplicate installation and restores controls after a failed verification', async () => {
    const s = setup();
    await vi.waitFor(() => expect(s.get('update-install').hidden).toBe(false));
    let reject!: (error: Error) => void;
    s.invoke.mockImplementation(async (name) => name === 'install_update' ? new Promise((_, r) => { reject = r; }) : null);
    const first = s.get('update-install').events.click();
    await s.get('update-install').events.click();
    expect(s.invoke.mock.calls.filter(([name]) => name === 'install_update')).toHaveLength(1);
    expect(s.setBusy).toHaveBeenLastCalledWith(true);
    reject(new Error('invalid signature'));
    await first;
    expect(s.get('update-status').textContent).toContain('invalid signature');
    expect(s.setBusy).toHaveBeenLastCalledWith(false);
    expect(s.get('update-install').disabled).toBe(false);
  });

  it('clears stale availability when offline and handles no newer release', async () => {
    const s = setup();
    await vi.waitFor(() => expect(s.get('update-btn').textContent).toBe('Update 0.2.0'));
    s.invoke.mockRejectedValueOnce(new Error('offline'));
    await s.ui.check();
    expect(s.get('update-install').hidden).toBe(true);
    expect(s.get('update-status').textContent).toContain('Unable to check');
    s.invoke.mockResolvedValueOnce(null);
    await s.ui.check();
    expect(s.get('update-status').textContent).toBe('You have the latest version.');
  });

  it('opens on what changed once after an update, and not on a first install', async () => {
    const opened = (s: ReturnType<typeof setup>) => s.get('update-dialog').showModal.mock.calls.length;
    // From v0.1.3, which remembered no version: the installer's word is enough.
    const s = setup({ offer: false });
    s.ui.installed('0.1.4', true);
    expect(opened(s)).toBe(1);
    await vi.waitFor(() => expect(s.get('update-check').disabled).toBe(false));
    expect(s.get('update-title').textContent).toBe('Updated to 0.1.4');
    expect(s.get('update-status').textContent).toBe("Here's what changed."); // the startup check leaves it alone
    expect(text(s.get('update-notes'))).toContain(CHANGELOG.find((e) => e.version === '0.1.4')!.changes[0]);
    expect(text(s.get('update-notes'))).not.toContain('0.1.3 ·');
    // Closed, the window is the ordinary one, with every version's changes; the page loading again doesn't reopen it.
    s.get('update-dialog').events.close();
    expect(s.get('update-title').textContent).toBe('App updates');
    expect(text(s.get('update-notes'))).toContain('0.1.1 ·');
    s.ui.installed('0.1.4', true);
    expect(opened(s)).toBe(1);

    // Several versions at once, installed by hand.
    const skipped = setup({ seen: '0.1.2', offer: false });
    skipped.ui.installed('0.1.4', false);
    expect(opened(skipped)).toBe(1);
    expect(text(skipped.get('update-notes'))).toMatch(/0\.1\.4 ·[^]*0\.1\.3 ·/);
    expect(text(skipped.get('update-notes'))).not.toContain('0.1.2 ·');

    const first = setup({ offer: false });
    first.ui.installed('0.1.4', false);
    expect(opened(first)).toBe(0);
    expect(first.store.get('observer.changelog.seen')).toBe('0.1.4');
  });

  it('has a changelog entry for the version being built, the newest first, which the feed carries', () => {
    const version = JSON.parse(readFileSync('app/src-tauri/tauri.conf.json', 'utf8')).version;
    expect(CHANGELOG[0]!.version).toBe(version);
    expect(JSON.parse(readFileSync('package.json', 'utf8')).version).toBe(version);
    expect(readFileSync('app/src-tauri/Cargo.toml', 'utf8')).toContain(`version = "${version}"`);
    for (let i = 1; i < CHANGELOG.length; i++) expect(isNewer(CHANGELOG[i - 1]!.version, CHANGELOG[i]!.version)).toBe(true);
    expect(isNewer('0.1.10', '0.1.9')).toBe(true);
    expect(feedNotes(version)).toContain(`• ${CHANGELOG[0]!.changes[0]}`);
    expect(() => feedNotes('9.9.9')).toThrow(/No entry/);
  });

  it('updates a copy installed under the old name in place, with its data', () => {
    const conf = JSON.parse(readFileSync('app/src-tauri/tauri.conf.json', 'utf8')); const nsi = readFileSync('app/scripts/setup.nsi', 'utf8');
    expect(conf.productName).toBe('Castlock');
    // The settings, recordings and key are in a folder named after this, and an old copy looks for updates here.
    expect(conf.identifier).toBe('com.deadlockpugs.observer');
    expect(conf.plugins.updater.endpoints).toEqual(['https://github.com/Adoxcol/deadlock-observer/releases/latest/download/latest.json']);
    expect(nsi).toContain('InstallDirRegKey HKCU "Software\\DeadlockPugs\\Observer" "InstallDir"');
    expect(nsi).toContain('Uninstall\\DeadlockObserver" "DisplayName" "Castlock"');
    for (const old of ['$INSTDIR\\Deadlock Observer.exe', '$DESKTOP\\Deadlock Observer.lnk', '$SMPROGRAMS\\Deadlock Observer\\Deadlock Observer.lnk']) expect(nsi).toContain(`Delete "${old}"`);
    expect(nsi.match(/!insertmacro RemoveOldName/g)).toHaveLength(2);
  });

  it('produces a version-specific stable Windows feed and refuses unsigned/prerelease entries', () => {
    const manifest = updateManifest('0.1.2', 'signed-fixture', 'notes');
    expect(manifest.platforms['windows-x86_64'].url).toBe('https://github.com/Adoxcol/deadlock-observer/releases/download/v0.1.2/Castlock-0.1.2-Setup.exe');
    expect(() => updateManifest('0.1.2-beta', 'sig', '')).toThrow();
    expect(() => updateManifest('0.1.2', '', '')).toThrow();
  });
});
