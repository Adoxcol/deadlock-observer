# Balance the teams, then plan ahead

Our Smart Observer already cuts at about a broadcast pace: **about 5 cuts a minute, a ~10 s median shot, and 90–94 % of kills in shot** on two of three replayed matches. But it is team-blind and purely reactive, and those two traits, not any side bias in scoring, cause the one-team stretches the operator saw. On replays of three real matches, **one team held at least 65 % of the screen in 17 of 36 two-minute windows, and single-team runs lasted 88–130 s**. Three things cause this: the fight on screen can never be challenged from its other side, every kill-followup jumps to the killer's team and stays there, and nothing tracks how long each team has been on screen. In the live run it was worse, because a slot-versus-entity targeting bug (now fixed) showed the wrong team on 11 of 13 cuts, and no automatic cut went out for the first 21 minutes. Pro practice and published directors point to the same fix:

- Hold fight shots for 3–8 s and quiet shots for 6–12 s. Human Dota 2 directors cut about 7.9 times a minute.
- Arrive 2–4 s before the action and leave about 2 s after a kill.
- Alternate sides inside a long fight.
- Add explicit team-coverage rules, as sim-racing directors do.

Our telemetry runs about 20 s ahead of the picture, more than twice the 8 s lookahead of Valve's own SourceTV director. That lets us replace the reactive hysteresis loop with a planner that picks the next 15–30 s of shots the way a film editor would. Deadlock's spectator client has three views a program can drive from the console: close (over the shoulder), far (chase) and free cam, via `spec_player`, `spec_dolly_in/out` and `spec_goto`. But Valve's built-in auto-director is on by default and can override our cuts, so `spec_autodirector 0` is the first command to add. The plan, in order:

1. Measure team balance and shot rhythm in the replay tool.
2. Switch Valve's auto-director off.
3. Make fight shots side-aware and add a team-balance rule.
4. Build the lookahead planner and Deadlock-specific moment signals.
5. Add close, far and overview framing only after those console commands pass live tests.

## Three views can be driven from the console, and Valve's director is still running

Deadlock uses the same Source 2 observer modes as CS2 and Dota 2: **`NONE=0, FIXED=1, IN_EYE=2, CHASE=3, ROAMING=4`**. So the CS:GO-era "`spec_mode` 4/5/6" numbering does not apply ([ObserverMode_t.h](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/schemas/client/ObserverMode_t.h)). A viewer sees three of them:

- **Close view:** the hero's normal over-the-shoulder camera. Deadlock has no first-person camera, so "in-eye" means this view.
- **Far view:** the camera pulls back and centres the hero, puts the HP bar and name above the character, and **hides aimed-ability indicators** such as Grey Talon's Charged Shot.
- **Free cam:** a detached roaming camera.

