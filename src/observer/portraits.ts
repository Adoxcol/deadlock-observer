import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Hero portraits for the control room, and ability and item icons for the stream overlay. They are fetched from deadlock-api while the spectator runs and kept in memory
// for the run, and only when a screen asks for one. None are in the repository (no Valve artwork). Without them
// (offline, or the API is down) the page shows its lettered badges instead.

export type PortraitSize = 'icon' | 'card' | 'gloat' | 'render';
export interface Portrait { type: string; body: Buffer }
/** A hero's portrait by hero ID, or null when there is none to be had. */
export type PortraitSource = (heroId: number, size: PortraitSize) => Promise<Portrait | null>;

/** A failed lookup is tried again after this long (ms), so a brief outage doesn't cost the rest of the run. */
export const PORTRAIT_RETRY_MS = 60_000;
/** The portraits are about 10 KB (icon) and 50 KB (card); anything far larger isn't one. */
const MAX_IMAGE = 1 << 20;
/** Raster images only: an SVG served from this server's address could run script there. */
const TYPES = /^image\/(webp|png|jpeg)$/;

/**
 * Portraits from `GET {apiUrl}/v1/assets/heroes`, the route heroes.ts reads, here without `only_active` so every
 * hero ID resolves. Checked 2026-12-08: 65 heroes, 62 of them with `icon_image_small` and 61 with `icon_hero_card`.
 * - `icon`: `icon_image_small`, the 128×128 face icon with a clear background.
 * - `card`: `icon_hero_card`, the 280×380 card portrait.
 * - `gloat`: `hero_card_gloat`, the same size, the hero celebrating; the card when a hero has none.
 *   Checked 2026-12-28: all 42 playable heroes have both, each with a clear background.
 * - `render`: a large picture from `renders`, a folder the user fills; null when it has none of that hero. The API has none.
 *
 * WebP is used when the API offers it.
 */
export function portraitSource(apiUrl: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now, renders: string | null = null): PortraitSource {
  const base = apiUrl.replace(/\/+$/, '');
  const list = retrying(async () => {
    const res = await fetchImpl(`${base}/v1/assets/heroes`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) return null;
    const out = new Map<number, Record<Exclude<PortraitSize, 'render'>, string | null> & { name: string }>();
    for (const h of raw as Array<{ id?: unknown; name?: unknown; images?: Record<string, unknown> | null } | null>) {
      if (typeof h?.id !== 'number') continue;
      const im = h.images ?? {};
      const pick = (...keys: string[]) => {
        for (const k of keys) { const v = im[k]; if (typeof v === 'string' && /^https:\/\//i.test(v)) return v; }
        return null;
      };
      out.set(h.id, { name: typeof h.name === 'string' ? h.name : '', icon: pick('icon_image_small_webp', 'icon_image_small'), card: pick('icon_hero_card_webp', 'icon_hero_card'),
        gloat: pick('hero_card_gloat_webp', 'hero_card_gloat', 'icon_hero_card_webp', 'icon_hero_card') });
    }
    return out.size ? out : null;
  }, now);

  const images = new Map<string, () => Promise<Portrait | null>>();
  return async (heroId, size) => {
    // Looked up each time, so a picture put in the folder shows without a restart.
    if (size === 'render') return renders ? render(renders, heroId, (await list())?.get(heroId)?.name ?? '') : null;
    const key = `${heroId}/${size}`;
    let get = images.get(key);
    if (!get) {
      get = retrying(async () => {
        const url = (await list())?.get(heroId)?.[size] ?? null;
        return url ? image(url, fetchImpl) : null;
      }, now);
      images.set(key, get);
    }
    return get();
  };
}

/** A render's file is named after the hero ("Grey Talon.png", "GreyTalon.webp", "Doorman.png") or their ID ("17.png"). */
const plain = (name: string) => name.toLowerCase().replace(/^the /, '').replace(/[^\p{L}\p{N}]/gu, '');
const MAX_RENDER = 12 << 20;
async function render(dir: string, heroId: number, name: string): Promise<Portrait | null> {
  try {
    const wanted = new Set([String(heroId), plain(name)].filter(Boolean));
    const file = (await readdir(dir)).find((f) => /\.(webp|png|jpe?g)$/i.test(f) && wanted.has(plain(f.replace(/\.\w+$/, ''))));
    if (!file) return null;
    const body = await readFile(join(dir, file));
    // By its content, not its name: only a raster image is served.
    const type = body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
      : body.toString('latin1', 0, 4) === '\x89PNG' ? 'image/png' : body[0] === 0xff && body[1] === 0xd8 ? 'image/jpeg' : null;
    return type && body.length <= MAX_RENDER ? { type, body } : null;
  } catch { return null; }
}

async function image(url: string, fetchImpl: typeof fetch): Promise<Portrait | null> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return null;
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!TYPES.test(type)) return null;
  const body = Buffer.from(await res.arrayBuffer());
  return body.length && body.length <= MAX_IMAGE ? { type, body } : null;
}

