// "Your look": the teams' colours, the tournament's logo and the sponsors', with every scene's preview beside them (show.ts, scenes.js).
import { alike, plated, readable, sceneStage } from './scenes.js';

const OWN = { amber: '#e8a33a', sapphire: '#7fb0f5' };
const SIDES = ['amber', 'sapphire'];
/** Far enough apart in pairs that two teams rarely look the same. */
const CHOICES = ['#e8a33a', '#7fb0f5', '#f0605f', '#4cc27a', '#b98cf5', '#f07fc0', '#3fc8c8', '#e9dc4f'];
const MAX_SPONSORS = 4;

/** What a team's colour will look like, and what to know about it. */
export function colourNotes({ amber, sapphire }) {
  const notes = [amber, sapphire].some((c) => c && readable(c) !== c) ? ['A dark colour is shown lighter, so the black text on it stays easy to read.'] : [];
  if (alike(readable(amber ?? OWN.amber), readable(sapphire ?? OWN.sapphire))) notes.push('These two colours look almost the same on stream. Pick one that differs more.');
  return notes.join(' ');
}

/** A colour with its usual one to go back to. `get()` is null for the side's own. */
export function colourField(host, side, changed) {
  let value = null;
  const input = document.createElement('input'); input.type = 'color'; input.className = 'colour'; input.setAttribute('aria-label', `${side === 'amber' ? 'Amber' : 'Sapphire'} side colour`);
  const back = document.createElement('button'); back.type = 'button'; back.className = 'chip-btn'; back.textContent = 'Usual colour';
  const set = (v) => { value = v && v.toLowerCase() !== OWN[side] ? v.toLowerCase() : null; input.value = value ?? OWN[side]; back.hidden = !value; host.dispatchEvent(new Event('colour')); };
  input.addEventListener('input', () => { set(input.value); changed?.(); }); back.addEventListener('click', () => { set(null); changed?.(); });
  const any = document.createElement('span'); any.textContent = 'Any colour';
  host.append(input, any, back); set(null);
  return { get: () => value, set };
}

export function yourLook({ $, setupCall, logoFrom, current, toWidth }) {
  const draw = sceneStage($('lk-stage')); let brand = null; let scene = 'soon'; let version = 0;
  const colours = {}; let base = null; let last = null;
  const show = () => {
    if (!base) return;
    const mine = Object.fromEntries(SIDES.map((s) => [s, { ...base[s], colour: colours[s].get() }]));
    $('lk-note').textContent = colourNotes({ amber: colours.amber.get(), sapphire: colours.sapphire.get() });
    toWidth($('lk-stage'), $('lk-preview')); last = { ...base, lineup: current()?.lineup ?? null, ...mine, brand }; draw(scene, last, scene === 'matchup' ? null : 300, `look${++version}`);
  };
  for (const side of SIDES) {
    colours[side] = colourField($(`lk-${side}`), side, show);
    const box = $(`lk-${side}-choices`);
    const each = CHOICES.map((c) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'swatch'; b.style.background = c; b.setAttribute('aria-label', `Colour ${c}`);
      b.addEventListener('click', () => { colours[side].set(c); show(); }); return b;
    });
    box.append(...each);
    $(`lk-${side}`).addEventListener('colour', () => { const v = colours[side].get() ?? OWN[side]; each.forEach((b, i) => b.setAttribute('aria-pressed', String(CHOICES[i] === v))); });
    colours[side].set(null);
  }
  /** One logo as the scenes show it, on its plate, with a way to take it off. */
  const shown = (src, name, remove) => {
    const e = document.createElement('div'); e.className = 'lk-logo'; const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip-btn'; b.textContent = 'Remove'; b.setAttribute('aria-label', `Remove ${name}`); b.addEventListener('click', remove);
    e.append(plated(src), b); return e;
  };
  function logos() {
    $('lk-logo').replaceChildren(...(brand.logo ? [shown(brand.logo, 'the tournament logo', () => { brand.logo = null; logos(); })] : []));
    $('lk-sponsors').replaceChildren(...brand.sponsors.map((s, i) => shown(s, `sponsor ${i + 1}`, () => { brand.sponsors.splice(i, 1); logos(); })));
    $('lk-sponsor-add').hidden = brand.sponsors.length >= MAX_SPONSORS; $('lk-live').checked = brand.live;
    show();
  }
  async function read(input, use) {
    const files = [...input.files]; input.value = ''; $('lk-error').textContent = '';
    for (const f of files) { try { use(await logoFrom(f, [512, 384, 256, 128])); } catch { $('lk-error').textContent = `Could not read ${f.name} as a picture. Try a PNG.`; } }
    logos();
  }
  $('lk-logo-file').addEventListener('change', (e) => read(e.target, (url) => { brand.logo = url; }));
  $('lk-sponsor-file').addEventListener('change', (e) => read(e.target, (url) => {
    if (brand.sponsors.length < MAX_SPONSORS) brand.sponsors.push(url); else $('lk-error').textContent = `At most ${MAX_SPONSORS} sponsors, so the rest were left out.`;
  }));
  $('lk-live').addEventListener('change', () => { brand.live = $('lk-live').checked; });
  for (const b of $('lk-scenes').querySelectorAll('button')) b.addEventListener('click', () => { scene = b.dataset.scene; for (const o of $('lk-scenes').querySelectorAll('button')) o.setAttribute('aria-pressed', String(o === b)); show(); });
  $('lk-open').addEventListener('click', async () => {
    $('lk-error').textContent = ''; $('lk-save').disabled = true; $('look-dialog').showModal();
    try {
      const s = await setupCall(); base = s; brand = { ...s.brand, sponsors: [...s.brand.sponsors] };
      for (const side of SIDES) colours[side].set(s[side].colour);
      logos(); $('lk-save').disabled = false;
    } catch (e) { $('lk-error').textContent = e.message; }
  });
  $('lk-close').addEventListener('click', () => $('look-dialog').close());
  $('look-dialog').addEventListener('close', () => draw('live'));
  // The countdowns and the sponsors in turn go on while it is open.
  setInterval(() => { if ($('look-dialog').open && last) draw(scene, last, scene === 'matchup' ? null : 300, `look${version}`); }, 1000);
  new ResizeObserver(() => { if ($('look-dialog').open) toWidth($('lk-stage'), $('lk-preview')); }).observe($('lk-preview'));
  $('look-form').addEventListener('submit', async (e) => {
    e.preventDefault(); $('lk-error').textContent = ''; $('lk-save').disabled = true;
    try {
      // The names and the score may have changed since it was opened: only the colours are this form's.
      const s = await setupCall();
      await setupCall({ method: 'POST', body: JSON.stringify({ brand, ...Object.fromEntries(SIDES.map((x) => [x, { ...s[x], colour: colours[x].get() }])) }) });
      $('look-dialog').close();
    } catch (err) { $('lk-error').textContent = err.message; } finally { $('lk-save').disabled = false; }
  });
}
