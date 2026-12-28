import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { clean, collectReport, hidePaths, keepGameLog, saveReport, type ReportSources } from '../src/observer/report.js';

// Synthetic files only: no real logs, dumps or keys.
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'observer-report-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const now = new Date(2026, 11, 15, 12, 0, 0);
const put = (path: string, data: string, daysOld = 0) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  const t = new Date(now.getTime() - daysOld * 86_400_000); utimesSync(path, t, t);
};
const KEY = 'test-key-0123456789';

function sources(root: string): ReportSources {
  return {
    dataDir: join(root, 'data'), recordingsDir: join(root, 'data', 'recordings'), settingsPath: join(root, 'data', 'observer-settings.json'),
    deadlockDir: join(root, 'Deadlock'), steamDir: join(root, 'Steam'), version: '9.9.9', secrets: [KEY], now,
  };
}

/** Reads a zip by its central directory, checking each file's checksum. */
function unzip(b: Buffer): Map<string, Buffer> {
  const end = b.length - 22;
  expect(b.readUInt32LE(end)).toBe(0x06054b50);
  const files = new Map<string, Buffer>();
  let at = b.readUInt32LE(end + 16);
  for (let i = b.readUInt16LE(end + 10); i > 0; i--) {
    expect(b.readUInt32LE(at)).toBe(0x02014b50);
    const [crc, size, nameLen, local] = [b.readUInt32LE(at + 16), b.readUInt32LE(at + 20), b.readUInt16LE(at + 28), b.readUInt32LE(at + 42)];
    const name = b.toString('utf8', at + 46, at + 46 + nameLen);
    const from = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const data = inflateRawSync(b.subarray(from, from + size));
    expect(crc32(data)).toBe(crc);
    files.set(name, data);
    at += 46 + nameLen;
  }
  expect(at).toBe(end);
  return files;
}

