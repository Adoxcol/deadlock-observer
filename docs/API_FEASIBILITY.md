> Extracted from the PUG project. References to its web console, server shadow service, roles and database describe the original integration, which is not included here. See [README](../README.md) for standalone setup.

# API Feasibility — Deadlock PUG Platform

_Researched 2026-10-30. Method: source inspection of `github.com/deadlock-api/deadlock-api` (MIT, monorepo: `api/`, `live-events/`, `workers/`).
`api.deadlock-api.com` and `deadlocklabs.gg` were **not reachable from the research sandbox** (egress blocked), so hosted
behaviour was not exercised live. Everything marked "Confirmed (source)" is verified from the published code/docs, not from a live call._

Legend: ✅ Confirmed (source) · ⚠️ Unverified / conditional · ❌ Unsupported

## 1. Identifier glossary — do not confuse these

| Identifier | Origin | Format | Resolves to Match ID? |
|---|---|---|---|
| **Party ID** | Deadlock Game Coordinator party (private lobby is a party with `is_private_lobby=true`) | u64 | ⚠️ Only via `GET /v1/matches/custom/{party_id}/match-id`, which reads a Redis key populated **only for parties the deadlock-api bot created** (`POST /v1/matches/custom/create`) |
| **Party code** | Short join code shown in-game for a party | short alphanumeric string | ❌ No public lookup endpoint |
| **Lobby ID** | GC lobby (the server session once a match is starting) | u64 | ⚠️ Returned *alongside* a match by `/v1/matches/{match_id}/live/url` and active-match data; **no endpoint accepts a lobby ID as input** |
| **Match ID** | Assigned when the game starts | u64 | It *is* the canonical key for metadata, live URL, live events |
| **Draft room code** | Our app / Deadlock Labs / others | provider-specific | Unrelated to the game |

**Conclusion: an existing private custom lobby created in-game by a player cannot be tracked using only its lobby ID or party code.**
Tracking is reliable when either (a) the lobby is created through deadlock-api's bot (we get `party_id` + callback with match ID), or
(b) a moderator supplies the Match ID (visible in-game / post-match).

## 2. Deadlock API (`api.deadlock-api.com`)

| Feature | Status | Endpoint / evidence | Auth | Rate limit (from source) | Recommended approach |
|---|---|---|---|---|---|
| Create custom lobby | ✅ | `POST /v1/matches/custom/create` — bot creates private party, returns `party_id`, `party_code`, optional `callback_secret`. Options: region, game_mode, min_roster_size, randomize_lanes, is_publicly_visible, cheats, duplicate_heroes, `disable_auto_ready`, `callback_url`. Verified 2026-10-31: normal mode accepts min roster 2, 6, 8, 10, 12; **4 returns 500 `Failed to create party`** (a 2v2 must ask for 2) | Optional API key (`X-API-Key`) | 10/h per IP, 100/30min per key, 1000/h global. A 429 carries `Retry-After` and `error.next_request_in` in seconds | **Preferred path.** Offer "Create lobby via Deadlock API" on PUG; store party_id; receive match-start callback (verify `X-Callback-Secret`) |
| Ready / unready / start / leave | ✅ | `POST /v1/matches/custom/{lobby_id}/ready|unready|start|leave` | same | same | Moderator buttons |
| Bot timeout | ✅ limitation | "bot will leave the match 15 minutes after creation" | — | — | Create lobby only once draft completes |
| Party ID → Match ID | ⚠️ | `GET /v1/matches/custom/{party_id}/match-id` reads Redis `{party_id}:match-id` | none | 100/s per IP | Poll after start for API-created parties only; else manual |
| Lobby ID → Match ID | ❌ | no endpoint | — | — | Manual Match ID entry |
| Active match discovery | ⚠️ | `GET /v1/matches/active` — "watch tab, limited to **top 200 matches**"; filter by `account_id(s)` | none | default | Private customs are very unlikely to appear; use only as a best-effort search by linked Steam IDs |
| Match metadata / final stats | ✅ (public matches, verified on lobby match 129343601) ⚠️ (private customs) | `GET /v1/matches/{match_id}/metadata` (`CMsgMatchMetaDataContents`) — requires salts to be known/ingested | none | default | Poll with backoff after match end; if 404 for N hours → "Match data pending" → moderator manual result |
| Player match history | ✅ | `GET /v1/players/{account_id}/match-history` | none | default | Profile enrichment only |
| Live broadcast URL | ✅ | `GET /v1/matches/{match_id}/live/url` returns broadcast URL + `lobby_id` | key optional | anon: 6/h per IP; key: 10/10min, 50/h | Never call per browser; one backend subscription |
| Hero data/assets | ✅ | `GET /v1/assets/heroes` (assets API). Checked 2026-12-08 without `only_active`: 65 heroes, 62 with `images.icon_image_small` (128×128 PNG, `_webp` variant ~10 KB), 61 with `images.icon_hero_card` (280×380, `_webp` ~50 KB), on `assets-bucket.deadlock-api.com` | none | default | Seed hero roster; cache; portraits served by upstream CDN — check licence, fallback to initials. The control room loads them through the spectator at runtime (`portraits.ts`); none are stored |
| Ability and item data/assets | ✅ | `GET /v1/assets/items` (about 7 MB). Checked 2026-12-28: every ability and item ID in two recordings resolved. A hero's four abilities are `items.signature1`–`signature4` in `/v1/assets/heroes`, by class name | none | default | Loaded by the spectator at runtime for the overlay (`portraits.ts`); none are stored |
| Hero bans in public stats | ✅ | `/v1/analytics/hero-ban-stats` | none | default | Not needed for PUG |
| API keys | ✅ | `X-API-Key` header (UUID), via Patreon tier | — | raises limits | Store server-side only (`DEADLOCK_API_KEY`) |

