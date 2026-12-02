# Deadlock Observer

Standalone automatic spectator for Deadlock. Runs on the spectator PC, consumes live-events telemetry and directs the game camera. No PUG server, PostgreSQL, Redis, Discord or website is required.

## Setup

Install Node.js 22.12 or newer, Docker (for local live-events), and Deadlock through Steam. Then run:

```powershell
npm ci
npm run observer -- start
```

On Windows, double-click `observer.cmd` for the guided launcher. It checks the game and live-events, offers setup, and follows the client's spectated matches. Optional API configuration is documented in `.env.example`; copy it to `.env` if needed. Settings are saved to `observer-settings.json` in this repository. Keep API keys, settings, game logs and recordings private.

## Commands

```powershell
npm run observer -- --help
npm run observer -- replay recordings/<file>.ndjson.gz
npm run observer -- spectate --match <id> --port 2121
npm run observer -- fetchtest
npm run observer -- ahead
```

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