describe('crash report', () => {
  it('cuts file paths to their last name, and leaves other text alone', () => {
    for (const [text, want] of [
      ['Recording to C:\\Users\\Pat Doe\\AppData\\rec\\broadcast-1.ndjson.gz', 'Recording to broadcast-1.ndjson.gz'],
      ['analyze "C:/Users/Pat/a b/x.gz" --probe "D:\\logs\\y.log"', 'analyze "x.gz" --probe "y.log"'],
      ['Wrote them to C:\\Users\\Pat', 'Wrote them to (user)'], ["C:\\Users\\Pat O'Doe", '(user)'],
      ['C:\\\\Users\\\\Pat\\\\x.log', 'x.log'], ['\\\\nas\\Pat\\clips\\x.mkv', 'x.mkv'],
      ['open /home/pat/rec/x.gz or /Users/pat', 'open (user)'], ['at /home/pat/rec/x.gz', 'at x.gz'],
    ] as const) expect(hidePaths(text)).toBe(want);
    for (const same of ['playcast "https://a.steamcontent.com/tv/1"', '0:12  Cy kills Ana  1/2 alive', 'OBS: connected (127.0.0.1:4455)', '#1 saved: Cy  → Replay 1.mkv', 'http://127.0.0.1:41788/#token=x'])
      expect(hidePaths(same)).toBe(same);
  });

  it('takes secrets and personal details out of text, and leaves the rest', () => {
    const t = clean([
      `key ${KEY}`, 'http://127.0.0.1:4000/#token=abcDEF_123-xyz', 'http://127.0.0.1:4000/overlay#key=ovlINK_456-abc', '"overlayKey": "ovlSET_789-def"', 'https://one-two-three.trycloudflare.com/#join=12345678',
      'Authorization: Bearer abc.def-ghi', '"apiKey":"another-key-123"', 'C:\\Users\\Jane Doe\\AppData', '"C:\\\\Users\\\\Jane\\\\x"',
      'steam 76561198000000001', 'as [U:1:39734273]', 'steamid:90071992547409920@127.0.0.1:2', 'from 192.168.1.20:27015', 'driver 32.0.16.2140', 'spec_player 5',
    ].join('\n'), [KEY]);
    for (const gone of [KEY, 'abcDEF_123-xyz', 'ovlINK_456-abc', 'ovlSET_789-def', 'one-two-three', '12345678', 'abc.def-ghi', 'another-key-123', 'Jane', '76561198000000001', '39734273', '90071992547409920', '192.168.1.20']) expect(t).not.toContain(gone);
    for (const kept of ['127.0.0.1:4000', 'AppData', 'driver 32.0.16.2140', 'spec_player 5']) expect(t).toContain(kept);
  });

  it('takes the OBS password out of the settings, however short or odd', () => {
    for (const obsPassword of ['ab', 'with "quotes" and \\ slash', 'plain-password']) {
      const t = clean(JSON.stringify({ obsAddress: '127.0.0.1:4455', obsPassword, autoClips: true }, null, 2), []);
      expect(JSON.parse(t)).toEqual({ obsAddress: '127.0.0.1:4455', obsPassword: '<removed>', autoClips: true });
    }
    expect(clean('{"obsPassword": null}', [])).toBe('{"obsPassword": null}');
  });

  it('collects the logs and the newest dumps, never the key file or the recordings', () => {
    const root = temp(); const s = sources(root);
    const bin = join(root, 'Deadlock', 'game', 'bin', 'win64'); const rec = s.recordingsDir;
    put(join(root, 'Deadlock', 'game', 'citadel', 'console.log'), `last line ${KEY}`);
    for (const d of [0, 1, 2, 3]) put(join(bin, `deadlock_${d}_accessviolation.mdmp`), `dump ${d}`, d);
    put(join(root, 'Steam', 'dumps', 'crash_deadlock.exe_1_1.dmp'), 'steam dump', 1);
    put(join(root, 'Steam', 'dumps', 'crash_deadlock.exe_0_1.dmp'), 'old dump', 60);
    put(join(root, 'Steam', 'dumps', 'crash_othergame.exe_1_1.dmp'), 'not ours');
    put(join(s.dataDir, 'app.json'), JSON.stringify({ apiKey: KEY }));
    put(join(s.dataDir, 'logs', 'app-1797000000.log'), 'window text');
    put(join(rec, 'match-1-console-20261214-100000.ndjson'), '{"k":"cmd","v":"spec_player 5"}');
    put(join(rec, 'match-1-deadlock-log-20261214-100100.log'), 'kept log');
    put(join(rec, 'match-1-20261214-100000.ndjson.gz'), 'recording');
    put(s.settingsPath, '{}');

    const { path, files } = saveReport(s, join(root, 'out'));
    const z = unzip(readFileSync(path));
    expect([...z.keys()]).toEqual([
      'README.txt', 'deadlock/console.log', 'deadlock/match-1-deadlock-log-20261214-100100.log',
      'deadlock/dumps/deadlock_0_accessviolation.mdmp', 'deadlock/dumps/deadlock_1_accessviolation.mdmp', 'deadlock/dumps/deadlock_2_accessviolation.mdmp',
      'steam/dumps/crash_deadlock.exe_1_1.dmp', 'observer/app-1797000000.log', 'observer/match-1-console-20261214-100000.ndjson', 'observer/observer-settings.json',
    ]);
    expect(files).toBe(z.size - 1);
    expect(z.get('deadlock/console.log')!.toString()).toBe('last line <removed>');
    expect([...z.values()].some((d) => d.includes(KEY))).toBe(false);
    // Windows itself can open it.
    if (process.platform === 'win32') {
      expect(execFileSync(join(process.env.SystemRoot!, 'System32', 'tar.exe'), ['-tf', path], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)).toEqual([...z.keys()]);
    }
  });

  it('still saves with nothing found, and cuts a very long log at a line', () => {
    const root = temp(); const s = { ...sources(root), deadlockDir: null, steamDir: null };
    expect(collectReport(s).map((e) => e.name)).toEqual(['README.txt']);
    expect(collectReport(s)[0]!.data.toString()).toMatch(/Deadlock's folder wasn't found/);
    put(join(s.recordingsDir, 'live-events.log'), `${'x'.repeat(9 * 1024 * 1024)}${KEY}\nthe end`);
    expect(collectReport(s)[1]!.data.toString()).toBe('(the start of this long log was left out)\nthe end');
  });

  it('keeps a copy of the game log, and only the ten newest', () => {
    const root = temp(); const log = join(root, 'console.log'); const rec = join(root, 'recordings');
    expect(keepGameLog(log, rec, '1')).toBeNull();
    put(log, 'before the crash');
    for (let i = 0; i < 12; i++) put(join(rec, `match-${i}-deadlock-log-20261201-1000${String(i).padStart(2, '0')}.log`), 'old', 20 - i);
    put(join(rec, 'match-1-console-20261201-100000.ndjson'), 'other', 40);
    const to = keepGameLog(log, rec, '../42', now)!;
    expect(to).toBe(join(rec, 'match-42-deadlock-log-20261215-120000.log'));
    expect(readFileSync(to, 'utf8')).toBe('before the crash');
    const left = readdirSync(rec);
    expect(left.filter((n) => n.includes('deadlock-log'))).toHaveLength(10);
    expect(left).toContain('match-1-console-20261201-100000.ndjson');
  });
});
