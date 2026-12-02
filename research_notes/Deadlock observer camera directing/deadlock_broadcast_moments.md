# Deadlock broadcast-worthy moments, their telemetry signals, and how Deadlock matches are broadcast (state as of late November 2026)

Scope note: Deadlock changes often. The current map is the "City Never Sleeps" map (update of 29 September 2026), with later patches on 22 Oct, 4 Nov, 5 Nov, 24 Nov and 26 Nov 2026. I could read the notes for all of these except 26 Nov 2026. Local sources are dumps of game data on the user's machine (file dates 28 Nov 2026, exact build unknown). They are cited as `file:///` links, were treated as read-only data, and should be read as "present in the build", not "documented behaviour". No player names or IDs are recorded here.

## 1. Game structure as of late 2026: lanes, lane phase, objectives, respawns, power spikes, and which moments are pivotal

### Takeaway
Since February 2025 Deadlock has had 3 lanes played as duos. Since 29 Sep 2026 the map has been an NYC-themed city with 4 districts. Each team has, per lane, a Guardian, a Walker and 2 Base Guardians, then 2 Shrines and the Patron. Neutral objectives run on fixed or announced timers: the Mid-Boss (3 Rejuvenator crystals), the Unstable Rift (King of the Hill), the Soul Urn and Sinner's Sacrifice. That makes many big moments predictable minutes ahead from the game clock alone. Guardians lose their damage resistance at 12:00 and Walkers at 18:00, so those times mark the move from laning to sieging.

