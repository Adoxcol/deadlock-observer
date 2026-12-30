// The match report: one picture of a finished game, to post by hand. It is laid out as a page nobody sees, then drawn on a canvas in
// this browser: nothing is sent anywhere, and the heroes' and items' pictures stay on this PC.
import { bestPlayer, called, dearest, detail, el, fit, gameNumber, leadGraph, mmss, momentName, nameOf, num, plated, souls, wear, whole } from './scenes.js';

const SIDES = [['amber', 'Amber'], ['sapphire', 'Sapphire']];
const WIDE = 1600;
/** Discord takes 10 MB from anyone. */
const MAX_BYTES = 9.5e6;

/** What to type for each file's name: letters, numbers and dashes. */
const slug = (...parts) => parts.filter(Boolean).join('-').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '').length
  ? parts.filter(Boolean).map((p) => p.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')).filter(Boolean).join('-') : 'match';
export const reportName = (show, i) => `${slug(show.event, i === null ? null : `game ${gameNumber(show, i)}`, nameOf(show, 'amber', 'Amber'), 'vs', nameOf(show, 'sapphire', 'Sapphire'))}`;

/** Loads a picture and keeps it as part of the page, no taller than it is shown; the next address when one has none. */
async function inline(img, tall, ...from) {
  for (const src of from) {
    try {
      const i = new Image(); i.src = src; await i.decode();
      const k = Math.min(1, tall / i.naturalHeight); const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(i.naturalWidth * k)); c.height = Math.max(1, Math.round(i.naturalHeight * k));
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(i, 0, 0, c.width, c.height);
      img.src = c.toDataURL('image/png'); await img.decode(); return true;
    } catch { /* the next one */ }
  }
  img.remove(); return false;
}

/** The series score once game `i` was over; null when the list has gaps, so it would be a guess. */
export function scoreAfter(show, i) {
  if (!show.bestOf || i === null) return null;
  const last = i === show.games.length - 1; const played = show.amber.wins + show.sapphire.wins;
  if (last) return [show.amber.wins, show.sapphire.wins];
  return played === show.games.length ? SIDES.map(([s]) => show.games.slice(0, i + 1).filter((g) => g.winner === s).length) : null;
}

