import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_RENDER, rasterType, rendersOf } from './renders.js';

// Hero portraits for the control room, and ability and item icons and the map for the stream overlay. They are fetched from deadlock-api while the spectator runs and kept in memory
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

async function render(dir: string, heroId: number, name: string): Promise<Portrait | null> {
  try {
    const [file] = rendersOf(await readdir(dir), heroId, name);
    if (!file) return null;
    const body = await readFile(join(dir, file)); const type = rasterType(body);
    return type && body.length <= MAX_RENDER ? { type, body } : null;
  } catch { return null; }
}

/** Every hero that can be played, by ID; null while the list can't be had. Checked 2026-12-30: 44, two of them (Violet and Baba) marked in development. */
export function playableHeroes(apiUrl: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): () => Promise<ReadonlyMap<number, string> | null> {
  return retrying(async () => {
    const res = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}/v1/assets/heroes?only_active=true`, { signal: AbortSignal.timeout(15_000) });
    const raw = res.ok ? (await res.json()) as unknown : null;
    if (!Array.isArray(raw)) return null;
    const out = new Map((raw as Array<{ id?: unknown; name?: unknown; disabled?: unknown; player_selectable?: unknown } | null>)
      .flatMap((h) => (typeof h?.id === 'number' && typeof h.name === 'string' && h.name && !h.disabled && h.player_selectable !== false ? [[h.id, h.name] as const] : [])));
    return out.size ? out : null;
  }, now);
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
/** Abilities, items and the map for the overlay. `kit`, `itemKind`, `itemCost`, `itemName` and `mapRadius` answer null until their lists have loaded, which the first question starts. */
export interface GameArt {
  kit(heroId: number): AbilityKit | null;
  itemKind(id: number): ItemKind | null;
  /** An item's full price in souls. */
  itemCost(id: number): number | null;
  itemName(id: number): string | null;
  /** The items it is an upgrade of; empty without any. */
  itemParts(id: number): readonly number[];
  icon(id: number): Promise<Portrait | null>;
  /** Fetches these icons ahead, one at a time: a scene can need seventy at once, and they would come in one by one on stream. */
  warm(ids: Iterable<number>): void;
  /** World units from the map's centre to the edge of its picture. */
  mapRadius(): number | null;
  map(): Promise<Portrait | null>;
  /** The lanes, each from Amber's base to Sapphire's; none until loaded. */
  mapLanes(): LanePath[];
}
/** Points along a line, x and y. */
export type LanePath = Array<[number, number]>;

/**
 * Abilities and items from `GET {apiUrl}/v1/assets/heroes` (`items.signature1` to `signature4`, class names) and
 * `/v1/assets/items` (about 7 MB; only IDs, names, kinds, prices, what each is upgraded from and icon addresses are kept). Checked 2026-12-28 against two
 * recordings: every hero's four and every item in them resolved. The minimap's picture and size are from `/v1/assets/map`.
 */
export function gameArt(apiUrl: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): GameArt {
  const base = apiUrl.replace(/\/+$/, '');
  interface Loaded { kits: Map<number, AbilityKit>; kinds: Map<number, ItemKind>; costs: Map<number, number>; names: Map<number, string>; parts: Map<number, number[]>; urls: Map<number, string> }
  let loaded: Loaded | null = null;
  const get = async (path: string) => {
    const res = await fetchImpl(`${base}/v1/assets/${path}`, { signal: AbortSignal.timeout(30_000) });
    const raw = res.ok ? (await res.json()) as unknown : null;
    return Array.isArray(raw) ? raw as Array<Record<string, unknown> | null> : null;
  };
  const load = retrying(async () => {
    const [heroes, items] = await Promise.all([get('heroes'), get('items')]);
    if (!heroes || !items) return null;
    const out: Loaded = { kits: new Map(), kinds: new Map(), costs: new Map(), names: new Map(), parts: new Map(), urls: new Map() };
    const byClass = new Map<unknown, number>(); const itemClass = new Map<unknown, number>();
    for (const x of items) {
      if (typeof x?.id !== 'number') continue;
      if (x.type === 'ability') byClass.set(x.class_name, x.id);
      const kind = ITEM_KINDS.find((k) => k === x.item_slot_type);
      if (x.type === 'upgrade' && kind) { out.kinds.set(x.id, kind); itemClass.set(x.class_name, x.id); }
      if (x.type === 'upgrade' && typeof x.name === 'string' && x.name) out.names.set(x.id, x.name);
      if (typeof x.cost === 'number' && x.cost >= 0) out.costs.set(x.id, x.cost);
      const url = [x.shop_image_webp, x.shop_image, x.image_webp, x.image].find((u) => typeof u === 'string' && /^https:\/\//i.test(u));
      if (url) out.urls.set(x.id, url as string);
    }
    for (const x of items) if (typeof x?.id === 'number' && Array.isArray(x.component_items)) out.parts.set(x.id, x.component_items.flatMap((c) => itemClass.get(c) ?? []));
    for (const h of heroes) {
      const own = h?.items as Record<string, unknown> | null | undefined;
      const kit = [1, 2, 3, 4].map((n) => byClass.get(own?.[`signature${n}`]));
      if (typeof h?.id === 'number' && kit.every((id) => id !== undefined)) out.kits.set(h.id, kit as unknown as AbilityKit);
    }
    return (loaded = out);
  }, now);
  const ready = () => { if (!loaded) void load(); return loaded; };

  let radius: number | null = null; let lanes: LanePath[] = [];
  const mapInfo = retrying(async () => {
    const res = await fetchImpl(`${base}/v1/assets/map`, { signal: AbortSignal.timeout(15_000) });
    const raw = res.ok ? (await res.json()) as { radius?: unknown; images?: Record<string, unknown> | null; zipline_paths?: unknown } | null : null;
    const url = raw?.images?.minimap;
    if (typeof raw?.radius !== 'number' || !(raw.radius > 0) || typeof url !== 'string' || !/^https:\/\//i.test(url)) return null;
    radius = raw.radius;
    lanes = Array.isArray(raw.zipline_paths) ? raw.zipline_paths.map(lanePath).filter((l) => l !== null) : [];
    return url;
  }, now);
  const mapPicture = retrying(async () => { const url = await mapInfo(); return url === null ? null : image(url, fetchImpl); }, now);

  const icons = new Map<number, () => Promise<Portrait | null>>();
  const icon = async (id: number) => {
    const url = (await load())?.urls.get(id);
    if (!url) return null;
    let one = icons.get(id);
    if (!one) { one = retrying(() => image(url, fetchImpl), now); icons.set(id, one); }
    return one();
  };
  const warmed = new Set<number>(); let warming: Promise<unknown> = Promise.resolve();
  return {
    kit: (heroId) => ready()?.kits.get(heroId) ?? null,
    itemKind: (id) => ready()?.kinds.get(id) ?? null,
    itemCost: (id) => ready()?.costs.get(id) ?? null,
    itemName: (id) => ready()?.names.get(id) ?? null,
    itemParts: (id) => ready()?.parts.get(id) ?? [],
    icon,
    warm: (ids) => { for (const id of ids) if (!warmed.has(id)) { warmed.add(id); warming = warming.then(() => icon(id)); } },
    mapRadius: () => { if (radius === null) void mapInfo(); return radius; },
    map: mapPicture,
    mapLanes: () => lanes,
  };
}

/** Points drawn on each stretch between two of a lane's nodes. */
const LANE_STEPS = 4;
/**
 * A zipline as deadlock-api gives it: cubic curves through `P0_points`, which are relative to `origin`; at each, `P1_points` is
 * the handle back and `P2_points` the handle onward, relative to the node. Null when it isn't that.
 */
function lanePath(raw: unknown): LanePath | null {
  const z = raw as Record<'origin' | 'P0_points' | 'P1_points' | 'P2_points', unknown> | null;
  const point = (v: unknown): [number, number] | null => (Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? [v[0], v[1]] : null);
  const list = (v: unknown) => (Array.isArray(v) ? v.map(point) : []);
  const o = point(z?.origin); const at = list(z?.P0_points); const back = list(z?.P1_points); const on = list(z?.P2_points);
  if (!o || at.length < 2 || back.length !== at.length || on.length !== at.length || [...at, ...back, ...on].includes(null)) return null;
  const out: LanePath = [];
  for (let i = 0; i < at.length - 1; i++) {
    const [a, b] = [at[i]!, at[i + 1]!];
    for (let s = i ? 1 : 0; s <= LANE_STEPS; s++) {
      const t = s / LANE_STEPS; const u = 1 - t;
      const on1 = (k: 0 | 1) => o[k] + u ** 3 * a[k] + 3 * u * u * t * (a[k] + on[i]![k]) + 3 * u * t * t * (b[k] + back[i + 1]![k]) + t ** 3 * b[k];
      out.push([on1(0), on1(1)]);
    }
  }
  return out[0]![1] < out[out.length - 1]![1] ? out : out.reverse();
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
