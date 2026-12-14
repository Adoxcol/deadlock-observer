// Release-time download only. Pin the upstream version and GitHub asset digest; never execute an unchecked download.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const version = '2026.12.0';
const digest = 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba';
const build = new URL('../build/', import.meta.url);
mkdirSync(build, { recursive: true });
const exe = new URL('cloudflared.exe', build);
const hash = (data) => createHash('sha256').update(data).digest('hex');
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Download failed: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
if (!existsSync(exe) || hash(readFileSync(exe)) !== digest) {
  const data = await download(`https://github.com/cloudflare/cloudflared/releases/download/${version}/cloudflared-windows-amd64.exe`);
  if (hash(data) !== digest) throw new Error('cloudflared checksum mismatch');
  writeFileSync(exe, data);
}
writeFileSync(new URL('cloudflared.LICENSE.txt', build), await download(`https://raw.githubusercontent.com/cloudflare/cloudflared/${version}/LICENSE`));
console.log(`Verified cloudflared ${version}: ${fileURLToPath(exe)}`);
