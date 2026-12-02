> Extracted from the PUG project. References to its web console, server shadow service, roles and database describe the original integration, which is not included here. See [README](../README.md) for standalone setup.

# Smart Observer test kit (Phase 0)

This kit answers the open questions (gates G1–G7) in [SMART_OBSERVER_FEASIBILITY.md](SMART_OBSERVER_FEASIBILITY.md) §16
with real data, before any director code is written. It has three commands:

| Command | What it does |
|---|---|
| `record` | Subscribes to live-events for one match and saves **every event verbatim** with its local receipt time. Also polls the broadcast's `/sync` every 5 s. Prints the `playcast` line for the observer client. |
| `probe` | Logs the observer client's console with timestamps. Sends typed commands to it (netcon), records your marks, and walks `spec_player 0…12`. |
| `analyze` | Turns a recording (plus the probe log and optional clock anchors) into a report: did data arrive, event names, timing, player slots, kills, objectives, combat log, and the lead of telemetry over the observer picture. |

**What it does not do:** it never injects into, reads the memory of, or modifies the game. It only reads the public, delayed broadcast
(the same data as the Watch tab) and uses the developer console of the observer's own Deadlock client. The observer account must not be
one of the players, and nothing the kit shows goes to players during a match.

**Privacy:** recordings and probe logs contain Steam IDs, names and the match's broadcast URL. They go to `recordings/` (git-ignored).
Share them privately with whoever analyses them, and delete them when done.

---

## 1. One-time setup (observer PC)

