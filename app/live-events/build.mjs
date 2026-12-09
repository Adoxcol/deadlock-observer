// Builds live-events.exe for the desktop app from a checkout of deadlock-api, patched (patch.mjs), and copies it with
// deadlock-api's licence into app/build/.
//   git clone https://github.com/deadlock-api/deadlock-api <dir>
//   node app/live-events/build.mjs <dir> [--old-rust]
// Needs Rust (deadlock-api asks for 1.93 or newer; --old-rust patches the one line that needs it) and protoc
// (https://github.com/protocolbuffers/protobuf/releases; set PROTOC to protoc.exe when it isn't on PATH).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [dirArg, ...flags] = process.argv.slice(2);
if (!dirArg) { console.error('usage: node app/live-events/build.mjs <deadlock-api checkout> [--old-rust]'); process.exit(1); }
const dir = resolve(dirArg);
const out = resolve(here, '..', 'build');

execFileSync(process.execPath, [join(here, 'patch.mjs'), dir, ...flags], { stdio: 'inherit' });
const commit = execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
console.log(`building deadlock-api ${commit}: live-events (release)…`);
execFileSync('cargo', ['build', '--release', '--locked', '--package', 'deadlock-live-events', '--bin', 'deadlock-live-events'], { cwd: dir, stdio: 'inherit' });

const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(dir, 'target');
const exe = join(target, 'release', process.platform === 'win32' ? 'deadlock-live-events.exe' : 'deadlock-live-events');
if (!existsSync(exe)) throw new Error(`not built: ${exe}`);
mkdirSync(out, { recursive: true });
copyFileSync(exe, join(out, process.platform === 'win32' ? 'live-events.exe' : 'live-events'));
copyFileSync(join(dir, 'LICENSE'), join(out, 'live-events.LICENSE.txt'));
console.log(`live-events: ${join(out, 'live-events.exe')} (deadlock-api ${commit})`);
