import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

/**
 * The crash report: one zip with what explains a Deadlock or observer crash. Deadlock starts its console log afresh at
 * every launch, so follow mode also keeps a copy of it when the game closes during a match (`keepGameLog`).
 *
 * Secrets never go in: app.json (the API key) isn't read into it, and text files are cleaned (`clean`). Crash dumps are
 * the game's own memory and can't be cleaned, which the report's README says.
 */

const MAX_TEXT = 8 * 1024 * 1024;   // a log's end is what matters: longer ones lose their start
const MAX_DUMP = 64 * 1024 * 1024;
const DUMP_DAYS = 14;
const KEEP_GAME_LOGS = 10;
const GAME_LOG_RE = /^match-\w+-deadlock-log-\d{8}-\d{6}\.log$/;

export interface ReportSources {
  /** The app's data folder: settings, and `logs` (what the app's window showed). */
  dataDir: string;
  /** Recordings, the observer's console logs and kept game logs. */
  recordingsDir: string;
  settingsPath: string;
  deadlockDir: string | null;
  steamDir: string | null;
  version: string;
  /** Exact texts to take out wherever they appear, such as the API key. */
  secrets: string[];
  now?: Date;
}

export interface ReportEntry { name: string; data: Buffer; date: Date }

const two = (n: number) => String(n).padStart(2, '0');
export const stamp = (d: Date) => `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;

/** `text` with each full file path cut to its last name: folders can name the Windows user. Web addresses stay. */
export function hidePaths(text: string): string {
  return text
    .replace(/([\\/]Users[\\/]+|(?<![\w.:/\\])\/home\/)[^\\/\r\n"<>|:*?]+/gi, '$1(user)')
    .replace(/(?:(?<![a-z])[a-z]:[\\/]+|\\\\(?=[^\\]))(?:[^\\/\r\n"<>|:*?]+[\\/]+)*/gi, '')
    .replace(/(?<![\w.:/\\])\/(?:Users|home)\/(?:[^\\/\r\n"<>|:*?]+\/)*/g, '');
}

/** `text` without keys, control links, invite links and codes, Windows user names, Steam IDs and network addresses. */
export function clean(text: string, secrets: readonly string[] = []): string {
  let t = text;
  for (const s of secrets) if (s.length >= 6) t = t.split(s).join('<removed>');
  return t
    .replace(/((?:token|api[-_]?key|overlay[-_]?key|#key|authorization)["']?\s*[=:]\s*["']?(?:bearer\s+)?)[\w.~+/-]{6,}/gi, '$1<removed>')
    // The OBS password in the settings file: any text up to its closing quote.
    .replace(/("obsPassword"\s*:\s*")(?:[^"\\]|\\.)*/g, '$1<removed>')
    .replace(/#join=\d+/gi, '#join=<removed>')
    .replace(/[a-z0-9-]+\.trycloudflare\.com/gi, '<removed>.trycloudflare.com')
    .replace(/([\\/]+Users[\\/]+)[^\\/\r\n"'<>|:*?]+/gi, '$1<user>')
    .replace(/\b7656119\d{10}\b|(?<=\[U:1:)\d+|(?<=steamid:)\d+/gi, '<steam id>')
    .replace(/(?<![\d.])(?!127\.0\.0\.1(?![\d.]))(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g, '<address>');
}

interface Found { path: string; date: Date; size: number }

/** The newest files in `dir` whose name matches, newest first; none if the folder isn't there. */
function newest(dir: string, match: RegExp, count: number): Found[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const found = names.filter((n) => match.test(n)).flatMap((n) => {
    try { const s = statSync(join(dir, n)); return s.isFile() ? [{ path: join(dir, n), date: s.mtime, size: s.size }] : []; } catch { return []; }
  });
  return found.sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, count);
}

/** Everything that goes in the report, README first. A file that can't be read is named in the README, not fatal. */
export function collectReport(s: ReportSources): ReportEntry[] {
  const now = s.now ?? new Date();
  const entries: ReportEntry[] = []; const unread: string[] = [];
  const add = (f: Found | undefined, folder: string, text: boolean) => {
    if (!f || f.size === 0) return;
    const name = `${folder}/${basename(f.path)}`;
    try {
      let data: Buffer = readFileSync(f.path);
      if (text) {
        const cut = data.length > MAX_TEXT;
        // From a line's start, so half a secret at the cut can't slip past `clean`.
        if (cut) { const from = data.indexOf(10, data.length - MAX_TEXT); data = data.subarray(from < 0 ? data.length : from + 1); }
        data = Buffer.from((cut ? '(the start of this long log was left out)\n' : '') + clean(data.toString('utf8'), s.secrets));
      }
      entries.push({ name, data, date: f.date });
    } catch (e) { unread.push(`${name} (${(e as NodeJS.ErrnoException).code ?? 'error'})`); }
  };
  const exactly = (path: string): Found | undefined => { try { const i = statSync(path); return { path, date: i.mtime, size: i.size }; } catch { return undefined; } };
  const since = now.getTime() - DUMP_DAYS * 86_400_000;
  const dumps = (dir: string, match: RegExp, folder: string) => {
    for (const f of newest(dir, match, 3)) {
      if (f.date.getTime() < since) continue;
      if (f.size > MAX_DUMP) unread.push(`${folder}/${basename(f.path)} (too large)`); else add(f, folder, false);
    }
  };

  if (s.deadlockDir) add(exactly(join(s.deadlockDir, 'game', 'citadel', 'console.log')), 'deadlock', true);
  for (const f of newest(s.recordingsDir, GAME_LOG_RE, 3)) add(f, 'deadlock', true);
  if (s.deadlockDir) dumps(join(s.deadlockDir, 'game', 'bin', 'win64'), /^deadlock.*\.mdmp$/i, 'deadlock/dumps');
  if (s.steamDir) dumps(join(s.steamDir, 'dumps'), /^crash_deadlock\.exe_.*\.dmp$/i, 'steam/dumps');
  for (const f of newest(join(s.dataDir, 'logs'), /^app-\d+\.log$/, 5)) add(f, 'observer', true);
  for (const f of newest(s.recordingsDir, /-console-\d{8}-\d{6}\.ndjson$/, 3)) add(f, 'observer', true);
  add(exactly(join(s.recordingsDir, 'live-events.log')), 'observer', true);
  add(exactly(s.settingsPath), 'observer', true);

  const day = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  const readme = [
    `Deadlock Observer crash report, version ${s.version}, saved ${day(now)} (UTC${now.getTimezoneOffset() > 0 ? '-' : '+'}${Math.abs(now.getTimezoneOffset()) / 60})`,
    '',
    'deadlock/console.log   Deadlock\'s log since it last started. If the game was started again after the crash, look at',
    '                       the match-...-deadlock-log files: copies kept when the game closed during a match.',
    '*/dumps                Crash dumps from the last two weeks, three at most from each place.',
    'observer/app-*.log     What the app\'s window showed.',
    'observer/*-console-*   What the observer sent to the game, and the game\'s answers, with times.',
    '',
    'PRIVACY: share this privately. The API key, OBS password, control and overlay links, invite codes, Windows user names, Steam IDs and network',
    'addresses are taken out of the logs. Player names stay in. Crash dumps hold part of the game\'s memory and can\'t be',
    'cleaned: delete the dumps folders from the zip if you don\'t want to share them.',
    '',
    'Files:',
    ...(entries.length ? entries.map((e) => `  ${e.name}  (${day(e.date)}, ${Math.ceil(e.data.length / 1024)} KB)`) : ['  none found']),
    ...(unread.length ? ['', 'Couldn\'t include:', ...unread.map((u) => `  ${u}`)] : []),
    ...(s.deadlockDir ? [] : ['', 'Deadlock\'s folder wasn\'t found, so its log and dumps are missing.']),
    '',
  ];
  return [{ name: 'README.txt', data: Buffer.from(readme.join('\r\n')), date: now }, ...entries];
}

/** A zip file of `entries` (deflate, UTF-8 names): all the report needs, so no zip library. */
export function zip(entries: readonly ReportEntry[]): Buffer {
  const parts: Buffer[] = []; const central: Buffer[] = []; let at = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name); const body = deflateRawSync(e.data); const d = e.date;
    // What the local and central headers share, from "version needed" to the extra field's length.
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(0x800, 2); h.writeUInt16LE(8, 4);
    h.writeUInt16LE((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), 6);
    h.writeUInt16LE((Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(), 8);
    h.writeUInt32LE(crc32(e.data), 10); h.writeUInt32LE(body.length, 14); h.writeUInt32LE(e.data.length, 18);
    h.writeUInt16LE(name.length, 22);
    const offset = Buffer.alloc(14); offset.writeUInt32LE(at, 10);
    central.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), h, offset, name);
    parts.push(Buffer.from([0x50, 0x4b, 3, 4]), h, name, body);
    at += 4 + h.length + name.length + body.length;
  }
  const dir = Buffer.concat(central); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** Writes the report into `outDir` and returns where, and how many files are in it besides the README. */
export function saveReport(s: ReportSources, outDir: string): { path: string; files: number } {
  const entries = collectReport(s);
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `deadlock-observer-report-${stamp(s.now ?? new Date())}.zip`);
  writeFileSync(path, zip(entries), { flag: 'wx' });
  return { path, files: entries.length - 1 };
}

/**
 * Copies Deadlock's console log next to the recordings before its next start overwrites it, and drops the oldest copies
 * past ten. Returns the copy's path, or null when there's nothing to copy or it can't be copied.
 */
export function keepGameLog(log: string, recordingsDir: string, matchId: string, now = new Date()): string | null {
  const to = join(recordingsDir, `match-${matchId.replace(/\W/g, '')}-deadlock-log-${stamp(now)}.log`);
  try {
    if (!statSync(log).size) return null;
    mkdirSync(recordingsDir, { recursive: true });
    copyFileSync(log, to);
  } catch { return null; }
  for (const old of newest(recordingsDir, GAME_LOG_RE, Infinity).slice(KEEP_GAME_LOGS)) { try { rmSync(old.path); } catch { /* kept */ } }
  return to;
}
