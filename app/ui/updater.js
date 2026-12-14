import { CHANGELOG, isNewer } from './changelog.js';

/** The version whose changes this PC has been shown, kept by the app's own page. */
const SEEN = 'observer.changelog.seen';

// Release checks never interrupt a match. Only an explicit click installs a signed update.
export function mountUpdater({ invoke, listen, isRunning, setBusy, document, storage = globalThis.localStorage }) {
  const $ = (id) => document.getElementById(id);
  let available = null;
  let busy = false;
  let checking = false;
  let version = null;
  // After an update: the versions to show until the window closes.
  let fresh = null;
  const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
  const section = (e) => {
    const s = el('section'); const ul = el('ul');
    ul.append(...e.changes.map((c) => el('li', c)));
    s.append(el('h3', `${e.version} · ${e.title}`), el('div', e.version === version ? `${e.date} · installed` : e.date, 'muted small'), ul);
    return s;
  };
  /** The offered version's notes from the feed (as text, never markup), or what changed in the installed one and before. */
  function showNotes() {
    const notes = $('update-notes');
    $('update-title').textContent = fresh ? `Updated to ${version}` : 'App updates';
    if (available && !fresh) {
      const s = el('section');
      s.append(el('h3', `What's new in ${available.version}`), el('div', available.notes || 'No notes for this version.', 'text'));
      notes.replaceChildren(s);
    } else notes.replaceChildren(...(fresh ?? CHANGELOG.filter((e) => !version || !isNewer(e.version, version))).map(section));
  }
  /**
   * The app's own version, once at start. `updated`: the installer started it after an update. What changed since the
   * version this PC last saw then opens by itself, once; a first install only remembers its version.
   */
  function installed(v, updated) {
    version = v;
    let seen = null;
    try { seen = storage.getItem(SEEN); storage.setItem(SEEN, v); } catch { /* no storage: only the installer's word counts */ }
    if (seen !== v && (updated || (seen && isNewer(v, seen)))) {
      const list = CHANGELOG.filter((e) => !isNewer(e.version, v) && (seen ? isNewer(e.version, seen) : e.version === v));
      if (list.length) { fresh = list; $('update-status').textContent = "Here's what changed."; }
    }
    showNotes();
    if (fresh) { refresh(); $('update-dialog').showModal(); }
  }
  function refresh() {
    $('update-install').hidden = !available || !!fresh;
    $('update-install').disabled = busy || checking || isRunning();
    $('update-check').disabled = busy || checking;
    $('update-close').disabled = busy;
    $('update-running').hidden = !isRunning();
    $('update-btn').textContent = available ? `Update ${available.version}` : 'Updates';
  }
  async function check() {
    if (busy || checking) return;
    checking = true; refresh();
    if (!fresh) $('update-status').textContent = 'Checking for updates…';
    try {
      available = await invoke('check_update');
      if (!fresh) $('update-status').textContent = available ? `Version ${available.version} is available.` : 'You have the latest version.';
    } catch (e) {
      // Do not offer stale metadata after a failed check. The installed app continues working offline.
      available = null;
      if (!fresh) $('update-status').textContent = `Unable to check for updates. Try again later. ${String(e)}`;
    } finally { checking = false; showNotes(); refresh(); }
  }
  $('update-btn').addEventListener('click', () => { refresh(); $('update-dialog').showModal(); check(); });
  $('update-check').addEventListener('click', () => { fresh = null; check(); });
  $('update-dialog').addEventListener('close', () => { fresh = null; showNotes(); });
  $('update-close').addEventListener('click', () => $('update-dialog').close());
  $('update-dialog').addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
  $('update-install').addEventListener('click', async () => {
    if (!available || busy || checking || isRunning()) return;
    busy = true; setBusy(true); refresh();
    $('update-status').textContent = 'Downloading and verifying update…';
    try {
      await invoke('install_update');
      $('update-status').textContent = 'Starting the installer…';
    } catch (e) {
      $('update-status').textContent = `Update not installed: ${String(e)}`;
    } finally { busy = false; setBusy(false); refresh(); }
  });
  listen('update-progress', ({ payload: { downloaded, total } }) => {
    if (!busy) return;
    $('update-status').textContent = total
      ? `Downloading update… ${Math.min(100, Math.round(downloaded * 100 / total))}%`
      : `Downloading update… ${(downloaded / 1048576).toFixed(1)} MB`;
  }).catch(() => {});
  check();
  return { check, refresh, installed };
}