## 3. Live Events (`live-events/`, SSE)

Endpoint: `GET /v1/matches/{match_id}/live/demo/events` (SSE, named events). Input is **Match ID only**. Works by spectating the
GC broadcast → so it is subject to the live/url spectate quota and to whatever the GC allows to be spectated.

| Data | Status | Source |
|---|---|---|
| Match duration / pauses | ✅ | `game_rules_proxy`: `game_start_time`, `game_paused`, `pause_start_tick`, `total_paused_ticks`; each event has `game_time`. Ticks count on through a pause and so does `game_time`, which goes back once play resumes. The match clock is (tick, or `pause_start_tick` while paused, less `total_paused_ticks`) / 64 less `game_start_time`: within 0.031 s of `game_time` outside pauses in recordings of December 2026. Who paused, and a countdown to resuming, were not seen |
| Players (steam_id, name, team) | ✅ | `player_controller` |
| Hero selection | ✅ | `player_controller.hero_id` |
| Hero bans | ✅ | `banned_heroes` event (`banned_hero_ids`) |
| K / D / A, net worth, hero damage | ✅ | `player_controller` |
| Level, last hits, denies, items, abilities with their upgrade tier (0–3), ultimate cooldown end | ✅ (recordings of December 2026) | `player_pawn.level`; `player_controller.last_hits`, `denies`, `upgrades` (item IDs), `ability_upgrades` (`ability_id`, `unlocked`, `tier`), `ultimate_cooldown_end` (on a clock that leaves pauses out: `game_time` + `game_start_time`). An entry with `unlocked` false is a borrowed ability. No cooldown for other abilities or items |
| Max health | ⚠️ | `player_pawn.max_health` lags: health was above it in 23–95 % of a hero's updates in two recordings |
| Who won the Rejuvenator, the Rift or the Soul Urn | ❌ | Not in live-events. The live SQL endpoint has it (below) |
| "Souls" | ⚠️ | net worth is exposed; unspent souls not documented → show net worth, mark souls unavailable |
| Team score | ✅ | `team.score` |
| Objectives | ✅ | `destroyable_building`, `boss_tier2/3`, `mid_boss`, `trooper_barrack_boss` health → infer destruction on `_deleted` / health 0 |
| Kill feed | ✅ | `hero_killed` |
| Item purchases | ✅ inferred | `upgrades` lists the item IDs a hero holds; no event says when one was bought, so it is an ID that wasn't in the update before. In recordings of 162302889 and 148478851 nobody held more than 12, an upgrade's parts left the list as it came, and one purchase was undone 2 s later |
| Match completion | ✅ | `end` event |
| Positions | ✅ | `player_pawn.position` — **competitive-integrity risk**; never forwarded to public clients |
| Spectator delay | ⚠️ | not documented; broadcast is inherently delayed (Source 2 tv_delay). Display "delay unknown" + our own configurable public delay |
| Private custom matches | ⚠️ **Unverified** | depends on whether GC returns a broadcast for private lobbies. Lobby create option `is_publicly_visible` exists — recommend setting it true for tracked PUGs. Must be tested with a real match |
| Hosted vs self-hosted | ✅ | Docker image `ghcr.io/deadlock-api/deadlock-api/live-events:latest`, port 3000, optional `DEADLOCK_API_KEY`. Hosted URL not verified → configure via `LIVE_EVENTS_URL` |

