# Auto-director algorithms for games and sports: interest scoring, target choice, cut timing, bad-cut avoidance, and lookahead planning (for the Deadlock Smart Observer)

Scope note: these notes cover published or inspectable auto-director designs and the optimisation formulations from virtual cinematography and automatic editing. "Inference" marks my own reasoning. Nothing here names players or gives personal identifiers. Units: Source and Source 2 world units ("u"); s = seconds.

## 1. Valve's own auto-directors (SourceTV HLTVDirector, TF2, CS2, Dota 2)

### Takeaway
Source SDK 2013's `CHLTVDirector` is a small, fully inspectable auto-director, and it already "looks into the future". It needs a broadcast delay of at least 10 s (`HLTV_MIN_DIRECTOR_DELAY`; `tv_delay` defaults to 30 s). It buckets upcoming events into four 2-second windows up to 8 s past the on-air tick, prefers to cut to the highest-priority event in the 2–4 s window (so viewers get a lead-in), keeps shots between 4 and 8 s (default 6), and ends a shot at most 2 s after a hurt or death event. Event priorities are tiny integers: player_hurt = 5, player_death = 7. Valve says Dota 2's "Directed" camera was built on this SourceTV experience, and it "knows what's about to happen". No algorithm details for Dota 2 or CS2 are public.

### Cited Findings
**SourceTV `CHLTVDirector` (Source SDK 2013): constants and convars**
- `MIN_SHOT_LENGTH` = 4.0 s ("minimum cut length"), `MAX_SHOT_LENGTH` = 8.0 s, `DEF_SHOT_LENGTH` = 6.0 s ("average cut length"), `HLTV_MIN_DIRECTOR_DELAY` = 10 s, `HLTV_MAX_DELAY` = 120 s, `MAX_NUM_CAMERAS` = 64 fixed cameras per map. — [hltvdirector.h](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.h)
- `tv_delay` defaults to "30" ("SourceTV broadcast delay in seconds") and is clamped to [0, HLTV_MAX_DELAY]. `tv_allow_static_shots` (default 1) lets the auto-director use fixed level cameras. `tv_allow_camera_man` (default 1) lets a human spectator become "camera man" and override the director. — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)
- If `tv_delay` < `HLTV_MIN_DIRECTOR_DELAY`, the delay is set to 0 and the director runs in "instant broadcast" mode: it uses the camera man if there is one, otherwise it re-analyses and starts a random shot. Otherwise the on-air tick is `tickcount - TIME_TO_TICKS(delay)`, so the director holds `delay` seconds of future events in its history buffer. — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)
- Data structures: `m_EventHistory` is a red-black tree (`CUtlRBTree<CHLTVGameEvent>`) of events. Each event stores `m_Tick`, `m_Priority` and the event itself. Other members: `m_nBroadcastTick` ("world time currently on the air"), `m_nNextShotTick` ("tick for the next scene cut") and `m_nNextAnalyzeTick`. — [hltvdirector.h](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.h)

**Event priorities**
- The director subscribes to `player_hurt`, `player_death`, `round_start`, `round_end`, `hltv_cameraman`, `hltv_rank_entity` and `hltv_rank_camera`. Priority is read from the event's `priority` key (default −1). A code comment says priorities are "leveled between 0..10, -1 means ignore". — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)
- `player_hurt` is fired with `event->SetInt("priority", 5 ); // HLTV event priority, not transmitted` in `CBasePlayer::OnTakeDamage_Alive`. — [player.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/player.cpp)
- `player_death` is fired with `event->SetInt("priority", 7 );` in `CMultiplayRules::DeathNotice`. — [multiplay_gamerules.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/shared/multiplay_gamerules.cpp)

**Lookahead: `FindBestGameEvent`**
- It builds four windows ending at `m_nBroadcastTick + TIME_TO_TICKS(2.0f*(1.0f+i))` for i = 0..3, i.e. 2, 4, 6 and 8 s ahead of the on-air tick, and records the highest-priority event in each. Decision rule, in order:
  1. If windows 0, 1 and 2 all have priority 0, return NULL and take a random shot.
  2. If window 1 (2–4 s ahead) has the highest priority (ties allowed), choose it.
  3. Otherwise, if window 0 beats windows 1 and 2, choose window 0.
  4. Otherwise, if window 2 beats window 3, choose window 2.
  5. Otherwise choose window 0 if it has an event, else NULL.

  — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)
- `StartNewShot` first prunes events older than `tickcount - TIME_TO_TICKS(HLTV_MAX_DELAY)`. It then scans from the broadcast tick up to `broadcast + MAX_SHOT_LENGTH`, stopping early at an incoming camera-man event. If the planned shot would be shorter than `MIN_SHOT_LENGTH`, it returns without cutting. With no pending event it calls `StartRandomShot` (length `DEF_SHOT_LENGTH`). — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)

**Event-to-shot mapping (`CreateShotFromEvent`)**
- For hurt or death caused by another player, the director chases the victim at distance 96, phi −20, theta ±30. In-eye is chosen at random: probability 0.33 for death, 0.66 for hurt. Attacker and victim may be swapped with probability depending on in-eye (`RandomFloat(0,1) > (bInEye ? 0.3f : 0.7f)`).
- Self-kills and world kills get a chase on the victim (96, 20, 0).
- `round_start` and `round_end` get `StartBestFixedCameraShot(false)`.
- After a hurt or death event, the next cut is capped at `event tick + TIME_TO_TICKS(2.0)`, i.e. a 2 s aftermath.

  — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)