([community observer guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28); [College Deadlock guide](https://collegedeadlock.com/news/deadlock-observer-guide))

All the commands behind these views are in the retail command set:

- `spec_dolly_in` ("At zero, this will switch to in eye mode") and `spec_dolly_out` ("otherwise known as Chase Mode"), over `citadel_observer_max_dolly_level` = 16 zoom steps.
- `spec_goto x y z [pitch yaw]`, which "changes the spectate mode to roaming" and moves the camera.
- `spec_setpos` and `spec_setang`.
- `citadel_spectate_topbar_player 1..12`.

([commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt); [convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)) The project has already shown on a real Watch-tab broadcast that `spec_player n` follows the hero whose **player controller has entity index n** ([OBSERVER.md](../docs/OBSERVER.md); [camera.ts](../apps/server/src/observer/camera.ts)). The October 2026 guide update marks `spec_pos` and `spec_goto` as working, and `spec_pos` prints the current camera as a ready-made `spec_goto` line, which makes calibration easy ([guide updates](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28/updates)).

A deterministic director must use absolute commands, not relative ones, because the console cannot read back the current mode or dolly level:

- **Avoid the relative commands.** `+in_spec_mode` (the C key) only cycles modes. `spec_next`/`spec_prev` cycle **only within the current team** ([guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)), so they can never make a cross-team cut.
- **Avoid unreliable selectors.** `spec_target` numbers change from game to game, and `spec_player "<name>"` fails on names with spaces ([same guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)).
- **Use absolute recipes.** Close view is `spec_dolly_in` sent 16 times. Far view at a known zoom is close view plus k × `spec_dolly_out`. A free-cam shot is one `spec_goto`. Never send movement buttons (WASD or `+forward`), which drop the camera into free cam.
- **Developer-only knobs are out of reach.** `citadel_spectator_mode` (Directed, Free Cam, Hero Chase, PlayerView), `citadel_camera_spectator_dist` and `spec_chasedistance` are devonly. Valve documents devonly variables as unusable from the console in release builds, though that statement comes from Source 1 ([VDC console command flags](https://developer.valvesoftware.com/wiki/Console_command_flags)).
- **The custom spectator camera is reachable.** Its offsets, pivot and FOV (`citadel_camera_override_*`, `citadel_camera_overrides_enabled`) are release convars, so they can widen the hero-locked framing. They are archived, so they persist to the user's config and must be reset afterwards ([convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)).

The biggest hidden risk is Valve's own director. **`spec_autodirector` defaults to true** ("Auto-director chooses best view modes while spectating") ([convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)). Deadlock ships the SourceTV director (`CCitadelHLTVDirector`), whose `hltv_chase` and `hltv_fixed` shot events carry a target and an in-eye flag ([core.gameevents](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/core/pak01_dir/resource/core.gameevents)). In the Source SDK version of this code:

- The client camera follows those events while the auto-director is on and **retargets the followed player** ([hltvcamera.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/client/hltvcamera.cpp)).
- `spec_mode`, `spec_next` and `spec_prev` switch the auto-director off, but **`spec_player` does not** ([SpectatorGUI.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/client/game_controls/SpectatorGUI.cpp)).

Our code never sends `spec_autodirector`. Only the test kit's manual gate G7 mentions it ([OBSERVER_TEST_KIT.md](../docs/OBSERVER_TEST_KIT.md); [spectate.ts](../apps/server/src/observer/spectate.ts)). So in a playcast, Valve's director could be quietly retargeting the camera after our cuts. Whether Deadlock playcasts carry director events at all is not yet known.

Deadlock has no fight cam or overview mode. An "overview" has to be a free camera placed high with `spec_goto`. Deadlock also has no `spec_lerpto`, so every camera move is a teleport, not a smooth pan ([commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)).

| View | Absolute route from the console | Verified? | Broadcast use |
|---|---|---|---|
| Hero select | `spec_player <controller entity index>`, or `citadel_spectate_topbar_player N` | `spec_player` verified on a real broadcast; top-bar order not yet | Every cut |
| Close (over the shoulder) | `spec_dolly_in` ×16 (dolly level 0) | Command exists; effect not tested by us | Duels, 1v1/2v2, snipers and skill shots (far view hides aim indicators) |
| Far (chase) | Close, then `spec_dolly_out` ×k | Command exists; zoom per step unknown | 3v3+ fights, establishing shots |
| Free cam / overview | `spec_goto x y z pitch yaw`; return with `spec_player` + close | Guide says it works; return path not tested | 6+ hero or objective fights (Mid-Boss pit, Patron) |
| Valve auto-director | `spec_autodirector 0` | Command exists; effect in playcast is gate G7 | Must be off |
| Clean feed | `citadel_hide_replay_hud 1`, `citadel_hud_visible 0`, glow toggles, `citadel_unit_status_hero_name_mode 1`, `engine_no_focus_sleep 0` | Guide recipe; hero-name mode verified in the dump | Overlay-friendly picture with hero names instead of player names |

The clean-feed recipe comes from the tournament guide ([guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)). Two reliability notes:

- One report says toggling the HUD while in free cam often crashes the game ([forum](https://forums.playdeadlock.com/threads/replays-crash-when-hud-is-toggled-in-freecam.126319/)).
- Our live run crashed in the same second as one `spec_player` switch, cause unknown ([OBSERVER.md](../docs/OBSERVER.md)).

So every new console command should be tested on its own on a live client before the director relies on it.

## Good broadcasts cut every 4–8 seconds in a fight and land 2–4 seconds early

The few hard numbers that exist agree well.

**Valve's SourceTV director:**

- **Shot length.** In Source SDK 2013, shots are bounded at **4–8 s with a 6 s default** ([hltvdirector.h](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.h)). An older SDK copy has 2/4/8 ([older mirror](https://swarm.workshop.perforce.com/files/guest/knut_wikstrom/ValveSDKCodedlls/hltvdirector.h)).
- **Aftermath.** A shot that shows a hurt or a death ends **2 s after the event**.
- **Lookahead.** The director sorts upcoming events into 2-second windows up to 8 s ahead and prefers the one **2–4 s ahead**, so viewers see the build-up ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)).

**Human directors (Dota 2).** A 2026 preprint measured them on pro broadcasts:

- They cut **7.9 times a minute** (about a 7.6 s mean shot). They "hold most shots for several seconds", and they often stay put when a kill happens elsewhere.
- They showed only **50.3 % of kill-seconds** and 37.4 % of fight-seconds.
- A hand-written rule close to our director's design cut 5.8 times a minute. It covered **78.5 % of kills** but agreed with the human choice only **25.4 %** of the time.

([DirCast, arXiv 2610.31734](https://arxiv.org/html/2610.31734v1); preprint, with some inconsistencies between its tables and text). Covering kills is a floor, not the objective.

**Stability is what viewers notice.**

- In a controlled StarCraft study, adding "track until the next event" to a jumpy detector cut camera instability **15–85×**. Viewers rated it significantly better for camera movement, immersion and satisfaction, and 9 of 12 said the jumpy version made immersion harder ([Sci. Rep. 2025](https://www.ebi.ac.uk/europepmc/webservices/rest/PMC11928633/fullTextXML)).
- The LCK's main observer puts viewer comfort first and avoids rapid camera changes, "even when the observer knows what is coming".
- With two fights at once, the first one to start is the main shot, and he switches when a death ends it ([Inven Global](https://www.invenglobal.com/articles/12061/interview-meet-jonnastrong-the-main-observer-of-the-lck-an-observer-is-like-a-cameraman-plus-director)).
- Overwatch crews stay with a fight until it resolves, then move to the winner "to keep the flow" ([GosuGamers](https://www.gosugamers.net/overwatch/features/42099-a-behind-the-scene-interview-with-overwatch-observer-seenkay)).

**Sim-racing directors** set the outer bounds:

- iRacingReplays: a **4 s minimum and 15 s maximum gap between cuts**, and a **3 s anticipation** before each event ([iRacingReplays](https://github.com/pwillia7/iRacingReplays)).
- Sim RaceCenter: a 3 s minimum hold, a cut after 20 s with nothing new, and a 30 s ceiling ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)).

Timing relative to the action matters as much as shot length. Two sources show what goes wrong:

- **Reacting too late.** One sim-racing user complains that RaceRoom's built-in director "never switches the camera in time for the incident" ([Reiza forum](https://forum.reizastudios.com/threads/automobilista-2-auto-director-for-broadcasts.31141/)). The Virtual Cinematographer paper names the same weakness in rule-based directors: minimum-length rules can make them **miss a critical action** ([He, Cohen & Salesin 1996](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)).
- **Using foreknowledge too obviously.** PGL once built a slightly delayed observer setup so observers could cut to the killer. **Valve rejected it**, because cutting to a player just before a fight gave away who would win ([SYFY WIRE](https://www.syfy.com/syfy-wire/nerdy-jobs-digital-camera-crews-capture-esports-biggest-moments)).

The rule that follows: land 2–4 s before the first damage, leave 2 s after a kill, and never let the cut itself telegraph the result.

Against these benchmarks, our director is not jittery but it is mechanical and late ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)):

- **Pace.** It makes 5.0–5.2 cuts a minute with a 9.8–10.4 s median shot. Only 5–8 % of shots are under 3 s.
- **Fixed timers show through.** About a quarter of match A's shots (45 of 175) end at 15–20 s, because the 15 s ambient maximum expires. The director spends 29–33 % of all time in `min-hold`.
- **It decides late.** A kill-followup comes 1.8 s after the kill. A "better shot" cut comes a median 1.1–1.7 s after the new target already scored higher. For fights that produced a kill, the camera arrived p90 13–21 s after the fight turned hot.
- **Lead-in before kills is thin.** In match A, **19 of 79 covered kills had under 3 s of lead-in**.
- **The head start is wasted.** The agent releases each decision 1.5 s before the picture reaches it (`anticipationSec`) ([agent.ts](../apps/server/src/observer/agent.ts)). That only time-shifts a decision made without the future. It is not anticipation.

**Recommended cadence:**

- **Fights:** a hard floor of 3–4 s per shot, typically 4–8 s. Hold through each kill plus 2 s. In a long fight, cut between sides every 5–10 s.
- **Quiet play:** 6–12 s shots, each ending with a deliberate move to the other team or another lane.
- **Overall:** about 6–7 cuts a minute and a 7–8 s median shot. Shot lengths should spread smoothly (a log-normal shape), not cluster at a timer's limit.

## Team-blind rules, not side bias, produced the one-team stretches

What the operator saw has three causes:

- **No cuts at first.** No automatic cut went out for the first 21.4 minutes, because cuts were held until the picture delay (`:lead 33`) was entered. The camera stayed wherever it had been left.
- **The targeting bug.** In the roughly two minutes of automatic cuts, the program sent player slots, but `spec_player` takes entity indices. **11 of 13 cuts showed a hero from the other team than intended**, and viewers saw team 2 on 10 of 13.
- **The director itself was one-sided.** It had picked team 3 for 10 of the 13 cuts. Both the intended and the shown sequences contained **only 3 team changes in 13 cuts** ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)).

The bug is fixed: entity targeting is now the default ([camera.ts](../apps/server/src/observer/camera.ts)). The director's own one-sidedness is structural.

Over whole matches, screen time looks balanced (team shares of 51–58 %, with 57–59 % of cuts changing team), which explains why nobody noticed. Over shorter windows it swings widely:

- Team 2's share per 5-minute window ranges 39–71 % in match A, 43–85 % in B and 27–73 % in C.
- One team holds at least 65 % of the screen in **47 % of two-minute windows**.
- The longest single-team runs are **107.5 s, 88.0 s and 129.5 s**.

Several suspects were ruled out:

- **No side bias in scoring.** Team 2's screen share correlates with team 2's souls lead with r = 0.57, −0.20 and −0.29 in the three matches. The camera neither follows the winner nor the loser.
- **Not ties.** Exact ties between top candidates occur in 0.4–3.1 % of steps.
- **Not entity indices.** Controller entity indices are not sorted by team.

([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md))

Four structural rules cause the one-team stretches:

- **The fight on screen cannot be challenged from its other side.** Each fight is a single candidate aimed at one "focus" hero, and the challenger must have a different key ([director.ts:129-130, 188-191](../apps/server/src/observer/director.ts)).
  - The focus is on the other team from the camera for **38–43 % of fight-shot time**.
  - In match A the focus changes 570 times to the other team. None of those can produce a cut.
  - On top of this, `pre-kill-lock` freezes whichever hero is on camera for 9–12 % of all time, even when the threatened hero is on the other side ([director.ts:200](../apps/server/src/observer/director.ts)).
- **Kill-followup always cuts to the killer.** Every kill-followup changed team (37/37, 16/16, 15/15). The camera then rode the killer's team for a median 13–17 s, p90 40–52 s ([director.ts:159-165](../apps/server/src/observer/director.ts)).
- **Ambient rotation ignores teams.** When a quiet shot reaches its maximum hold, the director picks the best candidate of either team, so only 33–67 % of these rotations change team. Net-worth "carry" alone decided the top quiet candidate in 53 % of match A's quiet steps ([director.ts:204](../apps/server/src/observer/director.ts); [scoring.ts:175-188](../apps/server/src/observer/scoring.ts)).
- **Nothing tracks teams.** The ping-pong penalty is per hero, so moving A→B→C→D within one team costs nothing.

Tuning the existing knobs (no kill-followup, no carry, looser hysteresis and minimum hold) moved the share of cross-team cuts by at most ±9 points and left runs of about 100 s ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)). **Balance needs new behaviour, not new numbers.**

No league publishes a screen-time quota. Fairness in professional broadcasts comes from narrative rules:

- **Valve swaps perspective.** On hurt and death shots, Valve's director **swaps between attacker and victim** (p 0.3 or 0.7, depending on view) ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)).
- **Overwatch crews** stay on the losing hero until the fight resolves, then move to the winner ([GosuGamers](https://www.gosugamers.net/overwatch/features/42099-a-behind-the-scene-interview-with-overwatch-observer-seenkay)).
- **Sim-racing directors** write explicit coverage rules ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)):
  - battles get **8–15 s shots that alternate between the two drivers**;
  - no driver gets **more than 3× average screen time**;
  - a driver uncovered for 5 minutes becomes a priority;
  - at least 4 drivers are shown every 2 minutes;
  - no camera group is used more than 3 times in a row.
- **iRacingReplays** penalises recently shown drivers. Exciting action may shrink that penalty, but never below 40 % of its base value ([iRacingReplays](https://github.com/pwillia7/iRacingReplays)).
- **Viewers complain about short coverage.** Apex ALGS fans complained that teams were on screen too briefly, and the league answered with viewer-controlled Multiview ([esports.gg](https://esports.gg/news/apex-legends/multiview-coming-to-apex-algs-playoffs-twitch-drops-also-returning/)).

**Proposed balance rules for the Smart Observer.** These are my design, built from the rules above:

1. **Soft team term.** Track each team's screen share over a rolling 60–120 s window. Boost the under-shown team's candidates, but only while that team has at least 3 heroes alive.
2. **Hard run cap.** No single-team run longer than about 45 s while the other team has a reasonable shot available.
3. **One candidate per side** in every fight.
4. **Balanced kill-followup.** After a kill, choose between the killer and the victim's side instead of always taking the killer.
5. **Alternating quiet rotation** between the two teams.

**Targets:** 40–60 % team share per 5-minute window while both teams have at least 3 alive, and pauses and wipes excluded from the measurement.

## Deadlock's clock and objectives announce most big moments minutes ahead

Deadlock has 3 lanes played as duos and objectives at fixed positions:

- **Per team and lane:** a Guardian, a Walker and 2 Base Guardians. Guardians lose their damage resistance at **12:00**, Walkers at **18:00**.
- **Per team:** 2 Shrines that must fall before the Patron, which has two phases.
- **Neutral objectives on timers** ([deadlock.wiki/Objectives](https://deadlock.wiki/Objectives); [deadlock.wiki/Map](https://deadlock.wiki/Map)):
  - Sinner's Sacrifice from 8:00, respawning 5 min after it is cleared.
  - The Soul Urn at 10:00 on York, then at each 5-minute mark.
  - The Unstable Rift at 11:00 ±1, then 7 ±1 min after each one ends, with a 60 s in-world indicator and a 25 s global announcement ([patchlock.dev](https://patchlock.dev/archive/2026-06-30/)).
  - The Mid-Boss, which respawns 7, 6, then 5 min after each kill and drops 3 Rejuvenator crystals that either team can claim or steal.
- **Respawn time** ramps from **8 s to 35 s between minutes 5 and 20**. A team that wins a late fight therefore has up to 35 s of numbers advantage, the classic moment for a Walker, Shrine or Patron push ([patchlock.dev](https://patchlock.dev/archive/2026-06-30/)).
- **Match pace.** Matches average **35:46** ([deadlock.coach](https://deadlock.coach/en/game-length/deadlock/current-patch)). Before the September 2026 map rebuild, the first Mid-Boss fell at about 29 min on average ([deadlock-api](https://deadlock-api.com/blog/2026-patches-meta-shift)). Our three recordings ran at 2.3–2.7 kills a minute.

At today's 5 cuts a minute, that leaves only about two shots per kill, so the director cannot chase every kill. It has to choose which ones to show.

Telemetry sees most of this:

- **Objectives.** The stream carries `mid_boss`, `boss_tier2`, `boss_tier3`, `destroyable_building`, `trooper_barrack_boss`, `base_defense_sentry` and `shielded_sentry`, each with health, position and team.
- **Heroes.** It carries `ultimate_cooldown_end`, `assigned_lane` and `net_worth` per player.
- **Gaps.** It has no Rift, Urn or Rejuvenator entity and no non-ultimate cooldowns. The tested private-lobby broadcast had no combat-log entries at all. Which objective entity is a Guardian, Walker, Shrine or Patron is still unconfirmed ([SMART_OBSERVER_FEASIBILITY.md](../docs/SMART_OBSERVER_FEASIBILITY.md)).
- **Ultimates.** When a player's `ultimate_cooldown_end` jumps forward, the ultimate was just cast. A ready ultimate on a hero whose ult can swing a team fight raises the stakes before the fight starts. Current tier lists single out Dynamo and Seven, but those lists are opinion and predate the six newest heroes ([Beebom](https://beebom.com/deadlock-tier-list-best-heroes/amp/); [Of Zen and Computing](https://www.ofzenandcomputing.com/deadlock-tier-list-2/)).

The table ranks the moments. The ranking is my judgement, built on the cited mechanics.

| Priority | Moment | Warning available | Telemetry signal | Director handling |
|---|---|---|---|---|
| P0 | Patron or Shrine push and final fight | Minutes | `boss_tier3`/`shielded_sentry` health falling; 4+ attackers in base; defenders still respawning | Highest objective weight late; overview or far framing; hold through the end |
| P0 | Team fight (4+ per side) | 5–15 s (heroes converging) | Opposing heroes closing; damage spikes; ultimates ready | Arrive 3 s early; cut between sides every 5–10 s; far view |
| P0 | Mid-Boss kill and Rejuvenator crystal steal | Minutes (respawn timer), then seconds | `mid_boss` health falling with both teams near the Broadway sewer | Anticipation from 30–60 s before; stay through the crystal pickup |
| P1 | Walker or Base Guardian falling; Rift or Urn fights | 10–60 s | Objective health slope × attackers nearby; heroes heading to the York/Greenwich Rift spot; scheduled spawn times | Schedule-based anticipation; balance which side gets the shot |
| P1 | Gank or pick-off | 3–10 s | 2+ enemies closing on one low or isolated hero; arrivals by zipline or teleporter | Show the target with lead-in; the lone hero in a 1vN is the default subject |
| P2 | Guardian kill, Sinner's Sacrifice, multikill or shutdown | Seconds | Building health; `sinners_sacrifice` health; `hero_killed` bursts | Normal fight scoring |
| P3 | Lane farming and trades | — | Little damage; nobody converging | Rotate lanes and teams every 6–12 s; pre-position on the next fight the planner sees |

Two craft notes from other games carry over:

- **Quiet phases.** The LCK observer watches the minimap more than the main screen and, when nothing is happening, defaults to the lane where trades happen most ([Inven Global](https://www.invenglobal.com/articles/12061/interview-meet-jonnastrong-the-main-observer-of-the-lck-an-observer-is-like-a-cameraman-plus-director)). Deadlock's equivalent is to rotate across lanes and both teams while biasing toward the next fight that the lookahead can see.
- **Snipers.** Far view hides aimed-ability indicators, so long-range shooters and skill-shot heroes should stay in close view ([College Deadlock guide](https://collegedeadlock.com/news/deadlock-observer-guide)).

## A 20-second head start lets the director edit instead of react

Valve's SourceTV director is the right model to copy:

- It needs a delay of at least 10 s.
- It sorts the future into 2/4/6/8 s windows and prefers the 2–4 s one.
- It ranks events on a coarse 0–10 scale (hurt 5, death 7).
- Every 0.5 s it re-ranks players by `1/sqrt(dist) × facing` within 1024 u, and it adds up each player's rank over the whole planned shot before choosing.
- A human camera operator overrides it immediately.

([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp); [player.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/player.cpp); [multiplay_gamerules.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/shared/multiplay_gamerules.cpp))

Our situation is better than Valve's. Telemetry stayed **19.8–23.6 s ahead** of the broadcast start, and the Watch-tab client adds another 8.5–9.2 s of delay (the live run used a 33 s lead) ([OBSERVER.md](../docs/OBSERVER.md)). So the Smart Observer is in a replay tool's position, not a live director's. That is exactly why iRacingReplays can cut 3 s before each incident: it scans the replay first ([iRacingReplays](https://github.com/pwillia7/iRacingReplays)).

The sim-racing tools score each subject the same way: **action score + position score − variety penalty − over-exposure penalty + bonuses**, recomputed several times a second, with the top subject taken at each allowed cut ([iRacingReplays](https://github.com/pwillia7/iRacingReplays); [PitLane Systems](https://www.pitlanesystems.com/docs/director)). Our scoring already covers the action half. The penalties are the missing half, and they are what the balance rules above add.

The planning half comes from automatic film editing. Galvane et al. treat editing as a semi-Markov dynamic program. Its cost has three parts: a per-frame shot cost, a per-cut transition cost, and a **rhythm cost equal to the negative log-likelihood of a log-normal shot length**, `(ln d − µ)²/(2σ²) + ln d`, tuned to a target average shot length. It runs in O(M²·N·H) for M cameras, N frames and a maximum shot length H. In a 21-person study each cost term measurably improved perceived quality, and the expert's edit was not significantly better ([Galvane et al., AAAI 2015](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)). Multi-camera sports scheduling likewise treats each switch as a cost and uses future information to limit switching ([Daniyal & Cavallaro](https://typeset.io/pdf/multi-camera-scheduling-for-video-production-52mrjusg81.pdf)).

**Mapping this onto the Smart Observer:**

- **Shape of the problem.** M = 12 heroes, plus an overview pseudo-camera later. Time runs in 0.5 s slots across the known window (the lead minus a 2–3 s safety margin, so about 17–30 s). Shots last at most about 30 slots. One solve is roughly 10⁵ operations, so replanning every 0.5 s costs almost nothing.
- **Rewards.** Fight intensity, objective stakes, team balance, and kills seen with 2–4 s of lead-in.
- **Costs.** Each cut. Returning to a hero shown within 20 s. Cutting away within 1.5 s before a kill that involves the outgoing hero. Arriving on a hero who dies off-screen within 2 s.
- **Commit rule.** Commit only the first cut, and adopt a changed plan only when it beats the old one by a margin. This is the plan-level version of the StarCraft "track, don't re-detect" stability rule.
- **Fallback.** If the lead falls below about 6 s (it shrinks when live-events falls behind), drop back to the reactive director.
- **What it replaces.** The planner makes `confirmSec`, the `emergency` rule and most of the death-hold delay unnecessary. They are reactive debouncers, and they favour the shot already on screen.

Foreknowledge brings one new danger: spoilers. A planner that always knows the killer can always show the killer, which is the outcome Valve vetoed ([SYFY WIRE](https://www.syfy.com/syfy-wire/nerdy-jobs-digital-camera-crews-capture-esports-biggest-moments)). Two rules avoid it:

1. Choose the perspective from the build-up (who starts the fight, who is under threat, which team has had less screen time), not from the outcome.
2. Keep the camera on the killer for roughly 30–50 % of on-camera kills. That mirrors Valve's 0.3–0.7 swap probability, and it avoids today's 23–25 %, where the victim dominates.

At a 3 s lead the cut no longer telegraphs the kill. Learned death predictors in Dota 2 manage only 0.38 precision at a 5 s horizon ([Katona et al. 2019](https://arxiv.org/abs/1906.03939)). Our window holds the real outcome instead, so prediction is only needed past its edge.

The integration points are already clear in the code ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)):

1. **`run.ts`:** expose each step's frame and scored candidates ([run.ts:79-123](../apps/server/src/observer/run.ts)).
2. **`agent.ts`:** replace the agent's FIFO of finished decisions with a planner at the release path ([agent.ts:122-163](../apps/server/src/observer/agent.ts)).
3. **`director.ts`:** reuse candidate construction from `director.ts`.
4. **`replay.ts`:** add a planned or "oracle" replay mode, so causal and lookahead runs can be compared on the same recordings ([replay.ts](../apps/server/src/observer/replay.ts)).

## Fourteen changes, in priority order

P0 items remove blind spots and outside interference. P1 items fix team balance in the existing reactive director. P2 items add rhythm, lookahead and Deadlock-specific signals. P3 items add framing once the console commands are proven live. The start values are my proposals, grounded in the cited ranges, and are meant to be tuned on recordings. Every new setting must be added to `SwitchConfig`/`DEFAULT_PROFILE`, because `resolveProfile` rejects unknown keys ([profiles.ts](../apps/server/src/observer/profiles.ts)).

| # | Pri | Change | Where | Start values | Success shows as |
|---|---|---|---|---|---|
| 1 | P0 | Add team and rhythm metrics: per-team share over rolling 2-min and 5-min windows, single-team run lengths, cross-team cut share, shot-length histogram, shots < 2 s, A→B→A within 20 s, cuts < 1.5 s before a kill involving the outgoing hero, per-team kill coverage with ≥ 2 s lead-in, killer share, longest time any hero goes unshown | `ReplayMetrics`/`computeMetrics` ([metrics.ts:25-59](../apps/server/src/observer/metrics.ts)), report ([replay.ts:78-93](../apps/server/src/observer/replay.ts)); port the audit scripts | — | Baseline for every other change |
| 2 | P0 | Send `spec_autodirector 0` once the console is verified and after every reconnect; query it with no argument after the first cut | [spectate.ts](../apps/server/src/observer/spectate.ts) `onState('verified')`, next to `tv_debug 1` | `0` | No target changes in the game log that we did not command (gate G7) |
| 3 | P0 | Never go silent: measure the picture delay before the first fight (gate G5), or start from a measured default and show a warning, instead of holding every cut | `timingHold` in [agent.ts](../apps/server/src/observer/agent.ts); lead handling in spectate.ts | Default ≈ 20 s (floor of the measured 19.8–23.6 s) | Automatic cuts from minute 0 |
| 4 | P1 | Team-balance term plus a hard single-team run cap | State ([director.ts:30-46](../apps/server/src/observer/director.ts)), candidate scoring ([director.ts:125-132](../apps/server/src/observer/director.ts)); new `SwitchConfig` keys | `teamWindowSec` 120 (60 s half-life); factor `clamp(1 + 2·(0.5 − share), 0.7, 1.4)`, only while the under-shown team has ≥ 3 alive; `teamRunCapSec` 45 | Two-minute windows with ≥ 65 % one team: 47 % → < 20 %; longest run < 45 s |
| 5 | P1 | Side-aware fight candidates (`e:<id>:<team>`, target = the best hero on each side); the challenger excludes only the current side | [director.ts:129-130, 188-191](../apps/server/src/observer/director.ts); focus per side in [scoring.ts:159-166](../apps/server/src/observer/scoring.ts) | `sideSwapMinHoldSec` 4; side-swap hysteresis 0.15 | Fight-shot time on the focus 43–49 % → > 60 %; team changes inside fights |
| 6 | P1 | `pre-kill-lock` locks the fight, not the hero: a swap to the threatened side stays allowed while the kill is ≥ 3 s away (exact once the planner lands) | [director.ts:200](../apps/server/src/observer/director.ts) | `lockThreat` 0.6 unchanged | Less locked time spent on the safe side |
| 7 | P1 | Balanced kill-followup: after the death hold, choose among the killer, the victim's nearest live teammate and the best other candidate, using the balance factor | [director.ts:159-165](../apps/server/src/observer/director.ts) | `deathHoldSec` 1.75 → 2.0 (Valve's 2 s) | Kill-followup cross-team share 100 % → ~50 %; post-kill run p90 40–52 s → < 25 s |
| 8 | P1 | Team-aware quiet rotation: prefer the other team when its best quiet candidate is within 25 % of the top; shrink the carry term | [director.ts:204](../apps/server/src/observer/director.ts); [scoring.ts:175-188](../apps/server/src/observer/scoring.ts) | `ambientWeights.carry` 0.2 → 0.05; `ambientMinHoldSec` 8 → 6; `ambientMaxHoldSec` 15 → 12 | No 15–20 s spike; > 70 % of quiet rotations change team |
| 9 | P2 | Replace hard timers with age-dependent hysteresis: the challenger's required margin shrinks from 0.3 at the minimum hold to 0 at 1.5× the target shot length | [director.ts:201-212](../apps/server/src/observer/director.ts) | `minHoldSec` 5 → 4; target 6 s for fights, 9 s for quiet shots | 6–7 cuts/min; 7–8 s median; smooth spread of shot lengths |
| 10 | P2 | Lookahead planner (semi-Markov DP, receding horizon) | New `planner.ts`; [agent.ts:122-163](../apps/server/src/observer/agent.ts); [run.ts](../apps/server/src/observer/run.ts) | 0.5 s slots; 2.5 s margin; 3 s lead-in (2–4); 2 s aftermath; 3–4 s minimum shot; target average 7–8 s, σ 0.7; replan every 0.5 s; reactive below a 6 s lead | Kills with < 3 s lead-in → < 5 %; fight-arrival p90 → < 5 s; 0 bad cuts |
| 11 | P2 | Deadlock moment features: objective-schedule anticipation, ultimate-ready and ultimate-cast signals, numbers-advantage windows after a won fight, late-game Shrine and Patron weight | [scoring.ts](../apps/server/src/observer/scoring.ts); [frames.ts](../apps/server/src/observer/frames.ts) (`ultimate_cooldown_end`); `objectiveWeights` | Anticipation ramp 30–60 s before Urn, Rift and Mid-Boss; late-game `boss_tier3` and `shielded_sentry` ≥ `mid_boss` | More objective-damage seconds on screen |
| 12 | P3 | Close and far framing via dolly; the kind is chosen at the cut, at most one reframe per shot, never during `pre-kill-lock`; skill-shot heroes stay close | [camera.ts:37-52](../apps/server/src/observer/camera.ts); queue reframes in [agent.ts:122-126](../apps/server/src/observer/agent.ts) | Close = 16× `spec_dolly_in`; far = close + k× `spec_dolly_out`, k calibrated live | Command rate stays below 2× today's; viewer ratings |
| 13 | P3 | Overview free cam for fights of 6+ heroes or objective fights, via `spec_goto` above the fight's centre; return with `spec_player` plus close | camera.ts; `centroid`/`spread` from [engagements.ts](../apps/server/src/observer/engagements.ts) | 800–1500 u back, 600–1200 u up, pitch calibrated with `spec_pos` | Only after the return path passes a live test |
| 14 | P3 | Clean-feed convars at start, reset on exit | spectate.ts | `citadel_hide_replay_hud 1`, glows off, `citadel_unit_status_hero_name_mode 1`, `engine_no_focus_sleep 0` | Overlay-ready picture with hero names |

Three cautions apply to the table:

- **Shot kinds and command load.** The director already computes shot kinds (match A: POV 58 %, overhead 23 %, chase 19 %), but sending all 171 of match A's reframes (about 5.2 a minute) would double the command load. That is why item 12 limits reframes and chooses the kind at the cut ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)).
- **Close view in fights.** Overwatch crews avoid switching to third person in the middle of a fight and use it only to transition from free cam into a hero's view ([GosuGamers](https://www.gosugamers.net/overwatch/features/42099-a-behind-the-scene-interview-with-overwatch-observer-seenkay)). Deadlock's close view is already third-person, so hard cuts between heroes are fine, but view changes should happen at cuts, not mid-shot.
- **Gate G7 cuts both ways.** If `spec_autodirector 1` turns out to direct the camera in Deadlock, it also gives us a free baseline to compare against ([SMART_OBSERVER_FEASIBILITY.md](../docs/SMART_OBSERVER_FEASIBILITY.md)).

## Measure balance and rhythm in windows, not just kill coverage

The director is deterministic, and `ShadowRun` replays a whole recording in 17–31 s, so every change can be regression-tested on matches A, B and C before it goes live ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)). The audit's measurement scripts (`capture.mts`, `analyze.mts`, `analyze2.mts`, `runs.mts`) sit in the session scratchpad at `director-audit/` (temporary, not committed), which can be cleared, so their logic belongs in `metrics.ts` (item 1).

The next recordings should include a match from 0:00 and one to the Patron. Today, early laning and end-game are each covered by a single match, and the knob variants were run on match A only. The targets below combine the cited benchmarks with my judgement where no benchmark exists.

| Metric | Now (A / B / C) | Target | Basis |
|---|---|---|---|
| Cuts per minute | 5.2 / 5.1 / 5.0 | 6–7 | Human Dota directors 7.9; SourceTV 4–8 s shots ([DirCast](https://arxiv.org/html/2610.31734v1); [hltvdirector.h](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.h)) |
| Median shot; 15–20 s spike | 10.4 / 10.2 / 9.8 s; 45 of 175 shots in A | 7–8 s; no spike | Expert edit average 6.6 s ([Galvane](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)) |
| Shots < 2 s | 5 of 175 in A | ≈ 0 except emergencies | SourceTV minimum; DirCast's 3 s rule |
| Team 2 share per 5-min window | 39–71 / 43–85 / 27–73 % | 40–60 % while both teams have ≥ 3 alive | Racing coverage caps ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)) |
| Two-minute windows with one team ≥ 65 % | 8/17, 4/9, 5/10 | < 20 % | My target |
| Longest single-team run | 107.5 / 88.0 / 129.5 s | < 45 s, wipes and pauses excluded | "No group more than 3 times in a row" |
| Most-shown ÷ least-shown hero | 2.5–6.5× | ≤ 3× | Racing 3× cap |
| Kill with victim or killer on camera | 57 / 48 / 49 % | ≥ 60 % | |
| Kill in shot | 94 / 92 / 70 % | ≥ 90 % as a floor, not a goal | Humans 50.3 % ([DirCast](https://arxiv.org/html/2610.31734v1)) |
| Covered kills with < 3 s lead-in | 19/79, 5/46, 5/30 | < 5 % | SourceTV 2–4 s; iRacing 3 s |
| Fight arrival p90 (fights with a kill) | 13.1 / 19.7 / 21.1 s | < 5 s | Requires the planner |
| Killer share of on-camera kills | 23 / 25 / 24 % | 30–50 % | Valve's 0.3–0.7 swap |
| Bad cuts (< 1.5 s before a kill on the outgoing hero) | Not measured | 0 | "Don't cut mid-overtake" ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)) |
| Ping-pong A→B→A within 20 s | Not measured | Near 0 | |

**Live tests, run separately and in this order, each with the game log open** (the log names the hero model the camera loads, to the second):

1. **G7:** set `spec_autodirector` to 0, then 1, and watch whether the camera moves on its own.
2. **G5:** a measured picture delay.
3. `spec_mode 2/3/4` with an argument.
4. `spec_dolly_in`/`spec_dolly_out`: how far each step moves, and whether `spec_player` resets the dolly level.
5. `spec_goto` in a playcast, then the return to a hero.
6. Whether `spec_setang` works outside free cam.

The same game-log model lines give a permanent live check: compare the team the director **intended** with the team actually **shown**. That comparison is what exposed the slot-versus-entity bug ([OBSERVER.md](../docs/OBSERVER.md)), and it should raise an alert whenever a single-team run passes 60 s.

**Human judgement.** Telemetry metrics cannot say what "good" looks like, and the engagement radii were never checked against video ([audit](../research_notes/Deadlock%20observer%20camera%20directing/our_director_audit.md)), so two kinds of human judgement are needed:

- **Operator takes as labels.** Log the operator's manual `take` commands. They show what a person wanted on screen at that moment.
- **A blind comparison.** Show community viewers 2–3 minute clips cut by the current director and by the new one, plus versions with single rules removed (no balance term, no lead-in), and collect ratings. This is the method of Galvane's 21-person study and the StarCraft stability study.

## Conclusion

The operator's complaint and the director's healthy match totals are both true. Team balance is a property of 1–2 minute windows, and no current metric looks at that scale. That is the most transferable lesson here: a director that is fair on average can still feel one-sided, so balance has to be built in as state and measured in windows. Tuning thresholds will not create it. The second shift is in what can go wrong. With a 20–30 s head start, the Smart Observer can see every kill coming, more than any human observer or Valve's 8 s SourceTV director could. So the risk moves from missing kills to spoiling them, and to the camera feeling mechanical. The right model is a film editor working a short known future with costs for rhythm and continuity, not a reactive scorer with debounce timers.

The weakest link is now the console layer, not the decision logic. Valve's auto-director is on by default and may be silently competing with our cuts. Close, far and overview framing depend on commands that nobody has yet tested on a live Deadlock client. And one `spec_player` switch coincided with a game crash. Until those gates pass, the most valuable work is everything that only issues `spec_player`: balance, side-aware fights, and lookahead. That work can ship and be measured offline today.
