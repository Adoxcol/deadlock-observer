import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { gameArt, PORTRAIT_RETRY_MS, portraitSource } from '../src/observer/portraits.js';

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

describe('abilities and items (portraits.ts)', () => {
  const ability = (id: number, n: number) => ({ type: 'ability', id, class_name: `ab_${n}`, image_webp: `https://img.test/ab${n}.webp` });
  const api = (fails = 0) => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.endsWith('/assets/heroes')) return fails-- > 0 ? new Response('busy', { status: 503 }) : Response.json([{ id: 7, items: { signature1: 'ab_1', signature2: 'ab_2', signature3: 'ab_3', signature4: 'ab_4' } }, { id: 8, items: { signature1: 'ab_1' } }, null]);
      if (url.endsWith('/assets/items')) return Response.json([ability(14, 4), ability(11, 1), ability(13, 3), ability(12, 2), { type: 'upgrade', id: 50, class_name: 'up', name: 'Big Spirit', component_items: ['small', 'gone'], cost: 1600, item_slot_type: 'spirit', shop_image_webp: 'https://img.test/shop.webp', image_webp: 'https://img.test/plain.webp' }, { type: 'upgrade', id: 52, class_name: 'small', name: 'Small Spirit', cost: 800, item_slot_type: 'spirit' }, { type: 'upgrade', id: 51, image_webp: 'http://img.test/no.webp' }, null]);
      return new Response('RIFF', { headers: { 'content-type': 'image/webp' } });
    }) as typeof fetch;
    return { calls, fetchImpl };
  };

  it('gives a hero\'s abilities in key order and an item\'s kind once the lists have loaded', async () => {
    const a = api(); const art = gameArt('https://api.test/', a.fetchImpl);
    expect(a.calls).toEqual([]);
    expect(art.kit(7)).toBeNull();
    await vi.waitFor(() => expect(art.kit(7)).toEqual([11, 12, 13, 14]));
    expect(art.kit(8)).toBeNull(); // not all four are known
    expect([art.itemKind(50), art.itemKind(51), art.itemKind(11)]).toEqual(['spirit', null, null]);
    expect([art.itemCost(50), art.itemCost(51)]).toEqual([1600, null]);
    expect([art.itemName(50), art.itemName(51), art.itemName(11)]).toEqual(['Big Spirit', null, null]);
    expect([art.itemParts(50), art.itemParts(52)]).toEqual([[52], []]);
    expect((await art.icon(50))?.type).toBe('image/webp');
    await art.icon(50); await art.icon(11);
    expect(await art.icon(51)).toBeNull(); // not https: never fetched
    expect(await art.icon(999)).toBeNull();
    expect(a.calls).toEqual(['https://api.test/v1/assets/heroes', 'https://api.test/v1/assets/items', 'https://img.test/shop.webp', 'https://img.test/ab1.webp']);
  });

  it('fetches icons ahead once each, one at a time, and goes on after a failure', async () => {
    let open = 0; let most = 0; const got: string[] = [];
    const art = gameArt('https://api.test', (async (url: string) => {
      if (url.endsWith('/heroes')) return Response.json([]);
      if (url.endsWith('/items')) return Response.json([1, 2, 3].map((id) => ({ id, type: 'upgrade', image: `https://img.test/${id}` })));
      most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 1)); open--; got.push(url.slice(-1));
      return url.endsWith('/1') ? new Response('', { status: 500 }) : new Response('PNG', { headers: { 'content-type': 'image/png' } });
    }) as typeof fetch);
    art.warm([1, 2]); art.warm([2, 3]);
    await vi.waitFor(() => expect(got).toEqual(['1', '2', '3'])); expect(most).toBe(1);
    expect(await art.icon(3)).not.toBeNull(); expect(got).toHaveLength(3);
  });

  it("gives the map's size and picture", async () => {
    const calls: string[] = []; let info: unknown = { radius: 0, images: { minimap: 'https://img.test/map.png' } }; let now = 0;
    const art = gameArt('https://api.test', (async (url: string) => { calls.push(url); return url.endsWith('/map') ? Response.json(info) : new Response('PNG', { headers: { 'content-type': 'image/png' } }); }) as typeof fetch, () => now);
    expect(art.mapRadius()).toBeNull();
    expect(await art.map()).toBeNull(); // a size of 0 is none
    info = { radius: 10752, images: { minimap: 'https://img.test/map.png' } }; now = PORTRAIT_RETRY_MS;
    expect(await art.map()).toMatchObject({ type: 'image/png' });
    expect(art.mapRadius()).toBe(10752);
    await art.map();
    expect(calls).toEqual(['https://api.test/v1/assets/map', 'https://api.test/v1/assets/map', 'https://img.test/map.png']);
  });

  it('gives the lanes, from Amber to Sapphire', async () => {
    // Straight ones, the first given from Sapphire's side; the third lacks its handles.
    const none = [[0, 0, 0], [0, 0, 0]];
    const zipline_paths = [
      { origin: [100, 800, 0], P0_points: [[0, 0, 0], [0, -1600, 0]], P1_points: none, P2_points: none },
      { origin: [0, -800, 0], P0_points: [[0, 0, 0], [0, 1600, 0]], P1_points: [[0, 0, 0], [-400, 0, 0]], P2_points: [[-400, 0, 0], [0, 0, 0]] },
      { origin: [0, 0, 0], P0_points: none }, null,
    ];
    const art = gameArt('https://api.test', (async (url: string) => (url.endsWith('/map') ? Response.json({ radius: 1000, images: { minimap: 'https://img.test/map.png' }, zipline_paths }) : new Response('PNG', { headers: { 'content-type': 'image/png' } }))) as unknown as typeof fetch);
    expect(art.mapLanes()).toEqual([]);
    await art.map();
    expect(art.mapLanes()).toEqual([
      [[100, -800], [100, -550], [100, 0], [100, 550], [100, 800]],
      [[0, -800], [-225, -550], [-300, 0], [-225, 550], [0, 800]],
    ]);
  });

  it('tries the lists again a minute after a failure', async () => {
    let now = 0; const a = api(1); const art = gameArt('https://api.test', a.fetchImpl, () => now);
    expect(await art.icon(50)).toBeNull();
    expect(await art.icon(50)).toBeNull();
    expect(a.calls).toHaveLength(2);
    now = PORTRAIT_RETRY_MS;
    expect(await art.icon(50)).not.toBeNull();
  });
});

