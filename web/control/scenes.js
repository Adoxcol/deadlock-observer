// The full-screen scenes, drawn the same on the stream (overlay.js) and in the control room's preview (app.js). They show
// only what the staff typed, on a 1920×1080 page.

const el = (cls, ...kids) => { const e = document.createElement('div'); e.className = cls; e.append(...kids); return e; };
const SIDES = [['amber', 'Amber'], ['sapphire', 'Sapphire']];

/** 9:05, or 1:05:00 from an hour up. Rounded up, so it says 5:00 for the whole first second and never 0:00 with time left. */
export function countdown(sec) {
  const s = Math.ceil(sec); const two = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** The largest text that fits its width and `tall` px, over as many lines as that takes. Only words break, unless even `min` is too large. */
function fit(node, max, min, tall) {
  node.style.overflowWrap = 'normal';
  for (let px = max; px >= min; px -= 2) {
    node.style.fontSize = `${px}px`;
    if (node.scrollWidth <= node.clientWidth && node.offsetHeight <= tall) return;
  }
  node.style.overflowWrap = 'anywhere';
}

function logo(team) {
  const img = new Image(); img.alt = ''; img.className = 'sc-logo'; img.src = team.logo;
  return img;
}
const nameOf = (show, side, own) => show[side].name ?? own;
const other = (side) => (side === 'amber' ? 'sapphire' : 'amber');
const souls = (n) => (n === null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));
const whole = (n) => (n === null ? '–' : String(n));
/** A name that may go on at a second line after an underscore, not only at a space. The mark it adds is invisible. */
export const breakable = (name) => name.replace(/_(?=[^_\u200b])/g, '_\u200b');
export const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
/** A hero's portrait, with the hero's letter until it loads or when there is none. */
function face(p) {
  const e = el('sc-face', (p.hero ?? '?').replace(/^The /, '').slice(0, 1).toUpperCase());
  if (p.heroId === null) return e;
  const img = new Image(); img.alt = '';
  img.addEventListener('load', () => e.replaceChildren(img)); img.src = `/hero/${p.heroId}/icon`;
  return e;
}
const detail = (...parts) => parts.filter(Boolean).join('  ·  ');
const inSeries = (show) => show.bestOf > 1;
const winsNeeded = (show) => Math.ceil(show.bestOf / 2);
/** The next game's number; null without a series, or once it's won. */
function nextGame(show) {
  if (!inSeries(show) || Math.max(show.amber.wins, show.sapphire.wins) >= winsNeeded(show)) return null;
  return show.amber.wins + show.sapphire.wins + 1;
}

/** Who has won the series, as the server says it (show.ts); null while it goes on. */
export const seriesWinner = (show) => (show.bestOf === null ? null : ['amber', 'sapphire'].find((s) => show[s].wins >= winsNeeded(show)) ?? null);
const gamesWon = (show) => show.amber.wins + show.sapphire.wins;
/** The number of game `i` in the list: games typed into the score only came before it. */
export const gameNumber = (show, i) => Math.max(0, gamesWon(show) - show.games.length) + i + 1;
/** The games so far, when every one is in the list: with some missing, their numbers would be a guess. */
const allGames = (show) => (inSeries(show) && show.games.length && show.games.length === gamesWon(show) ? show.games : []);

/**
 * The place of the player to suggest from a team's stats, or -1: their share of the team's kills and assists, damage and
 * souls, less their share of its deaths. Only a suggestion: a person chooses.
 */
export function bestPlayer(players) {
  const sum = (of) => players.reduce((a, p) => a + of(p), 0) || 1; let best = -1; let most = -Infinity;
  const parts = [(p) => p.kills + p.assists, (p) => p.heroDamage, (p) => p.souls, (p) => p.deaths]; const all = parts.map(sum);
  players.forEach((p, i) => { const s = parts.map((of, n) => of(p) / all[n]); const score = s[0] + s[1] + s[2] - s[3]; if (score > most) { most = score; best = i; } });
  return best;
}
const part = (n, of) => (n === null || !of ? null : Math.min(100, Math.round((n / of) * 100)));
const most = (values) => Math.max(0, ...values.filter((v) => v !== null));