/** Builds the page for game `g` (number `i` of the list, null for the match just shown). `mvp`: { side, player }. */
function page(show, g, i, mvp, waits) {
  const fits = []; const pic = (cls, tall, ...from) => { const img = new Image(); img.alt = ''; img.className = cls; waits.push(inline(img, tall, ...from)); return img; };
  const face = (p) => el('rp-face', ...(p.heroId === null ? [] : [pic('', 96, `/hero/${p.heroId}/icon`)]));
  const root = el('sc rp'); wear(root, show);
  const own = (side) => nameOf(show, side, SIDES.find(([s]) => s === side)[1]);
  const { winner } = g; const score = scoreAfter(show, i);

  // ---- who won, and the MVP
  const line = el('sc-line rp-event', detail(show.event, show.round) || 'Match report'); fits.push([line, 36, 22, 50]);
  const title = el('sc-name', winner ? `${own(winner)} win` : `${own('amber')} – ${own('sapphire')}`); fits.push([title, 128, 44, 262]);
  const facts = [i !== null && show.bestOf > 1 ? `Game ${gameNumber(show, i)}` : null, g.time === null ? null : winner ? mmss(g.time) : `${mmss(g.time)} so far`].filter(Boolean);
  const top = winner && score ? el('rp-score', num('', `${score[winner === 'amber' ? 0 : 1]}–${score[winner === 'amber' ? 1 : 0]}`), el('sc-line', 'in the series')) : null;
  const words = el('rp-words', el('rp-over', ...(show.brand?.logo ? [plated(show.brand.logo)] : []), line), title, el('rp-under', ...(top ? [top] : []), ...facts.map((f) => num('rp-fact', f))));
  const star = mvp && g.stats?.[mvp.side].players[mvp.player]; const kids = [words];
  if (star) {
    const name = el('sc-name', called(star)); fits.push([name, 60, 26, 72]);
    const stat = (value, label) => el('', num('', value), el('sc-line', label));
    kids.push(el(`rp-star sc-of-${mvp.side}`, pic('rp-art', 1100, `/hero/${star.heroId}/render`, `/hero/${star.heroId}/gloat`, `/hero/${star.heroId}/card`),
      el('rp-mvp', el('rp-tag', 'MVP'), name, el('sc-line', detail(star.name && star.hero, own(mvp.side))),
        el('rp-did', stat([star.kills, star.deaths, star.assists].map(whole).join(' / '), 'kills / deaths / assists'), stat(souls(star.heroDamage), 'damage'), stat(souls(star.souls), 'souls')))));
  }
  root.append(el(`rp-head ${winner ? `sc-${winner} sc-of-${winner}` : 'rp-even'}${star ? '' : ' rp-plain'}`, ...kids));

  if (g.stats) {
    // ---- the two teams beside each other
    const sum = (side, of) => { const v = g.stats[side].players.map((p) => p[of]); return v.includes(null) || !v.length ? null : v.reduce((a, b) => a + b, 0); };
    const row = (label, a, b, say) => { const all = (a ?? 0) + (b ?? 0); const share = el('rp-share', el('sc-amber'), el('sc-sapphire')); share.children[0].style.flexGrow = all ? a : 1; share.children[1].style.flexGrow = all ? b : 1;
      return el('rp-total', num(a < b ? 'sc-less' : '', say(a)), el('sc-line', label), num(b < a ? 'sc-less' : '', say(b)), share); };
    root.append(el('rp-totals', row('Kills', g.stats.amber.kills, g.stats.sapphire.kills, whole), row('Damage', sum('amber', 'heroDamage'), sum('sapphire', 'heroDamage'), souls), row('Souls', g.stats.amber.souls, g.stats.sapphire.souls, souls)));

    // ---- how it went
    const marks = g.story?.marks.filter((m) => m.top) ?? [];
    if (g.story) root.append(el('rp-how', el('rp-graph', el('sc-best', 'Souls lead'), leadGraph(g.story, { w: marks.length ? 960 : 1520, h: 400, box: { left: 84, right: 30, top: 30, bottom: 54 }, size: 26, rows: 5, marks, numbered: true, rejuv: true })),
      ...(marks.length ? [el('rp-moments', el('sc-best', 'Key moments'), ...marks.map((m, n) => {
        const name = el('sc-name', momentName(m, own(m.side))); fits.push([name, 34, 20, 76]); const who = m.player && (m.player.name ?? m.player.hero);
        return el(`rp-moment sc-of-${m.side}`, num('', String(n + 1)), el('', el('rp-at', num('', mmss(m.t)), ...(m.gain > 0 ? [num('sc-souls', `+${souls(m.gain)}`), el('sc-line', 'souls')] : [])), name, el('sc-line', who && m.playerKills ? `${who}: ${m.playerKills} ${m.playerKills === 1 ? 'kill' : 'kills'}` : '')));
      }))] : [])));

    // ---- everyone, with what they bought
    root.append(el('rp-teams', ...SIDES.map(([side]) => {
      const name = el('sc-name', own(side)); fits.push([name, 44, 22, 56]); const players = g.stats[side].players;
      const items = (p) => g.builds?.[side].find((b) => b.heroId === p.heroId && b.name === p.name)?.items ?? null;
      return el(`rp-team sc-of-${side}`, el(`rp-team-name sc-${side}`, ...(show[side].logo ? [plated(show[side].logo)] : []), name), ...players.map((p, n) => {
        const who = el('sc-name', called(p)); fits.push([who, 32, 18, 40]); const list = items(p); const best = mvp && side === mvp.side && n === mvp.player;
        return el(`rp-player${best ? ' rp-best' : ''}`, face(p), el('rp-who', who, el('sc-line', detail(best && 'MVP', p.name ? p.hero : ''))),
          el('', num('', [p.kills, p.deaths, p.assists].map(whole).join(' / ')), el('sc-line', 'K / D / A')), el('', num('', souls(p.heroDamage)), el('sc-line', 'damage')), el('', num('sc-souls', souls(p.souls)), el('sc-line', 'souls')),
          ...(list ? [el('rp-items', ...dearest(list).slice(0, 12).map((it) => el(`sc-item sc-${it.kind}`, pic('', 112, `/icon/${it.id}`))))] : []));
      }));
    })));
  }
  if (show.brand?.sponsors.length) root.append(el('rp-foot', ...show.brand.sponsors.map(plated)));
  return { root, fits };
}

let styles = null;
/** The page as a picture. Only what is inside it is drawn, so every picture and style goes along. */
async function draw(root) {
  styles ??= Promise.all(['/scenes.css', '/report.css'].map(async (f) => { const r = await fetch(f); if (!r.ok) throw new Error('styles'); return r.text(); }));
  let css; try { css = (await styles).join('\n'); } catch (e) { styles = null; throw e; }
  const h = root.offsetHeight; const style = document.createElement('style'); style.textContent = css;
  const copy = root.cloneNode(true); copy.prepend(style); copy.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  // Characters XML can't hold would make the whole picture fail: a player's name can have them.
  const xml = new XMLSerializer().serializeToString(copy).replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, '');
  const img = new Image(); img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDE}" height="${h}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`)}`;
  await img.decode();
  const c = document.createElement('canvas'); c.width = WIDE; c.height = h; c.getContext('2d').drawImage(img, 0, 0);
  return c;
}
const blobOf = (canvas, type, q) => new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no picture'))), type, q));

