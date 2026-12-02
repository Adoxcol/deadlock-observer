> Extracted from the PUG project. References to its web console, server shadow service, roles and database describe the original integration, which is not included here. See [README](../README.md) for standalone setup.

# Smart Observer — Feasibility Report (Phase 0)

_Researched 2026-11-26. Nothing here is implemented yet. This is the audit and recommendation the Smart Observer brief asked for,
written before any code so we can agree on the architecture first._

**Method.** I read this repo's live pipeline end to end, then read the source of the upstream live-events service
(`deadlock-api/deadlock-api/live-events`, MIT): the README, `entity_events.rs`, `visitor.rs`, `demo.rs`, `utils.rs` and `lib.rs`.
I checked Deadlock's protobuf definitions and the current build's command and convar dump (`DumpSource2/commands.txt` and
`convars.txt` in SteamDatabase's GameTracking-Deadlock, updated 2026-11-24). I also read community observer guides and forum threads.
**No live match was run.** Every latency figure below is either a documented default or marked "measure". The Valve Developer Wiki
convar page sits behind a bot check, so I used the SteamDB dump instead.

Legend: ✅ Verified (source or current-build dump) · 🔬 Feasible, needs a live test · 🧪 Experimental · ❌ Unsupported

---

## The short answer

**Yes, this can be built, but not quite as the brief imagines.** Three facts change the design.

1. **The telemetry runs behind the game.** Every live field comes from Valve's match broadcast, the same stream the in-game Watch tab
   plays. The broadcast is delayed on purpose: `tv_delay` defaults to **120 s** in the current build, and deadlock-api's docs say
   60–90 s. A camera that follows an undelayed spectator from this data would always arrive about two minutes late.
   **The fix is to have the observer client watch the same broadcast** (`playcast <url>`, a release command). Then the telemetry and
   the picture run on one clock, and the telemetry probably arrives a few seconds *ahead* of what the client shows. That lead is what
   lets the camera get to a fight before it starts.
2. **One unanswered question decides the project:** does a private custom lobby produce a broadcast at all? Your own
   `docs/API_FEASIBILITY.md` §3 lists this as unverified, `lobby/service.ts` creates lobbies with `is_publicly_visible: true`
   ("unverified for private lobbies"), and nothing in the repo or its git history shows a real custom match streaming live data.
   **One test match answers it.** If the answer is no, auto-directing tournament lobbies isn't possible (see §15 for the fallbacks).
3. **The camera can be steered, but it can't report back.** The current build has `spec_player <name|slot>`, free-camera positioning
   (`spec_goto`, `spec_setpos`, `spec_setang`), zoom (`spec_dolly_in/out`) and `playcast`. There is no Game State Integration, so
   nothing tells us what the client is actually showing. Commands go in through the engine's console port. Confirmation comes from
   the console log and, later, light computer vision.

**My recommendation for the first tournament:** run **Assisted mode**, where the director recommends a shot and a human approves it
with one click, while **Shadow mode** logs every automatic decision. Switch to Fully Automatic only after the shadow metrics pass on
recorded matches.

---

## 1. Existing architecture and reusable components

Stack: Fastify + `@fastify/websocket` + Prisma/Postgres + Redis (server), Vue 3 + Vite + Tailwind + Pinia (web), Docker + Caddy.
The live pipeline is already the right backbone. The director should hang off it, not sit beside it.

| Component | File | Reuse for the observer |
|---|---|---|
| Live SSE consumer, one per match, reconnect with backoff | `src/live/ingestor.ts` (`LiveManager`) | **Reuse as the only telemetry pipeline.** Add a per-match fan-out hook to the director and a recorder |
| Event normaliser (dedupe, out-of-order drop, `null` = unknown) | `src/live/normalize.ts` | **Extend.** It drops most fields the director needs (see below) |
| Topic pub/sub over WebSocket | `apps/server/src/realtime/hub.ts` | Reuse as is: new topic `observer:<matchId>` |
| Moderator-only undelayed view (`match:<id>:mod`) and public delay | `ingestor.ts`, `PUBLIC_LIVE_DELAY_SEC` | Reuse the access pattern. Positions already never reach public clients |
| Stale detection (15 s) | `normalize.ts` `isStale` | Reuse for "telemetry unavailable → suspend automation" |
| Live-events container | `docker-compose.yml` profile `live` | Reuse. No new pipeline needed |
| deadlock-api client, lobby bot, Match ID resolution | `tracker/deadlockApi.ts`, `lobby/service.ts`, `tracker/resolve.ts` | Reuse. Add one `/live/url` call (see §6) |
| Overhead map | `apps/web/src/components/LiveMap.vue` | Starting point only: it auto-scales to the furthest dot and is not a calibrated map |
| Post-match paths (1 Hz positions, health, deaths, objectives) | `tracker/replay.ts`, `pages/MatchReplay.vue` | **Offline test data** for the director: thousands of public matches without organising a lobby |
| RBAC + audit log | `auth/rbac.ts`, `db/audit.ts` | Reuse for observer controls; every manual override is audited |
| Simulator | `sim/simulator.ts` | Reuse for development only; it stays flagged as simulated |
| Design system | `docs/UI.md`, `components/*` | Reuse tokens and components; the console is a new page, not a new style |

**Gaps in the current pipeline that must be fixed first:**

- `normalize.ts` ignores `player_slot`, `max_health`, `assigned_lane`, `last_hits`, `objective_damage`, `ultimate_cooldown_end`,
  the pawn's `team` and `controller`, `tick_end`, all NPC and objective health (it only uses `_deleted`), `item_acquired` and the combat log.
- `ingestor.ts` runs `structuredClone` on the whole state **on every event** to keep the public-delay history. That's fine for a
  scoreboard. With positions at 20 snapshots/s it would mean hundreds of full clones per second. It needs a compact per-tick ring buffer and
  the upstream `subscribed_entities` filter.
- Pawns are joined to players by `hero_id` first. Upstream exposes the pawn's `controller` index, which is more reliable.
- The `isMod` gate shows the full view to any moderator, but in PUGs moderators often play. For a tournament, the observer view
  must be denied to anyone on either roster. (Done: the observer and the moderator live view both use the roster rule in
  `observer/access.ts`.)
- Live state lives in memory, so a restart loses the director's history. That's already documented, and acceptable if the recorder writes to disk.

---

## 2. Verified live telemetry

Source: the upstream live-events code, which decodes the Valve broadcast with the `haste` parser. ✅ means the field is emitted by
the current parser. Whether it arrives for **your custom lobbies** depends on Gate G1 (§16).

| Entity / event | Fields (exact upstream names) | Director use |
|---|---|---|
| `player_controller` | `steam_id`, `steam_name`, `team`, `hero_id`, `player_slot`, `assigned_lane`, `net_worth`, `kills`, `deaths`, `assists`, `denies`, `last_hits`, `hero_damage`, `hero_healing`, `self_healing`, `objective_damage`, `health_regen`, `ultimate_trained`, `ultimate_cooldown_end`, `ability_upgrades`, `upgrades` | Identity, **slot → camera mapping**, damage dealt (Δ`hero_damage`), economy, ult readiness |
| `player_pawn` | `position [x,y,z]`, `health`, `max_health`, `level`, `team`, `hero_id`, `controller` | Positions, movement, health ratio, damage taken (Δ`health`) |
| `mid_boss` | `health`, `max_health`, `position`, `team` | Mid Boss contest |
| `boss_tier2`, `boss_tier3`, `destroyable_building`, `trooper_barrack_boss`, `base_defense_sentry`, `shielded_sentry` | `health`, `max_health`, `position`, `team` (+`lane` on barracks, `shield_active` on sentries) | Objective pressure; also **landmarks for drawing and calibrating the map** |
| `trooper`, `trooper_boss`, `trooper_neutral` | `health`, `max_health`, `position`, `lane`, `team` | Lane state and farming (optional, high volume) |
| `punchable_powerup`, `breakable_prop_*_pickup`, `sinners_sacrifice` | `position`, `active` / `health` | Urn and pickups (optional) |
| `game_rules_proxy` | `game_start_time`, `game_paused`, `total_paused_ticks` | Clock and pauses |
| `team` | `team`, `score`, `teamname` | Scoreboard |
| `hero_killed` | killer, victim, `killfeed_gold`, `killer_ability_id` | Kills (ground truth for metrics) |
| `combat_log_entry` / `combat_log_bulk_data` | type (Damage, Heal, Death, AbilityUse, ItemUse, **RejuvTaken**, ObjectiveKill, Multikill, HeroSaved, …), `value`, `health`, `location_x/y`, `attacker_team`, `target_team`, `is_attacker_hero`, `is_target_hero`, `is_ultimate_ability` | Ability use and Rejuvenator pickup. 🔬 Names are string-table indices the parser doesn't resolve, and presence in broadcasts needs confirming |
| `item_acquired`, `soul_bag_pickup`, `ability_melee_parry` | player, item id / gold, parry timing | Event feed flavour |
| `tick_end` | — | **Natural step boundary** for the director |

**Timing:** every event carries `tick` and `game_time`. The current build broadcasts at `tv_snapshotrate 20`, so entity updates come
up to **20 times a second**. They arrive in broadcast fragments, so in bursts rather than smoothly (🔬 measure the burst size).

**Delay:** `tv_delay 120` is the current-build default (range 0–960, server-set). deadlock-api's docs say public data runs
60–90 s behind. Tournament lobbies may use another value. 🔬 Measure it.

---

## 3. Missing data and technical limitations

| Wanted by the brief | Status | Notes |
|---|---|---|
| Real-time (undelayed) data | ❌ | Only the delayed broadcast exists. This is the core design constraint |
| Movement direction / velocity | 🔬 derived | Not emitted. Differentiate smoothed positions (20 Hz is enough) |
| Facing / aim direction | ❌ | Eye angles are not emitted |
| Ability cooldowns (non-ultimate) | ❌ | Only `ultimate_cooldown_end` is exposed. Ability *use* is in the combat log (🔬) |
| Recent damage dealt / received | ✅ derived | Δ`hero_damage` per player and Δ`health` on pawns. No combat log needed |
| Who damaged whom | 🔬 | Combat log has it, but names need string-table resolution |
| Respawn timers | 🔬 derived | Not emitted live. Infer from death tick and the pawn reappearing |
| Rejuvenator position / state | 🔬 partial | No Rejuvenator entity in the stream. `RejuvTaken` combat-log entries exist |
| Exact objective identities (Guardian / Walker / Shrine / Patron) | 🔬 | The entity classes are known, but the mapping must be confirmed on a recorded match |
| Fog-of-war / vision (for "ambush" detection) | ❌ | Positions are omniscient. Combat log has per-team visibility flags (🔬), but there's no vision map |
| What the spectator client is showing right now | ❌ natively | No GSI. Needs console-log parsing or CV (§5) |
| Map image / coordinates | 🔬 | No verified map asset. Draw our own schematic from objective positions in the telemetry (no Valve art, per AGENTS.md) |

---

## 4. Verified spectator camera control

From the current build's command dump. Flags matter: `release` and `clientcmd_can_execute` work in a normal client,
`cheat` needs `sv_cheats`, and `developmentonly` is not available in retail builds.

| Command / convar | Flags | Description (from the build) | Use |
|---|---|---|---|
| `spec_player` | clientcmd_can_execute | "Spectate a player by name or slot" | **Primary target selection, by slot** (🔬 confirm slot numbering = `player_slot`) |
| `spec_next` / `spec_prev` | clientcmd_can_execute | cycle targets | Manual next/previous |
| `spec_target` | release | "Changes the target being spectated" | Community reports numbers are random per load. Avoid |
| `spec_mode` | clientcmd_can_execute | "Set spectator mode" | 🔬 mode numbers not documented for Deadlock |
| `spec_dolly_in` / `spec_dolly_out` | release | toward target, "at zero, this will switch to in eye mode" / away, "Chase Mode" | **POV ↔ chase camera, zoom** (`citadel_observer_max_dolly_level 16` steps) |
| `spec_goto x y z [pitch yaw]` | release | "Changes the spectate mode to roaming and go to the location" | **Overhead teamfight shots.** Takes the same world coordinates as the telemetry, so no transform is needed |
| `spec_setpos x y [z]`, `spec_setang pitch yaw` | release | move / point the roaming camera | Free camera |
| `playcast <url>` | release | "Play a broadcast" | **Observer client watches the delayed broadcast** |
| `citadel_hud_visible`, `citadel_hide_replay_hud` | release | hide the HUD / replay HUD | Clean feed |
| `citadel_observer_roaming_speed` | archive | free-cam speed | Manual free cam |
| `spec_autodirector` | clientcmd_can_execute | "Auto-director chooses best view modes while spectating" | **Built-in baseline to compare against** (🔬 may do nothing in Deadlock) |
| `spec_pos` | **cheat** | prints camera position | Not usable in a live broadcast; we have positions from telemetry anyway |
| `citadel_spectator_mode` (0 = Directed, 1 = Free Cam, 2 = Hero Chase, 3 = PlayerView), `citadel_spec_lock_to_accountid`, `spec_lock_to_current_player`, `citadel_spectate_directed_mode_enabled` | **developmentonly** | — | ❌ Not available in retail. They show Valve has a directed camera internally, but it isn't exposed |

Keyboard (community guides): number keys select players in HUD order, space switches team, scroll toggles close/far, WASD/C enter free
cam, F1–F4 switch fog-of-war views, J frees the cursor to click portraits or the minimap.

**How to send commands from outside the game (no injection, no memory access):**

| Mechanism | Evidence | Verdict |
|---|---|---|
| `-netconport <port>` (text console over TCP, localhost) | `CNetConsoleMgr` is compiled into the current client; the launch flag string wasn't in the dump | 🔬 **Try first.** Plain text in, console output out (gives us confirmation) |
| `-vconport <port>` (VConsole2 binary protocol) | The client itself launches local servers with `-vconport 29002 … -condebug -con_logfile` | 🔬 Fallback. Community protocol libraries exist for other Source 2 games |
| `bind` keys in `autoexec.cfg` + simulated key presses | Binds and autoexec are documented | ✅ Works anywhere, but needs window focus. Last resort |
| Console log file (`-condebug` / `-con_logfile`) | Present in the client | ✅ For confirmation and error detection (for example `NETWORK_DISCONNECT_HLTVSTOP`) |
| Game State Integration | No `gamestate_integration` string in the client; no community GSI | ❌ |

All of these are engine features a player can use by hand. **Run them only on a dedicated observer Steam account that never plays
in the tournament**, and use a vanilla client (no HUD mods) on the production PC.

---

## 5. Telemetry ↔ spectator synchronisation

```
real game ──────────────────────────────────────────────►  t
broadcast (tv_delay ≈ 60–120 s) ───────►  t − D
   ├── live-events parses fragments as they land      →  telemetry at  t − D            (arrives in bursts)
   └── observer client `playcast` plays with a buffer →  picture at    t − D − b        (b = client buffer, measure)
director lead  L = b − processing − network   (expected: a few seconds, positive)
```

- **Path A, observer watches the broadcast (recommended).** Telemetry and picture come from the same fragments, so they share a
  clock. Sync reduces to estimating one offset, `L`. It stays constant until the client stalls; forum reports show playcast stalls
  and drops with `Playcast cannot retrieve fragment` → `NETWORK_DISCONNECT_HLTVSTOP`, so stalls must be detected.
- **Path B, observer in a lobby spectator slot.** Custom lobbies now allow up to 8 spectators (unofficial patch notes, Sep 2026). It's
  unknown whether slot spectators see real time or the delayed broadcast; a friend-spectate report shows the 2-minute broadcast delay
  and HLTV/playcast console messages. If slot spectators are real time, the telemetry is ~D seconds behind the picture, **auto-direction
  from telemetry can't work on that client**, and the stream needs its own OBS delay for integrity.

**Sync layer design (Path A):**

1. Buffer telemetry by `tick` and never act on "newest received". The director evaluates at `client_tick + L_safe`.
2. Estimate the client's tick. **MVP:** one manual calibration ("click when this kill appears") plus a configurable offset.
   **Later:** OCR of the HUD match clock every few seconds (🔬), which also detects drift and stalls.
3. Stale-event rejection: drop events whose tick is behind the client tick, and suspend automation if telemetry is older than the
   client by more than a threshold or the feed has gone quiet for longer than `isStale` allows.
4. Feed health: fragment burst interval, events/s, last tick, client tick estimate and `L`, all shown on the console.

**Measurement protocol (Phase 0):** record raw SSE with wall-clock receipt times, run `-condebug` on the observer client, and screen-record
the client with an on-screen wall clock. Compare kill and objective ticks across all three to get D, b and L, then repeat in a second match
to check drift.

---

## 6. Recommended system architecture

```
                 Valve broadcast (CDN, delayed)
                  │                        │
   live-events container (existing)    Observer PC: Deadlock client ── `playcast <url>` ──► OBS ──► stream
                  │ SSE                    ▲ console port (localhost)
   LiveManager (existing, extended) ─────► │
     ├─ Recorder → NDJSON (new)       observer-agent (new, tiny, Windows)
     └─ Director (new, pure)               ▲ outbound WebSocket, token-auth
          │ decisions                      │
   ObserverService (new) ──────────────────┘
          │ Hub topic `observer:<matchId>`
   Observer Console page (new, Vue) — staff only, never rostered players
```

Key decisions:

- **One telemetry pipeline.** The director subscribes to `LiveManager`; no second SSE connection.
- **The broadcast URL is fetched once on the server** (deadlock-api `/v1/matches/{id}/live/url`; anonymous quota is 6/h per IP,
  so get an API key for tournament day). It's handed to live-events (`/v1/live/demo/events?broadcast_url=` exists upstream) and to
  the agent for `playcast`, so both are guaranteed to read the same stream.
- **The director is a pure function** (`step(state, frame, config) → {state, decision}`), built like `draft/engine.ts`:
  deterministic, unit-tested and replayable from recordings.
- **The camera controller is an interface** with `NullController` (shadow), `AgentController` (netcon/vcon via the agent) and
  `KeybindController` (fallback), so the director never knows how commands are delivered.
- **The agent is dumb on purpose:** it executes, acknowledges, reports console errors and heartbeats. If it loses the server it stops
  issuing commands, leaving the human with the keyboard. It only opens an outbound connection, so the observer PC needs no open ports.

(As built, the agent went the other way: it's a standalone spectator. `observer spectate` runs the director itself on the observer PC,
reads live-events directly and drives the client over netcon, so it needs no server connection, database or Redis. The fail-safes
stayed: it holds on stale telemetry, an unknown picture delay, a console that stops answering, or an operator pause. The server's
shadow mode and console remain for staff watching from the site. See [OBSERVER.md](OBSERVER.md) §7.)

---

## 7. Recommended director algorithms

**Rank engagements first, then pick the shot.** Under the brief's per-player weighted sum, two players in the same fight compete with
each other and the camera flip-flops between them. The brief's "recent kills" factor is also a lagging signal; **kill threat** is the
leading one.

Per `tick_end` (or a fixed 10 Hz):

1. **World frame:** positions, velocity (EMA over ~0.5 s), health ratio, alive flag, Δdamage dealt and taken (decaying windows,
   half-life ~3 s), objective health deltas.
2. **Engagement graph:** union-find over the 66 hero pairs. Connect opposing heroes within an engage radius, or within a larger threat
   radius when they're closing with a time-to-contact under ~6 s. Allies within a support radius of any member also join. Components that
   contain both teams are engagements. Each engagement keeps its identity between frames by membership overlap, so it has a start time,
   duration and history. DBSCAN is overkill for 12 points; this is exact and cheaper. Radii are tuned from recordings, not guessed.
3. **Engagement score** (every term stored for the explanation):
   `E = intensity + kill_threat + size + objective + anticipation + momentum`, multiplied by a phase factor, plus a continuity bonus
   for the current shot.
   - intensity: decayed damage dealt plus taken, normalised by `max_health`
   - kill_threat: max over participants of (1 − health ratio) × enemy pressure. **The best predictor of the next kill**
   - size: log-scaled, so a 6v6 beats a 1v1 without being worth six times as much
   - objective: objective health falling with heroes nearby, weighted by tier (Mid Boss, Walker, Shrine, Patron) and match phase
   - anticipation: groups not fighting yet but on a collision course, and gank patterns (≥ 2 enemies converging on a target with no allies near)
   - momentum: rising score
4. **Shot selection inside the engagement:** follow the player most likely to be in the next kill (low health under pressure, or the
   diver). Camera by size: 1v1 or 2v2 → POV (dolly 0); 3–5 → chase (dolly out); ≥ 6 or widely spread → overhead `spec_goto` at the
   centroid, with height from the spread radius. The far camera hides aimed abilities, so keep POV for duels.
5. **Switching policy (configurable):** minimum hold (4–6 s); hysteresis (a challenger must beat the current shot by ~30 % for ~1 s);
   emergency override (kill threat ≥ threshold elsewhere while the current shot is calm); **pre-kill lock** (never leave an engagement
   whose kill threat is high); death handling (hold 1.5–2 s on the kill, then the killer or the most relevant survivor, never a dead
   target); ping-pong penalty for returning to a recent target; cooldown after each switch.
6. **Ambient mode** (no engagement): rotate between lanes by potential (enemy proximity, low health, carries farming) with longer holds of 8–15 s.

**States:** fewer than the brief's 11. Use `Ambient → Imminent → Engaged → Aftermath`, plus `Objective`, `Manual` and `Degraded`
(telemetry unavailable). Match phase (early, mid, late, siege) is a *modifier* on weights, not a state. Laning and farming are both
"Ambient" with different weights.

**With a positive lead `L`,** the director already sees `L` seconds of the future, so "switch before the gank" becomes reliable rather than
a guess.

Prior art for behaviour (patterns only, no code copied): Valve's HLTV director in the Source SDK (event ranking and minimum shot
length), the SSCAIT StarCraft observer (smooth moves, hold timers), and LHM's commercial CS2 auto-observer.

