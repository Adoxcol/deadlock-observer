// Build the portable payload, then a per-user Windows installer using NSIS 3.
// node app/scripts/setup.mjs [--skip-build] [--makensis <path>]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { feedNotes } from '../ui/changelog.js';
import { signInstaller } from './update-manifest.mjs';

const { values } = parseArgs({ options: { 'skip-build': { type: 'boolean' }, makensis: { type: 'string' } } });
const scripts = dirname(fileURLToPath(import.meta.url));
const root = resolve(scripts, '../..');
const version = JSON.parse(readFileSync(join(root, 'app/src-tauri/tauri.conf.json'), 'utf8')).version;
feedNotes(version); // a version without a changelog entry stops here, before the long build
const compiler = values.makensis ?? [
  join(process.env.LOCALAPPDATA ?? '', 'tauri/NSIS/makensis.exe'),
  join(process.env['ProgramFiles(x86)'] ?? '', 'NSIS/makensis.exe'),
].find(existsSync) ?? 'makensis';
if (!values['skip-build']) execFileSync(process.execPath, [join(scripts, 'package.mjs'), '--no-zip'], { cwd: root, stdio: 'inherit' });
const output = join(root, 'app/dist', `Deadlock-Observer-${version}-Setup.exe`);
execFileSync(compiler, ['/V3', `/DVERSION=${version}`, `/DPAYLOAD=${join(root, 'app/dist/Deadlock Observer')}`, `/DOUTPUT=${output}`, join(scripts, 'setup.nsi')], { cwd: scripts, stdio: 'inherit' });
signInstaller(root, output, version);
console.log(`Setup: ${output} (${(statSync(output).size / 1048576).toFixed(1)} MB)`);
console.log('Upload latest.json and the installer .sig alongside the setup executable in every release.');