### Live SQL (`GET /v1/matches/demo/live/query`)

SQL over the same public broadcast, as SSE: `query`, and `broadcast_url` (with `match_id` instead it counts against the spectate quota). No key
needed. Limits: 20 requests a minute per IP, 16 streams per client. Filters only, no grouping or ordering. Messages without a `tick` are notes,
such as "Broadcast relay not ready yet". Used by `objectives.ts` for the overlay only. Checked 2026-12-28 on live public matches, and through
`POST /v1/matches/demo/query` (the same tables) on finished matches 148478851, 146497072 and 147640516:

| Data | Status | Source |
|---|---|---|
| Its ticks against live-events | ✅ | The same: 10 of 10 rows on one broadcast. The rows came 2–11 s before live-events' |
| Clock | ✅ | `game_time` is the game's clock less `m_flGameStartTime` (recording of 148478851) |
| Bosses | ✅ | `BossKilledEvent`: `objective_team` lost it. Times match the official results. `entity_killed_class` 5 guardian, 29 walker, 8 Mid-Boss, 28 shrine; **30 base guardian and 31 Patron are inferred** from when and where they fall |
| A match's end | ✅ | The live-events stream sends an `end` event about 40 s after the Patron falls (recordings of 145759954 and 145183388: 40.5 and 40.8 s after its official time). It has no winner |
| Final stats | ✅ | In those two recordings the last kills, deaths and assists were the official ones for all 24 players. Souls differ for some players, by up to 239, always higher: they grow after the Patron falls |
| Rejuvenator | ✅ | `RejuvStatusEvent` `event_type` 4: `user_team` picked up one of the three charges after `killing_team` killed the Mid-Boss, so both teams can get some. 5 (a charge used) and 6 (over) are inferred and unused. `CCitadelGameRulesProxy` has each team's count and expiry, 180 s after the pickup |
| Rift | ✅ | `m_nKothScoringTeam` with a new `m_timeKothScoring`. It keeps the old winner until the next Rift |
| Soul Urn | ⚠️ inferred | `CurrencyChangedEvent` source 33: ten payments in about 2 s to one team, 20–85 s after each urn was picked up; 10 of 10 deliveries in two matches. No event names the winner |

## 4. Deadlock Labs draft (`deadlocklabs.gg/draft-pick/`)

Site unreachable from sandbox; no public documentation of an API, WebSocket, webhook, embed policy or export format was found.
| Capability | Status | Approach |
|---|---|---|
| Public API / WebSocket / webhook | ❌ none documented | Do not reverse-engineer |
| Embedding (iframe) | ⚠️ unknown, assume **not allowed** | "Open Draft" button (new tab) |
| Room identifiers / shareable link | ⚠️ | Store the URL the moderator pastes |
| Export results | ❌ undocumented | Manual import form (picks/bans per team) |

## 5. Open-source projects