export function matchReport({ $, setupCall, bench }) {
  let state = null; let png = null; let run = 0;
  const stats = (g) => g.stats && g.stats.amber.players.length + g.stats.sapphire.players.length > 0;
  const say = (text) => { $('rp-note').textContent = text; };
  const buttons = (on) => { for (const id of ['rp-copy', 'rp-save']) $(id).disabled = !on; };

  function fillPlayers() {
    const { g, show } = state; const none = document.createElement('option'); none.value = ''; none.textContent = 'No MVP';
    const side = g.winner ?? (((g.stats?.amber.souls ?? 0) >= (g.stats?.sapphire.souls ?? 0)) ? 'amber' : 'sapphire');
    const pick = stats(g) ? g.mvp ?? { side, player: bestPlayer(g.stats[side].players) } : null;
    $('rp-mvp').replaceChildren(none, ...(stats(g) ? SIDES.map(([s, own]) => {
      const group = document.createElement('optgroup'); group.label = nameOf(show, s, own);
      group.append(...g.stats[s].players.map((p, i) => { const o = document.createElement('option'); o.value = `${s}/${i}`; o.textContent = `${called(p)}${p.name && p.hero ? ` (${p.hero})` : ''}`; return o; })); return group;
    }) : []));
    $('rp-mvp').value = pick && pick.player >= 0 ? `${pick.side}/${pick.player}` : ''; $('rp-mvp').disabled = !stats(g);
  }
  async function render() {
    const mine = ++run; buttons(false); png = null; say('Drawing the picture…'); $('rp-picture').classList.add('rp-old');
    try {
      const { show, g, i } = state; const [side, player] = $('rp-mvp').value.split('/'); const waits = [];
      const { root, fits } = page(show, g, i, side ? { side, player: Number(player) } : null, waits);
      bench.replaceChildren(root); await Promise.all(waits);
      // The logos choose their plates once they have loaded.
      await Promise.all([...root.querySelectorAll('.sc-plated img')].map((x) => x.decode().catch(() => {}))); await new Promise((r) => setTimeout(r, 60));
      if (mine !== run) return;
      for (const f of fits) fit(...f);
      const canvas = await draw(root); const blob = await blobOf(canvas, 'image/png');
      const url = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(blob); });
      if (mine !== run) return;
      png = { blob, canvas }; bench.replaceChildren(); $('rp-picture').src = url; $('rp-picture').hidden = false; $('rp-picture').classList.remove('rp-old');
      $('rp-picture').alt = `Match report, ${reportName(show, i).replace(/-/g, ' ')}`;
      say(!stats(g) ? "This game was added without its players' stats, so the picture has the result only." : !g.story ? 'This game was saved before match reports, so it has no key moments or builds.' : ''); buttons(true);
    } catch { if (mine === run) { bench.replaceChildren(); say('The picture could not be drawn. Choose the game again to try once more.'); } }
  }
  async function choose() {
    const mine = ++run; buttons(false); say('Reading the game…'); const v = $('rp-game').value; const i = v === 'now' ? null : Number(v);
    try {
      const g = await setupCall({}, i === null ? '/api/report' : `/api/report?game=${i}`);
      if (mine !== run) return;
      state = { show: state.show, g, i }; fillPlayers(); await render();
    } catch (e) { if (mine === run) say(e.message); }
  }
  $('rp-open').addEventListener('click', async () => {
    run++; buttons(false); say(''); $('rp-picture').hidden = true; $('rp-game').replaceChildren(); $('rp-mvp').replaceChildren(); $('report-dialog').showModal();
    try {
      const { show, seen } = await setupCall({}, '/api/game'); state = { show };
      const options = show.games.map((g, i) => ({ value: String(i), text: detail(show.bestOf > 1 ? `Game ${gameNumber(show, i)}` : 'Last game', `${nameOf(show, g.winner, SIDES.find(([s]) => s === g.winner)[1])} won`, g.time !== null && mmss(g.time)) })).reverse();
      if (seen && !seen.recorded) options.unshift({ value: 'now', text: seen.winner ? 'The match just shown' : 'The match on stream, so far' });
      $('rp-game').replaceChildren(...options.map((o) => { const e = document.createElement('option'); e.value = o.value; e.textContent = o.text; return e; }));
      if (options.length) await choose(); else say('No game yet. Once a match has been shown or a game confirmed under Game result, its report is made here.');
    } catch (e) { say(e.message); }
  });
  $('rp-game').addEventListener('change', choose); $('rp-mvp').addEventListener('change', render);
  $('rp-close').addEventListener('click', () => $('report-dialog').close());
  $('report-dialog').addEventListener('close', () => { run++; bench.replaceChildren(); $('rp-picture').removeAttribute('src'); png = null; });
  $('rp-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png.blob })]); say('Copied. Paste it into Discord with Ctrl+V.'); } catch { say('This window could not copy it. Press Save picture instead.'); }
  });
  $('rp-save').addEventListener('click', async () => {
    const { blob, canvas } = png; const small = blob.size > MAX_BYTES ? await blobOf(canvas, 'image/jpeg', 0.92) : blob;
    const a = document.createElement('a'); const url = URL.createObjectURL(small); a.href = url; a.download = `${reportName(state.show, state.i)}.${small === blob ? 'png' : 'jpg'}`;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60_000); say(`Saved as ${a.download} in your Downloads folder.`);
  });
}
