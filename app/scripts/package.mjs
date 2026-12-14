// Builds the desktop app and puts it together for other observers: a folder, and a zip of it.
//   node app/scripts/package.mjs [--live-events <live-events.exe>] [--no-zip]
// It makes observer.exe (bundle-observer.mjs) and the window (cargo, app/src-tauri), and takes live-events.exe from
// app/build (app/live-events/build.mjs makes it) unless --live-events names one. Out: app/dist/Deadlock Observer/ and
// app/dist/deadlock-observer-<version>-windows-x64.zip. Nobody's API key is in either: the app keeps the one a user
// types in that user's own app data.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'live-events': { type: 'string' }, 'no-zip': { type: 'boolean' } } });
const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(appDir, '..');
const build = join(appDir, 'build');
const version = JSON.parse(readFileSync(join(appDir, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
const name = 'Deadlock Observer';
const out = join(appDir, 'dist', name);

const liveEvents = resolve(values['live-events'] ?? join(build, 'live-events.exe'));
if (!existsSync(liveEvents)) {
  console.error(`No live-events.exe at ${liveEvents}. Build it: node app/live-events/build.mjs <deadlock-api checkout>, or pass --live-events <file>.`);
  process.exit(1);
}
const leLicense = [join(dirname(liveEvents), 'live-events.LICENSE.txt'), join(build, 'live-events.LICENSE.txt')].find(existsSync);
if (!leLicense) {
  console.error('No live-events.LICENSE.txt next to live-events.exe or in app/build: deadlock-api\'s MIT licence has to go with its program.');
  process.exit(1);
}

const run = (file, args, cwd = root) => execFileSync(file, args, { cwd, stdio: 'inherit' });
run(process.execPath, [join(appDir, 'scripts', 'fetch-cloudflared.mjs')]);
run(process.execPath, [join(appDir, 'scripts', 'bundle-observer.mjs')]);
run('cargo', ['build', '--release'], join(appDir, 'src-tauri'));

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'web'), { recursive: true });
copyFileSync(join(appDir, 'src-tauri', 'target', 'release', 'deadlock-observer.exe'), join(out, `${name}.exe`));
copyFileSync(join(build, 'observer.exe'), join(out, 'observer.exe'));
copyFileSync(liveEvents, join(out, 'live-events.exe'));
copyFileSync(join(build, 'cloudflared.exe'), join(out, 'cloudflared.exe'));
cpSync(join(root, 'web', 'control'), join(out, 'web', 'control'), { recursive: true });
copyFileSync(join(root, 'LICENSE'), join(out, 'LICENSE.txt'));

const notices = [
  'Deadlock Observer is MIT licensed (LICENSE.txt). It contains other people\'s work, under these licences:',
  '',
  '== live-events.exe ==',
  'A Windows build of live-events from deadlock-api (https://github.com/deadlock-api/deadlock-api), with two small',
  'changes for Windows (app/live-events/patch.mjs in the Deadlock Observer repository). Its licence:',
  '',
  readFileSync(leLicense, 'utf8').trim(),
  '',
  'It is built from Rust crates under the MIT and/or Apache-2.0 licences (`cargo tree` in deadlock-api lists them).',
  '',
  '== observer.exe ==',
  `The Deadlock Observer code, packed into Node.js ${process.version} (https://nodejs.org) as a single executable. Node.js is`,
  'MIT licensed: Copyright Node.js contributors. All rights reserved. It includes third-party code under the licences',
  `listed in https://github.com/nodejs/node/blob/${process.version}/LICENSE.`,
  '',
  '== cloudflared.exe ==',
  'Unmodified Cloudflare cloudflared 2026.12.0 (https://github.com/cloudflare/cloudflared).',
  'Runs only when you create an experimental internet sharing link. Copyright Cloudflare, Inc.',
  readFileSync(join(build, 'cloudflared.LICENSE.txt'), 'utf8').trim(),
  '',
  `== ${name}.exe ==`,
  'Built with Tauri (https://tauri.app) and the Rust crates it uses, under the MIT and/or Apache-2.0 licences',
  '(`cargo tree` in app/src-tauri lists them). It shows its pages with Microsoft Edge WebView2, part of Windows.',
  '',
  'No Valve artwork, audio or fonts are included. Hero portraits in the control room are fetched from deadlock-api while',
  'the spectator runs and are not stored.',
  '',
];
writeFileSync(join(out, 'THIRD-PARTY-NOTICES.txt'), notices.join('\r\n'));

const readme = [
  `${name} ${version}`,
  '',
  'The standalone spectator for Deadlock PUG matches, in a window: it follows a match through its broadcast telemetry',
  '(about 20 seconds ahead of the picture) and moves the observer client\'s camera, with a control room for staff.',
  '',
  'Start it',
  `  Double-click "${name}.exe" and press Start. It starts live-events on this PC (no Docker needed), checks`,
  '  Deadlock\'s console, and asks which match to follow: each question is a card, answered with a click or its',
  '  number. Once it runs, the control room opens in a second window.',
  '  For phone controls: Remote room > Create invite link. Your crew scan the QR code or open the link in a browser',
  '  and type a name; you press "Let them control" or "Watch only". One person controls the camera at a time.',
  '  Internet links use Cloudflare Quick Tunnels (experimental, no uptime guarantee). No guest install is needed.',
  '  Updates are checked on startup and every six hours. Use Updates > Update and restart after stopping the observer.',
  '  Update downloads are signature-verified and preserve your settings and recordings.',
  '',
  'What it needs',
  '  - Windows 10 or 11 (64-bit) with Microsoft Edge WebView2, which Windows 11 has.',
  '  - Deadlock, started with "-insecure -netconport 2121 -condebug" for the camera (the app offers to start it that way',
  '    through Steam). "-insecure" turns VAC off until Deadlock restarts: use an account that isn\'t playing.',
  '  - Optional: a deadlock-api key ("API key" at the top of the window). Without one, about 6 match lookups an hour.',
  '',
  'Where it keeps things',
  '  %APPDATA%\\com.deadlockpugs.observer: settings (observer-settings.json), recordings, live-events.log and the',
  '  API key you saved. The folder button in the app opens it. Online services are deadlock-api (match lookups,',
  '  hero portraits) and Valve\'s broadcast relay. Optional internet sharing sends approved guests telemetry through Cloudflare.',
  '',
  'Keep these files together: the app runs observer.exe and live-events.exe from its own folder, and the control',
  'room\'s page is in web\\control. The programs aren\'t signed, so Windows SmartScreen may ask before the first start',
  '("More info", then "Run anyway").',
  '',
];
writeFileSync(join(out, 'README.txt'), readme.join('\r\n'));

const mb = (f) => `${(statSync(f).size / 1048576).toFixed(1)} MB`;
for (const f of [`${name}.exe`, 'observer.exe', 'live-events.exe']) console.log(`  ${f.padEnd(24)} ${mb(join(out, f))}`);

if (!values['no-zip']) {
  const zip = join(appDir, 'dist', `deadlock-observer-${version}-windows-x64.zip`);
  rmSync(zip, { force: true });
  // Windows' own tar writes zip files (-a picks the format from the name).
  run('tar', ['-a', '-c', '-f', zip, '-C', dirname(out), basename(out)]);
  console.log(`zip: ${zip} (${mb(zip)})`);
}
console.log(`folder: ${out}`);
