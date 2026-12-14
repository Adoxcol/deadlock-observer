import { describe, expect, it, vi } from 'vitest';
import { mountUpdater } from '../app/ui/updater.js';
import { updateManifest } from '../app/scripts/update-manifest.mjs';

// Synthetic UI/backend only: tests never fetch or install a real update.
function setup() {
  const elements = new Map<string, any>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      textContent: '', hidden: false, disabled: false, events: {}, showModal: vi.fn(), close: vi.fn(),
      addEventListener(name: string, fn: unknown) { this.events[name] = fn; },
    });
    return elements.get(id)!;
  };
  let running = false;
  const invoke = vi.fn(async (name: string): Promise<any> => name === 'check_update' ? { version: '0.2.0', notes: '<script>test</script>' } : undefined);
  const setBusy = vi.fn();
  const ui = mountUpdater({ invoke, listen: vi.fn(async () => () => {}), isRunning: () => running, setBusy, document: { getElementById: get } });
  return { ui, invoke, setBusy, get, setRunning(value: boolean) { running = value; ui.refresh(); } };
}

describe('desktop updates', () => {
  it('checks automatically, renders release notes as text, and prevents installation during a run', async () => {
    const s = setup();
    await vi.waitFor(() => expect(s.get('update-btn').textContent).toBe('Update 0.2.0'));
    expect(s.get('update-notes').textContent).toBe('<script>test</script>');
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

  it('produces a version-specific stable Windows feed and refuses unsigned/prerelease entries', () => {
    const manifest = updateManifest('0.1.2', 'signed-fixture', 'notes');
    expect(manifest.platforms['windows-x86_64'].url).toBe('https://github.com/Adoxcol/deadlock-observer/releases/download/v0.1.2/Deadlock-Observer-0.1.2-Setup.exe');
    expect(() => updateManifest('0.1.2-beta', 'sig', '')).toThrow();
    expect(() => updateManifest('0.1.2', '', '')).toThrow();
  });
});
