import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ControlServer } from '../src/observer/control.js';
import { playableHeroes, portraitSource } from '../src/observer/portraits.js';
import { HeroRenders, MAX_RENDER, OLD } from '../src/observer/renders.js';
import { heroOf } from '../web/control/heroes.js';

// SYNTHETIC TEST DATA only: made-up picture bytes in a temporary folder.
const png = (s = '....') => Buffer.from(`\x89PNG${s}`, 'latin1');
const webp = Buffer.from('RIFF....WEBP', 'latin1');
const HEROES = new Map([[17, 'Grey Talon'], [18, 'Mo & Krill'], [69, 'The Doorman'], [79, 'Rem']]);
let dir: string;
beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'renders-')), 'observer-renders'); });
afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }));

describe('the folder of hero pictures (renders.ts)', () => {
  const make = (open: string[] = []) => new HeroRenders(dir, async () => HEROES, () => new Date('2026-12-30T10:00:00Z'), (d) => open.push(d));

  it('says who has a picture and which files are nobody\'s', async () => {
    expect((await make().list()).heroes.map((h) => [h.name, h.file])).toEqual([['The Doorman', null], ['Grey Talon', null], ['Mo & Krill', null], ['Rem', null]]);
    mkdirSync(join(dir, OLD), { recursive: true });
    for (const f of ['GreyTalon.webp', 'Doorman.png', 'Rem_Alt.png', 'notes.txt', `${OLD}/Rem.png`]) writeFileSync(join(dir, f), png());
    const list = await make().list();
    expect(list.heroes.map((h) => h.file)).toEqual(['Doorman.png', 'GreyTalon.webp', null, null]); expect(list.unmatched).toEqual(['Rem_Alt.png']);
  });

  it('keeps a picture under its hero\'s name, and never deletes the one before', async () => {
    const r = make(); await r.save(18, webp, false);
    expect(readdirSync(dir)).toEqual(['Mo & Krill.webp']);
    await expect(r.save(18, png(), false)).rejects.toMatchObject({ status: 409, message: 'Mo & Krill already has a picture.' });
    expect(readFileSync(join(dir, 'Mo & Krill.webp'))).toEqual(webp);
    // Two in the same second as well; a file by ID is the hero's too.
    writeFileSync(join(dir, '18.png'), png('id'));
    await r.save(18, png('new'), true); await r.save(18, png('newer'), true);
    expect(readdirSync(dir).sort()).toEqual(['Mo & Krill.png', OLD]); expect(readFileSync(join(dir, 'Mo & Krill.png'))).toEqual(png('newer'));
    expect(readdirSync(join(dir, OLD)).sort()).toEqual(['18 2026-12-30 10-00-00.png', 'Mo & Krill 2026-12-30 10-00-00.png', 'Mo & Krill 2026-12-30 10-00-00.webp']);
    await r.remove(18); expect(readdirSync(join(dir, OLD))).toContain('Mo & Krill 2026-12-30 10-00-00 (2).png');
    await expect(r.remove(18)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses what is no picture, too large or no hero\'s, and says so without the hero list', async () => {
    const r = make();
    await expect(r.save(17, Buffer.from('<svg/>'), false)).rejects.toMatchObject({ status: 400 });
    await expect(r.save(17, Buffer.concat([png(), Buffer.alloc(MAX_RENDER)]), false)).rejects.toMatchObject({ status: 413 });
    await expect(r.save(5, png(), false)).rejects.toMatchObject({ status: 404 });
    await expect(new HeroRenders(dir, async () => null).list()).rejects.toMatchObject({ status: 503 });
    expect(existsSync(dir)).toBe(false);
  });

  it('matches a file to its hero by name, and only guesses otherwise', () => {
    const heroes = [...HEROES].map(([id, name]) => ({ id, name }));
    expect(heroOf('grey_talon.PNG', heroes)).toMatchObject({ hero: { id: 17 }, sure: true }); expect(heroOf('69.png', heroes)).toMatchObject({ hero: { id: 69 }, sure: true });
    expect(heroOf('GreyTalon_render_v2.png', heroes)).toMatchObject({ hero: { id: 17 }, sure: false }); expect(heroOf('IMG_2041.png', heroes)).toEqual({ hero: null, sure: false });
  });

  it('lists every hero that can be played', async () => {
    const api = (async (u: string) => { expect(u).toBe('https://api.test/v1/assets/heroes?only_active=true'); return Response.json([{ id: 17, name: 'Grey Talon' }, { id: 88, name: 'New', in_development: true, player_selectable: true }, { id: 9, name: 'Off', disabled: true }, { id: 10, name: 'Npc', player_selectable: false }, null]); }) as typeof fetch;
    expect([...(await playableHeroes('https://api.test/', api)())!.keys()]).toEqual([17, 88]);
  });

  it('serves the host\'s screen: list, add, replace, take off, open; and a new picture shows at once', async () => {
    const TOKEN = 'test-token-0123456789'; const opened: string[] = [];
    const list = (async () => Response.json([...HEROES].map(([id, name]) => ({ id, name })))) as unknown as typeof fetch;
    const s = new ControlServer({ port: 0, token: TOKEN, handlers: { state: () => null, command: () => [] }, renders: make(opened), portraits: portraitSource('https://api.test', list, undefined, dir) });
    const url = await s.start();
    const call = (path: string, init: RequestInit = {}, token = TOKEN) => fetch(url + path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers as object } });
    const send = (path: string, body: Buffer, type = 'image/png') => call(path, { method: 'POST', body: new Uint8Array(body), headers: { 'content-type': type } });
    try {
      expect((await call('/api/renders', {}, 'wrong')).status).toBe(401);
      expect((await (await send('/api/renders/17', png('one'))).json()).heroes[1]).toMatchObject({ id: 17, file: 'Grey Talon.png' });
      const first = await fetch(`${url}/hero/17/render`); const tag = first.headers.get('etag')!; expect(first.headers.get('cache-control')).toContain('no-cache');
      expect((await fetch(`${url}/hero/17/render`, { headers: { 'if-none-match': tag } })).status).toBe(304);
      expect((await send('/api/renders/17', png('two'))).status).toBe(409); expect((await send('/api/renders/17?replace=1', png('two'))).status).toBe(200);
      expect(Buffer.from(await (await fetch(`${url}/hero/17/render`, { headers: { 'if-none-match': tag } })).arrayBuffer())).toEqual(png('two'));
      expect((await send('/api/renders/17', png(), 'application/json')).status).toBe(415);
      expect((await send('/api/renders/18', Buffer.concat([png(), Buffer.alloc(MAX_RENDER)]))).status).toBe(413);
      expect((await call('/api/renders/17/remove', { method: 'POST' })).status).toBe(200); expect((await fetch(`${url}/hero/17/render`)).status).toBe(404);
      expect((await call('/api/renders/open', { method: 'POST' })).status).toBe(200); expect(opened).toEqual([dir]);
      expect((await call('/api/renders/../secrets', { method: 'POST' })).status).toBe(404); expect((await call('/api/renders/open')).status).toBe(405);
    } finally { await s.stop(); }
  });
});