| Repo | Licence | Reuse |
|---|---|---|
| zak123/DeadlockDraft | MIT (abandoned → statlocker.gg/draft) | Pattern only: lobby code + WS sync + Steam OpenID. React/Hono — no direct code reuse |
| AzzyDreamer/deadlock-drafting-overlay | **No licence file** → all rights reserved | Do **not** copy code. Idea reused: OBS browser-source overlay → our `/draft/:id/spectate?broadcast=1` |
| deadlock-api/deadlock-api | MIT | Self-host live-events; event schema used for our normalizer |

## 6. End-to-end workflow feasibility

| # | Step | Verdict |
|---|---|---|
| 1 | Moderator creates draft room | **Fully automated** (native) |
| 2 | 12 players join | **Automated** (Discord login; captains act, others watch) |
| 3 | Captains pick/ban | **Automated**, server-authoritative |
| 4 | Spectators watch live | **Automated** (WebSocket) |
| 5 | Draft finishes | **Automated** + Discord notification |
| 6 | Custom match begins | **Semi-automated**: optional lobby via deadlock-api bot (verified endpoint, untested live); else players create it in-game |
| 7 | Moderator enters lobby/Match ID | Match ID ✅; party ID ⚠️ (API-created only); lobby ID ❌ → **moderator intervention** |
| 8 | Connect match to draft | **Automated** once Match ID known (PUG ↔ draft ↔ match FK) |
| 9 | Live stats | ⚠️ **Requires live verification** for private customs; graceful "Live tracking unavailable" state |
| 10 | Match finishes | ✅ via `end` SSE event or callback; else moderator marks complete |
| 11 | Final stats | ⚠️ metadata for private customs unverified → "Match data pending" → moderator manual result (flagged "Manually verified") |
| 12 | Leaderboard updates | **Automated**, idempotent, only for verified results |
| 13 | Discord publishes | **Automated** |

## 7. Actions required before Phase 3
1. Allow `api.deadlock-api.com` (and optionally `deadlocklabs.gg`) in the deployment network.
2. Run one real private custom match: test `/custom/create` → callback → `/metadata` → `/live/url` → live-events SSE. Record results here.
3. Request an API key if spectate quotas are insufficient.

## 8. Observer client console: the picture's tick (gate G5)

_Checked 2026-12-07 on six recorded spectator runs (Watch-tab broadcasts, November–December 2026). Each run has the Deadlock
client's console log (`-condebug`, read through netcon) and the telemetry recording of the same run: the live-events events plus
the broadcast's `/sync` answers. The recordings aren't in the repository, and the analysis scripts were throwaway. In this section
✅ means checked on those logs, not on source code or documentation. Runs are named by match ID: 145183388, 145759954, 146497072,
147518727, 147640516 and 148478851 are the first to sixth runs in OBSERVER.md §7, Tested so far._