// ---- pictures and graphics

/** Playable heroes, only to decorate: one without a picture is passed over. */
const ROSTER = [1, 2, 3, 4, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 25, 27, 31, 35, 50, 52, 58, 60, 63, 64, 65, 66, 67, 69, 72, 76, 77, 78, 79, 80, 81, 84, 85, 87];
const TURN_MS = 4000;
const shuffled = (list) => list.map((v) => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);

/** Fades a hero's cut-out into the panel, over the one that is there. Until it loads the panel stays as it is. */
function put(panel, heroId, kind, failed) {
  const img = new Image(); img.alt = ''; if (kind === 'render') img.className = 'sc-render';
  if (failed) img.addEventListener('error', failed);
  img.addEventListener('load', () => { const old = [...panel.querySelectorAll('img')]; panel.querySelector('.sc-letter')?.remove(); panel.append(img); for (const o of old) { o.classList.add('sc-gone'); setTimeout(() => o.remove(), 700); } });
  img.src = `/hero/${heroId}/${kind}`;
}
/** One person's hero, with the hero's letter when there is no picture. `large` asks for a render first (portraits.ts). */
function poster(p, kind, large = false) {
  const e = el('sc-poster', el('sc-letter', (p.hero ?? '?').replace(/^The /, '').slice(0, 1).toUpperCase()));
  if (p.heroId !== null) { if (large) put(e, p.heroId, 'render', () => put(e, p.heroId, kind)); else put(e, p.heroId, kind); }
  return e;
}
/** Slanted panels side by side, one hero in each. */
function panels(cls, heroIds, kind) {
  const each = heroIds.map((id) => { const e = el('sc-panel'); if (id !== null) put(e, id, kind); return e; });
  return { node: el(`sc-panels ${cls}`, el('sc-lean', ...each)), each };
}
/** Heroes to decorate with, in a random order that goes on from scene to scene, so none stands beside itself. */
const cast = { order: shuffled(ROSTER), next: 0, none: false };
/** Puts the next hero that has a render in the place, or anyone's card when none does. */
function enter(node, missed = 0) {
  if (missed >= cast.order.length) cast.none = true;
  const id = cast.order[cast.next++ % cast.order.length];
  if (cast.none) put(node, id, 'card'); else put(node, id, 'render', () => enter(node, missed + 1));
}
/** Heroes standing side by side, one of them changing at a time. Decoration: a group, not one for each player. */
function crowd(cls, count) {
  const each = Array.from({ length: count }, () => el('sc-place-for')); let at = Date.now(); let turn = 0;
  each.forEach((e) => enter(e));
  return { node: el(`sc-crowd ${cls}`, ...each), tick() { if (Date.now() - at >= 2 * TURN_MS) { at = Date.now(); enter(each[turn++ % count]); } } };
}
/** The heroes a team last won or played with, from the newest game that has its players; null when none does. */
function heroesOf(show, side) {
  const players = show.games.findLast((g) => g.stats)?.stats[side].players ?? [];
  return players.some((p) => p.heroId !== null) ? players.map((p) => p.heroId) : null;
}
/** A bar filled to n of max; empty without a number. */
function bar(n, max) {
  const fill = el('sc-fill'); fill.style.width = `${n === null || !max ? 0 : Math.max(1.5, Math.min(100, (n / max) * 100))}%`;
  return el('sc-bar', fill);
}
/** A ring filled to a percentage, with the figure inside. */
function ring(label, value) {
  const NS = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 100 100');
  for (const cls of ['sc-track', ...(value ? ['sc-arc'] : [])]) {
    const c = document.createElementNS(NS, 'circle'); c.setAttribute('class', cls);
    for (const [k, v] of [['cx', 50], ['cy', 50], ['r', 43], ['pathLength', 100]]) c.setAttribute(k, v);
    if (cls === 'sc-arc') c.setAttribute('stroke-dasharray', `${value} 100`);
    svg.append(c);
  }
  return el('sc-ring', el('sc-dial', svg, el('sc-num', value === null ? '–' : `${value}%`)), el('sc-line', label));
}
const nth = (n) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
/** Where a number stands among everyone's in the game: "Most in the game" or "3rd of 12". */
function place(n, all) {
  const known = all.filter((v) => v !== null);
  if (n === null || known.length < 2) return '';
  const at = known.filter((v) => v > n).length + 1;
  return at === 1 ? 'Most in the game' : `${nth(at)} of ${known.length}`;
}

