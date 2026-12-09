// Packs the observer (src/observer/cli.ts and everything it imports) into one file and makes app/build/observer.exe from
// it: a copy of the Node.js running this script with the bundle inside (Node's single executable applications). The
// observer has no runtime dependencies, so the bundle is only this repository's code.
//   node app/scripts/bundle-observer.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'app', 'build');
mkdirSync(out, { recursive: true });

const bundle = join(out, 'observer.cjs');
await build({
  entryPoints: [join(root, 'src', 'observer', 'cli.ts')],
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: bundle,
  // CommonJS has no import.meta: it becomes the executable's own address. The app passes the paths that hang off it
  // (the control room's files: OBSERVER_CONTROL_PAGES; the settings file: --settings).
  define: { 'import.meta.url': '__observerUrl' },
  banner: { js: 'const __observerUrl = require("node:url").pathToFileURL(__filename).href;' },
  legalComments: 'inline', logLevel: 'warning',
});

const exe = join(out, process.platform === 'win32' ? 'observer.exe' : 'observer');
rmSync(exe, { force: true });
const config = join(out, 'sea-config.json');
writeFileSync(config, JSON.stringify({ main: bundle, output: exe, disableExperimentalSEAWarning: true, useCodeCache: true, useSnapshot: false }, null, 2));
execFileSync(process.execPath, ['--build-sea', config], { stdio: 'inherit', cwd: out });
console.log(`observer: ${exe} (Node.js ${process.version})`);