| Console line / field | Status | Evidence | Used for |
|---|---|---|---|
| `/sync` `fragment`, `keyframe_interval` | ✅ | Fragment f starts at `tick + (f − fragment) × keyframe_interval × tps` (3 s × 64 = 192 ticks): a residual of 0 on all 1,148 answers over the six recordings | Placing the fragments the client's lines name |
| `[F] Stream buffered fragments falling behind, adjusting target playback rate to R. ( buffered: Xs, Y ticks)` | ✅ | The picture is at the first tick of fragment F + 2, less Y. The same lines are in `console.log` with a whole-second stamp (one real log, December 2026: the `-> Delta Frames` tick carried forward at 1x was 1.0 s from a buffer line 779 s later, with 3 s fragments placed from that start). Checked against the client's own `Stream State` ticks below (0, 2 and −8 ticks off, on three runs). Also checked against the 8 Grey Talon owl model loads that no camera command explains (145759954): each came 0.0–0.1 s from the hero's ultimate cooldown jumping in telemetry. The client prints the line every few tens of ms, and only while its buffer of downloaded broadcast is under about 9 s (575 ticks), when it slows its playback. It prints nothing while it plays at 1x, so runs with healthy playback (146497072, 147640516) have none | The agent's measured picture delay (`sync.ts`, `PLAYBACK_BUFFER_RE`) |
| Playback between buffer lines | ✅ / ⚠️ | ✅ After a line the picture moves at the line's rate for about 0.5 s, then at 1x. That model has a median error of 0.2 s over 64 gaps, and 296.6 s of picture played in 296.7 s across long silent stretches. ⚠️ After a rate of 0.33 or less, the client stood still 3.4–3.6 s without printing, 7 times of 7 (after rates of 0.20–0.32; it didn't after 0.37 or 0.40). **Inferred** from those 7 cases, not documented anywhere | `PLAYBACK_RATE_HOLD_SEC`, `PLAYBACK_STALL_RATE`, `PLAYBACK_STALL_SEC` |
| Which fragment F names | ⚠️ | The + 2 was found by fit: the stream-state ticks and the owl loads choose it over + 1. What F means inside the client is unknown | |
| `T. Stream State A -> B, fragment F` | ✅ / ⚠️ | Entering `Before Delta Frames` or `Delta Frames`, T matched the buffer-line clock (above). Leaving `Waiting For Keyframe`, T was still the previous map's tick (3491). `Delta Frames -> Stop` came at match end or quit, before `OnDemoStreamStop` and `NETWORK_DISCONNECT_HLTVSTOP`. ⚠️ Few seen: 2 lines entering delta frames and 3 Stop lines over the six logs | The picture's tick; `Stop` holds the agent (`stalled`) |
| `CSVCMsg_UserCommands_t: command N for slot S follows command M` | ❌ as a tick | N is each player's own user-command count, not the server tick. It restarted at 1 after `full command 1 for slot 2 replaces newer baseline 76435` (145183388). It repeated for 10 s for a lagging player, and advanced 14 a second for another (147518727). Against the buffer-line clock it sat 1.5–20 s low, by a different offset for each player: steady within a few ticks over 3–20 minutes for most players, drifting by 110–160 ticks for some. It does move with the picture, but read as a tick it would put the picture up to 20 s too far back, and it jumps | Not used |
| `Tick: N. playcast:` (with `tv_debug 1`) | ❌ seen | Deadlock printed none on any of the six runs | Still read, in case a client prints it |
| `Compensating for delay of X seconds` | ✅ | 8.54 s and 9.19 s on two matches | The estimate only |

**What the measured clock showed on the sixth run (148478851).** The picture was about 6 s behind the telemetry at the start,
near 30 s within two minutes, and 99 s by the end. Part of the late growth was the telemetry catching up, at about 1.37x real time
for about 80 s. The client's rate went as low as 0.20. The estimate the agent timed its cuts on stayed between 4 and
27 s. The run crashed 46 ms after `spec_player 5` (Bebop). By this clock the picture was then at tick 83206. Telemetry has Bebop
killed at tick 82765 and the controller on its observer pawn from tick 83020 until 85266, so the cut named a hero who had been dead in the
picture for 6.9 s. None of the run's other 41 cuts named a hero dead in the picture by this clock. So all three crashes followed a
camera command naming a hero dead in the picture. That this causes the crashes is still **inferred** (3 of 3), not proven.

**Crash dumps (checked 2026-12-15).** The minidumps of those three crashes and of seven more from another observer's PC
(13–14 December, six matches) all have the same fault: an access violation reading address `0x193`, in the client's per-frame
update, not inside a console command. In the current build (revision 11337474) it's `client.dll+0x13dd4b5`, a lookup by index
on a null object. The dumps record the broadcast tick. Placed on the match clock (59.2 s plus earlier pauses, from the one death
whose tick is known), at least one hero was dead at all ten crashes, within the metadata's one-second rounding; by chance that
would be about 1 in 140. ⚠️ The seven came without the observer's logs, so which hero its last command named isn't known, nor
the observer version. The cause stays **inferred**.

**Hiding the game's display (seen live 2026-12-28, `playcast`, match 162273696).** ✅ `citadel_hud_visible 0` removes the team bar, minimap, souls and
items, ability row and kill feed; the health gauge beside the hero stays. ✅ With `citadel_hud_hide_own_health 1` as well, the gauge goes too and only the
match ID and server line in the corner is left. `1` and `0` bring them back. The console lists both as client settings without the cheat or archive flag,
defaults `true` and `false`. Changed only while the camera followed a hero; ⚠️ in free cam untested.