**Ranking players and cameras with no event**
- Every 0.5 s (only when delay ≥ the minimum), `AnalyzePlayers` scores each player by summing `(1/sqrt(dist)) * WeightedAngle(facing, toOther)` over other players. Pairs with dist > 1024 or < 4 are skipped. `WeightedAngle` maps a dot product d to `((d+1)/2)^2`. The sum is multiplied by a normalised "spread" term divided by the visible count. The best-facing player becomes the target and the ranks are emitted as `hltv_rank_entity`. `AnalyzeCameras` does the same for fixed cameras. — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)
- `StartBestPlayerCameraShot` sums `hltv_rank_entity` scores per player across the whole shot window, then chases the top scorer (distance 112, phi 20, theta ±20). With no scores it falls back to a forced fixed-camera shot. — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)
- Randomness: `StartRandomShot` uses a fixed camera 25% of the time. Chase side is 50/50. Fixed-camera FOV is uniform in [50, 110]. Analysis order is shuffled. — [hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)

**TF2 director (`tf_hltvdirector.cpp`)**
- Adds the events `teamplay_point_captured`, `teamplay_capture_blocked`, `teamplay_point_startcapture`, `teamplay_flag_event` and `ctf_flag_captured`.
- For capture-point events it finds the closest fixed camera (`info_observer_point`) with the point in its PVS. It uses that camera if `RandomFloat() > 0.66f` (about 34% of the time); otherwise it chases a capper or blocker, targeting the point.
- `object_destroyed` gets a chase on the attacker, targeting the object.
- Next cut is capped at `event tick + TIME_TO_TICKS(1.0)` (code comments say "2 seconds", but the code uses 1 s).

  — [tf_hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/tf/tf_hltvdirector.cpp)

