# Castlock

Standalone automatic spectator for Deadlock (called Deadlock Observer up to v0.1.9). Runs on the spectator PC, consumes live-events telemetry and directs the game camera. No PUG server, PostgreSQL, Redis, Discord or website is required.

## Setup

Install Node.js 22.12 or newer, Docker (for local live-events), and Deadlock through Steam. Then run:

```powershell
npm ci
npm run observer -- start
```

On Windows, double-click `observer.cmd` for the guided launcher. It checks the game and live-events, offers setup, and follows the client's spectated matches. Optional API configuration is documented in `.env.example`; copy it to `.env` if needed. Settings are saved to `observer-settings.json` in this repository. Keep API keys, settings, game logs and recordings private.

## Desktop app (Windows)

The same launcher in a window, for staff who'd rather not use a terminal. It needs no Node.js, Docker or repository: the app folder holds `Castlock.exe` (a small Tauri window), `observer.exe` (the observer packed with Node.js) and `live-events.exe` (a Windows build of deadlock-api's live-events). The observer starts live-events and the download-ahead proxy itself, on this PC only.

To use it, unzip `castlock-<version>-windows-x64.zip`, keep its files together, and run `Castlock.exe`. Press Start and answer its questions. Then the control room opens in a second window. The programs aren't signed, so SmartScreen may ask before the first start.

For phone controls, open **Set up > Invite a helper** in the PC control room and press **Create invite link**. Your crew scan the QR code or open the link, type a name and wait; you press **Let them control** or **Watch only**. They install nothing. One person controls the camera at a time, and using a camera control on the PC takes it back. Invites last 30 minutes, and access resets each match. Internet links are experimental: they use Cloudflare Quick Tunnels, with no uptime guarantee. On a trusted Wi-Fi you can share without Cloudflare instead.

Its data is in `%APPDATA%\com.deadlockpugs.observer`: `observer-settings.json`, `recordings/`, `live-events.log`, and `app.json` with the deadlock-api key. The key is typed in the app's API key dialog and kept in that user's own data folder; it is never part of the app's files, so a shared zip carries nobody's key. **Menu > Data folder** in the app opens it.

If Deadlock or the observer crashes, press **Menu > Crash report** in the app. It saves one zip in Downloads with Deadlock's log, its newest crash files and the observer's logs. Nothing is sent. The API key and invite links are taken out of the logs, but crash files can hold personal details, so share the zip privately.

To build it (maintainers), with Node.js and Rust:

```powershell
git clone https://github.com/deadlock-api/deadlock-api ..\deadlock-api
node app/live-events/build.mjs ..\deadlock-api
node app/scripts/package.mjs
```

For a Windows setup installer, run `node app/scripts/setup.mjs` with NSIS 3 installed (or pass `--makensis <path>`).
It creates `app/dist/Castlock-<version>-Setup.exe`, installs for the current user, and adds desktop and Start
menu shortcuts plus an uninstaller. Over a copy from when the app was called Deadlock Observer, it replaces the old
program and shortcuts. Settings and recordings in AppData are retained on uninstall. The installer needs
Microsoft Edge WebView2 already installed. `--skip-build` packages an already-built portable folder.

Starting with v0.1.2, **Updates** checks GitHub on startup and every six hours. When a newer version is available,
choose **Update and restart** after stopping the observer. The download is signature-verified, installed into the
current app folder, and restarted with settings and recordings intact. v0.1.1 needs one manual installation of
v0.1.2 to gain this feature. The offer lists what is new, the app opens on what changed after updating (from v0.1.4), and
**Updates** shows it again any time. Offline checks do not prevent the observer from running.

Release maintainers: first add the version to `app/ui/changelog.js` (plain words; the app and the update feed both show it,
and `setup.mjs` refuses a version without an entry). `setup.mjs` also signs the installer and writes `latest.json`. Keep the existing signing key
outside the repository at `%USERPROFILE%\.deadlock-observer-signing\updater.key`, or set
`TAURI_SIGNING_PRIVATE_KEY_PATH` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for an encrypted key). Back up that key
securely; replacing it prevents existing apps from verifying future updates. Never commit or upload the private key.
Upload the setup executable, its `.sig`, and `latest.json` to each stable `v<version>` GitHub release, alongside the
portable ZIP and checksums. Mark the release latest only when all assets are uploaded. Verify the signature with
`OBSERVER_TEST_INSTALLER` set to the executable's absolute path and `cargo test --manifest-path app/src-tauri/Cargo.toml -- --ignored`.

