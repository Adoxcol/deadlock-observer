import { spawn } from 'node:child_process';
import { access, mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

// The large hero pictures for the overlay's scenes: a folder the user fills (`observer-renders`, beside the settings), by hand or
// from the control room's "Hero pictures". Nothing in it is ever deleted: a replaced or removed picture moves to `OLD`.

/** Where replaced and removed pictures go, inside the folder. */
export const OLD = 'Replaced';
export const MAX_RENDER = 12 << 20;
const PICTURE = /\.(webp|png|jpe?g)$/i;

/** A file is named after the hero ("Grey Talon.png", "GreyTalon.webp", "Doorman.png") or their ID ("17.png"). */
export const plain = (name: string) => name.toLowerCase().replace(/^the /, '').replace(/[^\p{L}\p{N}]/gu, '');
/** The files that are this hero's; the first is shown. */
export function rendersOf(files: readonly string[], heroId: number, name: string): string[] {
  const wanted = new Set([String(heroId), plain(name)].filter(Boolean));
  return files.filter((f) => PICTURE.test(f) && wanted.has(plain(f.replace(/\.\w+$/, ''))));
}
/** By its content, not its name: only a raster image is served or kept. */
export function rasterType(body: Buffer): 'image/webp' | 'image/png' | 'image/jpeg' | null {
  return body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
    : body.toString('latin1', 0, 4) === '\x89PNG' ? 'image/png' : body[0] === 0xff && body[1] === 0xd8 ? 'image/jpeg' : null;
}

/** `version` changes with the picture. `other`: more files that are named after this hero; only `file` is shown. */
export interface RenderRow { id: number; name: string; file: string | null; version: number; other: string[] }
export interface RenderList { heroes: RenderRow[]; /** Pictures no hero's name matches. */ unmatched: string[] }
/** Wrong input or a clash; the words are for the user. */
export class RenderError extends Error { constructor(message: string, readonly status: 400 | 404 | 409 | 413 | 503) { super(message); } }

/** `heroes`: every playable hero by ID, null while the list can't be had. */
export class HeroRenders {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly dir: string, private heroes: () => Promise<ReadonlyMap<number, string> | null>, private now: () => Date = () => new Date(),
    private explorer: (dir: string) => void = openFolder) {}

  async list(): Promise<RenderList> {
    const heroes = await this.known(); const files = await this.files(); const used = new Set<string>();
    const rows = await Promise.all([...heroes].map(async ([id, name]) => {
      const [file = null, ...other] = rendersOf(files, id, name); if (file) [file, ...other].forEach((f) => used.add(f));
      const version = file ? await stat(join(this.dir, file)).then((s) => Math.round(s.mtimeMs), () => 0) : 0;
      return { id, name, file, version, other };
    }));
    return { heroes: rows.sort((a, b) => plain(a.name).localeCompare(plain(b.name))), unmatched: files.filter((f) => !used.has(f)) };
  }

  /** Keeps `body` as the hero's picture. One that is there already is only replaced with `replace`. */
  save(id: number, body: Buffer, replace: boolean): Promise<void> {
    return this.oneByOne(async () => {
      const name = await this.name(id); const type = rasterType(body);
      if (!type) throw new RenderError('That file is not a PNG, WebP or JPEG picture.', 400);
      if (body.length > MAX_RENDER) throw new RenderError('That picture is over 12 MB.', 413);
      const old = rendersOf(await this.files(), id, name);
      if (old.length && !replace) throw new RenderError(`${name} already has a picture.`, 409);
      await mkdir(this.dir, { recursive: true });
      // Written whole under a name no scene reads first, so a scene never gets half a picture and a full disk costs nothing.
      const part = join(this.dir, `${id}.part`); await writeFile(part, body);
      for (const f of old) await this.putAway(f);
      await rename(part, join(this.dir, `${name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '')}.${type === 'image/jpeg' ? 'jpg' : type.slice(6)}`));
    });
  }

  remove(id: number): Promise<void> {
    return this.oneByOne(async () => {
      const name = await this.name(id); const old = rendersOf(await this.files(), id, name);
      if (!old.length) throw new RenderError(`${name} has no picture.`, 404);
      for (const f of old) await this.putAway(f);
    });
  }

  async open(): Promise<void> { await mkdir(this.dir, { recursive: true }); this.explorer(this.dir); }

  private async known() { const h = await this.heroes(); if (!h) throw new RenderError('The list of heroes could not be loaded. Check the internet connection and try again in a minute.', 503); return h; }
  private async name(id: number) { const n = (await this.known()).get(id); if (!n) throw new RenderError('No hero has that number.', 404); return n; }
  private async files() { return (await readdir(this.dir, { withFileTypes: true }).catch(() => [])).filter((f) => f.isFile() && PICTURE.test(f.name)).map((f) => f.name); }
  private async putAway(file: string) {
    const to = join(this.dir, OLD); await mkdir(to, { recursive: true });
    const ext = extname(file); const base = `${file.slice(0, -ext.length)} ${this.now().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-')}`;
    for (let n = 1; ; n++) {
      const path = join(to, `${base}${n > 1 ? ` (${n})` : ''}${ext}`);
      if (await access(path).then(() => true, () => false)) continue;
      return rename(join(this.dir, file), path);
    }
  }
  private oneByOne<T>(work: () => Promise<T>): Promise<T> { const next = this.queue.then(work, work); this.queue = next.catch(() => {}); return next; }
}

function openFolder(dir: string) {
  const child = spawn(process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open', [dir], { stdio: 'ignore', detached: true });
  child.on('error', () => {}); child.unref();
}
