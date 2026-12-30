import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { placeCard, sampleMatch, tourSteps } from '../web/control/tour.js';

const page = readFileSync(new URL('../web/control/index.html', import.meta.url), 'utf8');
const nsi = readFileSync(new URL('../app/scripts/setup.nsi', import.meta.url), 'utf8');
/** A step's selector, as the page writes it. */
const there = (at: string) => { const t = /^\.team\[data-team="2"\]$/.test(at) ? 'class="team" data-team="2"' : at.startsWith('#') ? `id="${at.slice(1)}"` : `class="${at.slice(1)}`; return page.includes(t); };

describe('the first-time tour (tour.js)', () => {
  it('points only at things the page has, on screens that exist', () => {
    for (const host of [true, false]) for (const obs of [true, false]) for (const s of tourSteps({ host, obs })) {
      for (const at of s.at?.split(', ') ?? []) expect(there(at), at).toBe(true);
      expect([undefined, 'setup', 'camera', 'stream']).toContain(s.view);
      if (s.view && s.view !== 'camera') expect(host).toBe(true);
    }
  });

  it('offers to set up OBS only while it is not, and shows a guest nothing of the host\'s', () => {
    const does = (o: { host: boolean; obs: boolean }) => tourSteps(o).map((s) => s.do).filter(Boolean);
    expect(does({ host: true, obs: false })).toEqual(['obs', 'match']);
    expect(does({ host: true, obs: true })).toEqual(['match']);
    expect(does({ host: false, obs: false })).toEqual([]);
    expect(tourSteps({ host: false, obs: false }).some((s) => s.view === 'stream' || s.view === 'setup')).toBe(false);
  });

  it('keeps the card inside the window and off what it points at', () => {
    const card = { width: 500, height: 220 };
    for (const win of [{ width: 1360, height: 900 }, { width: 640, height: 480 }]) for (const [top, height] of [[60, 200], [win.height - 120, 100], [40, win.height - 60], [2000, 100], [-900, 100]]) {
      const target = { left: 20, top: top!, right: 620, bottom: top! + height!, width: 600, height: height! };
      const at = placeCard(target, card, win);
      expect(at.left).toBeGreaterThanOrEqual(12); expect(at.left + card.width).toBeLessThanOrEqual(win.width - 12);
      expect(at.top).toBeGreaterThanOrEqual(12); expect(at.top + card.height).toBeLessThanOrEqual(win.height - 12);
    }
    const at = placeCard({ left: 0, top: 60, right: 1360, bottom: 300, width: 1360, height: 240 }, card, { width: 1360, height: 900 });
    expect(at.top).toBeGreaterThan(300);
    // Beside a column as tall as the window, not over it.
    const column = placeCard({ left: 1000, top: 60, right: 1360, bottom: 890, width: 360, height: 830 }, card, { width: 1360, height: 900 });
    expect(column.left + card.width).toBeLessThan(1000);
    expect(placeCard(null, card, { width: 1360, height: 900 })).toEqual({ left: 430, top: 340 });
  });

  it('has a full example match with made-up players', () => {
    const s = sampleMatch(1000);
    expect(s.roster).toHaveLength(12); expect(new Set(s.roster.map((r) => r.heroId)).size).toBe(12);
    expect(s.roster.every((r) => /^Player \d+$/.test(r.name))).toBe(true);
    const ids = new Set(s.roster.map((r) => r.controller));
    for (const f of s.upcoming) for (const id of [...f.sides[2], ...f.sides[3], f.focus]) expect(ids.has(id!)).toBe(true);
  });

  it('is installed and removed with the app', () => {
    expect(nsi.match(/web\\control\\tour\.js/g)).toHaveLength(2);
  });
});
