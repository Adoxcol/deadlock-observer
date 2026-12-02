# Deadlock spectator / broadcast camera: views, modes, controls and what netcon can drive

Labels used on every claim: **[VERIFIED]** = seen in Deadlock's own files or dumps; **[DOCUMENTED]** = a third-party source says so; **[INFERRED]** = reasoned from CS2 / Dota 2 / Source SDK analogy or from verified names, not seen working in Deadlock. Build reference: the installed game and SteamTracking's GameTracking-Deadlock are both at ClientVersion 6883, SourceRevision 11282490, VersionDate Nov 28 2026 ([installed steam.inf](file:///G:/SteamLibrary/steamapps/common/Deadlock/game/citadel/steam.inf); [GameTracking steam.inf](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/steam.inf)). The local `commands.txt` dump is byte-identical to GameTracking's current `DumpSource2/commands.txt`, which was last changed at build 6871 on 2026-11-26 (checked by diff). All game files were read only. `cfg/citadel_keys.lst` (default key list) was extracted read-only from `pak01_dir.vpk` into the scratchpad.

## 1. What spectator modes exist (`spec_mode` values, in-eye / over-the-shoulder vs chase vs free cam vs fixed), and which `citadel_spectat*` / `citadel_camera_*` controls exist?

### Takeaway
Deadlock uses the same Source 2 observer enum as CS2 and Dota 2: `OBS_MODE_NONE=0, FIXED=1, IN_EYE=2, CHASE=3, ROAMING=4` (so `spec_mode 4/5/6` from CS:GO numbering is wrong for Deadlock). In practice a viewer sees three views: **close view** (in-eye, the spectated player's own over-the-shoulder camera), **far view** (chase, a pulled-back camera centred on the hero, reached by dollying out), and **free cam** (roaming). The deterministic console routes are `spec_dolly_in` / `spec_dolly_out` (in-eye vs chase), `spec_goto` / `spec_setpos` (force roaming at a position), and `spec_setang` (aim). The Dota-style `citadel_spectator_mode` (0=Directed, 1=Free Cam, 2=Hero Chase, 3=PlayerView) is development-only.

### Cited Findings
- [VERIFIED] Deadlock's `ObserverMode_t` enum is `OBS_MODE_NONE = 0, OBS_MODE_FIXED = 1, OBS_MODE_IN_EYE = 2, OBS_MODE_CHASE = 3, OBS_MODE_ROAMING = 4, NUM_OBSERVER_MODES = 5`. — [GameTracking-Deadlock ObserverMode_t.h](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/schemas/client/ObserverMode_t.h)
- [VERIFIED] The observer state is networked as `CPlayer_ObserverServices { uint8 m_iObserverMode; CHandle m_hObserverTarget; ObserverMode_t m_iObserverLastMode; bool m_bForcedObserverMode; float m_flObserverChaseDistance; ... }`. The Deadlock subclass adds `m_nCurrentObservedTeam`, `m_hLastObserverTarget`, `m_hPreviousTeamTarget`, `m_angTargetCamera`, `m_vTargetCameraPos`. — [CPlayer_ObserverServices.h](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/schemas/client/CPlayer_ObserverServices.h); [CCitadelPlayer_ObserverServices.h](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/schemas/client/CCitadelPlayer_ObserverServices.h)
- [VERIFIED] The observer movement component has `float m_flRoamingSpeed; bool m_bHasFreeCursor;`. — [CCitadelObserver_MovementServices.h](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/schemas/client/CCitadelObserver_MovementServices.h)
- [VERIFIED] These spectator commands exist at build 6883. Flags in parentheses. "release" means the command is in the shipped command set; "cheat" needs cheats; "developmentonly" is hidden in retail.
  - `spec_mode` (clientdll clientcmd_can_execute): "Set spectator mode".
  - `spec_next` / `spec_prev` (clientcmd_can_execute): "Spectate next/previous player".
  - `spec_player` (clientcmd_can_execute): "Spectate a player by name or slot".
  - `spec_target` (release): "Changes the target being spectated".
  - `spec_dolly_in` (release): "Moves the spectator camera position toward target. At zero, this will switch to in eye mode."
  - `spec_dolly_out` (release): "Moves the spectator camera position away from target target. This is otherwise known as Chase Mode."
  - `spec_goto` (release): "Changes the spectate mode to roaming and go to the location: spec_goto x y z <pitch yaw optional>".
  - `spec_setpos` (release): "Changes the spectate mode to roaming and moves the spectator camera: spec_setpos x y <z optional>".
  - `spec_setang` (release): "Points the spectator camera: spec_setang pitch yaw".
  - `spec_pos` (cheat): "dump position and angles to the console".
  - `spec_stopsound` (release).
  - Dev-only: `spec_lock_to_current_player`.
  - Source: [GameTracking-Deadlock commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)
- [VERIFIED] Deadlock-specific spectator commands:
  - `citadel_spectate_topbar_player` (clientdll release): "While spectating, switch to the Nth hero on the top bar, numbered 1-12 from left to right".
  - `citadel_spectator_voice_mode_toggle` (release).
  - Dev-only: `citadel_spectate_account_id` and `citadel_spectate_lobby_id`.
  - Source: [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)
- [VERIFIED] Spectator mode and camera convars:
  - `citadel_spectator_mode 0` (developmentonly clientdll defensive): "Toggles the spectator mode: 0=Directed - 1=Free Cam - 2=Hero Chase - 3=PlayerView".
  - `citadel_spectate_directed_mode_enabled false` (developmentonly, replicated).
  - `citadel_camera_spectator_dist 250` (min 10, max 600, developmentonly): "How far back the spectator camera should be".
  - `citadel_camera_spectator_fov 90` (65–100, developmentonly).
  - `spec_chasedistance 96` (16–296, developmentonly).
  - `spec_centerchasecam false` (clientdll archive): "Looks at the target player's center, instead of his eye position, in chase came mode".
  - `spec_track 0` (developmentonly): "Tracks an entity in spec mode".
  - Source: [GameTracking-Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)
- [VERIFIED] Observer and free-cam tuning available in release builds:
  - `citadel_observer_roaming_speed 600` (clientdll archive).
  - `citadel_observer_max_dolly_level 16` (clientdll archive): "Number of increments along the zoom dolly".
  - `citadel_camera_spectator_auto_target_view true` (clientdll archive release): "Spectator camera automatically try to match target view after no input for sometime".
  - Source: [convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)
- [VERIFIED] The settings UI explains that last convar as "Follow spectated player's view": "While you are dead, spectating a match or watching a replay, the camera turns back to the watched player's view shortly after you stop moving the mouse. Turn off to keep the camera where you aim it." — [citadel_main_english.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/resource/localization/citadel_main/citadel_main_english.txt)
- [VERIFIED] The "Custom spectator camera" is an over-the-shoulder rig that a console can set. All of these are clientdll archive release:
  - `citadel_camera_overrides_enabled false`: "Place the camera with the offsets below instead of each hero's own camera".
  - Pivot: `citadel_camera_override_pivot_x/y/z_offset` (defaults 0/0/86; pivot z range 0–200) and crouching variants.
  - Camera offset: `citadel_camera_override_x/y/z_offset` (defaults -135/-34/0; x range -400..100, y range -150..150, z range -150..150).
  - Near-wall: `citadel_camera_override_*_worst_case_offset`.
  - Zoomed (ADS): `citadel_camera_override_ads_x/y/z_offset`.
  - `citadel_camera_override_fov 90` (50–150) and `citadel_camera_override_ads_fov 45` (20–120).
  - The UI also lists "Camera Presets": Default and Camera 1–3.
  - Source: [convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt); [citadel_main_english.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/resource/localization/citadel_main/citadel_main_english.txt)
- [VERIFIED] Fade settings for the hero you are watching and for other units (clientdll archive release):
  - `citadel_camera_fade_viewed_near_opacity 0.4`, `citadel_camera_fade_viewed_near_dist 20`, `citadel_camera_fade_viewed_far_dist 50`.
  - `citadel_camera_fade_other_near_opacity 0.4`, `citadel_camera_fade_other_near_dist 20`, `citadel_camera_fade_other_far_dist 100`.
  - The UI says "Set the opacity to 100% to never fade".
  - Source: [convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt); [citadel_main_english.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/resource/localization/citadel_main/citadel_main_english.txt)
- [VERIFIED] Other camera convars, mostly not usable for spectating:
  - Dev-only: `citadel_camera_free_roam 0` (developmentonly): "Set to 1 to disconnect the camera from the player. Set to 2 to allow moving the camera around with WASD".
  - Needs cheats: `citadel_camera_inspect_mode 0` (cheat release): "Set to 1 to allow orbiting the camera around the player...".
  - Player FOV: `citadel_camera_hero_fov 90` (75–90, archive per_user) is the player FOV slider.
  - Dev-only: `citadel_camera_fov`, `citadel_camera_dist`, `citadel_camera_pitch_min/max (-89/89)`.
  - Needs cheats: `thirdperson`, `cam_command`. `firstperson` is release.
  - Source: [convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt); [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)
- [VERIFIED] client.dll contains these class and UI names, which show a roaming state and an in-eye state:
  - Classes: `CCitadel_ThirdPersonCamera::MoveRoamingObserverWhileDemoPaused`, `CFreeCamera`, `C_Citadel_HLTVCamera` (derives from `C_HLTVCamera`), `CCitadelCameraManager`.
  - UI and event names: `spectateModeRoaming`, `spectate_mode_changed`, `beingSpectatedInEye`, `SpectatorInEye`, `SpectatorChase`, `ToggleSpectatorCamera`.
  - The command format string `citadel_spectator_mode %d`.
  - Source: client.dll strings dump (a local file, not committed)
- [DOCUMENTED] A tournament-observer guide (first released Oct 23 2024, last updated Oct 27/28 2026) describes three views:
  - "Close view" is the default and matches the normal over-the-shoulder play camera.
  - "Far view" pulls the camera back and centres the player. The HP bar moves above the character, and player names appear above the HP bars. Far view does not show aimed abilities such as Grey Talon's Charged Shot.
  - "Free cam" detaches the camera so it can fly anywhere.
  - The scroll wheel toggles close and far view. WASD or C enters free cam. C in free cam reattaches to the nearest player in close view.
  - Source: [Deadlock forum guide: observing and camera controls](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)
- [DOCUMENTED] The Sep 29 2026 "City Never Sleeps" update added a "New point of view when spectating the Patron". — [deadlock.wiki Update: September 29, 2026](https://deadlock.wiki/Update:September_29,_2026)
- [VERIFIED] Development key file: the dev default key file binds `"c" "citadel_spectator_camera_mode_cycle"`. That command is not in the retail command dump; retail uses the `+in_spec_mode` button (see Q3). — [user_keys_dev_default.vcfg](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/cfg/user_keys_dev_default.vcfg); [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)

### Inferences
- [INFERRED] Mapping from the guide's names to the enum, based on the verified command help text and default binds:
  - Close view = `OBS_MODE_IN_EYE` (2). `spec_dolly_in` reaches it at dolly level 0.
  - Far view = `OBS_MODE_CHASE` (3). `spec_dolly_out` goes there, with up to `citadel_observer_max_dolly_level` = 16 zoom steps.
  - Free cam = `OBS_MODE_ROAMING` (4). `spec_goto` and `spec_setpos` say they switch to it.
  - `OBS_MODE_FIXED` (1) is presumably used only for director static shots (see Q2).
- [INFERRED] Deadlock's "in-eye" is not a true first-person view. Deadlock has no first-person gameplay camera, and the guide calls close view the same over-the-shoulder camera as normal play. So the hero-locked over-the-shoulder view and the pulled-back chase view are the two follow modes. The mouse can orbit in either (the "Follow spectated player's view" setting snaps back after idle). A director sending no mouse input gets the target's own view in close view.
- [INFERRED] Deterministic recipes. `+in_spec_mode` is only a cycle and the console cannot read back the current mode, so a director should prefer absolute moves:
  - Close view: send `spec_dolly_in` up to 16 times (dolly level 0 means in-eye).
  - Far view at a known zoom: first reach level 0 the same way, then send `spec_dolly_out` k times.
  - Free cam at a chosen shot: `spec_goto x y z pitch yaw`.
  - Untested: `spec_mode 2/3/4` with an argument may do the same as the dolly commands. In the Source SDK 2013 pattern, `spec_mode` with no argument cycles and with one argument sets `atoi(arg)`.
- [INFERRED] For a wider or higher over-the-shoulder broadcast framing that stays hero-locked, use `citadel_camera_overrides_enabled 1` plus offsets and FOV. Example within the verified ranges: `citadel_camera_override_x_offset -400`, `citadel_camera_override_z_offset 150`, `citadel_camera_override_pivot_z_offset 200`, `citadel_camera_override_fov 100`. These are release+archive convars, so netcon can set them. Being archive, they persist to the user's config, so reset them afterwards.
- [INFERRED] The developer-only knobs (`citadel_spectator_mode`, `citadel_camera_spectator_dist`/`_fov`, `spec_chasedistance`, `citadel_camera_free_roam`, `spec_track`) are unusable from a retail console. Valve's documentation says devonly cvars "cannot be run, queried or modified via the console in release builds" ([VDC TF2 cvar list note](https://developer.valvesoftware.com/wiki/List_of_Team_Fortress_2_console_commands_and_variables); [VDC Console command flags](https://developer.valvesoftware.com/wiki/Console_command_flags)). This is a Source 1 statement, not checked on Deadlock.

### Gaps
- Nobody has tested whether `spec_mode <n>` with an argument works in Deadlock, or which numbers it accepts, in a playcast or a lobby slot. The project should test `spec_mode`, `spec_mode 2`, `spec_mode 3`, `spec_mode 4` over netcon and watch the screen.
- Whether `spec_dolly_in` and `spec_dolly_out` accept a step-count argument is unknown; the help text shows none.
- No console readback of the current mode or dolly level was found. `citadel_spectator_mode` is devonly. `spec_pos` prints only position and angles.
- Unknown whether `spec_setang` rotates the camera in close or far view (follow modes) or only in roaming.
- Unknown what the "Patron" point of view is mechanically (a separate camera or a fixed shot).
- Whether the `-dev` launch option unlocks devonly convars in Deadlock is unknown. The guide mentions `-dev` only for panorama UI-offset edits.

## 2. What does `spec_autodirector` do in Deadlock; is there a director, fight cam, fixed/overview shots?

### Takeaway
Deadlock ships the CS-lineage SourceTV director. The server-side `CCitadelHLTVDirector` emits `hltv_chase` and `hltv_fixed` shot events into the broadcast. The client's `C_Citadel_HLTVCamera` follows them while `spec_autodirector` is 1, which is the default. No Deadlock-specific "fight cam", overview or top-down mode was found. The Dota-style "Directed" spectator mode exists only as a disabled, devonly enum.

### Cited Findings
- [VERIFIED] `spec_autodirector true` (clientdll clientcmd_can_execute): "Auto-director chooses best view modes while spectating". The CS2 and Dota 2 dumps have the same name, default and description. — [Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt); [CS2 convars.txt](https://github.com/SteamTracking/GameTracking-CS2/blob/master/DumpSource2/convars.txt); [Dota 2 convars.txt](https://github.com/SteamTracking/GameTracking-Dota2/blob/master/DumpSource2/convars.txt)
- [VERIFIED] Director server convars:
  - `tv_allow_static_shots true` (gamedll release): "Auto director uses fixed level cameras for shots".
  - `tv_allow_camera_man true` (developmentonly): "Auto director allows spectators to become camera man".
  - `tv_citadel_max_transition_distance 1000` (developmentonly): "How far we will really try to transition from player to player".
  - `tv_log_director_events false` (developmentonly): "Log game events being considered by the director".
  - `tv_delay 120` (0–960) and `tv_delay1 15`; `tv_transmitall false` (replicated).
  - No `spec_autodirector_*` tuning convars exist in Deadlock. CS2 has a devonly `spec_autodirector_cameraman` and release `tv_allow_camera_man_steamid`/`_steamid2` for `-interactivecaster`; Deadlock has neither.
  - Source: [Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt); [CS2 convars.txt](https://github.com/SteamTracking/GameTracking-CS2/blob/master/DumpSource2/convars.txt)
- [VERIFIED] server.dll contains:
  - `CCitadelHLTVDirector` and `CHLTVDirector`.
  - `HLTVDirector: Inserted game event %s at tick %d`.
  - `SourceTV camera switched to auto-director mode.`
  - Event names `hltv_chase`, `hltv_fixed`, `hltv_cameraman`, `hltv_rank_camera`, `hltv_rank_entity`.
  - `obs_spec_goto` and `obs_spec_target`.
  - Source: server.dll strings dump (a local file, not committed)
- [VERIFIED] client.dll contains:
  - `C_Citadel_HLTVCamera::FireGameEvent`, plus the strings `hltv_chase`, `hltv_fixed`, `hltv_cameraman`.
  - A networked `C_PointCamera m_bCanHLTVUse`, which marks map cameras the director may use as fixed shots.
  - Source: client.dll strings dump (a local file, not committed)
- [VERIFIED] Director shot event fields in the shipped core.gameevents:
  - `hltv_chase`: "shot of a single entity" with `target1`, `target2` (secondary target or 0), `distance`, `theta`, `phi`, `inertia`, and `ineye` ("director suggests to show ineye").
  - `hltv_fixed`: "show from fixed view" with `posx/posy/posz`, `theta`, `phi`, `offset`, `fov`, and `target` ("follow this player").
  - `hltv_rank_entity`: "how interesting is this entity to view".
  - `hltv_rank_camera`: "how interesting is this camera view".
  - `hltv_cameraman`: "a spectator/player is a cameraman".
  - Source: [core.gameevents](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/core/pak01_dir/resource/core.gameevents)
- [DOCUMENTED] (Source SDK 2013 reference implementation of the same class family)
  - `C_HLTVCamera::FireGameEvent` ignores director events "if autodirector is off and PVS is unlocked".
  - On `hltv_fixed` it switches to `OBS_MODE_FIXED` at the event's position, angles and FOV.
  - On `hltv_chase` it switches to IN_EYE or CHASE according to `ineye`, sets distance, theta, phi and inertia, and calls `SetPrimaryTarget(target1)`. So the director overrides the followed player while autodirector is on.
  - Source: [source-sdk-2013 hltvcamera.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/client/hltvcamera.cpp)
- [DOCUMENTED] (Source SDK 2013) In SourceTV:
  - `spec_next`, `spec_prev` and `spec_mode` call `SetAutoDirector(false)`, commented "turn off auto director once user tried to change view settings".
  - `spec_player` does **not** turn the autodirector off.
  - While the PVS is locked (`tv_transmitall 0`), `spec_mode` can only toggle chase and in-eye, and `spec_next` and `spec_player` do nothing.
  - Source: [source-sdk-2013 SpectatorGUI.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/client/game_controls/SpectatorGUI.cpp); [hltvcamera.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/client/hltvcamera.cpp)
- [VERIFIED] Dota 2 has the same enum text as Deadlock: `dota_spectator_mode 0` (devonly) "Toggles the spectator mode: 0=Directed - 1=Free Cam - 2=Hero Chase - 3=PlayerView". Dota also has directed-mode tuning such as `dota_spectator_directed_maxdistance`, `dota_spectator_camera_min_time_to_change_chase_unit`, and the server-side `dota_director_shoulder_view_chance`. Deadlock has none of these. — [Dota 2 convars.txt](https://github.com/SteamTracking/GameTracking-Dota2/blob/master/DumpSource2/convars.txt); [Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)

### Inferences
- [INFERRED] In a playcast, `spec_autodirector 1` (default) lets Valve's director re-target the camera whenever it emits an `hltv_chase` or `hltv_fixed` shot, even after our `spec_player`. In the SDK, `spec_player` leaves autodirector on. The Smart Observer should send `spec_autodirector 0` once after joining, and again after any reconnect or map change. Otherwise its cuts can be overridden.
- [INFERRED] `citadel_spectator_mode`'s "Directed" value and `citadel_spectate_directed_mode_enabled false` look like Dota code carried into Deadlock and switched off. No sign was found that Valve ships a working directed or fight-picking spectator mode in retail.
- [INFERRED] `OBS_MODE_FIXED` shots only appear if the map has HLTV-usable `point_camera` entities (`m_bCanHLTVUse`) and `tv_allow_static_shots` is on for the broadcast. Expect fixed shots rarely or never.
- [INFERRED] Telemetry note: `tv_delay 120` is the server default. Official broadcasts may use a different delay, so compare the playcast's game clock with the telemetry clock rather than assuming 120 s.

### Gaps
- Not observed: whether official Deadlock playcasts contain director events at all, and which game events (kills, objective damage, teamfights) the director ranks. `tv_log_director_events` is devonly.
- Unknown whether the Deadlock map has HLTV-usable `point_camera` entities.
- Not confirmed that Deadlock's `spec_player`, `spec_target` and `citadel_spectate_topbar_player` leave `spec_autodirector` unchanged, as in the SDK. Test with `spec_autodirector` (no argument) after a cut to print its value.
- Unknown whether `tv_transmitall` is 1 on Valve broadcasts. Free-roaming to any hero suggests it is effectively unlocked.

## 3. Default spectator hotkeys and the command behind each

### Takeaway
The retail default spectator binds live in `cfg/citadel_keys.lst` inside `pak01_dir.vpk` (section "Spectator", template DEFAULT). Every action is a plain console string, so netcon can send any of them. The ones that matter for directing:
- C = `+in_spec_mode` (cycle camera mode)
- MWHEELUP = `spec_dolly_in` (in-eye / close)
- MWHEELDOWN = `spec_dolly_out` (chase / far)
- MOUSE1/MOUSE2 = `spec_next`/`spec_prev`
- SPACE = `+in_spec_toggle_team`
- 1–9, 0, -, = = `citadel_spectate_topbar_player 1..12`
- J = `hud_free_cursor_toggle`
- F1–F4 = minimap fog-of-war team view
- SHIFT/CTRL = fly up/down
- WASD = move (enters free cam)
- TAB = scoreboard, ALT = extra info

### Cited Findings
- [VERIFIED] The "Spectator" command block in `citadel_keys.lst` (each entry `IsAlsoReplayBind 1`) and its DEFAULT keys:
  - `ToggleSpectatorCamera` = `+in_spec_mode`, **C**. Label "Camera mode"; tooltip "Cycle through the spectator camera modes."
  - `SpectatorToggleFreeCursor` = `hud_free_cursor_toggle`, **J**.
  - `ToggleSpectatorTeam` = `+in_spec_toggle_team`, **SPACE**. Tooltip "Switch to spectating the other team."
  - `SpectatorNextTarget` = `spec_next`, **MOUSE1**.
  - `SpectatorPrevTarget` = `spec_prev`, **MOUSE2**.
  - `SpectatorChase` = `spec_dolly_out`, **MWHEELDOWN**. Label "Spectate chase cam".
  - `SpectatorInEye` = `spec_dolly_in`, **MWHEELUP**. Label "Spectate in-eye".
  - `SpectatorFlyUp` = `spec_fly_up`, **SHIFT**.
  - `SpectatorFlyDown` = `spec_fly_down`, **CTRL**.
  - Minimap fog-of-war views:
    - `SpectatorFOWTeamBoth` = `hud_minimap_spectator_fow_team_view_both_teams`, **F1**.
    - `SpectatorFOWTeamTarget` = `hud_minimap_spectator_fow_team_view_target_team`, **F2**.
    - `SpectatorFOWTeamAmber` = `hud_minimap_spectator_fow_team_view_amber` (Hidden King), **F3**.
    - `SpectatorFOWTeamSapphire` = `hud_minimap_spectator_fow_team_view_sapphire` (Archmother), **F4**.
  - Top-bar heroes: `SpectatorPlayer1..12` = `citadel_spectate_topbar_player 1..12`, on keys **1 2 3 4 5 6 7 8 9 0 - =**.
  - Source: [citadel_keys.lst in pak01_dir.vpk (extracted read-only)](file:///G:/SteamLibrary/steamapps/common/Deadlock/game/citadel/pak01_dir.vpk); extracted copy (a local file, not committed); labels from [citadel_main_english.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/resource/localization/citadel_main/citadel_main_english.txt)
- [VERIFIED] General binds flagged `IsAlsoSpectatorBind 1`, with their DEFAULT keys:
  - Movement `+forward/+back/+left/+right` (WASD).
  - `+show_scoreboard` TAB: "Hold to show the full in-match scoreboard and expanded HUD details, and to allow free mouse cursor movement".
  - `+in_extra_info` ALT.
  - `citadel_open_hero_sheet` B.
  - `minimap_zoom_in` / `minimap_zoom_out` (mouse wheel, duplicate bind allowed).
  - Also chat, ping, push-to-talk, `citadel_pause`, `citadel_toggle_mute`.
  - Source: [citadel_keys.lst](file:///G:/SteamLibrary/steamapps/common/Deadlock/game/citadel/pak01_dir.vpk); [citadel_main_english.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/resource/localization/citadel_main/citadel_main_english.txt)
- [VERIFIED] Replay-only binds: `citadel_increase_replay_speed` (]), `citadel_decrease_replay_speed`, `citadel_replay_toggle_pause`. For live players (not spectators), `+citadel_swtich_player_cam 1..5` (sic) on F1–F5 means "Hold to view the match through this teammate's camera". — [citadel_keys.lst](file:///G:/SteamLibrary/steamapps/common/Deadlock/game/citadel/pak01_dir.vpk); [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)
- [VERIFIED] Button and command registration:
  - `+in_spec_mode`, `+in_spec_toggle_team` and `spec_fly_up/down` are input buttons. They are absent from the concommand dump, which lists only 7 `+` commands. client.dll has the button names `in_spec_mode`, `in_spec_next`, `in_spec_prev`, `in_spec_toggle_team`.
  - `hud_free_cursor` (0/1, release) and `hud_free_cursor_toggle` (release) are regular console entries. The free-cursor UI strings are "Enable Cursor" and "Enable Camera Control".
  - Source: [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt); client.dll strings (a local file, not committed); [citadel_main_english.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/resource/localization/citadel_main/citadel_main_english.txt)
- [DOCUMENTED] The 2026 tournament guide matches the current key list:
  - J frees the cursor.
  - 1–9 and "-"/"=" select players; "1" is the leftmost Hidden King player and "-"/"=" are the rightmost Archmother players.
  - Left/right click cycles players only within the current team.
  - Space switches teams.
  - The scroll wheel toggles close/far view.
  - Shift/Ctrl move the free cam up/down.
  - F1–F4 set the fog-of-war view.
  - Source: [forum guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)
- [DOCUMENTED, outdated] An older (2024) Shacknews keybind list gives Space = Spectate Next Target and Alt+Space = Prev Target. This **conflicts** with the current key list (MOUSE1/MOUSE2 next/prev, SPACE switch team). Treat it as superseded. — [Shacknews Deadlock keybindings](https://shacknews.com/article/141162/deadlock-pc-controls-keybindings)
- [VERIFIED] `citadel_botmatch_6v6_spectator.cfg` contains no camera settings. It only sets `citadel_solo_bot_match 1`, `citadel_spawn_practice_bots 1`, `citadel_spawn_practice_bots_count 6`, `citadel_bot_attack_enemies 1`, `citadel_server_all_players_disconnected_grace_period_s 20`, `host_timescale 1`. — [citadel_botmatch_6v6_spectator.cfg](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/game/citadel/cfg/citadel_botmatch_6v6_spectator.cfg)
- [VERIFIED] The project's own `observer.cfg`, `observer_cut.cfg` and `observer_off.cfg` in the game's cfg folder are dbd-observer files, not Valve files. They bind the numpad to `citadel_spectate_topbar_player 1..12`. — [observer.cfg](file:///G:/SteamLibrary/steamapps/common/Deadlock/game/citadel/cfg/observer.cfg)
- [DOCUMENTED, single report] A forum thread reports that the F1–F5 teammate-camera keys turn the player's camera to match the ally's facing. — [forum thread](https://forums.playdeadlock.com/threads/f1-thru-f5-force-your-camera-to-your-allys-camera-position.75181/latest)

### Inferences
- [INFERRED] Any bind action can be sent over netcon as the same console text, because binds simply execute console text. Plain commands go as-is: `spec_next`, `spec_dolly_out`, `citadel_spectate_topbar_player 7`, `hud_minimap_spectator_fow_team_view_both_teams`. Button actions need a press/release pair, for example `+in_spec_mode` followed shortly by `-in_spec_mode`. A missing `-` could leave the button "held". The user's own autoexec already uses `+moveup`-style aliases, which shows button commands run from console text.
- [INFERRED] `+in_spec_mode` is a relative cycle with no readback, so it is a poor fit for a deterministic director. Use the dolly commands and `spec_goto` instead (see Q1). WASD and `+forward` also drop the camera into free cam, so the director must never send movement buttons while it means to follow a hero.
- [INFERRED] The guide says left/right click cycles only within the current team. `spec_next`/`spec_prev` are therefore team-scoped in Deadlock, unlike CS. `citadel_spectate_topbar_player N` or `spec_player <controller entindex>` (which this project verified) are the absolute cross-team selectors.

### Gaps
- `spec_fly_up` and `spec_fly_down` were not found in the command dump or the client strings. Their exact registration, and whether netcon can send them as `+spec_fly_up` or as plain text, is unverified. A director does not need them: `spec_goto` sets the height.
- The panorama spectate-bar layout (`hud_spectate_bar.vxml_c`) is compressed. Its on-screen mode labels were not decoded.

## 4. CS2 and Dota 2 equivalents, and which of them exist in Deadlock

### Takeaway
CS2, Dota 2 and Deadlock share the Source 2 `ObserverMode_t` (2 in-eye, 3 chase, 4 roaming; CS:GO's 4/5/6 numbering is obsolete). They also share `spec_mode`, `spec_next`, `spec_prev`, `spec_player`, `spec_goto`, `spec_pos`, `spec_autodirector`, `spec_centerchasecam` and the HLTV director. Deadlock adds `spec_dolly_in/out`, `spec_setpos`, `spec_setang`, `spec_target` and `citadel_spectate_topbar_player`. Deadlock lacks CS's `spec_lerpto` (also gone from CS2), `spec_show_xray`, `cl_draw_only_deathnotices`, `cl_drawhud_force_*` and caster cameraman convars. It also lacks Dota's `dota_camera_*`/`dota_spectator_*` camera family, apart from the devonly `citadel_spectator_mode`.

### Cited Findings
- [VERIFIED] CS2 (build 2000950, Nov 23 2026) and Dota 2 dumps show the same `ObserverMode_t`: `NONE 0, FIXED 1, IN_EYE 2, CHASE 3, ROAMING 4`. — [CS2 ObserverMode_t.h](https://github.com/SteamTracking/GameTracking-CS2/blob/master/DumpSource2/schemas/client/ObserverMode_t.h); [Dota 2 ObserverMode_t.h](https://github.com/SteamTracking/GameTracking-Dota2/blob/master/DumpSource2/schemas/client/ObserverMode_t.h)
- [DOCUMENTED] CS:GO-era Valve documentation lists `spec_mode` 4 = in-eye, 5 = chasing, 6 = roaming (noclip-like). Its roaming bind uses `spec_mode 6` before `spec_goto`. That is Source 1 numbering, which included DEATHCAM and FREEZECAM. Read via search summary; the page returned HTTP 403 to fetch. — [VDC CS:GO Spectator Tools](https://developer.valvesoftware.com/wiki/CS:GO_Spectator_Tools)
- [VERIFIED] CS2 spectator commands:
  - `spec_goto` (clientcmd_can_execute): "Move the spectator camera to a specific location. `spec_goto x y z pitch yaw`".
  - Also `spec_mode`, `spec_next`, `spec_prev`, `spec_player`, `spec_pos` (cheat), and devonly `spec_lock_to_current_player`.
  - **No** `spec_lerpto`, `spec_setpos`, `spec_setang` or `spec_dolly_*`.
  - CS2-only convars: `spec_show_xray 1` (outlines and name IDs through walls), `spec_glow_*`, `cl_draw_only_deathnotices`, `cl_drawhud_force_deathnotices/radar/teamid_overhead`, `cl_spec_show_bindings`, `cl_spectator_predict` ("TrueView"), `spec_usenumberkeys_nobinds`, devonly `spec_autodirector_cameraman`, `tv_allow_camera_man_steamid`.
  - Source: [CS2 commands.txt](https://github.com/SteamTracking/GameTracking-CS2/blob/master/DumpSource2/commands.txt); [CS2 convars.txt](https://github.com/SteamTracking/GameTracking-CS2/blob/master/DumpSource2/convars.txt)
- [VERIFIED] Deadlock has `spec_goto`, `spec_setpos`, `spec_setang`, `spec_dolly_in`, `spec_dolly_out`, `spec_target` and `spec_pos`. It has **no** `spec_lerpto`, `spec_show_xray`, `spec_menu`, `cl_draw_only_deathnotices` or `cl_drawhud_force_*`. — [Deadlock commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt); [Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)
- [VERIFIED] Dota 2:
  - Uses `spec_goto`, `spec_mode`, `spec_next`, `spec_prev`, `spec_player`, `spec_pos`, `spec_autodirector`.
  - Most of its spectator camera layer is devonly: `dota_spectator_mode` (0 Directed / 1 Free Cam / 2 Hero Chase / 3 PlayerView), `dota_spectator_fog_of_war` (-1 all / 2 Radiant / 3 Dire), `dota_spectator_hudhide`/`hudshow`, `dota_camera_set_lookatpos`, `dota_camera_center_on_entity`, `dota_hltv_camera_override_pos`.
  - Only a few are archive/cheat (`dota_camera_distance 1200` cheat, `dota_camera_lock_lerp` archive, `dota_hud_extra_large_minimap` archive).
  - Source: [Dota 2 convars.txt](https://github.com/SteamTracking/GameTracking-Dota2/blob/master/DumpSource2/convars.txt); [Dota 2 commands.txt](https://github.com/SteamTracking/GameTracking-Dota2/blob/master/DumpSource2/commands.txt)
- [VERIFIED] Equivalents in Deadlock:
  - Dota's FOW selector maps to Deadlock's release `citadel_minimap_spectator_fow_team_view 1` (0–3): "Which team to view the minimap as when freeflying". The `hud_minimap_spectator_fow_team_view_*` commands drive it.
  - Dota's HUD hide maps to `citadel_hud_visible` (release).
  - Source: [Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt); [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt)
- [VERIFIED] Source 1 to Source 2 overlap: `spec_autodirector` and `spec_centerchasecam` keep their Source 1 descriptions. Deadlock's `spec_mode`, `spec_next`, `spec_prev` and `spec_player` keep the Source 1 `FCVAR_CLIENTCMD_CAN_EXECUTE` flag, as in the SDK's `CON_COMMAND_F(spec_mode, "Set spectator mode", FCVAR_CLIENTCMD_CAN_EXECUTE)`. — [Deadlock commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt); [source-sdk-2013 SpectatorGUI.cpp](https://github.com/ValveSoftware/source-sdk-2013/blob/master/src/game/client/game_controls/SpectatorGUI.cpp)

### Inferences
- [INFERRED] The project brief's "CS2: 4 first person, 5 chase, 6 roaming" is CS:GO numbering. For Deadlock and CS2, the enum says 2 / 3 / 4. Values 5 and 6 are out of range (`NUM_OBSERVER_MODES = 5`) and would be rejected or ignored.
- [INFERRED] CS:GO's `spec_lerpto` smooth camera moves have no Deadlock equivalent. A smooth move would have to be faked by streaming many `spec_goto` steps over netcon (for example 30–60 per second). That may show visible stepping, because each `spec_goto` is a teleport, not a lerp.
- [INFERRED] The closest Deadlock stand-ins for CS's `spec_show_xray` outlines are the glow and outline convars in Q5. There is no spectator-specific x-ray toggle.

### Gaps
- No CS2-era Valve page was found confirming CS2's `spec_mode <n>` argument values; only the schema enum. The Dota `spectator_mode` semantics come from convar text only.

## 5. Positioning a free camera from the console, and HUD toggles useful for broadcast

### Takeaway
Yes. `spec_goto x y z [pitch yaw]` switches to roaming and places the camera. `spec_setpos x y [z]` does the same without angles, and `spec_setang pitch yaw` aims it. `spec_pos` prints the current camera as a ready-made `spec_goto` line. The 2026 tournament guide marks `spec_pos` and `spec_goto` as working. Clean-feed toggles that netcon can set:
- `citadel_hud_visible 0`
- `citadel_hide_replay_hud 1`
- the glow toggles
- `citadel_unit_status_*` (health bars and nameplates, including showing hero names instead of player names)
- `hud_free_cursor`
- the minimap fog-of-war view commands

### Cited Findings
- [VERIFIED] client.dll usage strings: `Usage:  spec_goto x y z <pitch yaw optional>`, `Usage:  spec_setang pitch yaw`, `Usage:  spec_setpos x y <z optional>`. — client.dll strings (a local file, not committed)
- [VERIFIED] client.dll also has the server-forward format strings `obs_spec_goto %.2f %.2f %.2f %.2f %.2f` and `obs_spec_target %d`, and server.dll has `obs_spec_goto` and `obs_spec_target`. — client.dll strings (a local file, not committed); server.dll strings (a local file, not committed)
- [DOCUMENTED] The guide's Oct 27 2026 update "Marked spec_pos and spec_goto as functioning commands". The guide says:
  - `spec_pos` outputs a `spec_goto` line with the current camera position, pitch and yaw.
  - `citadel_observer_roaming_speed X` (default 600) sets free-cam travel speed. Rotation follows mouse sensitivity.
  - `spec_target [1-12]` is unreliable: numbering differs between games and the range has become 0–13.
  - `spec_player [name]` needs an exact Steam name and fails on names with spaces.
  - Source: [guide updates](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28/updates); [guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)
- [VERIFIED] HUD and render toggles (flags per dump):
  - `citadel_hud_visible true` (release): "Turns on/off rendering the HUD".
  - `citadel_hide_replay_hud false` (release).
  - `cl_drawhud true` (cheat).
  - `citadel_hud_exclusive_visible_id ""` (cheat): "When set, only show the panel with the corresponding id".
  - `citadel_hud_hide_own_health` (release).
  - `citadel_unit_status_enabled true` (cheat release): "Show health bars and nameplates above units".
  - `citadel_unit_status_hero_name_mode 0` (0–2, archive release): "0: player name, 1: hero name, 2: none".
  - `citadel_unit_status_hide_names false` (cheat release).
  - Glow: `citadel_player_glow_disabled false` (cheat release), `citadel_trooper_glow_disabled false` (release), `citadel_trooper_friendly_glow_disabled true` (release), `citadel_boss_glow_disabled false` (release), `citadel_trooper_outline_enabled false` (release).
  - `engine_no_focus_sleep 20` (archive).
  - Source: [Deadlock convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)
- [DOCUMENTED] The guide's clean-feed recipe:
  - `citadel_hud_visible false` hides the game UI.
  - `citadel_hide_replay_hud true` hides the replay/spectator UI, including keybind hints, selected player name and team bar, and works in live matches. With it on, top-bar portraits become unclickable in far view, so selection falls back to the minimap.
  - `citadel_player_glow_disabled true`, `citadel_trooper_glow_disabled true` and `citadel_boss_glow_disabled true` hide outlines.
  - `engine_no_focus_sleep 0` prevents FPS drops when unfocused.
  - Panorama UI-offset edits need `-dev` and an "Observer mod".
  - Source: [guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)
- [DOCUMENTED, single report] A player reports that toggling the HUD in free cam while recording replay clips often crashes the game. — [forum thread](https://forums.playdeadlock.com/threads/replays-crash-when-hud-is-toggled-in-freecam.126319/)
- [VERIFIED] Minimap controls:
  - `hud_minimap_spectator_fow_team_view_both_teams` / `_target_team` / `_amber` / `_sapphire` (release): "While a spectator, view ... minimap view".
  - `citadel_minimap_spectator_fow_team_view` (0–3, release).
  - `minimap_zoom_in` / `minimap_zoom_out` (release; their dump descriptions are copy-paste "Ping button pressed/released").
  - `citadel_render_minimap` (release): "Render the minimap".
  - No "enlarge minimap" convar like Dota's `dota_hud_extra_large_minimap` was found.
  - Source: [commands.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/commands.txt); [convars.txt](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/convars.txt)
- [DOCUMENTED] The September 29 2026 patch "Fixed Hidden King, Archmother and Target's minimap views not showing heroes or objectives while spectating a live match". — [deadlock.wiki Update: September 29, 2026](https://deadlock.wiki/Update:September_29,_2026)
- [DOCUMENTED] The Deadlock wiki command page documents only `citadel_hud_visible` ("Shows/hides the HUD") and `changeteam 1` ("Join spectators") in this area. — [deadlock.wiki Console commands](https://deadlock.wiki/Console_commands)
- [VERIFIED] Lobby-spectator infrastructure: a server-side `CCitadelObserverPawn` and `citadel_observer_movementservices.cpp`, with the networked `m_flRoamingSpeed` and `m_bHasFreeCursor`. — server.dll strings (a local file, not committed); [CCitadelObserver_MovementServices.h](https://github.com/SteamTracking/GameTracking-Deadlock/blob/master/DumpSource2/schemas/client/CCitadelObserver_MovementServices.h)

### Inferences
- [INFERRED] Playcast vs lobby slot:
  - In a **playcast** (an HLTV client), the SDK pattern is `if (engine->IsHLTV()) HLTVCamera()->...`. `C_Citadel_HLTVCamera` handles `spec_goto`, mode and target commands locally, so nothing goes to a server.
  - In a **lobby spectator slot** (a real observer pawn on the game server), the client forwards them as `obs_spec_goto x y z pitch yaw` and `obs_spec_target n`. The same console commands should therefore work in both. In the lobby case, movement is server-authoritative, so it adds a round trip of latency.
- [INFERRED] Framing a fight from telemetry:
  1. Compute the fight centroid C from hero positions.
  2. Place the camera at C + (back offset, up offset), for example 800–1500 units back and 600–1200 up.
  3. Send `spec_goto x y z pitch yaw`. Use the Source angle convention: pitch positive looks down, yaw in degrees about Z with 0 along +X, so yaw = atan2(dy, dx).
  4. Calibrate once by flying the free cam in-game to a good shot and running `spec_pos`. Its output is already a `spec_goto` line.
  5. For a near-overhead "overview" shot, set pitch to about 80–89 (the devonly pitch clamp default is ±89).
- [INFERRED] Returning from free cam to a hero should be a fresh absolute selection: `citadel_spectate_topbar_player N` or `spec_player <entindex>`, plus dolly-in. The guide documents that C reattaches to the nearest player.
- [INFERRED] `citadel_unit_status_hero_name_mode 1` replaces player names with hero names above health bars. That suits a public broadcast, because it keeps player names off screen.
- [INFERRED] Cheat-flagged client convars (`spec_pos`, `citadel_player_glow_disabled`) are reported to work while spectating. Cheat checks may therefore be relaxed in that context, but it is unclear whether that covers `cl_drawhud`, `citadel_hud_exclusive_visible_id` or `citadel_camera_inspect_mode`. Test each one; do not assume.
- [INFERRED] Out of scope under the console-only rule:
  - Hidden devonly convars: `citadel_spectator_mode`, `citadel_camera_free_roam`, `citadel_camera_spectator_dist`/`_fov`, `spec_track`, `spec_lock_to_current_player`, `citadel_spec_lock_to_accountid`, `tv_log_director_events`.
  - Panorama layout mods for UI offsets, which change game files.
  - Anything unhiding devonly cvars via plugins (for example the cvar-unhide approach), which needs code injection.
  - Smooth camera paths, which would need `spec_lerpto` (absent) or memory writes.

### Gaps
- Unverified in Deadlock: whether `spec_goto`'s pitch/yaw are honoured in both playcast and lobby slot; whether `spec_setang` works outside roaming; and the minimum interval between `spec_goto` calls before stutter or rate limits appear.
- No Deadlock map-coordinate reference (bounds, typical heights) was found. Calibrate with `spec_pos`.
- `citadel_hide_replay_hud` and `citadel_hud_visible` have no description in the dump, and their exact coverage depends on build. The guide is the only description.
- Unknown whether any HUD toggle can show only the minimap, or a larger minimap. `citadel_hud_exclusive_visible_id` needs a panel id and is cheat-flagged.
