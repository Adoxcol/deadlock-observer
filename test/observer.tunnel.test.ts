import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { startRemoteTunnel } from '../src/observer/tunnel.js';
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('node:fs', () => ({ existsSync: () => true }));

describe('internet helper', () => {
  it('ignores the service API URL and stops its child after the guest URL is ready', async () => {
    const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null as number|null,signalCode:null,
      kill:vi.fn(() => {child.exitCode=0; child.emit('exit',0); return true;})});
    vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    const onExit = vi.fn();
    const pending = startRemoteTunnel(3132,onExit); let resolved = false;
    void pending.then(() => {resolved=true;});
    child.stderr.write('Requesting new quick Tunnel on https://api.trycloudflare.com\n');
    await Promise.resolve(); expect(resolved).toBe(false);
    child.stderr.write('| https://synthetic-test.trycloudflare.com |\n');
    await Promise.resolve(); expect(resolved).toBe(false);
    child.stderr.write('INF Registered tunnel connection connIndex=0\n');
    const tunnel = await pending;
    expect(tunnel.url).toBe('https://synthetic-test.trycloudflare.com');
    await tunnel.stop(); await tunnel.stop();
    expect(child.kill).toHaveBeenCalledOnce(); expect(onExit).not.toHaveBeenCalled();
  });

  it('gives no link when an address is assigned but the tunnel never connects', async () => {
    vi.useFakeTimers();
    try {
      const child = Object.assign(new EventEmitter(), {stdout:new EventEmitter(),stderr:new EventEmitter(),exitCode:null,signalCode:null,kill:vi.fn()});
      vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
      const failed = expect(startRemoteTunnel(3132,vi.fn())).rejects.toThrow(/7844/);
      child.stderr.emit('data',Buffer.from('| https://synthetic-test.trycloudflare.com |\n'));
      await vi.advanceTimersByTimeAsync(45_000);
      await failed; expect(child.kill).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