describe('hero portraits (portraits.ts)', () => {
  it("serves a render from the user's folder by hero name or ID, and only raster images", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'renders-')); const png = Buffer.from('\x89PNG....', 'latin1'); const webp = Buffer.from('RIFF....WEBP', 'latin1');
    const heroes = [{ id: 17, name: 'Grey Talon' }, { id: 69, name: 'The Doorman' }, { id: 18, name: 'Mo & Krill' }, { id: 5, name: 'Bad' }, { id: 9, name: 'None' }];
    const api = (async () => Response.json(heroes)) as unknown as typeof fetch;
    try {
      const get = portraitSource('https://api.test', api, undefined, dir);
      expect(await get(17, 'render')).toBeNull();
      writeFileSync(join(dir, 'GreyTalon.webp'), webp); writeFileSync(join(dir, 'Doorman.png'), png); writeFileSync(join(dir, '18.png'), png); writeFileSync(join(dir, 'Bad.png'), '<svg/>');
      expect(await get(17, 'render')).toEqual({ type: 'image/webp', body: webp }); // no restart needed
      expect((await get(69, 'render'))?.type).toBe('image/png'); expect((await get(18, 'render'))?.type).toBe('image/png');
      expect(await get(5, 'render')).toBeNull(); expect(await get(9, 'render')).toBeNull();
      expect(await portraitSource('https://api.test', api, undefined, join(dir, 'gone'))(17, 'render')).toBeNull();
      expect(await portraitSource('https://api.test', api)(17, 'render')).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('gives the gloat picture, or the card without one', async () => {
    const api = (async (url: string) => (url.endsWith('/heroes') ? Response.json([{ id: 1, images: { hero_card_gloat_webp: 'https://img.test/g.webp', icon_hero_card: 'https://img.test/c.png' } }, { id: 2, images: { icon_hero_card: 'https://img.test/c.png' } }])
      : new Response(url, { headers: { 'content-type': 'image/png' } }))) as unknown as typeof fetch;
    const get = portraitSource('https://api.test', api);
    expect(String((await get(1, 'gloat'))?.body)).toBe('https://img.test/g.webp'); expect(String((await get(2, 'gloat'))?.body)).toBe('https://img.test/c.png');
  });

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
