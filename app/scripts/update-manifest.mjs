import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

export function updateManifest(version, signature, notes) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Publish only stable x.y.z versions to the update feed.');
  if (!signature.trim()) throw new Error('A signed installer is required.');
  return {
    version, notes,
    platforms: { 'windows-x86_64': {
      signature: signature.trim(),
      url: `https://github.com/Adoxcol/deadlock-observer/releases/download/v${version}/Deadlock-Observer-${version}-Setup.exe`,
    } },
  };
}

export function signInstaller(root, installer, version) {
  const key = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || join(homedir(), '.deadlock-observer-signing', 'updater.key');
  if (!existsSync(key) && !process.env.TAURI_SIGNING_PRIVATE_KEY) throw new Error('Updater signing key missing. Set TAURI_SIGNING_PRIVATE_KEY_PATH; never generate a replacement for an existing release key.');
  const args = [join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'signer', 'sign', '--app-version', version];
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY) args.push('--private-key-path', key);
  args.push(installer);
  execFileSync(process.execPath, args, {
    cwd: root, stdio: 'pipe',
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '' },
  });
  const manifest = updateManifest(version, readFileSync(`${installer}.sig`, 'utf8'),
    `Deadlock Observer ${version}. Release notes: https://github.com/Adoxcol/deadlock-observer/releases/tag/v${version}`);
  writeFileSync(join(dirname(installer), 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const version = JSON.parse(readFileSync(join(root, 'app/src-tauri/tauri.conf.json'), 'utf8')).version;
  signInstaller(root, join(root, 'app/dist', `Deadlock-Observer-${version}-Setup.exe`), version);
  console.log('Signed installer and generated app/dist/latest.json');
}
