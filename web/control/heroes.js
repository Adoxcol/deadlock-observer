// "Hero pictures": which heroes have a large picture for the scenes, and a place to drop new ones (renders.ts keeps them on this PC).

const MAX_BYTES = 12 << 20;
/** Scenes show heroes about 900 pixels high; under this a picture looks soft. */
const SMALL = 700;
const TALLEST = 2400;
const TYPES = ['image/png', 'image/webp', 'image/jpeg'];
/** As the observer matches a file to its hero (renders.ts, plain). */
export const plain = (name) => name.toLowerCase().replace(/^the /, '').replace(/[^\p{L}\p{N}]/gu, '');
/** The hero a file is for. `sure` when its name is theirs; otherwise the longest hero name inside it, to be asked about. */
export function heroOf(file, heroes) {
  const name = plain(file.replace(/\.\w+$/, '')); const own = heroes.find((h) => plain(h.name) === name || String(h.id) === name);
  if (own) return { hero: own, sure: true };
  const [guess = null] = heroes.filter((h) => plain(h.name).length > 2 && name.includes(plain(h.name))).sort((a, b) => plain(b.name).length - plain(a.name).length);
  return { hero: guess, sure: false };
}

/** Draws `blob` into `canvas` and says how tall it is and whether its background is clear. */
async function look(blob, canvas) {
  const full = await createImageBitmap(blob); const { width, height } = full;
  const k = Math.min(canvas.width / width, canvas.height / height); const w = Math.max(1, Math.round(width * k)); const h = Math.max(1, Math.round(height * k));
  const g = canvas.getContext('2d', { willReadFrequently: true }); g.clearRect(0, 0, canvas.width, canvas.height); g.imageSmoothingQuality = 'high';
  const [x, y] = [Math.round((canvas.width - w) / 2), canvas.height - h]; g.drawImage(full, x, y, w, h); full.close();
  // A cut-out hero leaves most of the picture's edge clear.
  const { data } = g.getImageData(x, y, w, h); let clear = 0; let edge = 0;
  for (let i = 0; i < w * h; i++) { const c = i % w; const r = (i - c) / w; if (c && c < w - 1 && r) continue; edge++; if (data[i * 4 + 3] < 32) clear++; }
  return { width, height, clear: clear > edge * 0.2 };
}
const faults = ({ height, clear }) => [clear ? '' : 'No clear background', height < SMALL ? `Only ${height} pixels high` : ''].filter(Boolean).join('. ');

/** A file the observer takes: as it is, or drawn again as WebP when it is another kind or too large. */
async function ready(file) {
  if (TYPES.includes(file.type) && file.size <= MAX_BYTES) return file;
  const b = await createImageBitmap(file); const k = Math.min(1, TALLEST / b.height); const c = document.createElement('canvas'); c.width = Math.round(b.width * k); c.height = Math.round(b.height * k);
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, c.width, c.height); b.close();
  const out = await new Promise((r) => c.toBlob(r, 'image/webp', 0.92)); if (!out || out.size > MAX_BYTES) throw new Error('too large'); return out;
}