`build.mjs` patches that checkout for Windows (`patch.mjs`) and copies `live-events.exe` and deadlock-api's licence into `app/build/`. It also needs `protoc` (or `PROTOC` set to it), and deadlock-api asks for Rust 1.93 or newer (`--old-rust` patches the one line that needs it). `package.mjs` makes `observer.exe` (`bundle-observer.mjs`, Node's single executable applications), builds the window (`cargo build --release` in `app/src-tauri`), and puts everything, with the licences, into `app/dist/Castlock/` and a zip. `--live-events <file>` takes another `live-events.exe`; `--no-zip` skips the zip. Build outputs are not committed. See the [observer guide](docs/OBSERVER.md#desktop-app) for what the window does and how it is kept apart from the spectator.

## Commands

```powershell
npm run observer -- --help
npm run observer -- replay recordings/<file>.ndjson.gz
npm run observer -- spectate --match <id> --port 2121
npm run observer -- fetchtest
npm run observer -- ahead
```

**Set up OBS** in the control room adds a match scene with Deadlock and the overlay, a replay scene and clip saving to the OBS on your PC, and leaves your own scenes as they are. It has been tried with a real OBS, not yet with Deadlock running or during a stream.

With OBS's WebSocket server and replay buffer on, the control room can save a clip of each fight the camera showed, play it on stream as a replay, also with its Team fight scene after it (**Fight replay**), or several in a row as a reel (**Top plays** picks the match's best), and switch scenes ([how](docs/OBSERVER.md#obs-fight-clips-and-scenes)). Clips have been saved during a live match. Replays and the reel are tested with a real OBS that wasn't streaming, not yet during a live match. Replay titles and their transition have not been tried in a real OBS yet. **Test everything** looks at the game, OBS, the overlay and clips, and says how to fix what isn't ready.

A stream overlay (team bar, player card, kill feed, minimap, objective and item pop-ups, a recap after each fight) runs as a browser source in OBS, timed to the picture so it doesn't spoil the match ([how](docs/OBSERVER.md#stream-overlay)). The same source has full-screen scenes: Starting soon and Break with a countdown, the casters with spaces for their webcams, the match-up, key players, a game's result, its turning points, one team fight in detail, everyone's builds, two builds side by side, when one player bought each item, its MVP and the series winner. The souls lead, two players side by side and one player's build can show over the live match. They work between matches too, and you confirm each winner. An **automatic show** can run them in order, from Starting soon to the series winner, asking before each change if you like; it has been tried on a recorded match, not yet a live one. The overlay has been shown in a real OBS on a made-up match, not yet during a live one.

A **caster page** gives whoever is casting facts to talk about and every player's numbers, timed to the picture too ([how](docs/OBSERVER.md#stream-overlay)). It has been tried on recorded matches, not yet a live one.

`observer-fetchtest.cmd` diagnoses broadcast download speed. The guided launcher supports download-ahead, camera framing and lookahead planning. See the [observer guide](docs/OBSERVER.md) and [recording/test kit](docs/OBSERVER_TEST_KIT.md) for options and verification limits. Camera features marked unverified still need testing on a live client; extraction does not change those guarantees.

## Development

```powershell
npm run typecheck
npm test
npm run build
```

After building, `npm start` runs the guided launcher; `node dist/observer/cli.js --help` lists other commands. Tests use synthetic data and local test servers; they do not need the PUG application or a database.

`src/observer/` contains the director, planner, camera controls, launcher and CLI. `src/live/` contains local telemetry parsing, SSE and recording utilities. There are no imports or workspace links back to the PUG repository. The web shadow service and PUG access controls are outside this application.

## Origin and migration

Extracted from `Adoxcol/deadlock-bd-pug`, branch `observer-download-ahead`, commit `ea15571cd0a258420c4781f931b4e985edf12983`. This includes all four observer commits ahead of main at extraction. Original MIT copyright is preserved in [LICENSE](LICENSE). The original repository retains its history and website shadow observer; future standalone spectator changes belong here. Protocol names such as `dbd-live-recording/1` remain compatible with existing recordings.

Existing local settings and recordings are not copied automatically. Copy your own `observer-settings.json`, observer values from `.env`, and `recordings/` here to reuse them; never commit them. No historical PUG data or credentials are included.