---

## 8. Alternatives and trade-offs

| Decision | Option | Trade-off |
|---|---|---|
| Camera source | **`playcast` observer (rec.)** / lobby spectator slot / post-match demo | Playcast shares a clock with telemetry. A lobby slot may be real time and unsyncable. A demo is offline only |
| Camera delivery | **One client + console commands (rec.)** / 3–4 clients, each locked to a target, director switches OBS scenes | Multi-client gives instant cuts and no command latency, but needs more PCs and accounts, and slot locking still needs commands |
| Command transport | **netcon** / VConsole2 / keybind + key presses | Netcon is simplest and gives output; VConsole2 needs a binary protocol; key presses need focus and give no feedback |
| Director location | **Server, next to `LiveManager` (rec.)** / on the observer PC | Server reuses everything and logs centrally; local saves one hop (~50–300 ms), which doesn't matter with a few seconds of lead |
| Clustering | **Union-find + tracking (rec.)** / DBSCAN / k-means | Same result for 12 heroes; union-find is exact and explainable |
| Decision engine | **Rules + scores (rec.)** / ML | ML needs labelled human-observer data we don't have. Collect it in assisted mode first |
| Baseline | `spec_autodirector 1` | Free to test. If Valve's director works in Deadlock, it's the bar to beat |
| No custom-lobby broadcast (G1 fails) | Self-hosted community server with your own `tv_broadcast` / CV-only director / manual | Self-hosting is 🧪 (insecure servers, no official stats, and the result pipeline breaks). CV-only is a large 🧪 project. Manual still benefits from the console's analytics |

