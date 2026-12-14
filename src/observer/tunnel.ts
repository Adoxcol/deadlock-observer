import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RemoteTunnel { url: string; stop(): Promise<void> }
export type TunnelFactory = (port: number, onExit: () => void) => Promise<RemoteTunnel>;
export const TUNNEL_HOST = 'observer-remote.local';

/** The helper is installed by the release packager, never downloaded/executed from a browser-supplied URL. */
export const startRemoteTunnel: TunnelFactory = (port, onExit) => new Promise((resolve, reject) => {
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [process.env.OBSERVER_CLOUDFLARED, join(dirname(process.execPath), name),
    fileURLToPath(new URL(`../../app/build/${name}`, import.meta.url))];
  const exe = candidates.find((p): p is string => !!p && existsSync(p));
  if (!exe) { reject(new Error('Internet sharing needs cloudflared. Install the latest complete Observer release.')); return; }
  const child = spawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`,
    '--http-host-header', TUNNEL_HOST, '--protocol', 'http2'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = ''; let url: string | undefined; let ready = false; let stopping = false;
  const timer = setTimeout(() => { stopping = true; child.kill(); reject(new Error(url
    ? 'Cloudflare assigned a link but the tunnel could not connect. A firewall may be blocking outbound port 7844; use same-network access.'
    : 'Internet link timed out. Check your connection and try again.')); }, 45_000);
  const read = (chunk: Buffer) => {
    text = (text + chunk.toString()).slice(-16_384);
    // The startup log also mentions https://api.trycloudflare.com; that is not the guest URL.
    url ??= /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com\b/.exec(text)?.[0];
    // Cloudflare assigns the address before the tunnel connects; until then the link is dead.
    if (!url || ready || !text.includes('Registered tunnel connection')) return;
    ready = true; clearTimeout(timer);
    resolve({ url, stop: async () => {
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((done) => { child.once('exit', () => done()); child.kill(); });
    } });
  };
  child.stdout.on('data', read); child.stderr.on('data', read);
  child.on('error', () => { clearTimeout(timer); reject(new Error('Could not start the internet-sharing helper.')); });
  child.on('exit', () => {
    clearTimeout(timer);
    if (!ready) reject(new Error(/lookup api\.trycloudflare\.com|no such host|getaddrinfow/.test(text)
      ? 'Cloudflare could not be reached: this network cannot resolve its tunnel service. Check your DNS/network settings or use same-network access.'
      : 'Internet-sharing helper stopped before creating a link. Check your network connection or use same-network access.'));
    else if (!stopping) onExit();
  });
});