1. Node 22 or newer, this repo cloned, `npm ci` at the repo root.
2. live-events running locally:

   ```powershell
   docker compose --profile live up -d live-events
   ```

   Then set `LIVE_EVENTS_URL=http://localhost:3000` in `.env` (the kit reads the repo's `.env`). Optional: `DEADLOCK_API_KEY` for a
   higher `/live/url` quota (about 6 lookups per hour without a key).
3. Deadlock launch options (Steam → Deadlock → Properties → Launch options):

   ```
   -insecure -condebug -netconport 2121 +con_enable 1
   ```

   - `-condebug` writes the console to a log file, usually
     `C:\Program Files (x86)\Steam\steamapps\common\Deadlock\game\citadel\console.log`. Search for `console.log` under the Deadlock
     folder if it isn't there.
   - `-netconport 2121` opens a plain-text console on TCP 2121, but retail Deadlock opens it only together with `-insecure`
     (gate G3: no console without it in two tries; with it, the console opened, November 2026). `-insecure` turns VAC off for that
     session, so the account can still watch broadcasts but can't play: use an observer account, and take `-insecure` out before
     playing on it. Without `-insecure`, or if the probe can't connect, use `--tail` mode (below) and the keybind fallback (§6).
   - If Windows Firewall asks about Deadlock listening on a port, choose **cancel/deny**. The probe connects from the same PC, which the
     firewall doesn't block, and netcon has no password.
4. Sync the clock on every PC whose times you'll compare: Settings → Time & language → Date & time → **Sync now**.

Run the commands from the repo root. With `npm run observer`, relative paths (`recordings/…`) are always relative to the repo root, even
if you start npm in a subfolder. If `npm run` gives you trouble, `cd apps/server` and use `npx tsx src/observer/cli.ts <command> …`
instead; relative paths are then relative to `apps/server`.

---

## 2. Dry run today on a public match (G3, G4, G7, and the kit itself)

No lobby needed.

1. Start Deadlock with the launch options above. In one terminal, start the probe:

   ```powershell
   npm run observer -- probe --port 2121
   ```

   If it keeps printing "nothing listening on 127.0.0.1:2121", netcon isn't available. Quit (`:quit`) and use the log instead:

   ```powershell
   npm run observer -- probe --tail "C:\Program Files (x86)\Steam\steamapps\common\Deadlock\game\citadel\console.log"
   ```

2. **G3:** type `echo probe-ok` in the probe. If `probe-ok` comes back, netcon accepts commands (it did with `-insecure`, November
   2026). (Tail mode is read-only, so G3 is not met there; type the remaining commands in the game console instead.)
3. In Deadlock, open the Watch tab and start watching a live match. The probe highlights any broadcast URL the client prints (the engine has
   a `Set playcast URL %s` message). If one shows up, record that match in a second terminal:

   ```powershell
   npm run observer -- record --broadcast-url "<the URL the probe printed>"
   ```

4. **G4:** in the probe, run `:walk 0 12 4`. It sends `spec_player 0` … `spec_player 12`, one every 4 s. After each step, type what the
   screen shows, e.g. `:mark slot3=Haze`. Also try `spec_player <player name>`, `spec_next`, `spec_prev` and `spec_mode 1`, and watch the
   console for errors.
5. **G7:** type `spec_autodirector 0`, watch for a minute, then `spec_autodirector 1` and watch for two minutes. Mark what happened:
   `:mark autodirector=moves on its own` or `:mark autodirector=nothing`.
6. Optional, for G5 practice: type `tv_debug 1`. If the console starts printing lines like `Tick: 12345. playcast: Play delta Fragment`,
   the probe says so and `analyze` can measure the lead automatically. Also press **Enter** in the probe whenever a kill appears on screen.
7. Stop the recorder with Ctrl+C (the file stays readable), quit the probe with `:quit`, then analyse:

   ```powershell
   npm run observer -- analyze recordings/<recording>.ndjson.gz --probe recordings/<probe>.ndjson --out recordings/dryrun-report.txt
   ```

---

## 3. Test day: a real custom match (G1, G2, G5, G6)

People: 12 players in a custom lobby, one **observer PC** (not a player), and ideally one more person as a lobby spectator. Before the match,
everyone whose screen gives an anchor syncs their clock (§1.4).

1. **Before the match:** start Deadlock on the observer PC and the probe (as in §2.1). Leave the observer client at the main menu.
2. **When the match starts,** get its Deadlock match ID (from this site's match page, or the lobby callback) and start recording:

   ```powershell
   npm run observer -- record --match <match id>
   ```

   It asks deadlock-api for the broadcast URL **once**, prints the result (this is the G1 evidence either way), then streams from
   live-events. If no URL comes back, it falls back to live-events' own lookup for that match ID.
3. **G2:** copy the printed `playcast "…"` line into the observer client's console (or type it into the probe if netcon works). Note whether
   the match appears and roughly how long it takes: `:mark playcast started`.
4. **G5, every few minutes:** press **Enter** in the probe when a kill (preferably an isolated one) appears on the observer screen. If
   `tv_debug 1` produced tick lines in the dry run, turn it on here too.
5. **G5 anchors from real time:** a player or lobby spectator writes down the exact wall time at three in-game clock moments, e.g.
   `5:00 at 20:15:03`, `10:00 at …`, `15:00 at …`. A phone stopwatch synced to time.is is fine; ±1 s is enough. If someone screen-records
   with a clock overlay, that's even better.
6. **G4 in a real lobby:** once mid-game, run `:walk 0 12 4` again and mark who each slot shows.
7. **When the match ends,** the recorder stops by itself on the `end` event. Quit the probe with `:quit`.
8. Analyse, adding one `--anchor` per written-down moment (`name@<ISO time with timezone>=<game clock>`):

   ```powershell
   npm run observer -- analyze recordings/match-<id>-<stamp>.ndjson.gz --probe recordings/probe-<stamp>.ndjson --anchor "lobby@2026-11-26T20:15:03+06:00=5:00" --anchor "lobby@2026-11-26T20:20:04+06:00=10:00" --out recordings/report-<id>.txt
   ```

Repeat in a second match to check that the lead doesn't drift between matches.

**Matches started by the site:** set `LIVE_RECORD_DIR=./recordings` on the server and every match it tracks is also recorded
(`match-<deadlock id>-<stamp>.ndjson.gz`), with no separate `record` command. That run has no `/sync` polls or `playcast` line.

---

## 4. Reading the report

| Gate | Passes when | If it fails |
|---|---|---|
| G1 | `record` printed a broadcast URL for the custom match, and the report shows events, all players and kills | No live auto-direction for private lobbies (feasibility §8, §15) |
| G2 | The observer client played the `playcast` URL | Observer has to use a lobby slot (Path B, feasibility §5) |
| G3 | `echo probe-ok` came back through netcon and `spec_player` changed the view. **Passed with `-insecure` (November 2026, one PC):** the console answered `echo`, and `spec_player 1` moved the camera (to a hero whose entity index and `player_slot` were both 1, see G4) | Keybind/cfg fallback (§6) |
| G4 | Each `spec_player n` showed the hero whose player controller has entity index n (the default `entity` targeting); for `:target topbar`, each `citadel_spectate_topbar_player n` (numpad n, §6) showed the player with `player_slot` n (or consistently n±1). **`spec_player` checked on one match (November 2026):** 12 switches over 7 numbers, matched to the hero models in the game's log, each showed the entity index, not the `player_slot`. The top bar order is unverified | Use `spec_player <name>` if names work |
| G5 | Lead median > 0 s, p10 > 0 s, and drift close to 0 s/min | Telemetry can't drive this client in time; reconsider the sync design |
| G6 | `combat_log_entry` count > 0 | Ability-use and Rejuvenator features stay 🔬 |
| G7 | The camera moved on its own with `spec_autodirector 1` | No built-in baseline to compare against |

How the timing numbers are computed:

- **Lead from tick lines** (best): for each `Tick: N … playcast` line, the time the client printed it minus the time the recorder received
  tick N. It assumes both use the same broadcast tick numbering, which is unverified.
- **Kill marks:** your Enter press minus the receipt time of the nearest kill (±30 s, change with `--window`). This includes your reaction time
  (about +0.3 to +1 s). Mark isolated kills, because teamfights make the nearest kill ambiguous.
- **Anchors:** anchor wall time minus the receipt time of the same game clock. A real-time source gives about −D (how far the broadcast
  lags the real game); the observer client gives about +L.
- **`/sync` fields** are printed raw (min/median/max) and not interpreted. What `rtdelay` and `rcvage` mean for Deadlock isn't documented.

The report also lists every event name with its count, the objective entities (type, team, lane, max health, position), and the hero
position bounds, which is what map calibration needs.

---

## 5. What to send back

`recordings/report-<id>.txt` plus, **privately**, the `.ndjson.gz` recording and the `probe-*.ndjson` log, and the anchor notes. Also say:
whether the observer was a lobby spectator, playcast, or both; the observer PC's clock source; and anything odd you saw on screen.

The same recording also drives the director in shadow mode: `npm run observer -- replay recordings/<recording>.ndjson.gz` (see
[OBSERVER.md](OBSERVER.md)). Its default profile is untuned, so its numbers only become meaningful once real recordings have been used
to tune it. To let the director drive the observer client's camera, double-click `observer.cmd` at the repo root (or run
`npm run observer -- start`); it also checks G3 for you, and can follow the matches the client spectates by reading the game's
`-condebug` log ([OBSERVER.md](OBSERVER.md) §7).

---

## 6. Keybind fallback (if netcon doesn't work)

Without `-insecure`, Deadlock opened no netcon port in two tries (gate G3). Public reports (November 2026) explain why: in the
retail build, netcon, VConsole2 (`-vconport`) and `-concommandpipe` all open only with `-insecure` (`-tools` crashes at start).
A third try with `-insecure`, on a second account, confirmed it: the console opened and moved the camera, and the Watch tab
still played a broadcast. `-insecure` turns VAC off, and (public reports) Deadlock tells an insecure client to restart before it
joins a secure server, so such an observer very probably can't take a lobby's spectator slot. That's still untried. When the
account has to stay secure (a lobby slot, or an account that also plays), use the fallback: run the spectator as a dry run,
which prints each cut, and make the cut with one numpad key.

1. Write the binds into Deadlock's cfg folder (`game/citadel/cfg`, found through Steam). `observer start` offers this when you
   choose the dry run; or run it yourself:

   ```
   npm run observer -- keybinds            (shows the keys and whether the files are there)
   npm run observer -- keybinds --write    (writes observer.cfg, observer_off.cfg and observer_cut.cfg)
   ```

   It never replaces a cfg of the same name that it didn't write, unless you add `--force`.
2. In the game's console (F7 here), type `exec observer` once. The binds stay in your key settings, which Steam Cloud syncs,
   until you type `exec observer_off`.
3. Start the spectator as a dry run (`observer start`, "Go on without the game"), and say where you watch: the broadcast
   (the Watch tab, or `playcast` in the console) or a lobby spectator slot. Each cut prints like
   `DRY RUN, not sent: citadel_spectate_topbar_player 7   → press numpad + (or numpad 7)`.
   - Watch through the broadcast. A lobby spectator slot runs ahead of the broadcast the telemetry comes from (about 33 s
     ahead of its newest tick on the one match measured), so each cut would come after the action: the spectator holds them
     all (`HOLDING (late)`) and says why. It also holds while the telemetry is behind where the broadcast starts a viewer,
     with the gap in seconds, until live-events catches up. `:status` shows the gap.
   - **numpad +** runs `exec observer_cut`. The dry run rewrites `observer_cut.cfg` with each cut, so the same key always
     makes the director's latest cut, with any targeting (`entity`, the default, `topbar` or `name`). It's reset to "no cut yet" when
     a run starts and ends, and while the spectator holds, so it never holds a cut from another match, from a match this PC
     plays in, or one that would come late.
   - The top bar keys: numpad 1–9 are the top bar's heroes 1–9 (left to right), numpad 0 is 10, numpad . is 11 and
     numpad Enter is 12 (`citadel_spectate_topbar_player n`, the command the game's own spectator keys use).
4. **The top bar order with the keys:** type `:roster` in the spectator to list each hero's entity index and `player_slot`,
   press numpad 1 to Enter in the game, and note who each shows. Numpad n showing slot n means `:target topbar` works; always
   one off means `:target topbar` with `:offset 1` or `:offset -1`; no pattern means keep the default `entity` (or `name`),
   with numpad + for every cut.

The key names (`KP_1` … `KP_9`, `KP_0`, `KP_ENTER`, `KP_PLUS`, `KP_DEL`/`KP_DECIMAL`) are the ones in Deadlock's own
`inputsystem.dll`. CS:GO's `KP_END`-style names aren't there. Deadlock's default binds leave the numpad free.
Unverified until tried in the game: that `exec` reads `observer_cut.cfg` again on each press (one community tool,
gustavijavi/deadlock-director, reports that it does), and which of `KP_DEL`/`KP_DECIMAL` is the numpad's "." (both are bound).

A program could press numpad + itself (Windows `SendInput`, with the game window in front). That isn't built: Steam's
Subscriber Agreement (section 4.C, "Automation") bans scripts, bots and macros used with Steam content, and Valve has said
nothing about spectator tools either way. It's a decision for whoever owns the observer account, not a default.

The probe in `--tail` mode still records marks and Enter presses with timestamps, so timing measurements work without netcon.

---

## 7. Troubleshooting

| Symptom | Meaning |
|---|---|
| `record`: `429` on the broadcast lookup | deadlock-api quota. Wait, or add `DEADLOCK_API_KEY`. Don't retry in a loop |
| `record`: `live-events answered 404` / repeated reconnects | No broadcast for that match yet, or none at all (G1). The recorder keeps retrying with backoff (`--max-reconnects`) |
| `record`: connected but "waiting for events" for minutes | live-events waits for the broadcast to start; the first data arrives after the broadcast delay |
| `probe`: "nothing listening on 127.0.0.1:2121" | netcon isn't open. Check that the launch options have both `-insecure` and `-netconport 2121`, otherwise use `--tail` |
| `analyze`: "TRUNCATED" | The recorder was killed. Everything up to its last flush (every 3 s) is still included |
| Report says "past tense" event names | live-events changed its naming; tell the developer (the app accepts both) |

---

## Files

`src/observer/` (`cli.ts`, `record.ts`, `probe.ts`, `analyze.ts`; the director files are listed in [OBSERVER.md](OBSERVER.md)),
`src/live/recording.ts` (file format),
`src/live/sse.ts` (shared SSE reader), tests in `test/observer.test.ts`.

Recording format (`dbd-live-recording/1`): gzipped NDJSON, one `{"t": <receipt ms>, "e": "<event>", "d": <data>}` per line. Lines whose
`e` starts with `_` are recorder notes: `_meta` (first), `_sync`, `_reconnect`, `_end`.