**Keeping only the minimap (tried live the same day).** No setting was found that hides the parts one by one. `citadel_hud_exclusive_visible_id` ("only show the
panel with the corresponding id", cheat flag) is accepted while spectating, but every number looked at showed an empty display, and it stayed empty with
`0`, the default, and `citadel_hud_visible 1` again. ⚠️ What its numbers mean, and what brings the display back (a new broadcast or game start?), is unknown. Not used.

**The map's picture and scale (checked 2026-12-28).** ✅ `GET /v1/assets/map` gives `radius` 10752 and the minimap as a 1024×1024 picture. It covers
`radius` world units each way from the centre, +x right and +y up: of 6,265 hero positions in match 162273696, 98.2 % fell on the picture's streets,
the most of seven sizes tried from 9,700 to 11,800, and flipping it either way or both gave 88 to 96 %. Amber's base is at the bottom.
Its `zipline_paths` are the three lanes, as cubic curves (nodes relative to `origin`, handles relative to their node). Drawn from a recording with the
towers of telemetry (`trooper_boss` guardians, `boss_tier2` walkers, `destroyable_building` shrines, `boss_tier3` Patrons) they matched a picture of the
game's own map from the same match by eye. The guardians in front of each base (`trooper_barrack_boss`) never came in that recording,
nor in any of six matches looked through on 2026-12-28.

**Neutral camps (checked 2026-12-28 on three recordings).** ✅ `trooper_neutral` creatures come with `position`, `health` and `create_time`; one that falls
reaches 0 health or leaves the stream (`leave`). Those of one camp share `create_time` and stand within 450 units of another of it. ⚠️ Whether each camp
is drawn when the game's own map draws it hasn't been compared.

**Which spectator view turns with the player (measured 2026-12-28, live match, `getpos` about once a second).** ✅ Close view
(`spec_dolly_in` ×16, "in eye mode") follows the player's aim: the camera's yaw changed throughout. ✅ Far view (then `spec_dolly_out`, ×8 or ×1) keeps the
direction from the cut: yaw 130 for 6 s, 122 for 6 s, 78 for 20 s on three heroes. `spec_setang` turns it, and it stays there; in close view the game overrides
that. `citadel_camera_spectator_auto_target_view` ("automatically try to match target view after no input for sometime") was `true` throughout and never
turned it. `spec_mode` with any of 1 to 6 switched between the two views. ⚠️ One far view of about 5 s (Vindicta) did turn, just after several
`spec_mode` changes; two later tries with modes 2 and 3 didn't repeat it. Telemetry has no facing angle to aim by.

## 9. OBS (obs-websocket v5): replay buffer and scenes

_Checked 2026-12-28 in obs-websocket's generated protocol documentation and in the obs-websocket and OBS Studio source on GitHub. The same
day the observer's client (`obs.ts`) ran against OBS 32.2.1 on Windows; rows marked "live" were seen there._

| Fact | Status | Used for |
|---|---|---|
| Hello (op 0) → Identify (op 1) → Identified (op 2); requests op 6, answers op 7, events op 5; the password is answered as base64(SHA-256(base64(SHA-256(password + salt)) + challenge)); a wrong one closes with 4009 | ✅ documentation; the right password also live | The connection; no more tries after a refused password |
| `SaveReplayBuffer` succeeding means OBS was asked. The file is named by the `ReplayBufferSaved` event (`savedReplayPath`) | ✅ documentation, source, live (four saves) | A clip is "saved" only on the event |
| A save while an earlier one is being written is put off, and only one is remembered; a save can also produce no event (a paused encoder) | ✅ source | One save at a time, with a 20 s limit |
| A browser source loads its page while hidden unless `shutdown` is set, and `PressInputPropertiesButton` with `refreshnocache` loads it again | ✅ source (obs-browser, obs-websocket, 2026-12-29). ⚠️ Not tried | The replay's title and transition |
| `GetSourceScreenshot` of the program scene (`jpg`, width 640, quality 75) answers with a data URL of what OBS shows then | ✅ documentation; live (OBS 33.0.3, pictures of the program scene every 12 s through a match, 2026-12-31). ⚠️ The clip pictures themselves only against a stand-in | The picture on each clip |
| `GetReplayBufferStatus` fails with 604 when the replay buffer is turned off in OBS's settings | ✅ source | Telling "turned off" from "stopped" |
| `CreateScene`, `CreateInput` (`ffmpeg_source`, `text_gdiplus_v3`) and `SetSceneItemTransform` make a scene with a player and a label | ✅ tried, OBS 33.0.3 | The replay scene |
| `SetMediaInputCursor` starts at the video keyframe before the place asked for: 37.4 s asked, about 33.3 s played | ✅ tried, OBS 33.0.3 | Where a replay starts, and when it ends |
| `TriggerMediaInputAction` and `SetInputSettings` are answered before OBS has done them: the status can still say the last clip plays | ✅ tried, OBS 33.0.3 | Waiting until the new clip plays |
| The same file set again after being cut off didn't play from the place asked for (once); emptying `local_file` first avoided it | ⚠️ tried, cause unknown | Playing a clip twice |
| `speed_percent` 50 plays at half speed: the cursor moves 0.5 s of the clip a second, the end event comes when that says, and a 30 fps clip showed about 16 new pictures a second | ✅ tried, OBS 33.0.3 | Slow replays |
| `SetSceneItemEnabled` and `SetSceneItemIndex` on two media sources in one scene: the hidden one opens, seeks and plays while the other keeps its last frame, then takes its place | ✅ tried, OBS 33.0.3: about 0.4 to 0.8 s between clips | The reel |
| `MediaInputPlaybackEnded` comes at the clip's end (needs the MediaInputs events, 256) | ✅ tried, OBS 33.0.3 | Going back to live |
| The buffer's length is the profile's `RecRBTime` (`SimpleOutput` or `AdvOut`, by `Output/Mode`), 20 s by default. A size limit can make it hold less | ✅ source; the 20 s also live | Saving before a fight leaves the buffer. ⚠️ The size limit isn't read |
| A running buffer keeps the length it started with; a new `RecRBTime` counts after it is stopped and started, though `GetProfileParameter` gives the new one at once | ✅ live, OBS 33.0.3: clips of 12.1 and 15.1 s with 45 s set and no restart in OBS's log, 41.9 and 43.6 s after one | Going on with the old length until a restart |
| A saved replay starts on a video keyframe, so it can be up to one keyframe interval shorter than the buffer | ✅ live: a 20 s buffer gave 14.1, 15.5, 17.8 and 15.2 s files with keyframes 8.33 s apart (250 frames at 30 fps). ⚠️ That the interval is the whole cause is inferred | Counting on 8.5 s less than the buffer |
| OBS makes the replay buffer only while its outputs are made (OBS starting, for one), when `RecRB` is true. `SetProfileParameter` saves the setting but doesn't make the outputs again. There is none with Lossless quality (`SimpleOutput/RecQuality`) or `AdvOut/RecType` FFmpeg | ✅ source (obs-studio, obs-websocket, 2026-12-29); in Simple mode also tried, OBS 33.0.3: 604 until the restart, then a clip was saved. ⚠️ The Lossless and FFmpeg cases not tried | Set up OBS asks for one restart of OBS |
| obs-websocket keeps `server_enabled`, `server_port`, `auth_required` and `server_password` in `config.json` in its plugin config folder | ✅ source; the folder and names also seen on a PC with OBS 33 | Set up OBS connects without asking for the password |
| A `game_capture` with `capture_mode` `window`, `window` `Deadlock:SDL_app:deadlock.exe` captures Deadlock; `priority` 2 matches by the program | ✅ the first two are in an OBS that captured live matches; the priority from source. ⚠️ With the priority set, made in OBS 33.0.3 but not yet seen with Deadlock running | The match scene |
| `GetSceneList` lists the scenes from the bottom up; `SetCurrentProgramScene` switches the program scene | ✅ source, documentation; switching there and back also live, read back from OBS | The scene buttons |
| Whether a save's last frame is the moment it was asked for, as seen on stream | ⚠️ inferred from source | Clip timing |
