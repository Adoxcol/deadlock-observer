// Release checks never interrupt a match. Only an explicit click installs a signed update.
export function mountUpdater({ invoke, listen, isRunning, setBusy, document }) {
  const $ = (id) => document.getElementById(id);
  let available = null;
  let busy = false;
  let checking = false;
  function refresh() {
    $('update-install').hidden = !available;
    $('update-install').disabled = busy || checking || isRunning();
    $('update-check').disabled = busy || checking;
    $('update-close').disabled = busy;
    $('update-running').hidden = !isRunning();
    $('update-btn').textContent = available ? `Update ${available.version}` : 'Updates';
  }
  async function check() {
    if (busy || checking) return;
    checking = true; refresh();
    $('update-status').textContent = 'Checking for updates…';
    try {
      available = await invoke('check_update');
      $('update-status').textContent = available ? `Version ${available.version} is available.` : 'You have the latest version.';
      $('update-notes').textContent = available?.notes ?? '';
    } catch (e) {
      // Do not offer stale metadata after a failed check. The installed app continues working offline.
      available = null;
      $('update-notes').textContent = '';
      $('update-status').textContent = `Unable to check for updates. Try again later. ${String(e)}`;
    } finally { checking = false; refresh(); }
  }
  $('update-btn').addEventListener('click', () => { refresh(); $('update-dialog').showModal(); check(); });
  $('update-check').addEventListener('click', check);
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
  return { check, refresh };
}