/**
 * Where each caster's picture goes, by how many there are: 16:9, on whole pixels, so a webcam in OBS can be given the same
 * size and place.
 */
const SEATS = {
  1: { w: 928, h: 522, y: 100, x: [496] }, 2: { w: 896, h: 504, y: 104, x: [48, 976] },
  3: { w: 592, h: 333, y: 230, x: [36, 664, 1292] }, 4: { w: 448, h: 252, y: 260, x: [34, 502, 970, 1438] },
};
/** The see-through spaces of these casters: [{ name, x, y, w, h }] on the 1920×1080 page. */
export function camSpaces(casters) {
  const s = SEATS[casters.length];
  return casters.flatMap((c, i) => (c.cam ? [{ name: c.name, x: s.x[i], y: s.y, w: s.w, h: s.h }] : []));
}
const at = (node, x, y, w, h) => { Object.assign(node.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` }); return node; };

/** Each builds its scene and returns [what to fit: node, largest, smallest, height], and what to do with the countdown. */
const BUILD = {
  soon(root, show) {
    const fits = []; const art = SIDES.map(([side]) => crowd(`sc-of-${side}`, 2));
    SIDES.forEach(([side, own], i) => {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      root.append(el(`sc-half sc-of-${side}`, art[i].node, el(`sc-plate sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name))));
      fits.push([name, 120, 40, name.parentNode]);
    });
    const title = el('sc-title', 'Starting soon');
    const info = detail(show.event, show.round, inSeries(show) && `Best of ${show.bestOf}`);
    const line = el('sc-line', info); const clock = el('sc-clock'); const time = el('sc-time', clock);
    root.append(el('sc-foot', el('sc-words', title, line), time));
    fits.push([title, 150, 60, 170], [line, 40, 24, 110]);
    return { fits, tick() { for (const a of art) a.tick(); }, time(left) {
      time.hidden = left === null;
      if (left === null) return;
      set(clock, left > 0 ? countdown(left) : 'Any moment now', left > 0 ? 180 : 84, 300);
    } };
  },
  casters(root, show) {
    const seats = SEATS[show.casters.length]; const fits = []; const crowds = []; const decorate = (cls) => { const c = crowd(cls, 1); crowds.push(c); return c.node; };
    if (!seats) return { fits };
    const back = el('sc-behind'); const few = show.casters.length < 3; const plate = few ? 120 : 150;
    // Holes in everything the scene paints: what is under this source in OBS shows there.
    const holes = camSpaces(show.casters).map((s) => `M${s.x} ${s.y}h${s.w}v${s.h}h-${s.w}z`).join('');
    back.style.clipPath = `path(evenodd, "M0 0h1920v1080h-1920z${holes}")`;
    const line = el('sc-line', detail(show.event, show.round, inSeries(show) && `Best of ${show.bestOf}`));
    if (few) back.append(el('sc-desk', line)); else back.append(el('sc-desk sc-tall', el('sc-best', 'Casters'), line));
    fits.push([line, 40, 24, few ? 60 : 56]);
    if (show.casters.length === 1) back.append(at(decorate('sc-aside'), 0, seats.y, 460, seats.h + plate), at(decorate('sc-aside'), 1460, seats.y, 460, seats.h + plate));
    root.append(back);
    show.casters.forEach((c, i) => {
      const box = c.cam ? el('sc-cam') : decorate('sc-cam sc-aside'); const name = el('sc-name', c.name); const role = el('sc-line', c.role ?? '');
      root.append(at(box, seats.x[i], seats.y, seats.w, seats.h), at(el('sc-badge', el('sc-namebox', name), role), seats.x[i] - 8, seats.y + seats.h, seats.w + 16, plate));
      fits.push([role, few ? 34 : 28, 18, few ? 48 : 60], [name, few ? 76 : 60, 24, name.parentNode]);
    });
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      back.append(el(`sc-foe sc-of-${side} sc-${side}`, decorate(''), ...(t.logo ? [logo(t)] : []), el('sc-namebox', name), ...(inSeries(show) ? [el('sc-score', String(t.wins))] : [])));
      fits.push([name, 90, 28, name.parentNode]);
    }
    return { fits, tick() { for (const c of crowds) c.tick(); } };
  },
  break(root, show) {
    const next = nextGame(show); const rows = el('sc-rows'); const fits = [];
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      rows.append(el(`sc-row sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name), ...(inSeries(show) ? [el('sc-score', String(t.wins))] : [])));
      fits.push([name, 120, 36, name.parentNode]);
    }
    const games = allGames(show);
    if (next || games.length) {
      const list = el('sc-list', ...games.map((g, i) => {
        const [, own] = SIDES.find(([s]) => s === g.winner);
        return el(`sc-won sc-${g.winner}`, el('sc-no', String(i + 1)), el('sc-who', nameOf(show, g.winner, own)), el('sc-no', g.time === null ? '' : mmss(g.time)));
      }));
      rows.append(el('sc-row sc-next', ...(next ? [el('sc-up', el('sc-small', 'Up next'), el('sc-game', `Game ${next}`))] : []), ...(games.length ? [list] : [])));
    }
    const back = el('sc-back'); const event = el('sc-event', show.event ?? '');
    const line = el('sc-line', detail(show.round, inSeries(show) && `Best of ${show.bestOf}`)); const art = crowd('sc-solo', 1);
    root.append(art.node, el('sc-left', el('sc-big', 'Break'), el('sc-info', back, event, line)), rows);
    fits.push([event, 60, 28, 140], [line, 40, 24, 110]);
    return { fits, tick: art.tick, time(left) { back.hidden = left === null; if (left !== null) set(back, left > 0 ? `Back in ${countdown(left)}` : 'Back any moment', 84, 110); } };
  },
  matchup(root, show) {
    const fits = []; const crowds = [];
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own)); const players = show.lineup?.[side] ?? [];
      // Without players yet the name has the lower part, under heroes that only decorate.
      const art = players.length ? null : crowd(`sc-of-${side}`, 2); if (art) crowds.push(art);
      const top = el(players.length ? 'sc-top' : `sc-plate sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name));
      root.append(el(`sc-team sc-of-${side} sc-${side}${players.length ? '' : ' sc-alone'}`, ...(players.length ? [top, el('sc-cards', ...players.map((p) => {
        const who = el('sc-name', p.name ?? '–'); fits.push([who, 34, 20, 44]);
        return el('sc-card', poster(p, 'card'), el('sc-tab', who, el('sc-line', p.hero ?? '')));
      }))] : [art.node, top])));
      fits.push([name, players.length ? 96 : 150, 36, name.parentNode]);
    }
    const best = inSeries(show) ? `Best of ${show.bestOf}` : ''; const round = el('sc-line', show.round ?? '');
    if (best || show.round) { root.append(el('sc-mid', ...(best ? [el('sc-best', best)] : []), round)); fits.push([round, 32, 20, 84]); }
    return { fits, tick() { for (const a of crowds) a.tick(); } };
  },
  result(root, show) {
    const g = show.games.at(-1);
    if (!g) return { fits: [] };
    const [, own] = SIDES.find(([s]) => s === g.winner); const t = show[g.winner]; const lose = other(g.winner);
    const name = el('sc-name', `${nameOf(show, g.winner, own)} win`);
    const line = el('sc-line', detail(inSeries(show) && `Game ${gameNumber(show, show.games.length - 1)}`, g.time !== null && mmss(g.time), show.round));
    const art = g.stats ? panels(`sc-of-${g.winner}`, g.stats[g.winner].players.map((p) => p.heroId), 'gloat') : crowd(`sc-of-${g.winner}`, 4);
    root.append(el(`sc-band sc-${g.winner}${g.stats ? '' : ' sc-alone'}`, art.node, ...(t.logo ? [logo(t)] : []), el('sc-said', line, el('sc-namebox', name)),
      ...(inSeries(show) ? [el('sc-score', `${t.wins}–${show[lose].wins}`)] : [])));
    const fits = [[line, 36, 24, 50], [name, g.stats ? 130 : 220, 36, name.parentNode]];
    if (g.stats) {
      const all = [...g.stats.amber.players, ...g.stats.sapphire.players]; const top = { heroDamage: most(all.map((p) => p.heroDamage)), souls: most(all.map((p) => p.souls)) };
      const meter = (p, of) => el('sc-meter', el('sc-n', souls(p[of])), bar(p[of], top[of]));
      for (const [side, mine] of SIDES) {
        const s = g.stats[side]; const team = el('sc-name', nameOf(show, side, mine));
        root.append(el(`sc-table sc-of-${side}`,
          el('sc-head', el('sc-namebox', team), el('sc-sum', `${whole(s.kills)} kills`), el('sc-sum', `${souls(s.souls)} souls`)),
          el('sc-tr sc-th', el('', ''), el('', 'Player'), ...['K', 'D', 'A', 'Damage', 'Souls'].map((h) => el('sc-n', h))),
          ...s.players.map((p) => el('sc-tr', face(p), el('sc-id', el('sc-who', p.name ?? p.hero ?? '–'), el('sc-line', (p.name && p.hero) ?? '')),
            ...[p.kills, p.deaths, p.assists].map((v) => el('sc-n', whole(v))), meter(p, 'heroDamage'), meter(p, 'souls')))));
        fits.push([team, 46, 24, team.parentNode]);
      }
    }
    return { fits, tick: art.tick };
  },
  key(root, show) {
    const k = show.key; const fits = [];
    if (!k) return { fits };
    for (const [side, own] of SIDES) {
      const p = k[side]; const name = el('sc-name', p.name ?? p.hero ?? '–'); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
      root.append(el(`sc-star sc-of-${side}`, poster(p, 'card', true), el(`sc-plate sc-${side}`, el('sc-namebox', name), line)));
      fits.push([line, 32, 22, 84], [name, 110, 30, name.parentNode]);
    }
    const rows = [['Kills', 'kills', whole], ['Deaths', 'deaths', whole], ['Assists', 'assists', whole], ['Hero damage', 'heroDamage', souls], ['Souls', 'souls', souls]];
    const round = el('sc-line', show.round ?? '');
    root.append(el('sc-duel', el('sc-best', 'Key players'), round, ...rows.map(([label, of, say]) => {
      const a = k.amber[of]; const b = k.sapphire[of]; const lead = a === null || b === null ? 0 : (of === 'deaths' ? b - a : a - b); const top = most([a, b]);
      return el('sc-vs', el(`sc-num${lead < 0 ? ' sc-less' : ''}`, say(a)), el('sc-line', label), el(`sc-num${lead > 0 ? ' sc-less' : ''}`, say(b)), el('sc-tug', bar(a, top), bar(b, top)));
    }), el('sc-line sc-when', k.time === null ? '' : `At ${mmss(k.time)}`)));
    fits.push([round, 30, 20, 76]);
    return { fits };
  },
  mvp(root, show) {
    const i = show.games.findLastIndex((g) => g.mvp); const g = show.games[i];
    if (!g) return { fits: [] };
    const { side, player } = g.mvp; const [, own] = SIDES.find(([s]) => s === side); const team = g.stats[side]; const p = team.players[player];
    const all = [...g.stats.amber.players, ...g.stats.sapphire.players]; const mates = team.players.map((x) => x.heroDamage);
    const name = el('sc-name', p.name ?? p.hero ?? '–'); const line = el('sc-line', detail(p.name && p.hero, nameOf(show, side, own)));
    const top = el('sc-line', detail(show.event, inSeries(show) && `Game ${gameNumber(show, i)}`, g.time !== null && mmss(g.time)));
    const tile = (label, value) => el('sc-tile', el('sc-num', whole(value)), el('sc-line', label));
    const meter = (label, of) => { const values = all.map((x) => x[of]);
      return el('sc-long', el('sc-line', label), el('sc-num', souls(p[of])), el('sc-line sc-place', place(p[of], values)), bar(p[of], most(values))); };
    root.append(el(`sc-mvp sc-of-${side} sc-${side}`, poster(p, 'gloat', true), el('sc-said', top, el('sc-tag', 'MVP'), el('sc-namebox', name), line,
      el('sc-tiles', tile('Kills', p.kills), tile('Deaths', p.deaths), tile('Assists', p.assists),
        ring('Part in kills', part(p.kills === null || p.assists === null ? null : p.kills + p.assists, team.kills)),
        ring('Team damage', part(p.heroDamage, mates.reduce((a, v) => a + (v ?? 0), 0)))),
      meter('Hero damage', 'heroDamage'), meter('Souls', 'souls'))));
    return { fits: [[top, 34, 22, 84], [line, 44, 26, 110], [name, 170, 40, name.parentNode]] };
  },
  winner(root, show) {
    const side = seriesWinner(show);
    if (!side) return { fits: [] };
    const [, own] = SIDES.find(([s]) => s === side); const t = show[side]; const games = allGames(show); const heroes = heroesOf(show, side);
    const art = heroes ? panels(`sc-of-${side}`, heroes, 'gloat') : crowd(`sc-of-${side}`, 4);
    const name = el('sc-name', nameOf(show, side, own)); const line = el('sc-line', detail(show.event, show.round));
    root.append(el(`sc-champ sc-of-${side} sc-${side}${games.length ? '' : ' sc-alone'}`, art.node,
      el('sc-crown', ...(t.logo ? [logo(t)] : []), el('sc-said', line, el('sc-namebox', name)),
        el('sc-wins', ...(inSeries(show) ? [el('sc-small', 'win the series'), el('sc-num', `${t.wins}–${show[other(side)].wins}`)] : [el('sc-small', 'win the match')])))));
    const fits = [[line, 38, 24, 60], [name, 190, 44, name.parentNode]];
    if (games.length) root.append(el('sc-strip', ...games.map((g, i) => {
      const [, o] = SIDES.find(([s]) => s === g.winner); const who = el('sc-name', nameOf(show, g.winner, o));
      fits.push([who, 58, 20, 86]);
      return el(`sc-cell sc-${g.winner}`, el('sc-line', detail(`Game ${i + 1}`, g.time !== null && mmss(g.time))), who);
    })));
    return { fits, tick: art.tick };
  },
};

/** The countdown's text; measured again only when its length changes, so the digits don't jump. */
function set(node, value, max, tall) {
  if (node.textContent === value) return;
  const same = node.textContent.length === value.length;
  node.textContent = value;
  if (!same) fit(node, max, 40, tall);
}

/**
 * Draws scenes into `root`. `draw(scene, show, left, version)`: `live` empties it, `left` is the countdown in seconds
 * (null: none), and another `version` draws it anew. The root must be laid out: names are measured.
 */
export function sceneStage(root) {
  let is = null; let built = null;
  root.classList.add('sc');
  return function draw(scene, show, left, version) {
    const want = BUILD[scene] && show ? `${scene}/${version}` : '';
    if (want !== is) {
      is = want;
      root.replaceChildren(); root.dataset.scene = want ? scene : 'live';
      built = want ? BUILD[scene](root, show) : null;
      // A name's height is what its box leaves it, known only now.
      for (const [node, max, min, tall] of built?.fits ?? []) fit(node, max, min, typeof tall === 'number' ? tall : tall.clientHeight);
    }
    built?.time?.(left); built?.tick?.();
  };
}
