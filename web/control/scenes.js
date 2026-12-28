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
const inSeries = (show) => show.bestOf > 1;
const winsNeeded = (show) => Math.ceil(show.bestOf / 2);
/** The next game's number; null without a series, or once it's won. */
function nextGame(show) {
  if (!inSeries(show) || Math.max(show.amber.wins, show.sapphire.wins) >= winsNeeded(show)) return null;
  return show.amber.wins + show.sapphire.wins + 1;
}

/** Each builds its scene and returns [what to fit: node, largest, smallest, height], and what to do with the countdown. */
const BUILD = {
  soon(root, show) {
    const fits = [];
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      root.append(el(`sc-half sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name)));
      fits.push([name, t.logo ? 130 : 180, 40, name.parentNode]);
    }
    const title = el('sc-title', 'Starting soon');
    const info = [show.event, show.round, inSeries(show) ? `Best of ${show.bestOf}` : null].filter(Boolean).join('  ·  ');
    const line = el('sc-line', info); const clock = el('sc-clock'); const time = el('sc-time', clock);
    root.append(el('sc-foot', el('sc-words', title, line), time));
    fits.push([title, 150, 60, 170], [line, 40, 24, 110]);
    return { fits, time(left) {
      time.hidden = left === null;
      if (left === null) return;
      set(clock, left > 0 ? countdown(left) : 'Any moment now', left > 0 ? 190 : 84, 350);
    } };
  },
  break(root, show) {
    const next = nextGame(show); const rows = el('sc-rows'); const fits = [];
    for (const [side, own] of SIDES) {
      const t = show[side]; const name = el('sc-name', nameOf(show, side, own));
      rows.append(el(`sc-row sc-${side}`, ...(t.logo ? [logo(t)] : []), el('sc-namebox', name), ...(inSeries(show) ? [el('sc-score', String(t.wins))] : [])));
      fits.push([name, 120, 36, name.parentNode]);
    }
    if (next) rows.append(el('sc-row sc-next', el('sc-small', 'Up next'), el('sc-game', `Game ${next}`)));
    const back = el('sc-back'); const event = el('sc-event', show.event ?? '');
    const line = el('sc-line', [show.round, inSeries(show) ? `Best of ${show.bestOf}` : null].filter(Boolean).join('  ·  '));
    root.append(el('sc-left', el('sc-big', 'Break'), back, el('sc-info', event, line)), rows);
    fits.push([event, 60, 28, 200], [line, 40, 24, 110]);
    return { fits, time(left) { back.hidden = left === null; if (left !== null) set(back, left > 0 ? `Back in ${countdown(left)}` : 'Back any moment', 84, 110); } };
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
  let is = ''; let built = null;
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
    built?.time(left);
  };
}