---

## 9. Proposed dashboard layout

Route `/matches/:id/observer`, staff only. Built with `docs/UI.md` tokens; for a desktop broadcast workstation, not phone-first.

```
┌ Status bar: Telemetry ● 20/s · Agent ● · Client tick −2.4 s (lead) · Mode [Auto|Assisted|Manual|Shadow] · EMERGENCY STOP ┐
├──────────────────────┬──────────────────────────────────────────┬─────────────────────────────────┤
│ Players (ranked)      │ Tactical map (schematic from telemetry   │ ON AIR  Hero · POV · held 4.2 s │
│ portrait · name · HP  │ objective positions; dots, velocity      │ Why: kill threat 0.82, 3v2      │
│ activity · score ▸    │ arrows, engagement zones, camera target, │ NEXT    Mid Boss · overhead     │
│ breakdown on hover    │ predicted contact lines)                 │ [Take] [Hold] [Lock] [Skip]     │
│                       │                                          ├─────────────────────────────────┤
│                       │                                          │ Engagements (ranked)            │
│                       │                                          │ 3v2 Yellow · 14 s · ▲ · [Take]  │
├──────────────────────┴──────────────────────────────────────────┴─────────────────────────────────┤
│ Event feed (gank forming, Mid Boss contested, Walker under attack…) │ Decision log (every switch + reason) │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- Score header: team names, score, clock, team souls and the difference, objectives, phase. All of it is already in `LiveMatchState`.
- Live, recommended and controls are visually distinct: live data is neutral, recommendations use an accent outline, and controls are buttons.
- **No video preview in the MVP.** The observer already has the game and OBS on screen. An OBS screenshot feed at 2–4 fps is an option later.
- Every indicator is bound to real state; simulated or recorded sessions show `SimBadge` or a "Replay" badge.

---

## 10. Dependencies and infrastructure

- **Hardware:** a Windows observer PC with a capable GPU, OBS, a stable connection, and a dedicated observer Steam account with Deadlock installed.
- **Services:** the live-events container (already in compose, profile `live`) and a **deadlock-api API key** for the `/live/url` quota.
- **Server:** no new runtime dependencies. Recorder and director are plain TypeScript.
- **Agent:** Node (built-in `net` for netcon) and `ws`. Optional `obs-websocket-js` (OBS 28+ ships obs-websocket v5; not tested here).
- **CV (later):** OBS screenshots or Windows Graphics Capture, then crop and digit template-matching for the clock. Avoid heavy models.

---

## 11. Complexity and timeline

In focused working weeks for one developer using AI agents. Phase 0 needs two real custom matches with full lobbies.

| Phase | Scope | Estimate |
|---|---|---|
| 0 — Gates | Recorder, netcon probe, two test matches, measure D / b / L, slot mapping | **1 week** |
| 1 — MVP | Normaliser and ingestor upgrade, engagements, scoring, switching rules, shadow mode, agent + `AgentController`, assisted console (basic), manual control, decision log | **3–4 weeks** |
| 2 — Director | Prediction (time-to-contact, ganks), objective logic, states and phase weights, continuity tuning on recordings, metrics harness | **3 weeks** |
| 3 — Console | Tactical map, explanations, profiles editor, event feed polish | **2 weeks** (partly in MVP) |
| 4 — Broadcast | OBS integration, replay-buffer triggers, clock OCR sync, overhead cinematic shots | **3–5 weeks** |
| 5 — Readiness | Rehearsals, failure drills, tuning | **2 weeks** |

**Full brief: about 14–17 weeks. A tournament-usable assisted MVP: about 5 weeks after the gates pass.**

---

## 12. Tournament safety and reliability

- **Integrity:** telemetry is omniscient (every position). Even at a 1–2 minute delay it's ghosting material. The console and the agent
  token are for production staff only: deny anyone on either roster, keep the observer room separate, and only the delayed
  broadcast leaves it. Positions stay off public topics, as they are today.
- **Account safety:** a dedicated observer account, a vanilla client, console commands only, no DLLs, memory access or game-file mods on
  the production PC.
- **Fail-safe default:** if telemetry is stale, the sync offset is unknown, or the agent misses a heartbeat, automation **suspends** and
  the human keeps control. It never falls back to guessing.
- **Known upstream fragility:** playcast drops (forum reports, Sep–Oct 2025); live-events reconnects with backoff (already in
  `LiveManager`); the lobby bot leaves after 15 minutes (irrelevant once the match starts); `/live/url` quotas.
- **Manual override always wins:** a manual command sets `Manual` until the operator releases it. Every override and mode change is written to `AuditLog`.
- **Observability:** structured logs, per-match decision history, events/s, agent round-trip time and command failure rate on the console.

---

## 13. Recommended MVP scope

**In:** telemetry recorder and replayer; normaliser and ingestor upgrade; engagement detection and scoring (explainable); switching
rules; Shadow and Assisted modes; manual target select, lock/unlock, next/previous and emergency stop; observer agent (netcon, falling
back to keybinds) running `playcast` and `spec_player <slot>` plus POV/chase via dolly; a basic console (ranked players, current/next
shot with reasons, engagements, event feed, status bar); and offline metrics (kill coverage, switches per minute, hold time,
anticipation) computed from recordings.

**Out until proven:** fully automatic on stream, overhead cinematic free-cam, CV, OBS automation, highlight recording, ML.

---

## 14. Files to create or modify

**Modify:** `src/live/normalize.ts` (fields, NPC and objective state, `tick_end`), `live/ingestor.ts` (entity filter,
ring buffer, director hook, recorder, broadcast-URL mode), `tracker/deadlockApi.ts` (`/live/url`), `app.ts` (observer routes, agent
WebSocket, `observer:<id>` topic), `auth/rbac.ts` (roster-excluded observer access), `config.ts` (observer settings, agent secret),
`prisma/schema.prisma` + migration (`DirectorProfile`, `ObserverSession`, `CameraDecision`, `TelemetryRecording`),
`apps/web/src/main.ts` (route), `docs/API_FEASIBILITY.md` (record the gate results).

**Create:** `src/live/recording.ts` (done, Phase 0 kit); `src/observer/` — `frames.ts`, `engagements.ts`, `scoring.ts`,
`director.ts`, `profiles.ts`, `metrics.ts`, `camera.ts` (shadow controller), `replay.ts`, `run.ts`, `service.ts` (live shadow mode) and
`access.ts`, with the director hook in `live/ingestor.ts`, the observer routes and `observer:<id>` topic in `app.ts` and the
roster-excluded rule in `auth/rbac.ts` (done, see [OBSERVER.md](OBSERVER.md)); `sync.ts`, `netcon.ts`, `agent.ts` and `spectate.ts` (done:
the standalone spectator, run as `npm run observer -- spectate` from `apps/server` rather than a new `apps/observer-agent/` workspace);
tests in `test/observer.*.test.ts` with synthetic fixtures (labelled as test data);
`apps/web/src/pages/ObserverConsole.vue` (done as one page: on air, controls, rosters, fights, decision log, metrics) and later
`apps/web/src/components/observer/` (`TacticalMap`, `SyncHealth`, `ProfileEditor`, still to come); `docs/OBSERVER.md`.

---

## 15. Currently impossible or unsupported

- Real-time telemetry for live direction of an undelayed spectator.
- Reading what the client shows natively (no GSI); the retail directed camera and account-lock convars (development-only).
- Non-ultimate ability cooldowns; aim or facing; fog-of-war vision.
- Native smooth camera paths (only point-to-point `spec_goto`; interpolating with rapid `spec_setpos` is 🧪).
- Anything requiring injection, memory reading or game-file changes (out of scope by design).
- **If G1 fails:** live auto-direction of private tournament lobbies. The console still works post-match (from metadata) and for public matches.

---

## Feature classification

| Feature | Class |
|---|---|
| Player tracking, health, damage deltas, kills, net worth, objective health (public matches) | ✅ Verified and feasible |
| Same, for private custom tournament lobbies | 🔬 Gate G1 |
| Engagement detection, scoring, switching rules, state machine, profiles | ✅ Feasible (pure logic on verified fields) |
| Predictive engagement (time-to-contact, convergence, gank pattern) | ✅ Feasible (derived velocity) |
| Mid Boss contest | ✅ Feasible |
| Rejuvenator contest | 🔬 combat log only |
| Walker / Guardian / Shrine / Patron mapping | 🔬 confirm on a recording |
| Ability-usage awareness | 🔬 combat log; cooldowns ❌ except ultimates |
| Ambush detection from vision | ❌ (geometric flank heuristics 🧪) |
| `playcast` observer client | 🔬 Gate G2 |
| `spec_player` by slot | 🔬 Gate G4 (one slot matched its `player_slot`, November 2026) |
| POV / chase via dolly | ✅ commands exist (🔬 behaviour in playcast) |
| Overhead free camera via `spec_goto` | ✅ command exists (🧪 shot quality) |
| External command delivery (netcon / VConsole2) | ✅ netcon with `-insecure` (VAC off, so not on an account that plays; Gate G3); keybind fallback ✅ |
| Command confirmation via console log | 🔬 |
| Sync via shared broadcast + offset | 🔬 Gate G5 |
| Sync drift detection via clock OCR | 🧪 |
| CV confirmation of the spectated hero | 🧪 |
| Built-in `spec_autodirector` as a baseline | 🔬 |
| OBS WebSocket scenes, replay buffer, overlays | 🔬 (well documented, untested here) |
| Telemetry record and replay; offline metrics | ✅ Feasible |
| Offline tests on public-match metadata (1 Hz paths) | ✅ Feasible (already parsed by `replay.ts`) |
| ML director | 🧪 later, needs labelled data |
| Real-time direction of an undelayed lobby spectator | ❌ |

---

## 16. Phase 0 gates and test plan

| Gate | Question | How to test |
|---|---|---|
| **G1** | Does a bot-created custom lobby (`is_publicly_visible: true`) return a broadcast from `/live/url`, and does live-events stream it? | Real 12-player custom match. Record the raw SSE |
| **G2** | Can a separate observer client `playcast` that URL? What delay do lobby-slot spectators get? | Observer PC plus one spectator-slot client, both screen-recorded with a wall clock |
| **G3** | Does `-netconport` (or `-vconport`) accept `spec_player` from a local script? | Local script on the observer PC; also try in a replay first |
| **G4** | Does `spec_player <n>` slot numbering equal live-events `player_slot`? | Step through 0–11 and compare with telemetry |
| **G5** | Values of D, b and lead L, and whether they drift | Section 5 protocol, two matches |
| G6 | Is `combat_log_entry` present in custom-lobby broadcasts? | Count in the recording |
| G7 | Does `spec_autodirector 1` do anything in playcast? | 5 minutes in a public Watch-tab match |

G3, G4 and G7 can be tried today on public Watch-tab matches and replays. Only G1, G2 and G5 need your own lobby.

**G3, first try (November 2026, one PC):** Deadlock started through Steam with `-netconport 2121` loaded, but nothing ever listened
on the port. That launch had no `-condebug`, so the log gave no reason. The launcher now adds `-condebug` and reads the log for one
([OBSERVER.md](OBSERVER.md) §7). **Second try (same PC):** with `-netconport 2121 -condebug -vconsole -vconport 29000`, the game
listened on neither port while spectating a lobby match, and its log had no line about either console. **Third try (same PC, a
second account, November 2026):** with `-insecure -netconport 2121 -condebug` the console opened (the log says "VAC secure mode
disabled"). It answered `echo`, listed `spec_player`, `spec_next`, `spec_mode`, `spec_autodirector` and `playcast`, and while the
Watch tab played a match's broadcast, `spec_player 1` sent from the spectator moved the camera to the hero with `player_slot` 1.
So G3 passes for an observer account that runs VAC off: it can watch broadcasts but not play, and (untried) very probably can't
take a lobby's spectator slot. The keybind fallback stays the route for an account that must stay secure.

**G1, partly answered (November 2026):** a private lobby made in the game client (not by a bot, visibility not checked) was
broadcast. deadlock-api's `/live/url` returned its broadcast, and live-events (the current image, see
[API_FEASIBILITY.md](API_FEASIBILITY.md)) streamed it to the end: 4.19 million events over 14.5 minutes, with hero positions and
32 kills. **G6** for that match: no `combat_log_entry` at all (kills came as `hero_killed`). A client in the lobby's spectator slot
logs the same match ticket and `OnMatchFormed` as a player, so the observer's roster check (not the log) tells them apart.

**Test kit:** [OBSERVER_TEST_KIT.md](OBSERVER_TEST_KIT.md) (`npm run observer -- record | probe | analyze`). The director core that
the recordings feed is in [OBSERVER.md](OBSERVER.md) (`npm run observer -- replay`, shadow mode, untuned until real recordings exist).
It also runs live in shadow mode with `OBSERVER_SHADOW=true`, with a console at `/matches/:id/observer`, staff only and never anyone
playing in the match.

**Bug found while building it (fixed):** live-events sends entity events as `…_entity_create/update/delete/leave`, while its README and
its own connect message list `…_created/_updated/_deleted`. The normaliser only accepted the past tense, so a real match would have left
the live page empty. `hero_killed` also carries pawn indices (`entindex_victim`, `entindex_attacker`), not the `victim`/`attacker` the app
read. The normaliser now accepts both spellings, maps pawns to players through the pawn's `controller` field, and resolves kill indices
to players. The simulator now uses the upstream spelling.

---

## Sources

- deadlock-api live-events source and README: https://github.com/deadlock-api/deadlock-api/tree/master/live-events
- Deadlock protobufs and current-build command/convar dump: https://github.com/SteamDatabase/GameTracking-Deadlock (`Protobufs/`, `DumpSource2/`)
- deadlock-api live-events docs (delay statement, via search): https://live.deadlock-api.com/docs/quickstart
- Observing guide (Oct 2026 update): https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28/
- College Deadlock observer guide (Sep 2026): https://collegedeadlock.com/news/deadlock-observer-guide
- Deadlock wiki console page: https://deadlock.wiki/Console
- Spectating notes (8 spectator slots): https://undeadlock.com/game/spectating
- 2-minute spectate delay report: https://forums.playdeadlock.com/threads/huge-2-min-delay-when-spectating-games.111653/
- Playcast fragment drops: https://forums.playdeadlock.com/threads/spectating-a-live-match-eventually-fails-and-disconnects-client-from-the-match.81302/
- Private-lobby spectating report (2024): https://forums.playdeadlock.com/threads/can-anyone-start-private-lobby-with-spectate.29691/
- Custom lobby spectator slots: https://siege.gg/news/deadlock-how-to-create-custom-matches
- Observer mod (MIT, HUD offset): https://github.com/Kashiwardian/Deadlock-Observer-Mod
- Observer HUD mod (tournament use): https://gamebanana.com/mods/731315
- Prior art: Valve HLTV director source (Source SDK); LHM auto cinematic observer https://lhm.gg/features/auto-cinematic-observer
