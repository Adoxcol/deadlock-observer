# Renaming the app: plan

Status: the app is renamed to **Castlock** in v0.2.0 (2026-12-29). The GitHub repository keeps its name.

## The name

| Name | Found in use | Verdict |
|---|---|---|
| Nightreel | Two App Store apps ("NightReel - AI Movie Picks", "Nightreel – Watchlist Tracker"), one also on Google Play; several video and film projects on GitHub; the GitHub name; .com, .app, .tv and .live | Crowded, and all of it about video |
| Soulcast | A game on Steam, and a US trademark application (79368500) for game software | Avoid |
| Unseen Hand | 12 small GitHub projects; no app or Steam game of that exact name found. "Unseen" is a game studio with its own trademarks | Usable |
| Castlock | A Polish door company (castlock.com is registered); a few tiny GitHub projects, two of them AI video tools; no App Store app or Steam game; .gg, .app, .tv and the GitHub name look free | Usable |
| Thirteenth Player | Nothing found; .com, .gg and the GitHub name look free | Clear |
| Killcue | Nothing found; .com, .gg and the GitHub name look free | Clear |
| Nightbooth | Only nightbooth.com is registered | Clear, but could be taken for a photo booth |
| Hexreel | A studio that makes casino slot games | Avoid |
| Patroncast | Nothing except patroncast.com being registered | Clear, but sounds like Patreon |

These are web, store and GitHub searches, not a legal trademark check.

## What people would see

1. The next version arrives through the normal Update button, and the app reopens under the new name.
2. Settings, recordings, the API key and the overlay links in OBS stay as they are.
3. The desktop and Start menu shortcuts are replaced. A shortcut pinned to the taskbar has to be pinned again.
4. The program folder keeps its old name on PCs that already have the app. New installs use the new name.

## What changes

| Where | Change |
|---|---|
| `app/src-tauri/tauri.conf.json` | `productName` and the window title |
| `app/src-tauri/src/main.rs` | Control room window title, first log line |
| `app/ui/index.html`, `web/control/index.html` | Page titles and the hidden heading |
| `app/scripts/package.mjs`, `setup.mjs`, `update-manifest.mjs` | Program, folder, zip and setup file names; notices and README |
| `app/scripts/setup.nsi` | Name, program, shortcuts, default folder, the name in Windows' app list; the clean-up below |
| `src/observer/report.ts` | Crash report heading and file name |
| `test/app.updater.test.ts` | The setup file's address |
| `README.md`, `docs/OBSERVER.md`, `AGENTS.md`, `app/ui/changelog.js` | The name, and a changelog line saying the app was renamed |

## What must not change

- `identifier` (`com.deadlockpugs.observer`): it decides the folder that holds settings, recordings and the API key.
- The updater's public key, and the private key's place outside the repository.
- `HKCU\Software\DeadlockPugs\Observer`: setup finds the existing install through it.
- The names `observer.exe` and `live-events.exe`, and the overlay's address and key.

## Clean-up in setup

An installed app starts the new setup with its own folder as the target, so the new program lands beside the old one.
After copying the files, setup has to:

- delete `Deadlock Observer.exe` from the install folder;
- delete the old desktop shortcut and Start menu folder;
- keep the one entry in Windows' app list (`Uninstall\DeadlockObserver`) and show the new name in it;
- start the new program after an update (`--updated`).

The uninstaller removes both old and new names.

## The GitHub repository

Renaming it is optional. GitHub forwards old addresses: checked on another renamed repository, whose old
`releases/latest/download/...` address still delivers the file. Two rules if it's renamed:

- never create a new repository called `deadlock-observer` on the account, because that ends the forwarding;
- publish the renamed app first, with the updater's address unchanged, and rename the repository afterwards.

## Order

1. Choose the name; look it up in the USPTO and WIPO trademark databases.
2. Make the changes on a new branch, with tests for the file names, the clean-up and the unchanged `identifier`.
3. Build the setup file and update a real v0.1.9 install with it. Check that settings, recordings and the API key are
   still there, that only the new shortcuts exist, and that uninstalling leaves nothing but the data folder.
4. Release it as v0.2.0, together with the "Souls lead" fix.
5. Rename the GitHub repository, if wanted, and check that an older install still finds updates.
6. Redo the showcase film, cover, stills and post with the new name, then post.

## Checked

- The setup file over v0.1.9, hand-run and as an update, with its folders, shortcuts and registry keys moved into a test
  folder: the old program and shortcuts go, the install folder stays, one entry is left in the app list, and the
  uninstaller removes both names. A fresh install goes to a Castlock folder.
- The setup file's signature, against the key in the app.

## Not checked yet

- Updating a real v0.1.9 install with the Update button, and that settings, recordings and the API key are still there.
- That the app's own updater follows GitHub's forwarding (step 5). It was checked with curl only.
- Castlock in the USPTO and WIPO trademark databases (step 1).