**CS2**
- `spec_autodirector` (0/1) toggles the auto-director while spectating. One command database lists the default as 0. — [totalcsgo spec_autodirector](https://totalcsgo.com/commands/specautodirector)
- Guides say clicking another player or `spec_next` leaves auto-director mode. — [totalcsgo guide](https://totalcsgo.com/guides/turn-off-auto-director)
- I found no published CS2 algorithm, shot lengths or priorities.

**Dota 2 "Directed" camera**
- Valve (2011): "We were able to leverage our experience with Source TV to build a smart camera that knows what's about to happen", and the camera "tries to make sure it's in a good position to let you see that action unfold." — [gameranx (quoting Valve)](https://gameranx.com/updates/id/3189/article/a-spectator-sport-dota-2-to-offer-spectator-system/)
- The mode was shown at Gamescom broadcasts. It "automatically place[s] the camera where it thinks something interesting is happening", and its goal is a shared common view that viewers can discuss. — [Game Informer](https://gameinformer.com/games/dota_2/b/pc/archive/2011/10/06/a-new-way-to-play-like-the-pros)
- A Lehigh thesis on Dota 2 replay camera control compares itself with the default directed camera. Per the search summary, it suspects the directed camera mostly uses unit activity as its heuristic. I could not retrieve the full text (the fetch timed out). — [Lehigh thesis PDF](https://preserve.lehigh.edu/_flysystem/fedora/2023-11/preservebp-7256461.pdf)
- A community casting config notes that a separate "Assisted Camera" follows heroes, and that the Directed camera does not exist when casting from a lobby. — [pimpcasting readme](https://github.com/Pimpmuckl/pimpcasting/blob/master/readme.md)
- The Learning-to-rank Dota 2 paper notes that Dota 2's camera is embedded in the client with no documentation or API, so the authors had to simulate keypresses. — [Springer chapter (search summary)](https://link.springer.com/chapter/10.1007/978-981-13-6661-1_12)

### Inferences
- **HLTV is effectively a 1-step lookahead director with an 8 s horizon**, and the Smart Observer has 15–20 s. The window-1 preference means HLTV deliberately cuts ~2–4 s before the event, so viewers see the build-up. The 2 s aftermath cap means it leaves ~2 s after a kill. The current Smart Observer values (3 s aftermath, 1.75 s death hold, 5 s minimum hold) are in the same range. What HLTV adds is the explicit "cut early to a known future event" rule.
- **HLTV's player ranking is an engagement proxy**: 1/sqrt(distance) times mutual facing, within 1024 u. It rewards players who are close and facing each other, i.e. about to fight. Deadlock's 1200–2200 u engagement radius is the same idea on a larger map scale.
- **Valve's priority scale is coarse** (hurt 5, death 7, 0..10). Ranking is "highest priority in a time bucket", not a weighted sum. That is simple and robust, but it cannot trade off a 2-kill fight against a 1-kill fight. A summed or integrated interest (as in `StartBestPlayerCameraShot`) is better for 6v6.
- **HLTV uses `RandomFloat` for attacker/victim swap, in-eye choice and static shots.** A deterministic port should replace these with deterministic rules, for example alternating perspective by team, or a hash of (match time, hero id).
- **Perspective choice:** HLTV chases the victim by default and swaps to the attacker 30–70% of the time. With lookahead, the Smart Observer knows who will die and can pick deliberately. One option is to follow the eventual killer for the build-up, then let the death hold show the victim.

### Gaps
- `hltv_rank_entity` / `hltv_rank_camera` emitters and `round_start`/`round_end` priorities in game code were not located.
- CS:GO/CS2-specific director code (`cs_hltvdirector`) is not in SDK 2013. CS2 autodirector logic and parameters are undocumented, and I found no convar dump with sub-parameters such as pause times.
- No technical description of the Dota 2 Directed camera algorithm, its shot lengths or its use of the DotaTV delay was found. The Lehigh thesis full text was not retrieved.

## 2. Other games, racing and sports auto-production: what they optimise and their parameters

### Takeaway
The most detailed public directors are sim-racing broadcast tools. They score every car several times per second, with weighted terms for incidents, battles (gap thresholds of 1.0–2.0 s or 2% of a lap), overtakes, leader and fresh action. They add variety/over-exposure penalties and enforce minimum holds of 3–8 s and maximum holds of 15–30 s. One replay tool uses a 3 s anticipation, cutting before the event, because it scans the replay first. Esports titles (Overwatch "smart camera", LoL "Directed camera") only publish marketing-level descriptions. Sports auto-production research frames the problem as where to look, how to move smoothly, and which camera is on air.

### Cited Findings
**iRacingReplays Auto Director (replay-scanning, so it has full lookahead)**
- Detected events: incidents ("Off-track excursions, spins, contact"), battles ("gap < 2% of lap") and overtakes ("Position changes between drivers").
- Timing defaults: scan interval 60 frames; **anticipation 3 s** ("Seconds before an event to switch camera"); **min cut gap 4 s** ("Prevents rapid switching"); **max cut gap 15 s** ("Fills gaps when no events"); min cuts/minute 4.
- Event weights (0–100): incidents 70, overtakes 50, battles 10. Bonuses: momentum 20 (gaining several positions), pack racing 15 (3+ cars), fresh action 25 (recent position changes, **decays over 20 s**), position 20.
- Score: "Final Score = Action Score + Position Score - Variety Penalty - Overexposure Penalty + Bonuses". "The driver with the highest final score is selected for each camera cut."
- Variety strength 70 ("Penalty for recently-shown drivers"). Action override 30% ("How much exciting action reduces variety penalty"). With high action, the variety penalty is reduced but "never below 40% of the base penalty".

  — [iRacingReplays](https://github.com/pwillia7/iRacingReplays)

**Sim RaceCenter broadcast knowledge base (describes its retired v2 director)**
- Hold rules: minimum hold 3 s; maximum static hold 30 s; cut when a shot has held more than 20 s with nothing new. Battles get 8–15 s shots "alternating between the two drivers". Leader spotlight 15–25 s.
- Gap classes: battle < 1.0 s, close < 2.0 s, comfortable > 3.0 s, breakaway > 10.0 s.
- Cut on: new battle, flag change, leader about to be passed, contender pitting, or hold > 20 s. Do not cut during an active overtake, a dramatic mid-corner moment or a close active battle. Overtakes are allowed to finish before cutting.
- Priority tiers: incident (interrupts), caution, normal.
- Coverage and fairness: no camera group more than 3 times in a row; rotate through ≥ 4 drivers every 2 minutes; static:dynamic camera ratio 3:1; no driver above 3× average screen time, except the leader or a crucial battle; a driver uncovered for 5 minutes becomes a priority. Significant incidents get slow-motion replays from multiple angles.

  — [Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)

**PitLane Systems director (Assetto Corsa)**
- Scores every car several times per second; "The car with the highest score becomes the next camera target."
- Default weights: battles 80, incidents 95, race leader 30, fastest lap 60, pit activity 40.
- Battle gap threshold 1.5 s. An incident is a one-tick speed drop ≥ 80 km/h.
- Timing: cut delay 3 s countdown before a cut, for human override; min hold 8 s; manual-override cooldown 15 s; angle refresh 20 s (rotate to a fresh angle on the same car).

  — [PitLane Systems docs](https://www.pitlanesystems.com/docs/director)

**Automobilista 2 community auto director**
- "Smallest gap is the most dominant". It also considers the rate of change of gaps, a user-set race-position bonus and a user-set dwell time. — [Reiza forum](https://forum.reizastudios.com/threads/automobilista-2-auto-director-for-broadcasts.31141/)
- A user remarks that RaceRoom's built-in director "never switches the camera in time for the incident", a typical failure of purely reactive directors. — [Reiza forum](https://forum.reizastudios.com/threads/automobilista-2-auto-director-for-broadcasts.31141/)

**Other sim-racing tools**
- iRacing's own camera tool offers automatic director choices in replay. — [iRacing support](https://support.iracing.com/support/solutions/articles/31000157467-iracing-camera-tool)
- Pylon is an open-source director that "watches the race over telemetry, points the sim's cameras". — [pylon](https://github.com/ulchm/pylon)
- An older replay tool analyses the whole replay first to find "all the spins and crashes", then captures with user-configured camera percentages. — [iRacingReplayOverlay](https://github.com/vipoo/iRacingReplayOverlay.net)

**StarCraft: Brood War SSCAIT observer**
- Priorities: unit under attack 3; unit attacking 3; worker scouting near an enemy base 2 (only before frame 7500, about 8 game minutes); drop near an enemy base 2; clumped army 1; unit created 1.
- Switching: a higher-priority event takes focus once more than t_min has passed since the last change. Any event takes focus after t_max. The worked example uses t_min = 50 and t_max = 150 frames (illustrative values).
- The camera glides rather than cutting: `pos_{n+1} = m·(fPos − pos_n)` with m = 0.1 per frame.

  — [Mattsson, Vajda & Čertický (arXiv 1505.00278)](https://ar5iv.arxiv.org/html/1505.00278)

**Overwatch, Unity, LoL, Fortnite, PUBG**
- Overwatch's "third-person smart camera" will "smooth out the camera and smartly follow the action". Blizzard published no algorithm. — [PC Gamer](https://www.pcgamer.com/blizzard-unveils-plans-for-improving-the-overwatch-viewing-experience)
- Pro Overwatch broadcasts relied on human observers relaying information to a director. — [NBC News](https://www.nbcnews.com/tech/video-games/do-esports-have-camera-operators-sort-they-get-yelled-more-n1236201)
- Unity's CineCast has a "full auto" mode, or it can be told which subjects and shot types to use; it was described as "camera robots"/synthetic camera operators. — [GamesBeat](https://gamesbeat.com/unitys-cinecast-mode-lets-casters-and-game-spectators-change-camera-angles/)
- A LoL spectator revamp was reported to add an "AI-driven camera"/Directed mode. The excerpt I retrieved had no algorithm details, and whether it shipped is unverified. — [PC Gamer](https://www.pcgamer.com/league-of-legends-spectator-mode-revamp-adds-time-controls-and-ai-driven-camera)
- Riot's Replay API/League Director let tools script the replay camera (attach to champion, playback control). — [Replay API docs](https://hextechdocs.dev/replay-api/); [LeagueDirectorNG](https://www.github.com/LeagueOfPoro/LeagueDirectorNG)
- Fortnite replays offer Third Person follow modes "Off, Auto, Lazy", Drone Follow (keeps the player in frame) and a Gameplay camera, all chosen manually. — [Fortnite replay system](https://www.fortnite.com/news/fortnite-battle-royale-replay-system)
- PUBG's 3D replay has a follow camera and a free camera, and killer spectating is offered after death. I found no automatic cut-to-killer director. — [Tom's Hardware](https://www.tomshardware.com/news/playerunknowns-battlegrounds-3d-replay-feature,36139.html); [Bleeding Cool](https://bleedingcool.com/games/killer-spectating-added-to-playerunknowns-battlegrounds)

**Sports auto-production**
- Chen & Carr's survey frames autonomous camera systems as solving three simultaneous problems: where cameras should look, how they should move, and which camera is on air. — [Disney Research: Autonomous Camera Systems: A Survey](https://la.disneyresearch.com/publication/autonomous-camera-systems-a-survey/)
- "Having smooth camera work is critical for creating an enjoyable sports broadcast". Their basketball system imitated a human operator without using ball tracking. Formations in soccer give less information about where to look. — [IEEE Spectrum](https://spectrum.ieee.org/robot-cameras-taping-basketball)
- "Most existing autonomous camera systems function in an object tracking paradigm", so planners must be robust to tracking failures. — [Mimicking Human Camera Operators](https://la.disneyresearch.com/wp-content/uploads/Mimicking-Human-Camera-Operators-Paper.pdf)
- Daniyal & Cavallaro model multi-camera scheduling as a POMDP. It rewards view quality, penalises switches, and uses future information plus the currently selected view to limit switching. — [Multi-camera scheduling for video production](https://typeset.io/pdf/multi-camera-scheduling-for-video-production-52mrjusg81.pdf)
- A 2013 POMDP camera-selection method also treats switching as a negative reward to reduce visual jitter. — [SciTePress 2013](https://www.scitepress.org/Papers/2013/42289/42289.pdf)

**Human observers**
- A professional esports observer describes the job as making sure viewers see kills and also the moments that explain the storyline, such as how a comeback was built. — [eSport Docu](https://www.esportdocu.com/new-perspective.php)

### Inferences
- **The sim-racing tools converge on the same scheme.** Each tick, score each subject as a weighted sum of event terms plus bonuses, minus variety and over-exposure penalties. Pick the max subject at each permitted cut point. Bound shots by a min hold (3–8 s) and a max hold (15–30 s). This maps directly onto heroes, with "battle gap" replaced by distance or time-to-contact between opposing heroes.
- **Explicit fairness controls exist in practice**, which the Smart Observer lacks: the 3× screen-time cap, 5-minute starvation priority, ≥ 4 subjects per 2 minutes, and a variety penalty with a 40% floor. A director that "rarely switched to the other team" needs a team-level version of these.
- **Battle coverage should alternate between the two sides.** Sim RaceCenter's rule of "8–15 s shots alternating between the two drivers" is the racing equivalent of alternating attacker and defender perspectives in a sustained fight.
- **Anticipation needs lookahead.** iRacingReplays' 3 s anticipation, cutting before an event, only works because it scans the replay first. The Smart Observer's 15–20 s telemetry lead puts it in the same position as a replay tool, not a live tool. The RaceRoom complaint shows what goes wrong without lookahead.

### Gaps
- No official iRacing or F1 TV director algorithm (battle detection, hold times) was found; the parameters above come from third-party tools.
- No technical details exist for Overwatch's smart cam, LoL's Directed camera, Apex or Fortnite auto-cameras. Pixellot and similar commercial products were not covered, as no technical sources were retrieved.
- The full Daniyal & Cavallaro formulation (reward weights, lookahead length in frames) could not be fetched (PDF host returned an empty page).

## 3. Academic formulations: virtual cinematography and automatic editing as optimisation over a time window

### Takeaway
Two families exist:
- **Real-time state machines** (He, Cohen & Salesin 1996: film idioms as hierarchical FSMs with minimum time-in-state).
- **Offline optimisation over the whole timeline**: Galvane et al. 2015 (semi-Markov dynamic programming with shot, continuity-cut and log-normal rhythm costs, solved in O(M²·N·H)), Arev et al. 2014 (trellis graph and modified DP), Leake et al. 2017 (idioms as HMMs).

The Virtual Cinematographer's authors name the main failure of the real-time approach: minimum-length constraints can make it miss a critical action. With a 15–20 s window, the Smart Observer can run the offline formulation on a rolling horizon.

### Cited Findings
**He, Cohen & Salesin 1996: The Virtual Cinematographer**
- Cinematographic expertise, "in the form of film idioms, is encoded as a set of small hierarchically organized finite state machines". Camera modules place cameras and can nudge actors to frame shots. — [Microsoft Research](https://www.microsoft.com/en-us/research/?p=150986); [SIGGRAPH 96 paper](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)
- 2Talk idiom: T is the time in the current state, in ticks. "WHEN T < 10 → STAY" in all states. State 1 (A talks to B) goes to state 2 when B talks, and to a reaction shot (state 4) when T > 30 (prose) or 300 (code), a disagreement in the paper. State 3 goes to state 2 when B talks and T > 15. Cuts happen only on state transitions. — [SIGGRAPH 96 paper](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)
- 3Talk idiom registers exceptions `left_conv`, `too_long` (threshold 100 ticks) and `reacts`. LEFT_CONV or TOO_LONG return to an establishing shot of the whole group. The system runs at about 5 ticks/s. — [SIGGRAPH 96 paper](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)
- Rules encoded: don't cross the line of interest (180° rule); avoid jump cuts (a cut should show a marked change in shot size, view or number of actors); establish before going close and re-establish after new developments; let the actor lead movement. — [SIGGRAPH 96 paper](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)
- The authors compare their setting to live sports coverage, which lacks "any explicit knowledge of the future". They note the system can "miss a critical action due to minimum-length constraints". — [SIGGRAPH 96 paper](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)

**Galvane, Ronfard, Lino & Christie 2015: Continuity Editing for 3D Animation (AAAI)**
- Model: an editing graph whose nodes are time-steps (frames) of each rush. An arc either continues the same camera or cuts to another. The output is a chronological EDL of (rush, start, duration). — [AAAI 2015 text](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt); [AAAI](https://ojs.aaai.org/index.php/AAAI/article/view/9288)
- Total cost = Σ_frames shot cost C_A + Σ_cuts transition cost C_T + Σ_shots rhythm cost C_R, with C_A = Σ_k w^A_k C^A_k and C_T = Σ_k w^T_k C^T_k.
- Shot terms: visibility/occlusion, weighted by narrative importance I(f,t); proximity C_P = 1 − Σ_c V(c,r,t), which penalises small on-screen subjects; and the "Hitchcock" term, where on-screen share should match narrative importance.
- Cut terms, each weighted by v(c) = min(V(c,i,t−1), V(c,j,t)):
  - jump cut φ_J(ΔS, Δθ), maximal when neither apparent size nor view angle changes (θ_min often 30°);
  - screen position φ_S(ΔP);
  - motion direction φ_M;
  - gaze direction φ_G;
  - left-to-right order φ_L, which is 0 if the signs of the pair's screen offset match and 1 if they flip (the 180° rule).

  — [AAAI 2015 text](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)
- Rhythm: shot durations are log-normal. `C_R(d) = (log d − µ)²/(2σ²) + log d`, and the user sets a target average shot length ASL = exp(µ + σ²/2). — [AAAI 2015 text](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)
- Semi-Markov DP: B(r,t) is the best cost of an edit ending at t with a shot from rush r: B(r,t) = min over t′ < t and r′ ≠ r of [B(r′,t′) + C_T(r′,r,t′+1) + Σ_{t″=t′+1..t} C_A(r,t″) + C_R(t − t′)]. Back-pointers recover the path. The extracted text shows "r0 = r", which is probably a typo for ≠.
- Complexity is O(M²N²) time and O(MN) space. With a maximum shot-length horizon H it is O(M²·N·H); they used H = 30 s. — [AAAI 2015 text](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)
- User study:
  - 80 s scene, 25 cameras, original ASL 6.6 s (log-normal, mode 2.28, σ = 0.82).
  - 21 participants rated 5 versions: full method, original film, and three ablations (no shot cost, no rhythm cost, reversed continuity).
  - Editing affected perceived quality (Friedman, p < 0.05), and each cost term helped.
  - The original expert edit scored higher, but not significantly. ASL 2 s versus 10 s produced fast and slow styles.

  — [AAAI 2015 text](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)

**Arev, Park, Sheikh, Hodgins & Shamir 2014: Automatic Editing of Footage from Multiple Social Cameras (SIGGRAPH/TOG)**
- Several cameras worn or carried by people are combined into a 3D joint-attention estimate of where the important action is. A graph is built, and its optimal path is found "using a modified dynamic programming algorithm". Costs encode cinematic rules including the 180° rule and avoiding jump cuts.
- Results were compared against a professional editor (who needed about twenty hours to edit a few minutes of footage) and commercial tools.

  — [Disney Research](https://studios.disneyresearch.com/2014/07/27/automatic-editing-of-footage-from-multiple-social-cameras/); [CMU RI](https://ri.cmu.edu/publications/automatic-editing-of-footage-from-multiple-social-cameras)

**Leake, Davis, Truong & Agrawala 2017: Computational Video Editing for Dialogue-Driven Scenes (SIGGRAPH/TOG)**
- For each line of dialogue it picks a clip from one of the takes. Each idiom is a Hidden Markov Model relating editing decisions to labels. Idioms: "start wide", "speaker visible", "intensify emotion" (close-ups only for sentiment strength > 0.65) and "emphasize character". Users combine idioms into styles.
- It generates edits in 2–3 s for scenes under 2 minutes (8–16 takes, 6–27 lines).

  — [Stanford project page](https://graphics.stanford.edu/papers/roughcut/)

### Inferences
- **Galvane's semi-Markov DP is a direct template for the Smart Observer.** Map rushes to heroes (12, plus an optional "overview" pseudo-camera if the client supports one) and frames to 0.5 s slots. Shot cost becomes negative interest, cut cost becomes perspective-change cost, and rhythm becomes a log-normal duration cost with a hard minimum of 4–5 s. With M = 13, a 15 s window at 0.5 s (N = 30) and H = 30 slots, one solve is about 13²·30·30 ≈ 150k operations, trivial at 1–2 replans per second.
- **The rhythm cost is the negative log-likelihood of a log-normal duration.** (ln d − µ)²/(2σ²) + ln d is that NLL up to a constant. So shot lengths can be fitted to human observer logs or broadcasts and the fitted µ, σ plugged in directly. Using Galvane's convention, µ = ln(ASL) − σ²/2.
- **The real-time FSM failure is the Smart Observer's current risk.** A 5 s minimum hold plus 1 s confirm plus hysteresis can make it miss a kill that begins while a shot is locked. Planning over the known 15–20 s window removes this, because the planner can end the previous shot early enough to arrive with lead-in.
- **The continuity terms translate to third-person hero following.** "Don't cross the line" and "jump cut" become: avoid cutting between two heroes standing next to each other with the same facing (it looks like a glitch), and prefer cuts that change subject, team or location clearly. Jumping between two fights on different lanes behaves like a big "screen position" change and should cost more than switching within the same fight.
- **Leake's idiom-as-HMM design** suggests a modular cost. Each rule (start wide, keep the killer visible, intensify on high stakes, alternate sides) adds its own cost table, and the costs add (log-probabilities multiply). That keeps the director tunable and explainable.

### Gaps
- Exact φ functions and weights for Galvane are unreported. Arev's numeric shot-length bounds and cut-cost values, and Leake's HMM transition and emission tables, were not retrieved: the Arev PDF fetch timed out, and the Leake project page does not give them.
- Christie, Olivier and Normand's camera-control survey and Lino's toric-space work were not fetched. Ronfard's other editing-grammar papers were not covered.

## 4. Esports-specific auto-observers, event importance, anticipation and "interest" signals

### Takeaway
Esports auto-observer research either ranks or predicts event importance:
- AdaRank learning-to-rank on Dota 2, predicting important events so the camera arrives in time;
- imitation of human viewports in StarCraft (Mask R-CNN; later ViT plus tracking for stability);
- death prediction, with a 5 s horizon in Dota 2.

Separately, win-probability swings are the standard interest signal for highlights. All of these can feed a deterministic director as features or as offline tuning targets.

### Cited Findings
- **AdaRank Dota 2 observer** (AusDM 2018, CCIS vol. 996, pp. 149–160): uses AdaRank to "find and predict important events so the camera can be focused on time". On Dota 2 replay data it reportedly beat the accuracy of a prior ML approach (KNN event classification) and of a professional human observer team. Per the search summary, an entity's score sums the values of the events it is involved in, ranked by future importance. — [OUCI record](https://ouci.dntb.gov.ua/works/4Yg3a5P9); [Springer](https://link.springer.com/chapter/10.1007/978-981-13-6661-1_12)
- **Joo, Lee, Bae & Kim 2022** (Expert Systems with Applications): the automatic observer treats the 2D viewport itself as the detected object (Mask R-CNN), trained on human observation data from 25 participants, avoiding predefined events. Seven methods were compared; the metric was overlap with human viewports plus qualitative focus checks. It produced viewports closer to the human data than behaviour cloning and StarCraft AI-competition observer modules. — [TechXplore](https://techxplore.com/news/2022-11-intelligent-esports.html); [ScienceDirect](https://www.sciencedirect.com/science/article/abs/pii/S0957417422019972)
- **Follow-up (GIST):** a ViT-based model (MViTv2) was most accurate but had "poorer camera stability", and adding scene tracking fixed the stability problem. Evaluation covered both accuracy and stability. — [GIST paper](https://scholar.gist.ac.kr/bitstream/local/8995/2/46388.pdf)
- **Katona et al. 2019, "Time to Die"**: a deep network predicts whether any of the 10 Dota 2 players will die within a **5-second window**, to help commentators and viewers anticipate kills. Deaths are about 1% of samples; test precision 0.377, recall 0.725. — [arXiv 1906.03939](https://arxiv.org/abs/1906.03939)
- **Win-probability swings as interest**: Kang & Lee generate LoL highlights from "Points", moments when a team's win-loss probability changes drastically, estimated in real time. — [Semantic Scholar](https://www.semanticscholar.org/paper/An-E-sports-video-highlight-generator-using-model-Kang-Lee/a3d4641a4c35b616a0f729d20dec9ebf66ace750/figure/1)
- In LCK highlight data, upsets predicted highlight views and comments, and the effect grew with the absolute win-probability gap. — [Frontiers in Psychology 2023](https://www.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2023.1213600/full)
- Baseball highlights from Win Probability Added, with per-team weighting to produce "biased" (team-perspective) highlights. — [CHI 2024](https://dl.acm.org/doi/fullHtml/10.1145/3613904.3642021)
- Interpretable CS:GO win-probability models trained separately on amateur, semi-pro and pro replays. — [WWW 2022](https://dl.acm.org/doi/fullHtml/10.1145/3485447.3512277)
- In a golf highlight system that fuses excitement cues, crowd cheer is weighted 0.61 and commentator audio, commentator text and player reaction 0.13 each. — [arXiv 1707.07075](https://arxiv.org/pdf/1707.07075)
- A MOBA AI-challenges paper notes that Dota 2 can auto-generate highlights from a replay, but describes the process as "rudimentary" (search-snippet quote; the PDF text could not be extracted). — [arXiv 1706.03122](https://arxiv.org/pdf/1706.03122)

### Inferences
- **Anticipation has a known horizon.** Learned death predictors in Dota 2 reach about 0.73 recall at 5 s with poor precision. The Smart Observer's telemetry lead gives it the actual outcome 15–20 s ahead, with no prediction needed inside the window. Learned or heuristic anticipation (time-to-contact) is only needed at the far edge of the window and beyond.
- **Win-probability or "stakes" interest for Deadlock.** A deterministic proxy for win-probability swing could use soul/net-worth difference, objective (guardian/walker/patron) health change and kill swing. The ΔWP-style weight of a fight = |Δ(team soul lead)| + objective damage. A learned WP model could be trained offline on match telemetry and frozen into a lookup table or linear model, keeping the real-time loop deterministic.
- **The camera-stability finding** (accuracy versus stability trade-off, fixed by tracking) is the learned-model version of hysteresis and minimum shot length. Any offline-learned scorer should be evaluated on both coverage and cut rate.

### Gaps
- Full AdaRank feature lists and event values, and the exact accuracy numbers, were behind a Springer paywall.
- No paper was found that evaluates an esports auto-director by "% of kills on screen" or compares cut statistics to human observers for a MOBA or hero shooter. The Lehigh thesis might, but it was not retrieved.
- No Deadlock-specific or hero-shooter auto-observer literature was found.

## 5. Specific mechanics to adopt for the Smart Observer (interest, anticipation, cut cost, fairness, shot type, simultaneous fights, replays)

### Takeaway
Replace the reactive score-plus-hysteresis loop with a receding-horizon planner over the known lookahead window. It should be a semi-Markov DP in the style of Galvane, using:
- interest from engagement, damage, kills and stakes;
- HLTV/iRacing-style anticipation (arrive 2–4 s before first damage or a kill);
- a log-normal rhythm cost with a hard minimum of about 4–5 s;
- explicit team and hero coverage terms (racing-style caps and starvation bonuses);
- in-fight perspective alternation.

Commit only the current shot, and replan every 0.5–1 s.

### Cited Findings (parameters that ground the design)
- Lead-in before an event: HLTV prefers the highest-priority event 2–4 s ahead ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)). iRacingReplays' anticipation defaults to 3 s ([iRacingReplays](https://github.com/pwillia7/iRacingReplays)).
- Aftermath after a kill: HLTV caps the shot at event + 2 s ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)). TF2 uses event + 1 s for captures ([tf_hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/tf/tf_hltvdirector.cpp)).
- Shot length bounds:
  - HLTV: 4 / 6 / 8 s (min / default / max) ([hltvdirector.h](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.h))
  - iRacingReplays: 4–15 s ([iRacingReplays](https://github.com/pwillia7/iRacingReplays))
  - Sim RaceCenter: 3 s minimum, 20 s "stale" cut, 30 s maximum ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge))
  - PitLane: 8 s minimum hold ([PitLane](https://www.pitlanesystems.com/docs/director))
  - Film edit in Galvane's study: ASL 6.6 s, σ = 0.82 log-normal ([Galvane 2015](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt))
- Coverage and fairness: no subject above 3× average screen time, a subject unseen for 5 minutes gets priority, ≥ 4 subjects per 2 minutes ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)). A variety penalty of 70 for recently shown subjects, reduced by action but never below 40% ([iRacingReplays](https://github.com/pwillia7/iRacingReplays)). Fresh-action bonus decays over 20 s ([iRacingReplays](https://github.com/pwillia7/iRacingReplays)).
- In-fight perspective alternation: battle shots of 8–15 s alternating between the two drivers ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)). HLTV randomly swaps attacker and victim perspective ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)).
- Do not cut mid-climax: Sim RaceCenter does not cut during an active overtake or close battle and lets overtakes finish ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)).
- Wide shots: HLTV uses fixed or wide cameras for round start/end and 25% of idle shots; TF2 uses a fixed camera for about 34% of capture events ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp); [tf_hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/tf/tf_hltvdirector.cpp)). The VC re-establishes with a group shot when conversations change or run too long ([VC 1996](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)).
- Integrated rather than instantaneous interest: HLTV's `StartBestPlayerCameraShot` sums per-player rank over the shot window ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)).
- Replays: racing directors replay significant incidents in slow motion from multiple angles ([Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)).

### Inferences (proposed design; all items below are my synthesis, not sourced claims)

**A. Planning window**
- Let t_b be the broadcast ("on-air") time and L the measured telemetry lead (about 15–20 s, re-measured every tick). All telemetry in [t_b, t_b + L − margin] is already known. Use margin ≈ 2–3 s, and if L drops below about 6 s, fall back to the reactive mode. Plan over W = L − margin at Δ = 0.5 s slots (N ≈ 24–36).

**B. Per-slot interest I(h, k) for hero h at slot k** (deterministic, from known future telemetry)
- Engagement: Σ over opposing heroes j within R (1200–2200 u) of w_d · f(dist) · g(facing/approach). f could be 1/sqrt(dist) as in HLTV, and g could be time-to-contact.
- Damage: w_dmg · (damage dealt + taken by h in a ±1 s window), normalised.
- Kill events, HLTV-style tiers: a kill by or on h at slot k_e adds P_kill to slots [k_e − lead, k_e + aftermath], with lead = 2–4 s (HLTV/iRacing) and aftermath = 2–3 s. Multi-kills or a teamfight wipe scale P_kill up.
- Stakes: w_obj · objective damage near h plus w_swing · |Δ soul lead caused in the window| (a win-probability proxy).
- Fight size: an engagement with n heroes gets a multiplier (e.g. 1 + 0.15·(n − 2)). If n ≥ 6 and the client supports a wide or overview camera, offer an "overview" pseudo-target with I = Σ over the fight (establishing-shot idiom).
- Ambient: a small baseline (farming, moving toward objectives) so that quiet periods still fill 8–15 s holds.

**C. Segment cost (semi-Markov DP, Galvane-style)**
- `cost(seg h, k0..k1) = −Σ_k I(h,k) + λ_R · C_R(d) + λ_cov · Cov(h)`, where d = (k1 − k0 + 1)·Δ.
- C_R(d) = (ln d − µ)²/(2σ²) + ln d. Hard constraints: d ≥ D_min (4–5 s), d ≤ D_max (15–20 s; the ambient hold may extend). Fit µ and σ from human observer logs, or start with ASL ≈ 7–9 s and σ ≈ 0.6–0.8.
- `trans(h' → h)`:
  - same fight, different team: low or zero cost, possibly a bonus ("alternate sides");
  - same fight, same team: low;
  - different fight or lane: medium (a re-orientation cost, like Galvane's screen-position term);
  - cut back to a hero shown within the last 20 s: ping-pong cost;
  - any cut landing within 1.5 s before a known kill involving the outgoing hero: large penalty (the "don't cut mid-overtake" rule).
- Cov(h): a constant per hero per replan, computed from history so the DP stays Markov. It should be negative (a bonus) when the hero's team has less than ~45% of the last-5-minute screen time, or the hero has not been shown for more than N minutes (starvation). It should be positive when the hero exceeds about 2–3× average screen time. Scale it by (1 − 0.6·action) and floor it at 40% of its value, as in iRacingReplays.

**D. Solve and commit (receding horizon)**
```
every 0.5 s:
  t_b = broadcast_time(); W = measured_lead - margin
  build I[h][k] for k in 0..N-1 from buffered future telemetry
  frozen = current shot (h_cur, start_cur); its earliest end = start_cur + D_min
  # DP over segments; the first segment is forced to be h_cur (continuing) and may end at any k >= earliest_end
  B[h][k] = min over (h', k') [ B[h'][k'] + trans(h'->h, k') + segcost(h, k'+1..k) ]
  add a terminal term at k = N-1 (open-ended last segment: no C_R penalty, value = remaining I at window edge)
  plan = backtrack(argmin_h B[h][N-1])
  if plan's first cut time <= now (on-air): issue spec_player(plan.next_hero)
  # stability: only adopt a plan whose first cut differs from the previous plan if it improves the cost by > epsilon (plan-level hysteresis)
```
- Complexity is O(M²·N·H), about 10⁵ operations per replan. Ties are broken deterministically by hero slot index.
- The planner replaces the 1 s confirm and the 0.3 hysteresis. Both are reactive debouncers that are redundant when the future is known, and they bias toward the incumbent, which may explain why the camera "rarely switched to the other team".

**E. Simultaneous fights**
- The DP handles them by integrating interest over candidate segments. If fight A's kill lands at t and fight B's kill at t + 5 s, and D_min = 4 s, the planner can show both (A with 3 s lead-in, cut, B with about 2 s lead-in). If they are 2 s apart, it picks the higher integrated interest.
- Missed kills could be logged for a post-fight "recap" if the spectator client ever supports rewind. Until then, use a short kill-feed overlay instead of a replay.

**F. Perspective choice inside a fight**
- Follow the side that will win the exchange during the build-up, so the kill is seen from the attacker. Alternatively, alternate teams per fight, with the team that has less screen time first. This deterministic rule replaces HLTV's random attacker/victim swap.

**G. Ambient periods**
- Use an iRacingReplays-style max-cut gap (about 15 s), a starvation bonus and the 20 s "stale shot" cut from Sim RaceCenter.
- Bias ambient picks toward heroes who will be in the next fight that the planner can see (pre-positioning). This is the lookahead analogue of the VC's establishing shot.

### Gaps
- No source evaluated these specific combinations for a hero shooter or MOBA. All weights above are starting points to tune offline against human observer logs.
- Whether Deadlock's spectator client supports overview or wide shots, fixed cameras or rewind (needed for shot types and replays) was not researched here.

## 6. Evaluation: how auto-directors are evaluated and what to measure

### Takeaway
Published evaluations use four approaches:
- human preference studies with ablations (Galvane: 21 raters, Friedman test);
- agreement with human observers (viewport overlap in StarCraft; ranking accuracy against a pro observer team in Dota 2);
- stability or switching measures (camera stability; number of switches in POMDP scheduling);
- comparison with professional editors (Arev).

Racing tools encode their quality targets as operational rules (screen-time caps, starvation limits, cut-rate bounds). None of the sources reported "% of kills on screen". That metric is easy to compute deterministically from the Smart Observer's own telemetry and is the obvious headline metric.

### Cited Findings
- Human preference with ablations: five 80 s versions (full, original, no shot cost, no rhythm cost, reversed continuity), 21 participants, 0–10 ratings over 20 trials. Friedman p < 0.05 for editing effects; the expert edit was not significantly better than the automatic one. — [Galvane et al. 2015](https://object.cloud.sdsc.edu/v1/AUTH_da4962d3368042ac8337e2dfdd3e7bf3/ml-papers-txt/AAAI/2015/continuity_editing_for_3d_animation__ab354cc7.txt)
- Agreement with humans: overlap between predicted and human viewports across 7 methods, with data from 25 participants. — [TechXplore on Joo et al. 2022](https://techxplore.com/news/2022-11-intelligent-esports.html)
- Stability as a separate axis: the most accurate model was the least stable; tracking restored stability. — [GIST follow-up](https://scholar.gist.ac.kr/bitstream/local/8995/2/46388.pdf)
- Event-ranking accuracy against a professional team of human observers and a prior ML baseline. — [OUCI record of the AdaRank paper](https://ouci.dntb.gov.ua/works/4Yg3a5P9)
- Number of inter-camera switches minimised as an objective. — [Daniyal & Cavallaro](https://typeset.io/pdf/multi-camera-scheduling-for-video-production-52mrjusg81.pdf)
- Comparison with a professional editor and commercial software. — [Disney Research, Arev et al.](https://studios.disneyresearch.com/2014/07/27/automatic-editing-of-footage-from-multiple-social-cameras/)
- Operational quality rules as targets: ≤ 3× average screen time, ≤ 5 minutes without coverage, ≥ 4 drivers per 2 minutes, no camera group more than 3 times consecutively, 3:1 static:dynamic. — [Sim RaceCenter](https://simracecenter.com/blog/iracing-broadcast-knowledge)
- Minimum cuts per minute of 4. — [iRacingReplays](https://github.com/pwillia7/iRacingReplays)
- The VC reports no quantitative evaluation, only robustness remarks and the failure mode of missing critical actions because of minimum shot length. — [VC 1996](https://discmaster.textfiles.com/file/16650/SIGGRAPH%201996:%20Proceedings.iso/pc/papers/cohenvir/paper.pdf)

### Inferences (proposed metric suite for an offline replay harness; the director is deterministic, so runs are reproducible)
1. **Kill coverage:** % of kills where the camera is on the killer or the victim at the kill tick, with at least 2 s of lead-in on the same target. Report separately for each team's kills.
2. **Fight coverage:** % of damage-weighted engagement-seconds on screen, and % of fights (clusters of ≥ 1 kill or ≥ X damage) shown at all.
3. **Objective coverage:** % of objective-damage seconds on screen, and % of objective kills.
4. **Team balance:** each team's share of screen time per 5-minute window (target 40–60%), and each team's share of perspective during fights. This addresses the observed "rarely switched to the other team" problem.
5. **Hero balance and starvation:** maximum time any hero goes unshown, and the Gini coefficient of screen time across heroes.
6. **Rhythm:** cuts per minute, the shot-length histogram against the target log-normal (KL divergence), and the count of shots shorter than D_min (should be 0).
7. **Ping-pong:** number of A→B→A sequences within 20 s.
8. **Bad cuts:** cuts that happen within 1.5 s before a kill involving the outgoing hero (should be 0).
9. **Human-alignment and preference:** compare against human observer logs on the same matches (per-second target agreement, kill-coverage gap). Run a small Galvane-style blind preference test (current director against the planner, plus ablations with no coverage term or no lead-in).

### Gaps
- No public dataset of human observer target logs for Deadlock or similar games was found.
- No source reported human preference results for esports auto-directors against human observers on full matches.