/** A hero's four abilities in key order, the ultimate last, by the IDs live-events uses. */
export type AbilityKit = readonly [number, number, number, number];
export const ITEM_KINDS = ['weapon', 'vitality', 'spirit'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
/** Abilities and items for the overlay's player card. The first two answer null until the lists have loaded, which the first question starts. */
export interface GameArt {
  kit(heroId: number): AbilityKit | null;
  itemKind(id: number): ItemKind | null;
  icon(id: number): Promise<Portrait | null>;
}

/**
 * Abilities and items from `GET {apiUrl}/v1/assets/heroes` (`items.signature1` to `signature4`, class names) and
 * `/v1/assets/items` (about 7 MB; only IDs, kinds and icon addresses are kept). Checked 2026-12-28 against two
 * recordings: every hero's four and every item in them resolved.
 */
export function gameArt(apiUrl: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): GameArt {
  const base = apiUrl.replace(/\/+$/, '');
  interface Loaded { kits: Map<number, AbilityKit>; kinds: Map<number, ItemKind>; urls: Map<number, string> }
  let loaded: Loaded | null = null;
  const get = async (path: string) => {
    const res = await fetchImpl(`${base}/v1/assets/${path}`, { signal: AbortSignal.timeout(30_000) });
    const raw = res.ok ? (await res.json()) as unknown : null;
    return Array.isArray(raw) ? raw as Array<Record<string, unknown> | null> : null;
  };
  const load = retrying(async () => {
    const [heroes, items] = await Promise.all([get('heroes'), get('items')]);
    if (!heroes || !items) return null;
    const out: Loaded = { kits: new Map(), kinds: new Map(), urls: new Map() };
    const byClass = new Map<unknown, number>();
    for (const x of items) {
      if (typeof x?.id !== 'number') continue;
      if (x.type === 'ability') byClass.set(x.class_name, x.id);
      const kind = ITEM_KINDS.find((k) => k === x.item_slot_type);
      if (x.type === 'upgrade' && kind) out.kinds.set(x.id, kind);
      const url = [x.shop_image_webp, x.shop_image, x.image_webp, x.image].find((u) => typeof u === 'string' && /^https:\/\//i.test(u));
      if (url) out.urls.set(x.id, url as string);
    }
    for (const h of heroes) {
      const own = h?.items as Record<string, unknown> | null | undefined;
      const kit = [1, 2, 3, 4].map((n) => byClass.get(own?.[`signature${n}`]));
      if (typeof h?.id === 'number' && kit.every((id) => id !== undefined)) out.kits.set(h.id, kit as unknown as AbilityKit);
    }
    return (loaded = out);
  }, now);
  const ready = () => { if (!loaded) void load(); return loaded; };

  const icons = new Map<number, () => Promise<Portrait | null>>();
  return {
    kit: (heroId) => ready()?.kits.get(heroId) ?? null,
    itemKind: (id) => ready()?.kinds.get(id) ?? null,
    icon: async (id) => {
      const url = (await load())?.urls.get(id);
      if (!url) return null;
      let one = icons.get(id);
      if (!one) { one = retrying(() => image(url, fetchImpl), now); icons.set(id, one); }
      return one();
    },
  };
}

/** Loads once and keeps the answer. A failure (null or an error) is kept for `PORTRAIT_RETRY_MS`, then loaded again. */
function retrying<T>(load: () => Promise<T | null>, now: () => number): () => Promise<T | null> {
  let last: { at: number; p: Promise<T | null>; failed: boolean } | null = null;
  return () => {
    if (!last || (last.failed && now() - last.at >= PORTRAIT_RETRY_MS)) {
      const entry = { at: now(), p: load().catch(() => null), failed: false };
      void entry.p.then((v) => { if (v === null) entry.failed = true; });
      last = entry;
    }
    return last.p;
  };
}
