// Hero portraits for the control room. They are fetched from deadlock-api while the spectator runs and kept in memory
// for the run, and only when a screen asks for one. None are in the repository (no Valve artwork). Without them
// (offline, or the API is down) the page shows its lettered badges instead.

export type PortraitSize = 'icon' | 'card';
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
 *
 * WebP is used when the API offers it.
 */
export function portraitSource(apiUrl: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): PortraitSource {
  const base = apiUrl.replace(/\/+$/, '');
  const list = retrying(async () => {
    const res = await fetchImpl(`${base}/v1/assets/heroes`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) return null;
    const out = new Map<number, Record<PortraitSize, string | null>>();
    for (const h of raw as Array<{ id?: unknown; images?: Record<string, unknown> | null } | null>) {
      if (typeof h?.id !== 'number') continue;
      const im = h.images ?? {};
      const pick = (...keys: string[]) => {
        for (const k of keys) { const v = im[k]; if (typeof v === 'string' && /^https:\/\//i.test(v)) return v; }
        return null;
      };
      out.set(h.id, { icon: pick('icon_image_small_webp', 'icon_image_small'), card: pick('icon_hero_card_webp', 'icon_hero_card') });
    }
    return out.size ? out : null;
  }, now);

  const image = async (url: string): Promise<Portrait | null> => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!TYPES.test(type)) return null;
    const body = Buffer.from(await res.arrayBuffer());
    return body.length && body.length <= MAX_IMAGE ? { type, body } : null;
  };

  const images = new Map<string, () => Promise<Portrait | null>>();
  return (heroId, size) => {
    const key = `${heroId}/${size}`;
    let get = images.get(key);
    if (!get) {
      get = retrying(async () => {
        const url = (await list())?.get(heroId)?.[size] ?? null;
        return url ? image(url) : null;
      }, now);
      images.set(key, get);
    }
    return get();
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