### Cited Findings
**Lanes and map**
- The February 2025 rework rebuilt the map "around being three lanes rather than four". — [PC Gamer](https://pcgamer.com/games/moba/deadlock-gets-a-massive-map-overhaul-that-shrinks-its-map-from-four-lanes-to-three-this-has-a-large-range-of-accompanying-map-wide-changes)
- With six heroes per team, the three lanes are played as duos, and solo lanes are gone. Coverage still expected mid-lane stacking and rotations to happen. — [GosuGamers](https://www.gosugamers.net/entertainment/news/74400-big-deadlock-update-shrinks-the-map-from-four-lanes-to-three-adds-hero-changes); [Beebom](https://beebom.com/deadlock-three-lane-map-update-released)
- The current lanes are **York** (yellow, Hidden King's left), **Broadway** (blue, middle) and **Greenwich** (green, Hidden King's right). Each lane has one zipline, coloured to match. It runs overhead from base to enemy base, and how far along it you can ride depends on how far your Troopers have pushed. — [deadlock.wiki/Map](https://deadlock.wiki/Map)
- The 4 districts are Theater and Plaza on Archmother's side, and Chinatown and Haunted Lot on Hidden King's side. The jungle (districts, alleys and tunnels) has no Guardians or Troopers and is "full of Haunts". There are 4 teleporters, linked in pairs, with "a short wind-up that pursuing enemies can exploit". Some heroes' abilities (Rat King, Rem, some of Calico's) enter tunnel vents for faster travel. — [deadlock.wiki/Map](https://deadlock.wiki/Map)
- 29 Sep 2026 ("City Never Sleeps"): map split into themed districts. Steam Vents added (invisibility and regeneration while standing on one). Neutrals reworked into "Haunts". Tough Crates added (need a heavy melee to open). Golden Statues renamed Buff Containers. Sinner's Sacrifice bonus timings made variable. Six new heroes added: Nurse Harrow, Rat King, Solomon, Deadman Danny, Baba and Violet. — [deadlock.wiki Update:September 29, 2026](https://deadlock.wiki/Update:September_29,_2026). (The wiki's Updates page reportedly dates Rat King's addition to 2 Oct 2026, which conflicts with this. — [deadlock.wiki Updates (search snippet)](https://deadlock.wiki/Updates?action=edit))
- Secondary sites report a new "Bell Tower" soul objective in Chinatown. It is **not** listed on deadlock.wiki/Objectives, so treat it as unverified. — [Beebom](https://beebom.com/deadlock-city-never-sleeps-patch-notes/); [DenyPick](https://denypick.com/patch/)
- Trooper waves spawn every 30 s until 20:00, every 25 s from 20:00, and every 20 s from 35:00 (when Troopers also gain +50% health). — [deadlock.wiki/Map](https://deadlock.wiki/Map)

**Lane structures (per team)**
- 3 Guardians, which lose all remaining damage resistance at 12:00. 3 Walkers, which lose theirs at 18:00. 6 Base Guardians (2 per lane at the base entrance). 2 Shrines, which must fall before the Patron can be damaged. The Patron, whose defeat wins the match. 4 base turrets in each spawn room. Of the 10 Curiosity Shops, one closes for each Guardian defeated (up to 6). — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives)
- The Patron has two phases. Game strings include "Patron (first phase)", "Patron (final phase)" and "The Patron is Transforming...". — local citadel_main_english.txt (a local file, not committed)
- 29 Sep 2026: "A new point of view was added when spectating the Patron". Walkers' attack and stomp range now shows as a dynamic indicator up close. — [deadlock.wiki Update:September 29, 2026](https://deadlock.wiki/Update:September_29,_2026)
- Bounties since 30 Jun 2026: Guardian 1250 souls (was 1500), Walker 3500 (was 4000), first blood 125. Base kill bounty 200, rising to a maximum of 2200 at 40 min. Ultimate base and upgrade cooldowns were cut by 15%. — [patchlock.dev, 30 Jun 2026](https://patchlock.dev/archive/2026-06-30/)
- In a 2026 patch (03-06), the first Shrine went to 5,000 HP and the second to 10,000 HP, and the Mid-Boss got 13,000 HP with 35% debuff resist. This predates the 29 Sep map rebuild, so the values may have changed since. — [deadlock-api blog](https://deadlock-api.com/blog/2026-patches-meta-shift)

**Neutral and soul objectives**
- **Mid-Boss**: present from 0:00 in the sewer under Broadway, with a regenerating shield and a high-damage laser. On death it drops **3 Rejuvenator crystals**, and either team can claim them. Each crystal claimed gives a Rejuvenator Credit. It respawns 7 min after the first kill, 6 min after the second and 5 min after each later kill. — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives); [deadlock.wiki/Map](https://deadlock.wiki/Map)
- Game strings include "Captured Rejuvenator", "Stole Rejuvenator!", "Revived!", "Rejuvenation Credit can be spent by:" and the modifier "Instant Revive". There is also a HUD hint: "Time remaining on active rejuvenators, or MidBoss respawn if no rejuvenators are active". So crystals can be stolen, and the credits are instant revives. — local citadel_main_english.txt (a local file, not committed)
- 30 Jun 2026: the Rejuv buff duration was cut from 4 min to 3. — [patchlock.dev](https://patchlock.dev/archive/2026-06-30/)
- **Unstable Rift** (renamed from King of the Hill on 30 Jun 2026): first appears at 11:00 ±1 min (earliest 10:00), on Greenwich or York, often alternating. Holding the area captures it for a large soul reward and Rift Troopers. Capture progress caps at 99% while an enemy is inside, and Troopers and summons can't contest it. If contested or left too long it fades and releases Haunted Souls. It respawns 7 ±1 min after it ends. — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives)
- Rift details (30 Jun 2026): a global announcement 25 s before it spawns and an in-world lane indicator 60 s before. Players inside the Rift zone are revealed on the minimap. The securing team gets 5 Rift Troopers, and a trailing team up to 12. Comeback bonuses scale up to full at 15% net-worth deficit. — [patchlock.dev](https://patchlock.dev/archive/2026-06-30/)
- **Soul Urn**: first spawns at 10:00 on York (12.5 s descent), then alternates York and Greenwich. The carrier must deliver it to the opposite lane in time. Delivery gives a large, deniable Haunted Soul reward and 4 permanent stat buffs. Carriers can't use Ziplines, Teleporters or Tunnel Vents, and melee damage or a stun forces a drop. Left alone, the Urn walks itself to its destination. It respawns at each 5-minute mark if nobody is carrying it. — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives)
- Urn details (30 Jun 2026): spawns at "10/15/20/25/etc." The bounty starts decaying 45 s after pickup and drains over another 45 s. The runner gets 250 + 70/min plus a comeback component, and the souls release as orbs that allies can secure. After 3 min from spawn it walks slowly toward the deposit point. Light or heavy melee, a stun or a kill drops it, and it "talks louder" so nearby enemies can hear it. — [patchlock.dev](https://patchlock.dev/archive/2026-06-30/)
- **Sinner's Sacrifice**: first appears at 8:00, at 11 vault-camp locations. Destroying one gives souls and a permanent stat buff, and it takes longer than other breakables and "draws attention". Camps respawn 5 min after being cleared. — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives)
- **Other farm on timers**: crates from 3:00 (respawn 3 min). Buff Containers. Mid Boxes above the sewers at 10:00. Permanent buffs at Tier 1 from 0:00, Tier 2 from 10:00 and Tier 3 from 30:00. 2 Powerups every 5 min from 5:00. Bridge buffs every 5 min. Soul Wells in spawn from 3:00. Healing Snacks from 2:30. Haunt camps: easy at 2:00 (respawn 1:25), medium at 5:00 (22 camps, respawn 4:50), hard at 8:00 (11 camps, respawn 5:35). — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives)
- A "Corrupted Items" system was added on 29 Sep 2026. Game strings include "The Broker has opened shop..." and "The Broker Has Restocked...". The wiki only confirms Street Brawl behaviour (a corrupted item after the Round 5 draft). — [deadlock.wiki Update:September 29, 2026](https://deadlock.wiki/Update:September_29,_2026); local citadel_main_english.txt (a local file, not committed)

**Respawn and power spikes**
- Since 30 Jun 2026, respawn time ramps from 8 s to 35 s between 5 and 20 minutes of game time (previously 8–30 s over 5–19 min). — [patchlock.dev](https://patchlock.dev/archive/2026-06-30/)
- Game strings show "Ultimate Unlocked", "Ability Point" and "Power Increase" level-up announcements, plus "A gift from your Patron..." boons. — local citadel_main_english.txt (a local file, not committed)
- The kill feed has entries for MidBoss, Guardian(s), Walker(s), Base Guardians, Shrine and Patron. — local citadel_main_english.txt (a local file, not committed)

**What telemetry exposes (project docs)**
- The live-events stream includes `mid_boss`, `boss_tier2`, `boss_tier3`, `destroyable_building`, `trooper_barrack_boss`, `base_defense_sentry` and `shielded_sentry`, each with health, max health, position and team. It also includes `sinners_sacrifice`, `punchable_powerup`, breakable pickups and `game_rules_proxy` (clock, pauses). Players carry `assigned_lane`, `net_worth`, `ultimate_trained` and `ultimate_cooldown_end`. Not emitted: a Rejuvenator entity, respawn timers, non-ultimate cooldowns and velocity (velocity is derived from positions). The mapping of objective entities to Guardian, Walker, Shrine and Patron is still unconfirmed. — [local SMART_OBSERVER_FEASIBILITY.md](file:///O:/deadlockpugs/deadlock-bd-pug/docs/SMART_OBSERVER_FEASIBILITY.md)
- The server binary has class and event names for objectives that live-events doesn't currently surface. Examples: `TeamKothState_t`, `CCitadelItemPickupRejuv`, `rejuv_picked_up`, `VCCitadelUserMsg_RejuvStatus`, `VCCitadel_Modifier_HoldingGoldenIdol`, `VCCitadel_PointTalker_Idol`, `VCCitadelUserMsg_ReturnIdol`, `xp_orb_idol_dropoff`, `xp_orb_koth_giveup`, `sinners_sacrifice_destroyed`, `sinners_sacrifice_jackpot`, `npc_broker` and `open_corrupted_item_shop`. — local server_strings.txt (a local file, not committed)

### Inferences
**Priority map of broadcast-worthy moments (synthesis across all five questions; the priorities are my judgement, not sourced)**

| Pri | Moment | Typical time | Predictable how far ahead | Telltale telemetry signal |
|---|---|---|---|---|
| P0 | Patron fight / final push (both phases, "transforming") | late game, often 30–45 min | Minutes: both Shrines down, heroes massing at the base | `boss_tier3` health falling; Shrine (`shielded_sentry`?) dead; 4+ attackers inside the enemy base; defenders' respawn timers |
| P0 | Team fight (4+ heroes, kills in quick succession) | from about 10 min, peaks late | 5–15 s (convergence) | ≥2 heroes per side within ~30 m with closing velocities; Δ`hero_damage` spikes; ults ready (`ultimate_cooldown_end` ≤ now) |
| P0 | Mid-Boss kill and **Rejuvenator crystal contest / steal** | first kill around 27–29 min on average (pre-Sep data); then every 7/6/5 min | Minutes (respawn timer known); seconds once its health falls | `mid_boss` health falling with heroes from both teams nearby; heroes moving to the Broadway sewer. The steal is the instant after `mid_boss` dies (no Rejuvenator entity; the combat-log `RejuvTaken` is not in broadcasts so far) |
| P1 | Walker / Base Guardian / Shrine falling | Walkers vulnerable after 18:00 | Tens of seconds (health trend) | `boss_tier2` / `trooper_barrack_boss` health slope × attackers nearby; defenders rotating in |
| P1 | Unstable Rift capture fight | 11:00 ±1, then every 7 ±1 min | 60 s (in-world indicator), 25 s (global announcement) | Rift state not yet seen in the stream (`TeamKothState_t` exists in the server). Proxy: heroes converging on the York/Greenwich Rift spot; Rift Troopers spawning |
| P1 | Urn run and chase (melee or stun forces a drop) | 10:00, 15:00, 20:00… | Spawn time is exact; the run lasts up to about 90 s of bounty | No confirmed Urn entity. Proxy: a hero moving York↔Greenwich without using ziplines, chased; `xp_orb_idol_dropoff` exists in the server |
| P1 | Gank / pick-off of a low-health or isolated hero | any, most visible 5–20 min | 3–10 s | 2+ enemies closing on 1 target; target HP < ~40%; attackers arriving by zipline or teleporter; target far from allies |
| P2 | Guardian kill (end of a lane's laning phase) | about 8–14 min (12:00 resistance loss) | Tens of seconds | `destroyable_building`/Guardian health trend; a Curiosity Shop closes |
| P2 | Sinner's Sacrifice contest | from 8:00, respawns every 5 min | Seconds | `sinners_sacrifice` health falling; enemy approaching |
| P2 | Multikill, shutdown or high-bounty kill, first blood | any | — (reactive) | `hero_killed` burst; `killfeed_gold`; victim's `net_worth` lead |
| P3 | Farming, lane trades, shop trips | lane phase 0–10 min, lulls | — | Low Δdamage; no convergence |

- Most neutral objectives can be scheduled from the game clock alone: Urn at 10/15/20…, Rift at 11 ±1 then every 7 ±1 min, Sinner's from 8:00 with a 5-min respawn, Mid-Boss respawn 7/6/5 min after each kill, Guardian and Walker vulnerability at 12:00/18:00, Tier-3 buffs at 30:00. A director can raise "anticipation" weight 30–60 s before each of these.
- Respawn timers can be computed (8–35 s ramp), so a director can predict "numbers advantage" windows. A team that wins a fight late in the game has up to 35 s with the enemy short-handed, the classic moment for a Walker, Shrine or Patron push. The Rejuvenator instant-revive credits can cancel such a window, so whether a team holds credits (not directly in telemetry) matters for reading the next 30 s.
- Lanes are duos (`assigned_lane` is in telemetry), so "a lane becoming 2v3 or 2v4" from a rotation is the basic gank signal.

### Gaps
- The 26 Nov 2026 patch notes weren't read, and the wiki's Objectives page already cites them. Timers above may have changed slightly.
- No current health values for Guardians, Walkers, Shrines or the Patron after the 29 Sep map rebuild. No documented "weakened Patron" or backdoor-protection rules found for late 2026, only that the Patron has a first and a final phase.
- The Bell Tower objective (reported by secondary sites) and whether the Broker / Corrupted Item shop spawns in standard mode couldn't be confirmed from deadlock.wiki.
- Whether Rift, Urn and Rejuvenator state reach the broadcast stream that live-events parses is unknown. The class names exist in the server binary, but presence in broadcasts is unverified.

## 2. Fights: ganks, rotations, zipline rotations, team fights, pick-offs, and the signs that a fight is coming

### Takeaway
Sources describe the fight flow qualitatively. Duo laning comes first. Lane winners start roaming to help other lanes in the mid game. In the late game everyone groups for team fights and the push to the Patron. Rotations ride team-owned lane ziplines (whose reach depends on lane push) or the 4 paired teleporters, and both give observable movement lead time. No source gives fight duration or participant counts, so those must be measured from our own recordings.

### Cited Findings
- The wiki's strategy page splits play into phases. In the mid game, side-laners who won their lane roam to help the middle lane while everyone farms objectives. In the endgame most players take part in team fights and push toward the enemy Patron. It defines "pressure" as a team's effective threat on the map (risk of a fight, a gank, or available farm). — [deadlock.wiki/Strategy](https://deadlock.wiki/Strategy)
- Flank and gank timing guidance: time flanks to objectives or your Trooper waves, not when your team is pushed back under its own Guardian. Good windows are when your lane is pushed and a neighbouring lane is struggling. (This guide predates the 2026 map, so treat its specific wave times as outdated.) — [esports.gg flanking guide](https://esports.gg/guides/deadlock/deadlock-flanking-guide-best-heroes-timing-and-strategy)
- Ziplines belong to one team, and the further your Troopers push a lane, the further your zipline reaches. — [deadlock.wiki/Map](https://deadlock.wiki/Map); [games.gg movement guide](https://games.gg/deadlock/guides/deadlock-movement-guide/)
- Zipline HUD strings: "Unavailable after taking damage", "Knocked off Zipline" (with a slow), "Zipline Boost" (active / on cooldown) and a "Zipline Speed" pickup. — local citadel_main_english.txt (a local file, not committed)
- Teleporters have a wind-up that pursuers can exploit. Steam Vents give invisibility and regeneration, which suits ambushes. — [deadlock.wiki/Map](https://deadlock.wiki/Map); [deadlock.wiki Update:September 29, 2026](https://deadlock.wiki/Update:September_29,_2026)
- Forced-fight objectives: the Rift reveals everyone in its zone on the minimap and can't be finished while an enemy stands inside (capped at 99%). The Urn drops on melee, stun or death. Sinner's Sacrifice "draws attention". — [patchlock.dev](https://patchlock.dev/archive/2026-06-30/); [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives)
- After the 03-06-2026 patch, average assists per player rose from 9.0 to 10.3, which the analysts tie to "bigger, longer teamfights". — [deadlock-api blog](https://deadlock-api.com/blog/2026-patches-meta-shift)
- Our own telemetry already gives positions at 20 snapshots/s, health, Δdamage, `hero_killed` (killer, victim, killer ability id) and `ultimate_cooldown_end`. Velocity must be derived from positions. — [local SMART_OBSERVER_FEASIBILITY.md](file:///O:/deadlockpugs/deadlock-bd-pug/docs/SMART_OBSERVER_FEASIBILITY.md)

### Inferences
- **Signs a fight is coming, in order of lead time:**
  1. A scheduled objective is about to spawn (Rift indicator 60 s ahead; Urn at the 5-min mark; Mid-Boss timer).
  2. A hero leaves its assigned lane toward another lane, or heroes are riding a zipline toward an enemy-held lane. Zipline speed is roughly constant along a known line, so the time to arrival can be extrapolated several seconds ahead.
  3. A teleporter wind-up (a hero stationary at a teleporter pad, then appearing at the paired pad).
  4. Two or more heroes from one side closing on a lone or low-health enemy.
  5. Damage exchange starts (Δ`hero_damage`, health drops).
- **Gank shape (expected):** 1–2 roamers plus the 2 lane heroes against a duo, resolved in seconds. **Team fight shape:** 4+ per side around an objective (Rift, Mid-Boss pit, Walker, Shrine), with several kills and ults close together. These are hypotheses to check against recordings, not sourced numbers.
- Zipline-based signals are only useful where the zipline is active, and the zipline is unusable after taking damage. So a hero dropping off a zipline near enemies is a strong "engagement started" cue.
- Reveal mechanics (Rift zone on the minimap) and the Urn's loud voice mean the game itself tells players where fights will be. A director can treat these the same way.

### Gaps
- No source on typical fight duration, number of participants, or how often ganks succeed in Deadlock. This must be measured from recorded telemetry (`hero_killed` clusters, damage windows).
- No quantified zipline travel speed or rotation times for the current map.
- No 2026-map guide on rotation timing (the flank guide predates City Never Sleeps).

## 3. Heroes and abilities that produce big moments, and whether telemetry can see ability use

### Takeaway
Current tier lists name Dynamo's and Seven's ultimates as game-deciding team-fight ults. Paige, Victor and Kelvin also have high-impact (often defensive) ults. Telemetry sees ult **readiness** (`ultimate_cooldown_end`), and so, by inference, ult casts. It does not see non-ultimate cooldowns, and in the one private-lobby broadcast tested it carried no combat-log ability-use events.

### Cited Findings
- Dynamo's ultimate is called the strongest in the game: it can "turn a losing game around" (May 2026 tier list). — [Beebom tier list](https://beebom.com/deadlock-tier-list-best-heroes/amp/)
- Seven's ultimate is described as "game-winning", with high team-fight impact (June 2026). — [Of Zen and Computing tier list](https://www.ofzenandcomputing.com/deadlock-tier-list-2/)
- Paige's ultimate is called one of the most powerful team-fight ultimates. Victor's Binding Word and Last Stand can take over a team fight if someone capitalises on them. Kelvin's Frozen Shelter is a strong supportive ultimate. — [tier-list search results incl. Beebom / Of Zen and Computing / Hawk Live](https://hawk.live/posts/deadlock-heroes-tier-list) (snippets; exact attribution per hero not verified)
- Seven was the most picked hero in early 2026: pick rate rose from 45.0% to 76.9% and win rate from 54.1% to 57.6% after the 01-30 patch. — [deadlock-api blog](https://deadlock-api.com/blog/2026-patches-meta-shift)
- 4 Nov 2026: Celeste's Shining Wonder cooldown went from 160 s to 170 s (one example of how long ult cooldowns are). — [deadlock.wiki Update:November 4, 2026](https://deadlock.wiki/Update:November_4,_2026)
- Ultimate cooldowns were cut 15% across the board on 30 Jun 2026. — [patchlock.dev](https://patchlock.dev/archive/2026-06-30/)
- In the far spectator camera, aimed ability indicators (e.g. Grey Talon's Charged Shot) are not shown, so long-range skill shots read better from the close camera. — [College Deadlock observer guide](https://collegedeadlock.com/news/deadlock-observer-guide)
- Telemetry: `ultimate_trained` and `ultimate_cooldown_end` per player. `hero_killed` carries `killer_ability_id`. `item_acquired`, `soul_bag_pickup` and `ability_melee_parry` exist. The combat log (AbilityUse, ItemUse, RejuvTaken, Multikill, HeroSaved, `is_ultimate_ability`) exists in the parser, but **no `combat_log_entry` appeared at all** in the tested private-lobby broadcast. Non-ultimate cooldowns aren't exposed. — [local SMART_OBSERVER_FEASIBILITY.md](file:///O:/deadlockpugs/deadlock-bd-pug/docs/SMART_OBSERVER_FEASIBILITY.md)
- The 2024 Hero Labs patch strings show the kinds of abilities that create displacement moments (e.g. a cat that "pop[s] up targets", "Rabbit Hex", "Petrifying Bola", "Wrecking Ball" with knockback force). — local citadel_patch_notes_english.txt (a local file, not committed)

### Inferences
- **Ult cast detection:** when a player's `ultimate_cooldown_end` jumps forward, the ult was just used. Combined with nearby enemy damage spikes or kills, that marks a "big moment". A ready ult on a high-impact team-fight hero (e.g. Dynamo, Seven) near a forming fight should raise the fight's priority before it starts.
- **Kill-attribution highlights:** `killer_ability_id` lets the director (or a replay queue) flag kills made with an ultimate or a long-range ability, for post-fight replays.
- Long-range snipes and hooks happen faster than a cut can be made. The realistic approach is to stay on the likely sniper or the target when one is identified, or to replay the moment afterwards.

### Gaps
- No authoritative, current (post-29 Sep 2026) ranking of high-impact ultimates or displacement abilities. The tier lists are opinion and predate the 6 new heroes. Ult names for the new heroes (Nurse Harrow, Rat King, Solomon, Deadman Danny, Baba, Violet) weren't found.
- Whether `killer_ability_id` reliably separates ultimates from other abilities needs mapping against ability IDs (deadlock-api assets), which wasn't done here.
- Whether public-match broadcasts (as opposed to the tested private lobby) carry combat-log entries is unknown.

## 4. How Deadlock is broadcast: tournaments, Valve's spectator features, observer practice, and camera choices

### Takeaway
Deadlock esports in 2026 is community-run, with recurring online cups and a few invitationals (one offline event in August 2026). Broadcasts use the stock spectator client (close, far and free camera, fog-of-war toggles F1–F4, a clickable top bar and minimap, console commands to hide the HUD) plus a community Observer HUD mod. Valve offers no official tournament tooling. Observer guides say to follow a hero with the close camera for detail, use the far camera for context, and free cam for chaotic team fights. There is no overview mode: the minimap is used to navigate and switch players.

### Cited Findings
**Tournaments and organisers (2026)**
- Deadlock Night Shift is a recurring online series with regional editions (e.g. #29 NA on 11 Mar 2026, $660; #42 EU on 10 Jun 2026, $1,275). Others: Deadlock APAC X General Cup (#2 on 23 May 2026, single elimination, Bo3), Death Slam Invitational Europe #1 (11–19 Apr 2026, $4,000, 8 teams), Deadlock Masters South America (#1–4, May–Jun 2026, $200 each) and Guildlock Invitational 2026 (offline, San Jose, 8–9 Aug 2026, 8 teams). — [Liquipedia Deadlock](https://liquipedia.net/deadlock); [Deadlock Night Shift #42 EU](https://liquipedia.net/deadlock/Deadlock_Night_Shift/42/EU); [Death Slam Invitational EU #1](https://liquipedia.net/deadlock/Death_Slam_Invitational/Europe/1); [Guildlock Invitational 2026](https://liquipedia.net/deadlock/Guildlock_Invitational/2026); [DLAP X General Cup 2](https://liquipedia.net/deadlock/DLAP_X_General_Cup/2)
- Deadlock Fight Night runs pick-and-ban by hand for each game, because the game has no built-in pre-game draft. — [PC Gamer](https://pcgamer.com/games/moba/deadlock-pros-are-already-playing-a-better-version-of-deadlock)
- In 2024, DeadAir's charity event was described as the first Deadlock studio broadcast, and Deadlock Fight Night EU was streamed on Twitch by grassroots observers and casters. — [Esports News UK](https://esports-news.co.uk/2024/10/21/deadlock-esports-tournaments-opinion/)
- A Sheep Esports article (21 Oct 2026) quotes scene figures who want a more open live-data API and better spectator tools but expect little from Valve. It notes the community built its own spectator mods and draft/lobby sites. (The full text returned 403; this is from the search snippet.) — [Sheep Esports](https://www.sheepesports.com/us/articles/can-deadlock-become-the-next-big-thing-in-esports/en)
- A prominent esports personality argued that Deadlock is hard for an average viewer to follow compared with CS2. — [Hawk Live](https://hawk.live/posts/dendi-made-a-controversial-statement-about-deadlock-tournaments)

**Observer tooling and practice**
- A community "Observer Hud" mod for tournament observers and casters is used in events such as Deadlock Fight Night. It's set up from the Escape menu → TOURNAMENT SETUP, was rebuilt after the 5 Nov 2026 update, and its author asks broadcasts to credit it. (Features are from the search snippet; the mod page didn't render its overview.) — [GameBanana Observer Hud](https://gamebanana.com/mods/731315)
- Spectator camera: you start locked to a player. **J** frees the cursor so you can click hero portraits or the minimap. The scroll wheel toggles **close** (over the shoulder) and **far** (centred, HP bar and names, no aimed-ability indicators) cameras. **WASD/C** enters free cam (Shift/Ctrl for height), and C again snaps to the nearest player. **F1–F4** set fog of war (both teams / target's team / Amber / Sapphire). Tips: far camera for overall context, close camera for detailed action, free cam to frame chaotic team fights, hide the HUD and glows, use the minimap to switch players. (Guide dated 14 Sep 2026.) — [College Deadlock observer guide](https://collegedeadlock.com/news/deadlock-observer-guide)
- Broadcast-cleaning commands: `citadel_hud_visible false`, `citadel_hide_replay_hud true` (so replays look live; also hides the player name and team bar), `citadel_player_glow_disabled`, `citadel_trooper_glow_disabled`, `citadel_boss_glow_disabled`, `citadel_observer_roaming_speed` (default 600), `spec_goto` with `spec_pos` for saved camera spots, and `engine_no_focus_sleep 0`. `spec_target` numbering changes from game to game, and `spec_player <name>` fails on names with spaces. The Observer mod adds a 55 px top-UI offset for overlays. — [playdeadlock.com forum guide (last updated Oct 2026)](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28); [College Deadlock](https://collegedeadlock.com/news/deadlock-observer-guide)
- Neither guide covers which player to follow, fight or objective timing, or anticipating ganks. Observer direction is left to the person doing it. — [playdeadlock.com forum guide](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28)

**Valve's spectator features**
- Older patches: Space cycles through all players, clicking top-bar hero icons jumps to that hero, minimap clicks move the spectator, and hero icons get borders on the minimap during replays and spectating. — [steamdb patch notes](https://steamdb.info/patchnotes/15005748); [Shacknews keybinds](https://www.shacknews.com/article/141162/deadlock-pc-controls-keybindings)
- 29 Sep 2026: the minimap views (Hidden King, Archmother, Target) now show heroes and objectives during live spectating. A new Patron POV was added. — [deadlock.wiki Update:September 29, 2026](https://deadlock.wiki/Update:September_29,_2026)
- Current game strings show spectator settings for "Follow spectated player's view" (the camera returns to the hero's view after mouse idle), a "Custom spectator camera" (pivot, offsets, near-wall and zoomed offsets, FOV), fade-out of heroes and objectives close to the camera, binds for "Spectate in-eye" and "Spectate chase cam", and per-team minimap view hotkeys. — local citadel_main_english.txt (a local file, not committed)
- The client console variables include `spec_autodirector true`, `tv_log_director_events`, `spec_mode`, `spec_goto` / `spec_setpos` / `spec_setang` (release), `spec_dolly_in/out`, `citadel_observer_max_dolly_level 16`, and `spec_replay_*` instant-replay variables (`spec_replay_enable 0` by default, lead-up 5.34 s). — local convars.txt (a local file, not committed); local commands.txt (a local file, not committed)
- Reliability complaint: spectating a live match "eventually fails and disconnects" the client, reproduced "a lot of the time". — [playdeadlock.com forum thread](https://forums.playdeadlock.com/threads/spectating-a-live-match-eventually-fails-and-disconnects-client-from-the-match.81302/)
- Our own November 2026 test: in a replay of the last 14.5 min of a lobby match, the project's director made 62 switches (4.3 a minute, a median 15 s per player) and had 29 of 32 kills in shot. — [local OBSERVER.md](file:///O:/deadlockpugs/deadlock-bd-pug/docs/OBSERVER.md)

### Inferences
- Community Deadlock broadcasts are hero-follow first (close camera), with far camera and free cam used during big fights. Without an overview mode, a "tactical overview" shot has to be a free camera placed high via `spec_goto` / `spec_setpos`. A custom overlay drawn from telemetry is the alternative.
- `spec_autodirector` exists as an inherited Source 2 variable, but I found no evidence that casters use it or that it's tuned for Deadlock. No guide mentions it.
- Instant replays exist in the engine (`spec_replay_*`) but are off by default. Community broadcasts replay by hiding the replay HUD on a demo or replay. For our director, "replay after a big moment" would mean a separate replay client or a post-fight cut, not a live-client feature.
- Because Valve's own tools don't help observers pick targets, a telemetry director that flags upcoming moments would fill a real gap that observer guides leave open.

### Gaps
- No source quantifies how often tournament broadcasts use hero-follow vs free cam vs far cam, and VODs weren't analysed (video can't be fetched here).
- The Observer Hud mod's feature list (team names, net-worth graph, objective panel) couldn't be read. The page didn't render.
- No Reddit or Discord threads on observer complaints turned up in search. The Valve forum thread was the only concrete complaint found.
- No information found on whether any 2026 tournament used an automated or AI director.

## 5. Pacing: kills and objectives per minute at each stage, match length, and quiet periods

### Takeaway
Average matches run about 36 minutes (35:46 on the 10 Apr 2026 patch; 10% last 46 min or longer). The first Mid-Boss kill came at about 29 min on average in early 2026. Per-hero kill averages imply roughly 2 kills a minute across a match, and one local late-game sample showed about 2.2 kills a minute. Laning (0–~10 min) is the quietest period. Scheduled neutral objectives add a fight focus about every 5–7 minutes from 8–11 minutes on.

### Cited Findings
- Average match length: 35:46 on the "04-10-2026" patch (545,030 matches), with 10% lasting 46:05 or longer. One-sided snowballs end sooner. — [deadlock.coach game length](https://deadlock.coach/en/game-length/deadlock/current-patch)
- After the 03-06-2026 patch, the average match went from 33:17 to 35:58. Average end-of-game net worth went from 32,640 to 37,531 souls. The average time of the first Mid-Boss kill moved from 27 to 29 min. — [deadlock-api blog](https://deadlock-api.com/blog/2026-patches-meta-shift)
- The average hero gets 6.60 kills per match, and the highest-kill heroes about 8.7–8.9 (methodology and rank filter not stated). — [Metabot kill rate](https://metabot.gg/en/deadlock/heroes/kill-rate)
- One local data point: a private lobby match that ended at 43:24 had 32 kills in its last 14.5 minutes (28:54–43:24). — [local OBSERVER.md](file:///O:/deadlockpugs/deadlock-bd-pug/docs/OBSERVER.md); [local SMART_OBSERVER_FEASIBILITY.md](file:///O:/deadlockpugs/deadlock-bd-pug/docs/SMART_OBSERVER_FEASIBILITY.md)
- Fixed schedule: Haunts at 2:00/5:00/8:00, crates and Soul Wells at 3:00, Powerups every 5 min from 5:00, Sinner's at 8:00, Urn at 10:00 and every 5 min, Tier-2 buffs and Mid Boxes at 10:00, Rift at 11:00 ±1 then every 7 ±1 min, Guardians vulnerable at 12:00, Walkers at 18:00, faster waves at 20:00 and 35:00, Tier-3 buffs at 30:00, base-kill bounty maximum at 40:00. Respawn reaches its 35 s cap at 20:00. — [deadlock.wiki/Objectives](https://deadlock.wiki/Objectives); [deadlock.wiki/Map](https://deadlock.wiki/Map); [patchlock.dev](https://patchlock.dev/archive/2026-06-30/)

### Inferences
- **Kills per minute:** 12 heroes × 6.6 kills ≈ 79 kills per match. Over about 36 min that's about 2.2 kills a minute on average, matching the local late-game sample (32 kills / 14.5 min ≈ 2.2/min). Kills likely cluster in fights rather than spreading evenly. Expect lower rates in laning and higher rates in late team fights. These are estimates; measure per-phase rates from recordings.
- **Stages for a director:**
  - **Early (0–10 min):** duo lanes; occasional ganks and roams; farming. The main quiet period. Fill it with lane duels, a roamer's path, or the duo trading health.
  - **Mid (≈8–20 min):** Sinner's, Urn, Rift and Guardian kills (12:00). Frequent objective-driven skirmishes. Walkers become killable from 18:00.
  - **Late (20 min+):** 35 s respawns, Mid-Boss and Rejuvenator fights (≈29 min average first kill), Shrines and the Patron. Larger team fights and decisive pushes. Downtime falls between fights while teams reset and respawn.
- Quiet periods are most predictable right after a large team fight (both sides respawning or retreating). That's a natural slot for a replay of the fight's key kill, or a slow pan to the next scheduled objective.
- With about 2 kills a minute and a median shot length of 15 s in our test, the director has roughly 7–8 shots per kill. Holding on likely-kill situations rather than cutting by schedule is what kept 29 of 32 kills in shot.

### Gaps
- No source gives kills or objectives per minute **by game phase**, nor a distribution of objective kill times (first Guardian, first Walker, Shrines, Patron) for the current map. deadlock-api.com's analytics could likely provide these, but the pages weren't fetched.
- Match-length figures predate the 29 Sep 2026 map rebuild. No post-City Never Sleeps duration statistic was found.
- No data on how often games are decided by a single Mid-Boss or Rejuvenator fight, or on comeback rates.