export function heroPictures({ $, setupCall }) {
  const dialog = $('heroes-dialog'); let list = null; let asks = []; let onlyMissing = false; let run = 0;
  const looks = new Map(); // `${id}/${version}` → { canvas, faults }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const button = (label, cls, click) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', click); return b; };
  const say = (text) => { $('hp-note').textContent = text; };
  const thumb = (w = 180, h = 200) => { const c = el('canvas', 'hp-pic'); c.width = w; c.height = h; c.setAttribute('aria-hidden', 'true'); return c; };

  function draw() {
    if (!list) return;
    const have = list.heroes.filter((h) => h.file).length; const all = list.heroes.length;
    $('hp-count').textContent = have === all ? `All ${all} heroes have a large picture` : `${have} of ${all} heroes have a large picture`;
    $('hp-fill').style.width = `${(have / all) * 100}%`;
    $('hp-all').setAttribute('aria-pressed', String(!onlyMissing)); $('hp-missing').setAttribute('aria-pressed', String(onlyMissing)); $('hp-missing').textContent = `Missing (${all - have})`;
    const shown = list.heroes.filter((h) => !onlyMissing || !h.file);
    $('hp-grid').replaceChildren(...shown.map(tile));
    if (!shown.length) $('hp-grid').append(el('li', 'hp-none', 'Every hero has a picture.'));
    $('hp-other').hidden = !list.unmatched.length;
    $('hp-other').textContent = `Not used, because the name is no hero's: ${list.unmatched.slice(0, 6).join(', ')}${list.unmatched.length > 6 ? ` and ${list.unmatched.length - 6} more` : ''}.`;
  }
  function tile(h) {
    const li = el('li', `hp-hero${h.file ? '' : ' hp-empty'}`); li.dataset.id = h.id; const known = looks.get(`${h.id}/${h.version}`);
    const face = h.file ? known?.canvas ?? thumb() : el('img', 'hp-face'); if (!h.file) { face.alt = ''; face.src = `/hero/${h.id}/icon`; face.addEventListener('error', () => { face.style.visibility = 'hidden'; }); }
    const choose = button(h.file ? 'Replace' : 'Add picture', 'chip-btn', () => { $('hp-file').dataset.hero = h.id; $('hp-file').multiple = false; $('hp-file').click(); });
    choose.setAttribute('aria-label', `${h.file ? 'Replace the picture of' : 'Add a picture of'} ${h.name}`);
    const does = el('div', 'hp-does'); does.append(choose);
    if (h.file) { const off = button('Remove', 'chip-btn', () => change(`/api/renders/${h.id}/remove`, { method: 'POST' }, `${h.name}'s picture was taken off. It is kept in the folder's Replaced folder.`)); off.setAttribute('aria-label', `Remove the picture of ${h.name}`); does.append(off); }
    li.append(face, el('strong', '', h.name), el('span', 'hp-fault', h.file ? known?.faults ?? '' : 'No picture'), does); return li;
  }
  /** The pictures there are, one at a time: they can be 12 MB each. */
  async function thumbs() {
    const mine = ++run;
    for (const h of list.heroes.filter((x) => x.file)) {
      const key = `${h.id}/${h.version}`; if (looks.has(key)) continue;
      let seen;
      try { const canvas = thumb(); const res = await fetch(`/hero/${h.id}/render`); if (!res.ok) throw new Error('unreadable'); seen = { canvas, faults: faults(await look(await res.blob(), canvas)) }; }
      catch { seen = { canvas: thumb(), faults: 'This file can\'t be shown' }; }
      if (mine !== run || !dialog.open) return;
      looks.set(key, seen); const at = $('hp-grid').querySelector(`[data-id="${h.id}"]`); if (at) { at.querySelector('canvas')?.replaceWith(seen.canvas); at.querySelector('.hp-fault').textContent = seen.faults; }
    }
  }
  const take = (answer) => { list = answer; draw(); void thumbs(); };
  async function change(path, init, done) { try { take(await setupCall(init, path)); if (done) say(done); return true; } catch (e) { say(e.message); return false; } }
  const save = async (hero, blob, replace) => setupCall({ method: 'POST', body: blob, type: blob.type, signal: AbortSignal.timeout(60_000) }, `/api/renders/${hero.id}${replace ? '?replace=1' : ''}`);

  /** Files whose hero is clear and has no picture go straight in; the rest are asked about. */
  async function add(files, forHero = null) {
    if (!list || !files.length) return;
    const added = []; const bad = [];
    for (const [n, file] of files.entries()) {
      say(files.length > 1 ? `Reading ${n + 1} of ${files.length}…` : 'Reading the picture…');
      let blob; const canvas = thumb(90, 100); let seen;
      try { blob = await ready(file); seen = await look(blob, canvas); } catch { bad.push(file.name); continue; }
      const { hero, sure } = forHero ? { hero: forHero, sure: true } : heroOf(file.name, list.heroes); const now = hero && list.heroes.find((h) => h.id === hero.id);
      if (sure && !now.file) { try { list = await save(now, blob, false); added.push(now.name); draw(); } catch (e) { bad.push(`${file.name} (${e.message})`); } } else asks.push({ file: file.name, blob, canvas, faults: faults(seen), hero: now ?? null });
    }
    draw(); questions(); void thumbs();
    say([added.length ? `Added ${added.length > 4 ? `${added.length} pictures` : added.join(', ')}.` : '', asks.length ? `${asks.length} ${asks.length === 1 ? 'picture needs' : 'pictures need'} an answer from you.` : '',
      bad.length ? `Could not use ${bad.join(', ')}.` : ''].filter(Boolean).join(' '));
    if (asks.length) $('hp-asks').scrollIntoView({ block: 'nearest' });
  }
  function questions() {
    $('hp-asks').hidden = !asks.length;
    $('hp-asks').replaceChildren(...asks.map((a) => {
      const row = el('div', 'hp-ask'); const words = el('div', 'hp-ask-words'); const title = el('strong'); const fault = el('span', 'hp-fault', a.faults);
      const select = el('select', 'input'); select.setAttribute('aria-label', `Hero for ${a.file}`); select.append(new Option('Choose a hero', ''), ...list.heroes.map((h) => new Option(h.name, h.id))); select.value = a.hero?.id ?? '';
      const leave = () => { asks = asks.filter((x) => x !== a); questions(); };
      const yes = button('', 'btn btn-primary', async () => {
        yes.disabled = true;
        try { const h = list.heroes.find((x) => x.id === a.hero.id); take(await save(h, a.blob, true)); say(`${h.name} has the new picture.${h.file ? " The old one is kept in the folder's Replaced folder." : ''}`); leave(); } catch (e) { say(e.message); yes.disabled = false; }
      });
      const word = () => { const h = a.hero && list.heroes.find((x) => x.id === a.hero.id); title.textContent = !h ? 'Which hero is this?' : h.file ? `${h.name} already has a picture. Replace it?` : `Is this ${h.name}?`; yes.textContent = h?.file ? 'Replace' : 'Use it'; yes.disabled = !h; };
      select.addEventListener('change', () => { a.hero = list.heroes.find((h) => String(h.id) === select.value) ?? null; word(); }); word();
      words.append(title, el('span', 'muted', a.file), fault); row.append(a.canvas, words, select, yes, button('Skip', 'btn', leave)); return row;
    }));
  }

  $('hp-open').addEventListener('click', async () => {
    asks = []; questions(); say('Looking in the folder…'); $('hp-grid').replaceChildren(); $('hp-count').textContent = ''; $('hp-other').hidden = true; dialog.showModal();
    await change('/api/renders', {}); if (list && $('hp-note').textContent === 'Looking in the folder…') say('');
  });
  $('hp-close').addEventListener('click', () => dialog.close()); dialog.addEventListener('close', () => { run++; asks = []; });
  $('hp-all').addEventListener('click', () => { onlyMissing = false; draw(); }); $('hp-missing').addEventListener('click', () => { onlyMissing = true; draw(); });
  $('hp-choose').addEventListener('click', () => { delete $('hp-file').dataset.hero; $('hp-file').multiple = true; $('hp-file').click(); });
  $('hp-file').addEventListener('change', () => { const input = $('hp-file'); const files = [...input.files]; const hero = list?.heroes.find((h) => String(h.id) === input.dataset.hero) ?? null; input.value = ''; void add(files, hero); });
  $('hp-folder').addEventListener('click', () => change('/api/renders/open', { method: 'POST' }, 'The folder is open in Explorer. Come back here afterwards; the list looks again.'));
  // Files put in the folder by hand show once the person is back.
  addEventListener('focus', () => { if (dialog.open && list) void change('/api/renders', {}); });
  // Anywhere on the window; on a hero, for that hero.
  const over = (e) => { if (!dialog.open || !e.dataTransfer?.types.includes('Files')) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; dialog.classList.add('hp-over'); const at = e.target.closest?.('.hp-hero'); for (const t of $('hp-grid').children) t.classList.toggle('hp-aim', t === at); };
  const done = () => { dialog.classList.remove('hp-over'); for (const t of $('hp-grid').children) t.classList.remove('hp-aim'); };
  addEventListener('dragover', over); addEventListener('dragleave', (e) => { if (!e.relatedTarget) done(); });
  // Off the screen a dropped file would open in the window in place of the control room.
  addEventListener('dragover', (e) => { if (!dialog.open && e.dataTransfer?.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; } });
  addEventListener('drop', (e) => { if (!e.dataTransfer?.types.includes('Files')) return; e.preventDefault(); done(); if (!dialog.open) return; const files = [...e.dataTransfer.files]; const at = files.length === 1 ? e.target.closest?.('.hp-hero') : null; void add(files, at ? list?.heroes.find((h) => String(h.id) === at.dataset.id) ?? null : null); });
}
