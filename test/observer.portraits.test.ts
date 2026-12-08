import { describe, expect, it } from 'vitest';
import { PORTRAIT_RETRY_MS, portraitSource } from '../src/observer/portraits.js';

// SYNTHETIC TEST DATA only: a fake hero assets API with made-up addresses and bytes.

const LIST = [
  { id: 7, images: { icon_image_small_webp: 'https://img.test/7_sm.webp', icon_image_small: 'https://img.test/7_sm.png', icon_hero_card: 'https://img.test/7_card.png' } },
  { id: 8, images: { icon_image_small: 'https://img.test/8.svg' } },
  { id: 9, images: { icon_image_small: 'http://img.test/9_sm.png' } },
  { id: 10, images: { icon_image_small: 'https://img.test/10_huge.png' } },
  { name: 'no id' },
  null,
];
const FILES: Record<string, { type: string; body: Uint8Array }> = {
  'https://img.test/7_sm.webp': { type: 'image/webp', body: new TextEncoder().encode('RIFF7WEBP') },
  'https://img.test/7_card.png': { type: 'image/png; charset=binary', body: new TextEncoder().encode('PNG7CARD') },
  'https://img.test/8.svg': { type: 'image/svg+xml', body: new TextEncoder().encode('<svg onload="x()"/>') },
  'https://img.test/10_huge.png': { type: 'image/png', body: new Uint8Array(2 << 20) },
};

function fakeApi(o: { listFails?: number } = {}) {
  const calls: string[] = [];
  let failures = o.listFails ?? 0;
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url === 'https://api.test/v1/assets/heroes') {
      if (failures-- > 0) return new Response('busy', { status: 503 });
      return Response.json(LIST);
    }
    const f = FILES[url];
    return f ? new Response(f.body, { headers: { 'content-type': f.type } }) : new Response('gone', { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('hero portraits (portraits.ts)', () => {
  it('serves the icon and card a hero has, WebP first, and fetches each once', async () => {
    const api = fakeApi();
    const get = portraitSource('https://api.test/', api.fetchImpl);
    const icon = await get(7, 'icon');
    expect(icon?.type).toBe('image/webp');
    expect(icon?.body.toString()).toBe('RIFF7WEBP');
    const card = await get(7, 'card'); // no WebP card offered: the PNG
    expect(card).toEqual({ type: 'image/png', body: Buffer.from('PNG7CARD') });
    await get(7, 'icon'); await get(7, 'card');
    expect(api.calls).toEqual(['https://api.test/v1/assets/heroes', 'https://img.test/7_sm.webp', 'https://img.test/7_card.png']);
  });

  it('refuses what is not a raster image over https, and heroes it has no portrait for', async () => {
    const api = fakeApi();
    const get = portraitSource('https://api.test', api.fetchImpl);
    expect(await get(8, 'icon')).toBeNull(); // an SVG could run script from the server's address
    expect(await get(9, 'icon')).toBeNull(); // not https: never fetched
    expect(await get(10, 'icon')).toBeNull(); // far larger than a portrait
    expect(await get(8, 'card')).toBeNull();
    expect(await get(99, 'icon')).toBeNull();
    expect(api.calls).not.toContain('http://img.test/9_sm.png');
  });

  it('keeps a failure for a minute, then asks again', async () => {
    const api = fakeApi({ listFails: 1 });
    let now = 1_000_000;
    const get = portraitSource('https://api.test', api.fetchImpl, () => now);
    expect(await get(7, 'icon')).toBeNull();
    now += PORTRAIT_RETRY_MS - 1;
    expect(await get(7, 'icon')).toBeNull();
    expect(api.calls).toEqual(['https://api.test/v1/assets/heroes']);
    now += 1;
    expect((await get(7, 'icon'))?.type).toBe('image/webp');
    expect(api.calls.filter((c) => c.endsWith('/heroes'))).toHaveLength(2);
  });

  it('answers null when the API cannot be reached at all', async () => {
    const get = portraitSource('https://api.test', (async () => { throw new Error('offline'); }) as typeof fetch);
    expect(await get(7, 'icon')).toBeNull();
  });
});
