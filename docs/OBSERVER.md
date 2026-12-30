> Extracted from the PUG project. References to its web console, server shadow service, roles and database describe the original integration, which is not included here. See [README](../README.md) for standalone setup.

# Smart Observer director

The director decides **who the spectator camera should show and why**. It runs in three places:

- on recorded telemetry (replay, §1), to test and tune it;
- live on every match the server tracks (shadow mode, §6, with a staff console). This sends no camera commands;
- as a **standalone spectator** (§7): a command-line agent on the observer PC that moves a real spectator client's camera with
  `spec_player <entity index>` (or the top bar command). It needs only live-events and the client, not the PUG server.

Background and the reasoning behind the design: [SMART_OBSERVER_FEASIBILITY.md](SMART_OBSERVER_FEASIBILITY.md) §6–§7.
Recording real matches: [OBSERVER_TEST_KIT.md](OBSERVER_TEST_KIT.md).

> **The default profile is untuned.** Every radius, weight and threshold in `profiles.ts` is a placeholder chosen so the engine runs.
> None has been measured on a real match. Replay output says so at the top. Read its numbers as a test of the engine, not of the camera,
> until the profile has been tuned on real recordings (§5).

---

## 1. Try it

```powershell
npm run observer -- replay recordings/<recording>.ndjson.gz
```

| Option | Effect |
|---|---|
| `--profile <file.json>` | Overrides the default profile (§4) |
| `--plan <seconds>` | Also run the lookahead planner (§2) as it would for a picture this far behind telemetry, and report its camera beside the director's. More than `plan.marginSec` (2.5 s); 20 is a typical broadcast delay |
| `--camera` | Also estimate the console lines per minute the spectator's P3 options (`--framing`, `--overview`, §7) would send over the replay, against one per cut today |
| `--no-log` / `--max-log <n>` | Hide or shorten the decision log |
| `--json` | Everything (decisions with every score term, segments, kill checks, metrics) as JSON |
| `--out <file>` | Write to a file instead of the terminal |

Any recording from `record`, or from the server with `LIVE_RECORD_DIR` set, works. A recording without hero positions makes the
director stay suspended, and the report says so.

**Privacy:** the report names players and shows who was about to die where. Treat it like the recording: staff only.

---

## 2. How it works

```
live-events payloads (recording or LiveManager)
  └─ frames.ts       WorldModel: heroes, objectives, kills → WorldFrame at 10 steps per game second
      └─ engagements.ts  union-find fights + stable ids across frames
          └─ scoring.ts      explainable score per fight; ambient ranking when nobody fights
              └─ director.ts     step(state, frame, profile, commands) → { state, decision }   (pure, deterministic)
                  └─ camera.ts       CameraController: NullController (shadow) only, for now
planner.ts               lookahead planner: plans the shots over the seconds telemetry already knows (spectator agent, replay --plan)
framing.ts               P3 camera framing: close/far dolly recipes, the overview spec_goto, the clean feed (spectator agent, replay --camera)
run.ts                   ShadowRun: feeds events in one at a time, steps the director, keeps log, segments and kill checks
replay.ts + metrics.ts   a ShadowRun over a recording, report decisions and metrics
service.ts               a ShadowRun per live match (LiveManager listener), staff-only topic and commands (§6)
access.ts                who may see a match's observer data (§6)
profiles.ts              default profile (placeholders) and validated overrides
```

Replay and the live service share `run.ts`, so a recording of a match replays to the same decisions the live service made. The two
exceptions: operator commands (live only) and the wall-clock staleness check (§6).

**Time** is game time (`game_time`). An event without it gets `tick / 64` plus the last tick/game-time offset (64 ticks per second is
the interval upstream reads from the demo's server info). The director steps once all events of a tick have arrived, at most 10 times
per game second. Decisions are stamped with game time and tick, so a later sync layer can schedule them against the observer client's
playback (gate G5).

**Stream start (seen November 2026, current live-events image).** Each stream opens with a bare `tick_end` at tick 0, game time 0,
wherever the match is. Then the first tick or two carry raw `tick / 64` as their game time (24:04 on a match whose clock read 22:00),
and only then the real clock. `StreamStartFix` (`frames.ts`) passes the tick-0 marker on without its tick and time, holds those first
ticks, and times them back from the first real clock. It does this again at each reconnect. Without it the director froze on
the raw time for minutes, and replays counted from 0:00.

**Pauses.** `game_time` runs on while the game is paused and jumps back when play resumes. `MatchTime` (`frames.ts`) takes the pause out, so for the director,
replays, the overlay and the caster page the match clock stands still, and `PlaybackClock` (`sync.ts`) keeps the picture's delay through it in ticks,
which do count on. `PauseWatch` (`overlay.ts`) keeps the sign from going on and off while an unmeasured delay wavers around a pause's start or end.

**World model** (`frames.ts`). Uses only fields the stream provides; anything missing stays null:

| Signal | Source |
|---|---|
| Position, velocity | `player_pawn` `position`; velocity is an EMA (`velocityTauSec`), reset on jumps faster than `teleportSpeed` |
| Health ratio | `player_pawn` `health` / `max_health` |
| Damage taken | Health drops, in a window that halves every `damageHalfLifeSec` |
| Damage dealt | Rises in the controller's cumulative `hero_damage`, same window |
| Alive | `hero_killed` or health 0 marks the hero dead. A dead hero's controller moves to an observer pawn (4.0 s after every death in four recordings) and back to the hero pawn at the respawn: while it's away the hero stays dead, and positive health once it's back is the respawn. Without that switch, positive health counts only `respawnGuardSec` (5 s) after the death: in December 2026 a dead pawn reported positive health 3.2 s after a death, which the old 2 s guard took for a respawn, and the director later cut to the dead hero (§7, Tested so far). Deaths are kept 2 minutes so the agent can tell whether a hero is dead in the picture |
| Who, slot, name, team | The `player_controller`'s `entity_index` (the number `spec_player` takes, G4), `player_slot`, `steam_name`, `team` (teams 2 and 3 only) |
| Objectives | The entity types listed in `analyze.ts` (`OBJECTIVE_TYPES`): health drops near a fight |
| Kills | `hero_killed`; pawn indices resolved to players through the pawn's `controller` field or the controller's `pawn` |
| Ultimate ready, cast (P2) | The controller's `ultimate_trained` and `ultimate_cooldown_end`. The end is on the server clock without the pauses (tick / 64 less the paused time; game time plus the match's start), not game time: read on game time, 104 of 234 casts in three recordings seemed to come before the previous end, on the server clock 8 did. Ready: trained and past the end. A cast: the end jumps forward by more than `ULT_CAST_MIN_SEC` (10 s) from a ready state |
| Mid-Boss (P2) | The `mid_boss` entity: its position is the pit, its health reaching 0 a kill. The next spawn is 7, 6, then 5 minutes after each kill (`MID_BOSS_RESPAWN_SEC`; the three recordings matched to the second) |
| Urn and Rift (P2) | No entity: only the game's `music_queue` events (`queue_name`). `idol_announce` came at each Urn and `koth_announce` at each Rift on the schedule in three recordings; **which cue is which objective is inferred, not documented**, and the telemetry doesn't say where either is |

**Engagements** (`engagements.ts`). Opposing heroes within `engageRadius` are fighting. So are opposing heroes within `fireRadius` while
either is under fire (has lost `underFireRatio` of its max health over the damage window), because Deadlock fights happen at gun range;
the damage source isn't known, so this can also catch trooper damage. Within `threatRadius`, heroes count if they are
closing at `minClosingSpeed` or faster with a time-to-contact up to `ttcMaxSec` (an *imminent* fight). Allies within `supportRadius` join.
Groups with both teams are engagements. Each keeps its id while its membership overlaps, and for `engagementGraceSec` if it flickers out.

**Score** (`scoring.ts`). Every term is 0–1, multiplied by its weight and the phase factor, and kept for the explanation:

| Term | Meaning |
|---|---|
| intensity | Health bars lost in the fight over the damage window, saturating (`intensityScale`) |
| killThreat | Highest (1 − health ratio) × pressure of any member. Pressure: enemies within the engage radius (`pressureEnemies` = full), or damage coming in. The best predictor of the next kill |
| size | log₂(1 + heroes) / log₂(13), so a 6v6 beats a 1v1 without being worth six times as much |
| objective | Weighted (`objectiveWeights`) objective damage within `objectiveRadius`. Which in-game objective each entity type is hasn't been verified |
| anticipation | For an imminent fight: 1 − ttc / `ttcMaxSec`. 0.8 for a gank (two or more enemies converging on a hero with no ally near) |
| momentum | Rise of the rest of the score over `momentumWindowSec` |
| stakes (P2) | The biggest of: a member cast an ultimate in the last `ultCastSec` (1); the share of members with one ready × `ultReady`; the fight is at the Mid-Boss pit while it's up (`pitAlive`), or ramping 0 → 1 over the `pitLeadSec` before a respawn; an Urn or Rift cue in the last `cueSec` (`cue`). The decision log names the part (`ult-cast`, `ult-ready`, `mid-boss`, `urn`, `rift`). Settings in `score.stakes`, all placeholders |

Phase (early, mid, late at `phaseStartsMin`) only changes weights. The fight's **focus** is its hero most likely to be in the next kill
(highest kill threat; pressure counts enemies within the engage radius, or within `fireRadius` while the hero is under fire), else a gank target, else the most involved hero. The **shot kind** is a recommendation: POV when each side has
at most 2 heroes, chase for bigger fights, overhead from `overheadMinHeroes` heroes or a wide spread. When nobody fights, heroes are
ranked for **ambient** mode by enemy proximity, low health, souls, objective (damage nearby, or the Mid-Boss pit before a respawn)
and push (P2: the hero's team has at least `pushMinAdvantage` more heroes alive and the hero is at an enemy objective, as after a
won fight) (`ambientWeights`).

**Sides and team balance** (`director.ts`). Each side of a fight is its own candidate, shot on that side's focus (picked the same
way among its heroes alone); the side without the fight's focus scores `otherSideShare` of the fight. Every candidate's score is
then multiplied by its team's balance factor. Each team's screen time is counted with a `teamHalfLifeSec` half-life, and the factor
is 1 + `teamBalanceGain` × (0.5 − the team's share), kept between `teamBalanceMin` and `teamBalanceMax`. It starts once there are
5 s of screen time, and only counts while the less-shown team has at least `teamBalanceMinAlive` heroes alive (a team that's
mostly dead isn't worth more air). A game pause stops the count. This and the rules below marked P1 come from the research report
`reports/Deadlock observer camera directing.md`; the numbers are placeholders, measured only on the three replays in §5.

**Switching** (`director.ts`), in priority order:

| Rule | Why code | Setting |
|---|---|---|
| Stale telemetry or no hero to show: suspend automation, never guess | `telemetry-stale`, `no-heroes` | `world.staleSec` |
| Operator take: show that hero until released; while they are dead, the death hold and then the rules below, until the respawn | `manual` | command `take` / `release` |
| The hero on camera died: stay on the death, then cut to whichever scores most: the killer, the victim's nearest live teammate within `threatRadius` (both get `followupBonus`) or the best shot elsewhere. All three carry the balance factor, so the camera follows the killer about as often as it stays with the victim's team (P1) | `death-hold`, `kill-followup`, `kill-teammate`, `kill-next` | `deathHoldSec`, `followupBonus` |
| Operator lock: keep the target, with the same exception for a death | `locked` | command `lock` / `unlock` |
| Game paused: hold. Screen time and the one-team clock stop | `paused` | |
| Never stay on a dead or vanished hero | `target-dead`, `target-lost` | |
| The target walked out of the fight being shown: stay with the fight | `refocus` | |
| Never leave a fight whose kill threat is high (pre-kill lock). It holds the fight, not the hero: the fight's other side stays open on the side-swap rules, and at the one-team cap the camera cuts to it (P1) | `pre-kill-lock`, `side-swap`, `team-balance` | `lockThreat` |
| No switch right after a switch | `cooldown` | `cooldownSec` |
| Emergency: a kill is imminent in another fight (its kill threat at least `emergencyThreat`) and the shot on camera is calm: it scores below `calmScore`, or its own fight's kill threat is `emergencyGap` lower (December 2026: with two fights at once, a busy trade at full health no longer keeps the camera from a kill elsewhere). Past the minimum hold and the confirmation, never past the pre-kill lock | `emergency` | `emergencyThreat`, `calmScore`, `emergencyGap` |
| Minimum hold (shorter for the other side of the fight on camera, longer in ambient) | `min-hold` | `minHoldSec`, `sideSwapMinHoldSec`, `ambientMinHoldSec` |
| One-team cap: after this long on one team's heroes, cut to the other team's best shot (a fight, or a team with `teamBalanceMinAlive` alive) (P1) | `team-balance` | `teamRunCapSec` |
| Ambient rotation; the other team's best is taken when it scores within `quietTeamPreference` of the best (P1) | `ambient-rotate` | `ambientMaxHoldSec`, `quietTeamPreference` |
| A challenger must beat the current score (with its balance factor) + `continuityBonus` by `hysteresis`, or `sideSwapHysteresis` for the other side of the same fight, for `confirmSec`. The margin fades with the shot's age (P2): all of it up to the minimum hold, then down in a straight line to 0 at 1.5 × `targetShotSec` (`ambientTargetShotSec` in ambient), so a long shot gives way sooner (`fadedMargin`). Another fight is confirmed as a fight, so the balance moving its best side doesn't restart the wait | `confirming`, `better-shot`, `side-swap` | `targetShotSec`, `ambientTargetShotSec` |
| A target shown in the last `pingPongWindowSec` loses `pingPongPenalty` of its score | | |

A fight that reaches the hero on camera is adopted without a cut. A shot-kind change on the same hero is a `reframe`, at most every
`reframeHoldSec`. Modes: `ambient`, `imminent`, `engaged`, `objective` (objective is the largest term), `aftermath` (after a death or the
end of the fight on camera, `aftermathSec`), `manual`, `degraded`.

**Lookahead planner** (`planner.ts`, P2, research report item 10). A client watching the broadcast shows the match 20 s or more
after telemetry has it, so for the next `lead − plan.marginSec` seconds of its picture (at most `horizonSec`) the agent already knows
who fights, who dies and who kills. The planner uses that instead of reacting. Every `slotSec` (0.5 s) the director's view is kept
as a slot: what showing each hero is worth (their side of a fight, members other than the side's focus at `memberShare`, or their
ambient score), who is dead, the fights and the kills. Over the slots between the picture and the newest telemetry the planner picks
the sequence of shots that scores best, by dynamic programming (exact for this score):

- **gains:** value × time on camera, with the team balance factor; a dead hero, while shown (up to `aftermathSec`), is worth
  `deathValueShare` of their value alive. Heroes in the Mid-Boss pit are worth `pitBonus` (3) more while the boss is under attack and for
  `pitAfterSec` (10 s) after it dies: a team alone with the boss scored as a quiet moment, so any small fight elsewhere won. Replayed on the
  three December 2026 recordings with a boss kill, the pit is on camera 69 of 75.5 s instead of 40.5 s, for 1 of 54 kills fewer in the shot.
  Heroes on the floors above the pit don't count, and the reactive director doesn't use it. Each kill in a shot earns `killReward` on the victim or the killer (`fightKillShare` of it
  on another hero of the fight), all of it with `leadInSec` of lead-in (less without), and `aftermathShare` of it when the shot
  ends less than `aftermathSec` after the kill. Each kill in a shot also earns a flat `killSeenReward` (4), whatever its lead-in or
  aftermath, except on a victim the shot reached less than `arriveDeathSec` before the death: with two kills a few seconds apart in
  two fights, it pays for a short aftermath on the first to catch the second. A kill that has already passed keeps its claim until
  its aftermath is over, so the planner doesn't cut away as soon as the kill is behind it;
- **costs:** `cutCost` (2) per cut; a shot-length cost around `medianShotSec` (10 s; log-normal, `shotSigma`, `rhythmWeight`), and
  `longShotCost` (1) for each second past `longShotSec` (25 s), since the log-normal cost barely grows past the median and a
  hero worth a little more than the rest kept the camera for up to 47 s of play on the three replays (none past 25 s with it,
  kill coverage unchanged). Both count play only: a game pause is left out, as in the director's team clocks, so the shot on
  camera through a pause isn't cut the moment play resumes. Also a hard
  `minShotSec` (5 s) unless the hero dies or leaves (then `shortShotCost`); `pingPongCost` (4) to return to a hero shown in the
  last `pingPongSec`; `cutAwayCost` to leave a hero less than `cutAwaySec` before a kill they're in; `arriveDeathCost` to cut
  onto a hero who dies within `arriveDeathSec`.

**Pacing (December 2026).** The first live runs cut about 7 times a minute, most shots 3–7 s, which looked choppy on screen.
`minShotSec`, `medianShotSec`, `cutCost` and `pingPongCost` went from 3, 7.5, 1 and 2 to 5, 10, 2 and 4, and `longShotCost`
from 0.5 to 1 (with dearer cuts, 0.5 no longer moved the camera off a hero who stayed the best: a synthetic test held one for
two minutes). On five recordings at a 20 s lead (the fifth the live run of §7): 5.1 cuts a minute instead of 6.7, 2 shots under
4 s instead of 55, 32% of shots 4–8 s instead of 51%, 6 returns to a hero shown in the last 20 s instead of 24, and the longest
shot 26 s. The cost is kills: 217 of 230 in the shot (223 before), the victim or killer on camera for 158 (172), and 7 fights
with a kill never shown (4). A kill a few seconds after another in a second fight is out of reach now (each shot holds 5 s); the
research's human Dota directors cut 7.9 times a minute and showed about half the kills, so this trades kills for calm on purpose.

**Who it shows in a fight (December 2026).** `fightKillShare` went from 0.8 to 0.5: at 0.8 a bystander in the fight earned nearly as
much as the two heroes who mattered, so it had little reason to move to them. On eleven recordings (136 min, 369 kills) at a 20 s
lead the victim or the killer is on camera for 302 kills instead of 247, with 352 kills in the shot (351) and 5.6 cuts a minute
(5.5). The cost: 33 short lead-ins instead of 25, and 52 s more on heroes who just died (4.1% of play instead of 3.5%), since more
deaths are on camera. **Not yet watched live.** To go back: a profile with `"plan": { "fightKillShare": 0.8 }`.

It plans again every slot and commits only a cut due now. It keeps its previous plan unless the new one scores `replanMargin` more,
so the camera doesn't wobble as the window slides; the same slots always give the same plan. Anti-spoiler: a kill is worth the same
on the victim and the killer, so which side gets the camera comes from the build-up and the team balance, not from knowing who
dies. The spectator agent uses it (on by default since December 2026; `--no-plan` or `"plan": false` turns it off, §7) while the
measured or estimated picture delay is at least `plan.minLeadSec` (6 s) and no operator take or lock keeps a hero on camera; otherwise the director's own
decisions cut, as before. Its cuts are labelled `planned` (or `initial`, `target-dead`, `target-lost`). It's on by default because
with two fights at once it is the one that knows which will produce the next kill (§5, Two fights at once). It has driven a live
client once (§7, the fourth run); everything else about it is measured on replays.

---

## 3. Reading a replay report

| Metric | Meaning |
|---|---|
| Kill coverage, on camera | Victim or killer was the hero on camera when the kill happened |
| Kill coverage, in the fight | …or the victim was in the fight on camera |
| Anticipation | For covered kills: how long the camera had been on that hero before the kill |
| Switches/min, hold per target | Pace of the cutting; holds exclude suspended stretches and game pauses |
| Team balance | Each team's share of screen time; fixed 2-minute windows (with at least 1 minute on camera) where one team had 65 % or more of it, and the worst window |
| Time on one team | Unbroken time on one team's heroes before a cut to the other (median, p90, longest), and the share of cuts that change team |
| After a kill-followup | From each cut to the killer, how long the camera stayed on the killer's team |
| Shot lengths | Shots per length band, shots under 2 s, and A→B→A returns within 20 s |
| Kills with the victim on camera ≥ 2 s before | Lead-in over all kills, not only the covered ones |
| Cut timing (P2) | Kills in the shot with under 3 s of lead-in; the killer's share of the on-camera kills; cuts away from a hero less than 1.5 s before a kill they're in, and less than 2 s after one (the aftermath cut short); cuts onto a hero who dies within 2 s |
| Fights with a kill (P2) | From each fight's start to the camera's first look at one of its heroes (median, p90), fights never shown, and the same for the fights that began while the camera wasn't on another fight (with two fights at once, one has to wait) |
| Objectives, ultimate casts (P2) | Seconds with an objective under attack and a hero near it, and the share with such a hero on camera; ultimate casts with the caster or their fight on camera |
| Planned camera (`--plan`) | The same metrics for the lookahead planner's camera, and how often a new plan lost to the one before (`replanMargin`) |
| Time by mode | Share of game time per mode |
| Suspended, game paused | Time with automation off (stale telemetry, no positions), and time with the game paused (0 since pauses are taken out of the match clock). Pauses are left out of the hold, team and rhythm figures |

Kills whose victim can't be tied to a hero are listed separately and not counted. These metrics compare the camera with the telemetry;
they don't measure what viewers think. That needs human review of the same match.

The decision log lists every switch, reframe and suspension with the reason, the fight's sides, age and biggest score terms (or the
ambient score), the team balance factor on the shot when it isn't 1, and the command shadow mode would have planned.

---

## 4. Profiles

A profile is a JSON file with any subset of `DEFAULT_PROFILE` (`src/observer/profiles.ts`). Unknown keys, wrong types and
non-positive radii or times are rejected; so are `teamBalanceMin` above 1, `teamBalanceMax` below 1, a negative `teamBalanceGain`, and
`otherSideShare` or `quietTeamPreference` outside 0 to 1. New keys are only allowed in `score.objectiveWeights` and
`score.phaseWeights.*`. `"teamBalanceGain": 0` turns the balance factor off (the one-team cap stays); `switching.emergencyGap` is not
negative, and above 1 turns its part of the emergency rule off. In `camera` (P3, §7),
`closeSteps` and `farSteps` are whole numbers up to 16 (the dolly's levels; `closeSteps` above 0), `farShots` is true or false, `closeHeroes` a list of hero IDs,
and the overview's `distMax` at least `distMin`, its `pitch` between 0 and 90 (degrees, looking down), and `distPerSpread`,
`cooldownSec` and `minPlannedSec` not negative.

```json
{
  "name": "lan-final",
  "untuned": false,
  "engage": { "engageRadius": 1000, "threatRadius": 2600 },
  "switching": { "minHoldSec": 6, "hysteresis": 0.35 },
  "score": { "weights": { "killThreat": 2 } }
}
```

Set `untuned` to `false` only for a profile that was actually tuned (§5); the report's warning depends on it.

---

## 5. Tuning (to do with real recordings)

1. Record at least two real matches (test kit §3, or `LIVE_RECORD_DIR` on the server).
2. Run `analyze` first: it gives the hero position bounds (map scale), event rates and whether `max_health` and `hero_damage` arrive.
3. Set the radii from the data: fights in the decision log should match fights on the broadcast or the post-match replay. Too many
   imminent fights that never happen → lower `ttcMaxSec` or `threatRadius`; supporters missing → raise `supportRadius`.
4. Tune pacing with the metrics: kill coverage up, switches per minute and very short holds down. Change one group at a time and
   replay the same recordings, since replays are deterministic.
5. Have a human observer watch the same matches and compare. Their choices are also the labelled data any later learning would need.

**P1 on three recorded matches** (November 2026; default profile; the same replay code with the old and the new director; game
pauses left out of both). The other P1 default changes went in with it: souls count for less in ambient (`carry` 0.2 → 0.05),
`deathHoldSec` 1.75 → 2, ambient holds 8–15 s → 6–12 s.

| Metric | Before (A / B / C) | After (A / B / C) |
|---|---|---|
| 2-min windows with one team ≥ 65 % | 8/17 · 3/9 · 4/9 | 0/17 · 0/9 · 0/9 |
| Longest time on one team | 107.5 · 88.0 · 100.5 s | 45.1 · 37.7 · 26.9 s |
| Time on one team, p90 | 41.2 · 37.8 · 35.6 s | 24.3 · 22.3 · 21.2 s |
| Cuts that change team | 59 · 57 · 59 % | 66 · 70 · 73 % |
| On the killer's team after a kill-followup, median / p90 | 16.8/50.3 · 13.1/33.7 · 15.1/51.1 s | 13.2/29.5 · 12.0/14.9 · 6.3/17.1 s |
| Screen time Amber / Sapphire | 53/47 · 58/42 · 53/47 % | 51/49 · 50/50 · 50/50 % |
| Switches per minute | 5.2 · 5.1 · 5.0 | 6.2 · 6.2 · 6.1 |
| Hold per target, median | 10.4 · 10.2 · 9.4 s | 9.7 · 8.0 · 8.3 s |
| Shots of 30 s or more | 6 · 1 · 3 | 0 · 0 · 0 |
| Shots under 2 s | 5 · 0 · 4 | 6 · 5 · 2 |
| A→B→A returns within 20 s | 18 · 4 · 9 | 6 · 6 · 1 |
| Kills: victim in the fight on camera | 94 · 92 · 70 % | 95 · 90 · 84 % |
| Kills: victim or killer on camera | 57 · 48 · 49 % | 62 · 46 · 58 % |
| Kills with the victim on camera ≥ 2 s before | 79 · 84 · 58 % | 76 · 78 · 70 % |
| Anticipation (covered kills), median | 8.9 · 12.2 · 12.4 s | 6.4 · 8.2 · 5.8 s |

What got worse: the camera arrives at a fight later before its kills (anticipation), lead-in fell in two matches, and B gained five
shots under 2 s, mostly the existing `refocus` rule (the hero on camera walked out of the fight) firing right after a side swap.
These numbers compare the camera with the telemetry only; nobody has watched the result yet (step 5).

**P2 on the same three matches** (November 2026; default profile; game pauses left out). Items 9 (fading hysteresis) and 11
(stakes, push) change the director itself; item 10, the planner, is measured with `replay --plan 20` (a picture 20 s behind
telemetry, so it plans 17.5 s ahead) beside the director on the same replay. The P2 columns were measured again in December 2026,
with the respawn fix (§2, Alive) and the Mid-Boss stake `pitAlive` lowered from 0.3 to 0.1 (below); the P1 column predates both.

| Metric (A / B / C) | Director after P1 | Director after P2 | Planned camera |
|---|---|---|---|
| Kills: victim in the fight on camera | 95 · 90 · 84 % | 96 · 90 · 79 % | 94 · 92 · 93 % |
| Kills: victim or killer on camera | 62 · 46 · 58 % | 68 · 48 · 51 % | 65 · 68 · 67 % |
| Kills with the victim on camera ≥ 2 s before | 76 · 78 · 70 % | 80 · 70 · 67 % | 93 · 90 · 86 % |
| Kills in the shot with under 3 s of lead-in | – | 22 · 31 · 18 % | 3 · 4 · 10 % |
| Killer's share of on-camera kills | – | 26 · 33 · 32 % | 31 · 47 · 45 % |
| Cuts away < 1.5 s before a kill / < 2 s after one | – | 1/5 · 1/3 · 0/3 | 0/2 · 0/1 · 0/2 |
| Cuts onto a hero who dies within 2 s | – | 11 · 6 · 3 | 0 · 0 · 0 |
| Fight arrival p90 (fights with a kill) | – | 11.3 · 9.9 · 18.2 s | 9.1 · 5.9 · 16.4 s |
| …for fights that began with the camera free | – | 2.3 · 3.7 · 1.1 s | 0.9 · 1.4 · 2.4 s |
| Fights with a kill never shown | – | 1 · 2 · 1 | 3 · 3 · 0 |
| Switches per minute | 6.2 · 6.2 · 6.1 | 6.4 · 6.4 · 6.2 | 6.2 · 7.0 · 7.1 |
| Hold per target, median | 9.7 · 8.0 · 8.3 s | 8.7 · 9.0 · 8.3 s | 7.7 · 7.7 · 7.1 s |
| Shots under 2 s | 6 · 5 · 2 | 6 · 2 · 3 | 2 · 0 · 0 |
| A→B→A returns within 20 s | 6 · 6 · 1 | 11 · 5 · 3 | 7 · 3 · 5 |
| 2-min windows with one team ≥ 65 % | 0/17 · 0/9 · 0/9 | 1/17 · 0/9 · 0/9 | 0/17 · 0/9 · 0/9 |
| Objectives under attack: a hero there on camera | – | 44 · 48 · 47 % | 48 · 60 · 48 % |
| Ultimate casts on camera | – | 77 · 88 · 62 % | 80 · 88 · 58 % |

Against the report's goals for the planner: under 5 % of covered kills with less than 3 s of lead-in (4.8 % over the three
matches, 8 of 165, but C 10 %); no bad cuts (met); the killer 30–50 % of on-camera kills (met); fight arrival p90 under 5 s (met only for fights
that began with the camera free; a fight that starts while the camera is on another one waits). What got worse: the director's C
match still covers fewer kills than after P1 (victim in the fight 84 → 79 %, 2 kills), and B's lead-in of 2 s or more fell
78 → 70 %. In C the Mid-Boss stake held the camera on quiet fights at the pit while kills happened elsewhere: with `pitAlive` 0.3
C fell to 74 % (77 % with the respawn fix), with 0.1 (the default now) 79 %, and with 0 it is back to 84 % but A loses 2–3
points, so 0.1 stays. The planner returns to a hero within 20 s more often than the director in C (it costs a
return to a hero already shown, but not one inside the plan it is making, B → C → B ahead), and never showed 3 kill fights in A
and in B.
**P3 command load on the same three matches** (December 2026; default profile; `replay --camera`). The report's bar for item 12
was a command rate below 2× today's. Counted as console lines, since a cut with its zoom is one line (`spec_player n;spec_dolly_in;…`):

| Console lines per minute (A / B / C) | Lines | Against today |
|---|---|---|
| Today: one `spec_player` per cut | 6.4 · 6.4 · 6.2 | – |
| `--framing` (the zoom on the cut's line, plus reframes) | 8.3 · 8.0 · 7.4 | ×1.29 · 1.24 · 1.20 |
| `--framing --overview` | 8.3 · 8.3 · 7.7 | ×1.30 · 1.29 · 1.24 |

Reframes sent: 61 · 29 · 23; turned down (pre-kill lock, the same view, already reframed, a hero kept close): 94 · 65 · 38.
Overviews: 23 · 14 · 18. With `camera.afterCutMs` above 0 (the zoom as a line of its own) every cut costs two lines, about ×2.3:
over the bar, so it's only the fallback if the live test shows the zoom must wait for the switch. The estimate runs on game time and
leaves out holds, dead heroes and the picture delay; what the picture looks like needs the live test (§7).

**Two fights at once** (December 2026; default profile; `replay`, and `replay --plan 20`). Nearly half the fights with a kill
began while the camera was on another fight: 23 of 45 · 10 of 27 · 11 of 21. The director missed 17 kills (the victim not in the
fight on camera); 9 came within 5 s of another kill it showed, which one camera can't avoid, and the rest mostly happened while
the minimum hold, the confirmation or the pre-kill lock kept the camera on its fight. The emergency
rule now also counts a shot as calm when its fight's kill threat is `emergencyGap` (0.5) below the other fight's, not only when its
score is low (a trade at full health scores high while no one is close to dying). Letting the emergency cut break the pre-kill
lock gained nothing on these matches, so it doesn't. `emergencyGap` 0.3 or 0.4 caught the same kills with more cuts away just
before a kill (5–7 over the three matches, against 4); 0.5 changes only C, where the camera had sat on a quiet fight:

| Metric (A / B / C) | Director before | Director now | Planner before | Planner now |
|---|---|---|---|---|
| Kills: victim in the fight on camera | 96 · 90 · 79 % | 96 · 90 · 91 % | 94 · 92 · 93 % | 96 · 96 · 98 % |
| Kills: victim or killer on camera | 68 · 48 · 51 % | 68 · 48 · 60 % | 65 · 68 · 67 % | 70 · 74 · 72 % |
| Kills with the victim on camera ≥ 2 s before | 80 · 70 · 67 % | 80 · 70 · 67 % | 93 · 90 · 86 % | 93 · 92 · 88 % |
| Kills in the shot with under 3 s of lead-in | 22 · 31 · 18 % | 22 · 31 · 33 % | 3 · 4 · 10 % | 4 · 8 · 19 % |
| Cuts away < 1.5 s before a kill | 1 · 1 · 0 | 1 · 1 · 2 | 0 · 0 · 0 | 0 · 0 · 0 |
| Cuts away < 2 s after a kill on camera | 5 · 3 · 3 | 5 · 3 · 4 | 2 · 1 · 2 | 5 · 3 · 4 |
| Cuts onto a hero who dies within 2 s | 11 · 6 · 3 | 11 · 6 · 8 | 0 · 0 · 0 | 0 · 0 · 0 |
| Fight arrival p90 (fights with a kill) | 11.3 · 9.9 · 18.2 s | 11.3 · 9.9 · 12.7 s | 9.1 · 5.9 · 16.4 s | 9.6 · 7.8 · 16.8 s |
| Fights with a kill never shown | 1 · 2 · 1 | 1 · 2 · 1 | 3 · 3 · 0 | 2 · 2 · 0 |
| Shots under 2 s | 6 · 2 · 3 | 6 · 2 · 5 | 2 · 0 · 0 | 0 · 0 · 0 |
| Switches per minute | 6.4 · 6.4 · 6.2 | 6.4 · 6.4 · 6.6 | 6.2 · 7.0 · 7.1 | 6.1 · 7.1 · 7.1 |

The kills C gained are seen late (more under 3 s of lead-in, more cuts onto a hero about to die): a reactive camera only learns of
the kill as it builds. The planner knows which fight the next kill is in, so it gets there early. That is why the spectator agent
now uses it by default (§2, §7) whenever the picture is far enough behind telemetry, which a Watch-tab broadcast is. The director's
rule is the fallback for a picture too close to telemetry.

**Kills close together** ("Planner before" → "Planner now", `plan.killSeenReward` 0 → 4). The planner missed 12 kills, 10 of them
within 5 s of another kill it showed; of the 6 fights with a kill it never showed, 5 had their kill within 3 s of one on camera
and one was a duel that ended during a 10-hero fight's build-up, where staying was right. The cause: a kill's whole reward fell
with its lead-in and its aftermath, so a second kill 2–3 s after the first earned about what cutting the first one's aftermath
short cost. A flat reward per kill shown, apart from those two, now tips that balance: 6 more kills (missed kills 12 → 6),
9 more with the victim or killer on camera, and no shot under 2 s. Each of the 7 extra cuts within 2 s of a kill comes 0.1–0.6 s
after it and catches another kill 0.8–5.6 s later. The kills it gains are seen late, so more have under 3 s of lead-in. A higher
`aftermathShare` (0.75 rather than 0.25) caught 4 more but cut away within 2 s of 46 kills; `killSeenReward` 6 caught the same kills with
3 shots under 2 s; 3 caught half. At `replay --plan 33` the gain is the same (171 of 177 kills). Without the exception for a
victim just reached, it also bought a cut onto a hero who died within 2 s (once, in B).

How the planner settings were picked: with no value on a dead hero it favoured the killer's side (killer share 41–63 %), with full
value it avoided it (5–9 %): `deathValueShare` 0.25. `leadInSec` 3.5 rather than 3, since 0.5 s slots put cuts just under the target.
`aftermathShare` 0.5 still cut away less than 2 s after 15 kills on the hero on camera over the three matches (most within
0.5 s of the victim's death), 0.25 after 4 (0 after 2, with less coverage in A). As with P1, this compares the camera with the telemetry only.

---

## 6. Live shadow mode

With shadow mode on, the server runs the director on every match it tracks live (real and simulated) and shows its decisions to
observer staff as the match happens. It still **sends no camera commands**: the view says `shadow: true` and `sendsCommands: false`,
and each decision lists the command it *would* have sent.

```
OBSERVER_SHADOW=true                     # off by default
OBSERVER_PROFILE=./observer.json         # optional; default is the untuned profile (§4). A bad file stops the server at startup
```

### Who can see it

### The console

`/matches/:id/observer`, linked as **Observer** on the match page for moderators. It shows what is on air and why, the next-best
shot, both rosters (health, fight, on air) with a **Take** button per hero, **Lock shot**, **Release take**, the live fights with
their score terms, the decision log with the command shadow mode would have sent, and the metrics so far. It says on every visit
that nothing is sent to a game client, that the data is undelayed and staff only, and whether the profile is untuned. Commands
change the director's decisions only.

### Who can see it

The decisions say who is about to die and where a fight is about to start, so they are live competitive intelligence. Access needs
**both**:

1. Role MODERATOR or higher.
2. Not playing in that match. The roster is the match's participants, the PUG's participants, the draft's participants, and the draft
   state's captains and team members. As a backstop, the user's linked Steam account is compared with the Steam IDs in the live
   telemetry (both the 64-bit ID and the account ID, because the format of the stream's `steam_id` hasn't been verified).

The check runs on every request, reads the user fresh (so a role change applies at once), and is repeated every 15 seconds on an open
WebSocket subscription; losing access ends the subscription with an error. **Limit:** a player with no roster row and no linked Steam
account can't be recognised. Keep observer staff and players separate accounts for tournaments.

The same rule covers the moderator live view (`GET /api/matches/:id/live` and the `match:<id>:mod` topic), which shows current hero
positions on the match page. A moderator who is playing gets the public view, delayed and redacted like everyone else's, with
`moderatorView: false` and a `moderatorNote` saying why. The page shows that note and hides its view toggle. The `:mod` subscription is
refused with that reason, and rechecked every 15 seconds like the observer topic. The check is `moderatorLiveDenied` in
`observer/access.ts`.

### API

| | Request | Result |
|---|---|---|
| View | `GET /api/matches/:id/observer` | `{ enabled, profile, view }`; `view` is null until the match is tracked live |
| Command | `POST /api/matches/:id/observer/command` with `{ "kind": "take", "target": <slot> }`, `release`, `lock` or `unlock` | The updated view. Audited as `observer.<kind>`, 60 per minute. 503 when shadow mode is off, 409 after the match ended, 400 for a hero not in the match |
| Live | WebSocket `{ "op": "sub", "topic": "observer:<matchId>" }` | `observer.state` messages: at once on every switch, reframe, suspend or resume, otherwise at most once a second, and only while someone is subscribed |

Denials: 401 not logged in, 403 not staff or playing in the match, 404 unknown match. Commands go into the director's next step, the same
way replay would apply them.

### The view

Status (`waiting`, `running`, `ended`), telemetry health (events, game clock, last event, stale, heroes with positions), the director
(mode, current shot with its reason, score, challenger, manual/locked), the live engagements with their score terms and explanation,
the roster (alive, health, on camera, fight), the newest 50 decisions and the metrics of §3 so far. **Hero positions are never in the
view.** Simulated matches are flagged `simulated: true`.

### Behaviour to know

- **Stale telemetry:** a once-a-second watchdog suspends the director (`telemetry-stale`) when no event arrives for `world.staleSec`
  of wall-clock time, and logs it once per stale stretch. It resumes on the next events. Replay can't see wall-clock gaps, so this is
  the one decision replay doesn't reproduce.
- **No positions, no camera:** the simulator sends no hero positions, so on simulated matches the director stays suspended
  (`no-heroes`). That shows the plumbing works, not the director.
- **In memory:** a run lives in the server process. A restart starts a new run when tracking resumes. Finished runs stay viewable for
  6 hours. There's no decision log in the database yet; for a record, set `LIVE_RECORD_DIR` and replay the recording.

---

## 7. The spectator agent (`observer spectate`)

A Deadlock client on the observer PC watches the match: a person or a bot account has joined it as a spectator, or it plays the
broadcast with `playcast`. The agent runs next to it, runs the director on live telemetry and moves that client's camera:

```
live-events (SSE) ─► recorder ─► director ─► waits for the picture ─► spec_player over netcon ─► observer client ─► OBS
```

It needs no PUG server, database or Redis. Joining the match is not part of it: whoever runs the observer account gets the client into
the match (or passes `--playcast` so the agent sends `playcast` itself), and the agent drives from there.

### The easy way: `observer.cmd`

On the observer PC you need Node.js (LTS), Docker Desktop, Steam with Deadlock, and this repo (the desktop app, below, needs
only Steam with Deadlock). Double-click `observer.cmd` at the repo
root (or run `npm run observer -- start`). It installs dependencies on the first run, then goes through three checks:

1. **live-events.** If nothing answers, it starts the container: an existing live-events container that publishes the same port
   (the compose one), or a new `dbd-observer-live-events-<port>` one. It starts Docker Desktop first if Docker isn't running.
   With download-ahead on (the default; "Download-ahead" below), the spectator reads a live-events of its own: the launcher starts
   the download-ahead proxy on `127.0.0.1:3129` and a `dbd-observer-live-events-ahead-3002` container that downloads through it,
   and leaves the live-events on port 3000 (the one the PUG server reads) as it is. If the proxy or that container fails, it
   says why and goes on with the plain live-events.
2. **Deadlock's console.** It finds Deadlock through Steam (or `deadlockDir` in the settings) so it can read the game's own log. If
   the console doesn't answer on the port, you can let it start Deadlock through Steam with `-insecure -netconport <port> -condebug`
   (Steam's `steam://run` link; Steam asks you to allow the options), get the steps to set the launch options yourself, or go on
   with a dry run. While it waits, it reads the new game session's log and stops waiting with the reason when Steam didn't pass the
   options (`-netconport` or `-insecure` missing), when the game printed a line about its network console, or when the game loaded
   a map without opening the console.
   **`-insecure` turns VAC off** for that session. It's Valve's own launch option, not a bypass: the game reports "VAC secure mode
   disabled" and still plays broadcasts, but a match server refuses it, a lobby's spectator slot included (seen December 2026:
   `NETWORK_DISCONNECT_KICKED_INSECURECLIENT`, "Secure host does not allow insecure connection"). So it can't play, nor watch
   from a lobby slot: it watches the match's broadcast, which follow mode loads after such a refusal (Following the client). Use
   an account that doesn't play (the observer account), and take `-insecure` out of its launch options before playing on it.
   **Gate G3 (November 2026, one PC):** without `-insecure` no console opened, twice. The first launch, with `-netconport 2121`,
   loaded but never opened the port (it had no `-condebug`, so its log couldn't say why). The second, with `-netconport 2121
   -condebug` and `-vconsole -vconport 29000`, spectated a lobby match while listening on neither port, and its log had no line
   about either console. **With `-insecure -netconport 2121 -condebug`, on a second account, the console opened:** the port answered,
   `echo` came back, `find spec_` listed `spec_player`, `spec_next`, `spec_mode` and `spec_autodirector`, and `find playcast`
   listed `playcast`. Without a console only the dry run works, with a person making each printed cut on the numpad (offered here
   when you choose the dry run; see "Without a console" below).
3. **The match.** Two ways:
   - **Follow this PC's client** (the default): spectate a match in the Deadlock client and the spectator starts for it, stops when
     the client leaves the match or Deadlock closes (a crash included: it logs no shutdown, so `deadlock.exe` is checked every
     5 s), and starts again for the next one, or for the same match once the restarted game shows it. It needs the game started
     with `-condebug` (below).
   - **Type a match ID** (Enter reuses the last one) and say how the client watches: the agent loads the broadcast (`playcast`,
     best, since the camera can then be timed to the picture), you load the broadcast yourself (the Watch tab, or `playcast` in
     the console), or from a lobby spectator slot. A dry run asks where you watch: the broadcast or a lobby spectator slot. A
     lobby slot holds every cut (see "Telemetry behind the picture" below).

Then the spectator starts. Settings are kept in `observer-settings.json` at the repo root (not committed): live-events address,
console port, targeting (`entity`, `topbar` or `name`; the older `slot` reads as `entity`, its offset dropped) and its offset, anticipation, a fixed picture delay, how the client watches
(`watch`: `playcast`, `broadcast` or `lobby`; the older `spectator` reads as `lobby`), output folder, profile, last match, how to pick
the match (`matchFrom`: `client` or `typed`), Deadlock's folder (`deadlockDir`; found through Steam when null), and download-ahead:
`downloadAhead` (how many fragments ahead, 0 to 8; 3 by default, 0 turns it off), `aheadLiveEventsUrl` (its live-events,
`http://localhost:3002`) and `proxyPort` (3129), `plan` (`true` by default; `false` is `--no-plan`), and `framing`, `overview` and
`cleanFeed` (the P3 options below; `false` by default), and `controlPort` (the control API below; `null`, off, by default), and `obsAddress`, `obsPassword`,
`autoClips` and `clipKills` (OBS, below), and `overlayTeamBar`, `overlayCard`, `overlayPopups`, `overlayFeed`, `hideGameDisplay`, `overlayKey` and `overlayPort` (the stream overlay, below). A
correction typed during a run (`:offset`, `:target`) is saved there for next time. `DEADLOCK_API_KEY` stays in `.env`.

### Following the client

The launcher reads `game/citadel/console.log` in Deadlock's folder, which the game writes only when started with `-condebug` and
starts afresh at each launch. It only reads the file, opening it for each read (once a second). It prints what the client is
doing whenever that changes: Deadlock isn't running; running without its log (restart it with `-condebug`); in the menu or
hideout; joining match N; in match N, joined through a lobby or matchmaking (the spectator starts, and the roster check below
decides); watching match N, loaded another way (the spectator starts). When the telemetry of a match ends, or the spectator
refused it, it isn't started again for that match. Ctrl+C or `:quit` ends it. A match joined through a lobby is taken to be
watched from a spectator slot, so its cuts are held; one loaded another way, or a broadcast from the Watch tab (below), is taken to
be the broadcast. `:watch` corrects either during the run.

It uses these lines, read from two real logs (November 2026): a match played, and a private lobby's match watched from its
spectator slot. The lines are the launch options (`[CommandLine]`), the match server ticket
(`Received Steam datagram ticket … match_id=N`), `CCitadel_PlayController::OnMatchFormed`, and the map (`[Client] Map:`; the
hideout or `<empty>` mean out of a match). Both logs had the ticket and `OnMatchFormed`, so `OnMatchFormed` says the client joined
through a lobby or matchmaking, not that it plays. If the log has no match ID, the launcher says it can't tell which match, and you
use "Type a match ID" instead.

**The Watch tab** (a third real log, November 2026) writes no server ticket and no `[Client] Map:` line for the broadcast, only
`[HostStateManager] Host activate: Playing Broadcast (http://<relay>/tv/<match id>_<n>)`. The launcher takes the match ID from
that address and gives the spectator the address itself, so it reads that broadcast with no deadlock-api lookup. Any other
`Host activate:` line, or the hideout's map line, ends it: when the match's broadcast ended, the client logged
`NETWORK_DISCONNECT_HLTVSTOP`, `Host activate: Idle (levelload)` and then loaded the hideout. Read over that real log, the
launcher's reader saw the broadcast start and end at the right lines; following it with the spectator running is still to try.
`playcast` typed in the console very probably logs the same line (the same host state); unverified.

**Refused for `-insecure`** (a real log, December 2026). A match server takes no insecure client, not even in a lobby's spectator
slot: the client logs `[Client] Disconnected from server: NETWORK_DISCONNECT_KICKED_INSECURECLIENT (Secure host does not allow
insecure connection.)`, goes back to the hideout, and tries again at Deadlock's next launch. Follow mode then starts the spectator
to load that match's broadcast (`playcast`) behind the usual roster check: the console opens, and `playcast` goes out, only once
the roster shows none of this PC's accounts plays. That needs the console (not a dry run) and this PC's Steam accounts; without
them it says to load the match from the Watch tab. A rejoin at the next launch logs no `match_id=` ticket, only the server's
address (`CCitadelClientGCSystem::ConnectToAddress( =[A:1:…:port] )`), the one the first join logged. The launcher remembers
which address served which match while it runs, so a rejoin names its match when the launcher saw the first join; otherwise it
says to use the Watch tab. Tested with fake logs in the real format only.

### Never for a match this PC plays in

The spectator's terminal shows telemetry ahead of the picture, so it must never run for a match that someone on this PC plays in.
Two checks:

- **The game's log** (when following the client) can't tell a lobby's players from its spectators: both get `OnMatchFormed`. For
  such a match the launcher starts the spectator only if it found this PC's Steam accounts, so the roster check can decide.
  Otherwise it says so and doesn't start.
- **The roster** (every run, launcher or `spectate`): the Steam accounts that have signed in on this PC (Steam's
  `config/loginusers.vdf`) are compared with the match's players in telemetry, by `steam_id`, or by Steam name when telemetry has
  no ID. Until two game seconds of roster have shown none of them, the spectator holds (`roster`): it shows and sends nothing, it
  doesn't connect to the game's console, and the keyboard only answers `:status`, `:help` and `:quit`. If one of them is a player,
  even one who joins later, it stops at once, says who, and shows no summary. A lobby's spectator slots (team 1) pass the check. **Unverified:** the form telemetry gives `steam_id` in; a 64-bit ID and a 32-bit account ID, as
  text or a number, are all accepted.

If the PC's Steam accounts can't be found, it says that nothing checks this. Either way the rule under Safety stands.

### Desktop app

The launcher above in a window, for Windows (`app/`). The README says how to get it and how to build it. Three programs
sit in one folder:

- `Castlock.exe`: the window, Tauri 2 (Rust, `app/src-tauri`). Its page is `app/ui` (HTML, CSS and plain
  JavaScript, no build step). It runs `observer.exe start --app --settings <data>\observer-settings.json
  --live-events-exe <app folder>\live-events.exe` in its data folder (`%APPDATA%\com.deadlockpugs.observer`), with the
  saved deadlock-api key as `DEADLOCK_API_KEY` and `OBSERVER_CONTROL_PAGES` naming the control room's page in `web\control`.
- `observer.exe`: this repository's observer packed into one Node.js program (`app/scripts/bundle-observer.mjs`).
- `live-events.exe`: deadlock-api's live-events built for Windows (`app/live-events`). `patch.mjs` changes two things:
  it waits for Ctrl-C on Windows (SIGTERM is Unix only), and takes its address from `HOST` and `PORT`.

With `--live-events-exe` the launcher starts that program instead of a container. With download-ahead on it listens on
`127.0.0.1` at the port of `aheadLiveEventsUrl` and downloads through the proxy; without, at `liveEventsUrl`, where a
live-events that already answers is used as it is. Its log is `live-events.log` in the data folder. In the app the control
API is always on: on `controlPort`, or on a free port kept for the whole start.

**The window.**

- **Updates (v0.1.2+)** checks the public GitHub release feed on startup and every six hours, with a manual check
  in the Updates dialog. The dialog shows the offered version's notes (from the feed, as plain text), else the changes of the
  installed version and those before it, from `app/ui/changelog.js`. After an update the installer starts the app with
  `--updated` and it opens on what changed, once. It offers a newer stable version; installation requires an explicit **Update and restart**.
  The Rust backend rejects installation during a run and rejects new runs during installation. Only the main window
  can invoke updater commands; the control room and phone cannot install software. Tauri verifies each installer's
  signature against the embedded public key before executing it. The installer waits for the old process to exit,
  updates the current app folder and restarts it. AppData is preserved. The app was called Deadlock Observer up to
  v0.1.9: setup removes that version's program and shortcuts, and the install folder and the data folder keep their names. Network or signature failures leave the
  installed app usable. The release's `latest.json` and `.sig` are generated by `app/scripts/setup.mjs`; keep the
  private signing key outside source control. Existing v0.1.1 installs need one manual upgrade to obtain the updater.

- **Three tabs**: Now (what's happening, and what you can do about it), Activity and Full log. Activity shows how many problems
  there are. On the other two tabs the header says how the camera stands, in the same colour as the panel on Now. A question
  brings Now back, since the run waits for the answer.
- **Colours**: mint is good, yellow waits on something, blue is at work, red failed, cream is chosen or the usual answer. The words
  say the same.
- **Steps** under the panel while it starts: live-events, Deadlock, Match, Spectate. The launcher's `1/3` to `3/3` lines and the answers
  move them on. A step that fails says so; a run stopped during a step leaves it unfinished.
- **Questions** fill the window: on the left a title, the text, the launch options in a box with Copy and the VAC warning apart;
  on the right the choices as large buttons with a description each ("Usual" marks the default). A number key picks a choice;
  Quit is under them. A typed answer (a match ID or a broadcast address) has a box; Enter takes the default it shows.
- **Activity**: the log as rows with icons, newest first. Cuts (with the numpad key a dry run prints), holds and why, the
  operator's commands and their replies, and the stream's heartbeat and retries (one row each, updated in place).
  Anything on the observer's error output is a problem. It filters to All, Camera, Feed or Problems.
  **Full log** has every line as printed. Times are this PC's clock (the spectator stamps its own lines in UTC). The
  control room's row shows its host only, never the token.
- **Running**: one big panel from the spectator's summary, once a second (driving, holding and why, paused, or checking
  the roster; the hero on air; the match or its broadcast address, broadcast or lobby slot, recording, how long, dry run).
  With no summary for 5 s, as between two matches when it follows the client, the panel turns blue and says it waits, and
  the old numbers go. Three tiles: Telemetry (seconds ahead of or behind where the broadcast starts a viewer),
  Download-ahead (fragments fetched early over the last minute, of those live-events asked for), and Cuts. Under them:
  Control room (opens it in its own window, or brings it forward), Pause/Resume, Follow player (puts `:take ` in the box),
  Director (back to the director: `:release`, and `:resume` when paused, or the camera would stay the operator's), a box
  for any command in Keys below, and the newest activity in one line.
- **After a run that failed** the panel is red and shows the last error, with a button to the activity.
- **Header**: Stop, Updates, API key (a dialog; the
  key is saved to `app.json` in the data folder and used from the next start; hidden while running), and a Menu
  with Crash report (Crash reports, below) and the data folder.
- **Stop** sends `:quit` (the spectator puts the game's settings back). After 4 s it closes the observer's input, which ends
  a question still open; after 2 s more it ends the run's job. A stop asked for reads as a stop whatever the exit code.
  Closing the window stops the run the same way first.

**How it is kept apart.**

- Only the launcher window may use the app's commands (`app_info`, `set_api_key`, `start`, `send`, `stop`, `open_room`,
  `open_data_folder`). Its page may load its own files and talk to the app only (its content security policy).
- The control room window loads only `http://127.0.0.1:<port>`, the spectator's control API (the token after `#`, as in
  Control room below), and gets no access to the app.
- `send` takes one line of at most 400 characters. The key must be 8 to 128 letters, digits, `-` or `_`; it goes to the
  observer in its environment, never on its command line, and never into the app's own files, so a shared zip carries
  nobody's key.
- Every process of a run (the observer, and live-events, which it starts) is in a Windows job object that ends them all
  with the run or the app. Steam is started by the app, so Steam and Deadlock stay out of it.

**What the observer tells the app.** In `--app` mode a line starting `@app ` is JSON for the app (`AppMessage` in
`start.ts`); every other line is the log. Lines sent while no question is open are dropped until the questions end.

| Message | Meaning |
|---|---|
| `{"t":"ask","q":…}` | A question; the app sends back one line. |
| `{"t":"choose","options":[…],"def":n}` | Choices; the app sends back the number picked (1 for the first), or an empty line for `def` (0-based). |
| `{"t":"questions-done"}` | Lines sent from now on are spectator commands (`:status`, `:quit`, …). |
| `{"t":"control","url":…}` | The control room is up at `url`, the token after `#`. |
| `{"t":"status",…}` | Once a second while the spectator runs: `RunSummary` (`spectate.ts`: match, dry run, picture, camera, hold, hero on air, telemetry ahead, cuts) and `download` (`{asked, ahead}` over the last minute, or null without download-ahead). |
| `{"t":"open","url":…}` | For the app to open. The app takes only `steam://run/1422450//` with launch options (Steam starting Deadlock) and ignores anything else. |

**Memory and processor.** The windows draw in software (`--disable-gpu`): about 240 MB less private memory, and nothing
taken from the graphics card Deadlock runs on. Drawn in software, endless animation is costly: the control room's pulse
and transitions took 60–80% of a core (the GPU process about 64%, the page about 14.5%), and with them switched off about
1.6% and 2.3%. `--force-prefers-reduced-motion` switches them off: the control room's own reduced-motion style applies.
The launcher has no animation. Setting these arguments replaces the defaults of Tauri's WebView2 layer, so
`--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection` is kept in the list (`tauri.conf.json`). The control room
window copies the launcher's arguments: windows that share a WebView2 data folder must start with the same ones. Still to
do: measuring the whole app's memory over a real run.

**Limits.** The report line at the end of a run (`npm run observer -- analyze …`) needs this repository: the app doesn't
include it. The programs aren't signed.

Tested: `app.activity.test.ts` (the log's rows, the question cards, the choices) and `observer.control.test.ts` (the
summary once a second, ending with the run). In the packaged app (December 2026), on a dry run of a recorded match served
by a stand-in for live-events: the question cards, a typed broadcast address, the tiles, the filters, Pause/Resume, Follow
player, Back to the director, Stop during a question and during a run, and the control room window. Not yet: a live
client, a live match through deadlock-api with download-ahead, following the client, and the API key dialog. That was the
window before its redesign: the three tabs and the big panel were tried in Edge (made-up runs, 720x480 to 1920x1000), and
in the built app with a dry run and Stop; not yet on a live match.

### Run it by hand

1. Start Deadlock on the observer PC with the launch options `-insecure -netconport 2121 -condebug`. Retail Deadlock opens the
   console only with `-insecure`, which turns VAC off (step 2 above); the agent checks the console itself before sending anything
   (below).
2. Get the client watching the match: join as a spectator, or let the agent send `playcast` (`--playcast`).
3. Start live-events (`docker compose --profile live up -d live-events`) and run:

```powershell
npm run observer -- spectate --match <deadlock match id> --port 2121
```

Without `--port` it's a dry run: everything runs and the commands it would send are printed, but nothing is sent. When the
numpad binds are in Deadlock's cfg folder, it also rewrites `observer_cut.cfg` there with each cut (next section).

For download-ahead by hand, run `npm run observer -- ahead` in another terminal (`--port 3129`, `--ahead 3` and
`--live-events-port 3002` are the defaults). It prints the `docker run` line for a live-events container that downloads through it
and how it goes each minute; then pass `--live-events http://localhost:3002`.

| Option | Effect |
|---|---|
| `--match <id>` / `--broadcast-url <url>` | The match. With `--match`, the broadcast URL is looked up once (deadlock-api, about 6 lookups per hour without `DEADLOCK_API_KEY`) |
| `--live-events <url>` | live-events base URL (or `LIVE_EVENTS_URL`) |
| `--port <n>` | The client's netcon port. Omit for a dry run |
| `--host <h>` / `--allow-remote` | netcon has no password, so only this PC is accepted unless `--allow-remote` |
| `--target entity\|topbar\|name` / `--slot-offset <n>` | How the camera command names a hero. `entity` (default): `spec_player <entity index + offset>`, the entity index of the hero's player controller, which telemetry sends with every controller event. **Checked on one match (G4):** 12 `spec_player` switches over 7 numbers each showed the hero whose controller has that entity index; telemetry's `player_slot` is a different number and matched only where the two happened to be equal. `topbar`: `citadel_spectate_topbar_player <player_slot + offset>`, the Nth hero on the top bar (1–12, left to right), which the game's own spectator keys use; **unverified** that the top bar runs in `player_slot` order. `name`: `spec_player "<name>"`. The earlier `slot` (`spec_player <player_slot>`) sent the wrong number and is gone |
| `--lead <sec>` | The picture delay by hand. Otherwise measured (below) |
| `--anticipation <sec>` | Cut this long before the action reaches the picture (default 1.5) |
| `--playcast` | Send `playcast "<url>"` once the console answers (the picture is then the broadcast) |
| `--watch broadcast\|lobby` | Where the picture comes from: the broadcast (playcast, the Watch tab) or a lobby spectator slot, which holds every cut. Unset: unknown, checked like the broadcast |
| `--no-tv-debug` | Don't send `tv_debug 1` |
| `--no-plan` | Leave every cut to the director's queue. By default the lookahead planner (§2) cuts while the picture is at least `plan.minLeadSec` behind telemetry, and the director's queue below that and during a take. On by default since December 2026, measured on replays only (§5, Two fights at once): **not yet run on a live client** |
| `--framing` / `--overview` / `--clean-feed` | P3 (below): close or far view by dolly with each cut; an overview from a free camera above big fights; an overlay-ready picture, put back on exit. Off by default: **untested on a live client** |
| `--profile <file>` / `--out <dir>` / `--label <name>` | As for `replay` and `record` |
| `--control <port>` | The control API (below) on `127.0.0.1:<port>`: the session's state and the same commands, for screens and scripts |

### How it times the cuts

Telemetry runs ahead of a client that watches the broadcast. Each decision waits until the client's picture is `--anticipation`
seconds short of it, so the camera arrives just before the action. The picture delay comes from, best first:

- **the client's playback ticks:** the agent sends `tv_debug 1`, and when the client prints `Tick: N. playcast:` lines the delay is
  measured all the time. Deadlock printed none on six runs;
- **the client's playback lines** (G5, measured; checked on four recorded runs, not yet run live). While its buffer of downloaded
  broadcast is under about 9 s, the client slows its playback and prints `[F] Stream buffered fragments falling behind, adjusting
  target playback rate to R. ( buffered: Xs, Y ticks)`. The picture is then at the first tick of fragment F + 2, less Y, with the
  fragments placed by the broadcast's `/sync` answers. When its stream enters delta frames, it prints `T. Stream State … -> Delta
  Frames`, where T is the picture's tick. Between lines the agent carries the picture forward: at rate R for 0.5 s, then at 1x,
  which is how a full buffer plays. After a rate of 0.33 or less, it takes the client to stand still for 3.5 s first. That pause
  is **inferred** from 7 cases, so around it the dead-hero margin is 3 s instead of 1. `Delta Frames -> Stop` holds as `stalled`.
  This overrides the estimate, the broadcast check (`late`, below) and a `--lead` given at the start. Enter or `:lead` given after
  the client's newest line counts until its next line. The agent says once when it starts timing on these lines. Each player's
  `CSVCMsg_UserCommands_t: command N` count is not used: it is no tick (Telemetry behind the picture, Measuring the picture);
- **the same lines from the client's log** (December 2026): the console only passes on what the client prints after the spectator
  connects, so a client that was already watching left the delay an estimate. With Deadlock on this PC, the spectator also reads
  `game/citadel/console.log` once a second (read only; the game writes it with `-condebug`) and takes the playback lines since the
  client last loaded this match's broadcast. The log's stamps are whole seconds, so the dead-hero margin is 1.5 s then, and the
  console's own line wins where both have it. Checked on one real log: the stream's start line, carried forward at 1x, was 1.0 s from
  the client's buffer line 13 minutes later. **Not yet run live**;
- **your marks:** press Enter when a kill appears on the observer screen. Your reaction time adds to the delay, and the default
  anticipation absorbs it;
- **`--lead` or `:lead <sec>`.** Of marks and a fixed lead, the one given last counts;
- **an estimate** (P0), until one of the above is there: how far the telemetry runs ahead of where the broadcast starts a viewer
  (the last `/sync` answer), plus the delay the client adds as it starts. The client logs that as "Compensating for delay of X
  seconds", which the agent reads from the console; until then it takes 8.5 s (`CLIENT_DELAY_SEC` in `sync.ts`; measured twice,
  8.54 and 9.19 s). With no `/sync` answer yet it takes 28 s (`DEFAULT_LEAD_SEC`: the smallest gap measured, 19.8 s, plus 8.5 s).
  The agent cuts on it rather than holding, warns once that the delay is an ESTIMATE, and `:status` marks it. Press Enter on a
  kill or type `:lead` to replace it. **Unverified:** that the client's picture stays that far behind for a whole match.

**When the cuts still land late or early**, `:cuts late` or `:cuts early` (the control room's **Too late** and **Too early**) moves
every cut 1 s, up to 15 s in all; `:cuts reset` undoes it. The correction belongs to the source it was given on: one made on an
estimate goes when a measurement takes over, and a mark or `:lead` clears it. While one is on, the dead-hero margin is 3 s. The
status line and the control room say *measured*, *estimated*, *your mark* or *set by you*.

A dry run assumes 0 s (each cut is printed as its telemetry arrives) until one of these replaces it.

Once the console checks out, the agent also sends `spec_autodirector 0` (P0), so the game's own auto-director doesn't cut
against it. **Untested
(G7, test kit §2):** whether Deadlock's auto-director is on for a spectator, and whether this turns it off.

### Telemetry behind the picture

Timing only works while telemetry is ahead of the picture. It wasn't on a private lobby match watched from its spectator slot
(November 2026, measured once, at one moment): the slot showed tick 64744; the broadcast's newest tick was 62619 (about 33 s
behind it), and the tick where it starts a new viewer 61083 (about 57 s behind); the telemetry was at 56666 (about 126 s behind,
and growing). Each cut came about two minutes after the action.

**Why it falls behind** (two recordings, November 2026). live-events doesn't start at the match's start: it starts at the fragment
where Valve starts a new viewer, then downloads one 3 s fragment at a time, never more than one at once. In both recordings the
relay was in Chicago (about 243 ms ping from the PC that ran them; a `/sync` round trip took about 530 ms). Each fragment's events
arrived in one short burst, then nothing until the next fragment, so parsing and the director waited on downloads; the director
replays the whole match in 17 s. In busy stretches a fragment took up to about 6 s to arrive, half of real time, and the telemetry
only gained ground during a pause, when fragments are small. **Inferred** from that timing, not measured: the per-fragment
download time and what limits it (the long route, the connection, or Docker's networking). Reconnecting starts again where Valve
starts a new viewer, but in a busy stretch it falls behind again.

**Finding the limit: `observer fetchtest`.** While the spectator runs, double-click `observer-fetchtest.cmd` at the repo root (or
run `npm run observer -- fetchtest`). It takes the broadcast from the newest recording and works out from it how fast live-events
got the telemetry over the last 2 minutes. Then it downloads the 6 fragments just behind where Valve starts a viewer, one at a time
as live-events does and then 3 at once, in two rounds, and times what a new live-events connection downloads first (the start data
and a full snapshot). It takes a minute or two, shares the connection with live-events and the game meanwhile, and reads only the
public broadcast. 1.25× real time or faster counts as keeping up, judged on the slower round. It ends with one of:

- one at a time keeps up but live-events didn't: the limit is on live-events' side (Docker's networking is the likely cause);
- one at a time keeps up, and so did live-events (or there's no recording to compare with): run it again in a busy stretch;
- only several at once keep up: each download waits on the round trip, and a proxy that downloads ahead would fix it;
- even several at once don't: this PC's connection is the limit, and live-events would have to run nearer the relay.

`--broadcast-url`, `--match`, `--recording`, `--count`, `--parallel`, `--rounds` and `--no-reconnect` change what it tests.

**First run on a live match** (November 2026, one PC, relay in Chicago, near the end of the match): one fragment at a time took
3.0 s and 2.7 s per 3 s fragment (0.98× and 1.13× real time), 3 at once 1.1 s and 1.2 s (2.68× and 2.55×); the relay answered each
request after about 0.27 s, and `/sync` took 1.4 s. live-events had been 48 s behind the newest tick. Verdict: each download waits
on the round trip, so a proxy that downloads 3 ahead would let live-events keep up. That's download-ahead (below).

So the agent compares the telemetry's tick with the broadcast's `/sync` answers (polled every 5 s; both are server ticks, which
keep counting through a pause), and holds the director's cuts (`late`) with the numbers:

- **The broadcast** (`playcast`, the Watch tab, or not said): held while the telemetry is more than 3 s behind where the broadcast
  starts a viewer (the median of the last five answers), released under 1.5 s. A viewer who loaded the broadcast is about there,
  unless their playback stalled. On the Watch tab (November 2026, one match) the client logged "Compensating for delay of
  8.54 seconds" as it started, then played at real time for the 20 minutes it watched (79116 ticks in 1240 s, from its log), so
  its picture stayed about 8.5 s behind that tick. Without download-ahead, the telemetry fell from 6 s to 37 s behind it in 4
  minutes, so near the end each cut would have come about 30 s after the action. The hold is stricter than that picture needs by
  about 8 s.
- **A lobby spectator slot**: always held. It plays the match's own server, ahead of the broadcast the telemetry comes from, so
  each cut would come after the action; watch through the broadcast instead and type `:watch broadcast`.

**Measuring the picture (G5, December 2026).** Six recorded runs were checked, each a client's console log beside the telemetry
of the same run (API_FEASIBILITY.md §8 has the evidence). The console's `CSVCMsg_UserCommands_t: command N for slot S` lines
looked like the picture's tick, but they aren't. N is each player's own command count: it restarts at 1 when they reconnect,
stops while they lag, and sits 1.5–20 s behind the picture by a different amount for each player. The client's buffer lines do
give the tick (How it times the cuts, above). Read only as each line arrives, as the agent reads them, they matched the client's
own stream-state ticks within 8 ticks. The Grey Talon owl loads the camera didn't ask for came within 0.1 s of the ultimate's
cooldown jumping in telemetry, all 8 of them. Runs whose client played at 1x throughout print no buffer lines, and none are needed
then. On the sixth run, the measured picture fell from about 6 s behind the telemetry to 99 s, while the estimate stayed at 4–27 s.

Console playback ticks and lines and a lead you set (`--lead`, `:lead`) measure the picture itself, so they override this. Enter marks
don't, and aren't taken while it holds: a mark can only be matched to a kill telemetry has already sent, so with telemetry behind,
it would match an earlier kill and give a wrong delay. `:take` still goes out. In a dry run, `observer_cut.cfg` is reset to "no
cut yet" whenever the agent holds, so numpad + can't cut to a target the director has stopped standing behind. Without a
broadcast address (the deadlock-api lookup failed) there are no `/sync` answers, and only a lobby slot is held. `:status` and the
30 s status line show the gap.

### Download-ahead

The download-ahead proxy (`relayproxy.ts`) sits between live-events and Valve's relay. The launcher gives its own live-events
container `HTTP_PROXY` (pointing at the proxy), so live-events sends its broadcast requests there. Checked November 2026:
live-events honours that setting, and Docker Desktop on Windows reaches a proxy on the PC's 127.0.0.1 as `host.docker.internal`.
Each time live-events gets fragment n, the proxy starts downloading n+1 to n+3, so the next ones are already here or on their way
when live-events asks for them. On a `/sync` answer it also fetches what a new connection downloads first: the start data, the full
snapshot and the first fragments.

- It forwards only GET and HEAD for http:// addresses on Valve's broadcast hosts (`*.steamcontent.com`, `*.valve.net`), and
  listens on 127.0.0.1 only. It keeps answers Valve gave with 200, up to 64 MB in all and 10 minutes each.
- At the live edge, a fragment Valve doesn't have yet (404) marks the edge for 10 s. Near it the proxy tries only one fragment
  ahead, and not again within 2 s of a 404. live-events' own requests go to the relay unless the answer is here or on its way, so
  its own waiting and retrying are unchanged.
- It downloads only while the launcher (or `observer ahead`) runs. Its container has no restart policy, so after a restart of
  Docker it stays stopped until the launcher starts it again. `docker stop dbd-observer-live-events-ahead-3002` stops it by hand.

The spectator's 30 s status line and `:status` show how it goes ("downloaded ahead 11/19 fragments in the last minute"). Near the
live edge most fragments can't be downloaded ahead, as Valve doesn't have them yet, so that count falls there; it's the lag that
matters.

**On a live match** (November 2026, one PC, the same Chicago relay as the `fetchtest` run above, recorded through download-ahead
from 2:25 to 6:55 of the match clock, 10 kills): live-events started 6 s behind where Valve starts a viewer (18 s behind the
newest tick), ran at 4.2× real time for its first minute, and from then on stayed 3 to 6 s behind the newest tick (one or two
fragments) and 18 to 24 s ahead of where Valve starts a viewer, at 0.98× to 1.07× real time (the broadcast's own pace). 53 of the
98 fragments it asked for were downloaded ahead, and it fetched 18 MB. Without it, on the same relay, the telemetry had fallen from
6 s to 37 s behind that tick in 4 minutes and was 48 s behind the newest tick.

With a real client (November 2026, a Watch-tab broadcast, match clock 7:24 to 33:33, so through the busy late game), the
spectator's telemetry stayed 19.8 to 23.6 s ahead of where the broadcast starts a viewer and 0.4 to 4.2 s behind the newest tick,
with about 10 to 19 of the 20 to 30 fragments asked for each minute downloaded ahead. No cut was held as "late".

### Framing, overviews and the clean feed (P3)

Items 12–14 of the camera report, built and tested on synthetic telemetry and replays only. **None of their commands has run on a
live client yet**, so all three are off by default and the numbers in `camera` (§4) are placeholders.

- **Framing (`--framing`):** Deadlock's console can't say how far the camera is zoomed, so each view is an absolute recipe:
  close view (over the shoulder) is `spec_dolly_in` sent `camera.closeSteps` (16) times, which ends at the dolly's level 0; far view
  (chase) is close view and then `spec_dolly_out` `camera.farSteps` (8) times. **Every shot is close by default:** in far view the
  camera keeps the direction it had at the cut and never turns with the player, so it ends up beside or in front of them
  (measured live, December 2026: API_FEASIBILITY.md §8). With `camera.farShots` on, the view is picked at the cut from the director's
  shot kind: POV shots are close, chase and overhead shots far, and the heroes in `camera.closeHeroes` (Grey Talon, 17, the guide's
  example) always close, since far view hides aimed-ability indicators. It rides on the cut's own console line, so a cut is still
  one line. When the director reframes the shot (its kind changes), the view changes at most once per shot, only after the shot has
  run `camera.reframeMinSec` (3 s), never while the fight's kill threat holds the pre-kill lock (`switching.lockThreat`) and never
  while the hero is dead in the picture.
- **Overview (`--overview`):** the director's first cut into a fight of `camera.overview.minHeroes` (6) heroes or more, or
  `objectiveMinHeroes` (4) at an objective under attack, opens with a free camera, at most one per `cooldownSec` (60 s), and with
  the lookahead planner only for a shot it means to hold `minPlannedSec` (6 s) or more. The line is
  `spec_goto x y z pitch yaw;spec_setang pitch yaw`: guides disagree on whether `spec_goto` applies its angles, and
  `spec_setang` aims the camera either way. It aims at the fight's core, not its centre: the most of its heroes within
  `coreRadius` (700 units) of one of them (both sides counting a little more), since a fight the engagement rules chained
  together can spread 2000 units or more with nobody in the middle. The camera is `distMin` + `distPerSpread` × the core's
  spread from the core's centre (600–1100 units), looking down at `pitch` (60°). Its yaw puts Amber on the left (yaw 90 when a
  side is missing) unless another of 24 directions has a clearer sight line: the agent keeps a ground map of where heroes have
  stood this match (150-unit cells, the lowest height seen), checks the sight line's ground track every 50 units out to the spot
  below the camera itself, a sample being open over a cell a hero has stood in 100 units or more below the line, and turns as
  little as it can (a 0.3 share of open line costs 180° of turn). Telemetry carries no map geometry, so a cell no hero reached is
  taken for a building.

  It opens only when all of these hold, and otherwise the cut goes to the hero as usual, with the reason printed (`no overview
  of this fight: …`): the fight is under way, not heroes still closing in; none of its core is in the Mid-Boss pit, which has a floor
  over it (the ground map keeps only the lowest floor, so it took the pit for open sky; other places with one floor over another
  aren't covered); the best sight line is open for at least
  `minOpenShare` (all) of its length; at least `minInFrame` (3) of the fight's heroes are in the picture, by a pinhole camera
  with `fov` (90°, unmeasured) across a 16:9 picture, chest height and a 10% margin; and telemetry, ahead of the picture, shows
  that fight keeping `keepInFrame` (2) or more of its heroes in the picture for at least `minHoldSec` (2 s). It is planned for as long as telemetry
  shows it staying in the picture, at most `camera.overview.maxSec` (8 s), and it ends early (`overview ends early: …`) once the
  picture's moment shows the fight over or fewer than `keepInFrame` (2) of its heroes in the picture (those in the pit don't count), or when the director
  leaves the fight. Then the camera goes back to the director's hero with `spec_player` and close or far view (close with
  `--framing` off: the free cam has to end at a known zoom). An operator take never opens one. `:overview` ignores the
  size rule, the cooldown and whether the heroes are still closing in, but not the sight line, the heroes in the picture or
  the lookahead: it says why when it refuses. The dead-hero
  hold applies to the way back too. Positions are telemetry's, in the game's units.

  **Why (December 2026):** the first live run opened 13 overviews in 16 minutes, two of them 4 s apart, from 1000–1900 units at
  37–39°, always looking across the sides; on screen they were too far out and some looked at buildings. Replayed on the
  planner's camera, the same match opens 7 with the cooldown (five recordings: 0.14–0.53 a minute, 0.4–1.0 before). With the
  ground map as it stood at each overview, the old placement's sight line ran over walked ground for a median 38–80% of its
  length per recording (0% on the short fourth one), the new one for 100% on all.

  **Why the core, the frame and the early end (the sixth run, December 2026):** on screen an overview sat for seconds over
  ground with no action, and some free cameras were inside buildings. Replayed, many overviews were of fights chained across
  2000 units or more (the camera aimed at the empty middle), or of fights that moved off before the picture reached them; the
  sight line, then sampled every 150 units, stopped short of the camera's own spot, which could sit over ground no hero had
  walked. Replayed on seven recordings (114 minutes; 205 fights pass the size rule and aren't still closing in, before the
  cooldown and planner), the rules above open 15: the sight line rules out 106 (most far below an open line, not near it),
  too few heroes in the picture 73, a fight leaving the picture within 2 s 11. They stay on air 4.5 s on average, with 2 or
  more of the fight's heroes in the picture for all of it, and 4 kills happen on air. A 3 s `minHoldSec` would open 7 (1 kill).
  The field of view, the margin and how this looks on screen are still to be checked live.
- **Clean feed (`--clean-feed`):** once the console answers, the agent asks for the current values of `citadel_hide_replay_hud`
  (the keybind hints and the selected player's name; the team bar stayed up on a live match, December 2026), `citadel_unit_status_hero_name_mode` (hero names over health
  bars, not player names), the three glow settings (`citadel_player_glow_disabled`, which is a cheat convar the guide reports works
  for a spectator; `citadel_trooper_glow_disabled`; `citadel_boss_glow_disabled`) and `engine_no_focus_sleep` (full frame rate
  while the game is in the background). After 2 s (or once all answered) it sets the clean values, and writes
  `observer_restore.cfg` in the game's cfg folder with what they were. Two of them are saved to the game's config, so they must be
  put back: the agent does that on `:quit`, Ctrl+C or the end of the match, and if it stops first, `exec observer_restore` in the
  game's console does. The client prints `name = value`, booleans as `true`/`false` (fifth and sixth runs); a value it didn't
  print goes back to the game's default, which the file marks. The file says `// state: pending` while the clean feed is on and
  `// state: put back` once the agent has put the settings back. A run that finds a pending file knows the last run stopped
  first, so where the game still shows a clean value, that run's saved value goes back instead (the sixth run read the fifth's
  leftovers as the game's own). A clean value with no pending file is taken as the player's own: the fifth run read
  `citadel_boss_glow_disabled true` before it had changed anything. A file without the state line is from an older version and
  isn't used. It never changes these while the camera may be in free cam (an overview and until the next cut to a hero),
  since a forum report says HUD changes in free cam often crash the game; if the run ends then, it says to `exec observer_restore`
  once the camera follows a hero. `citadel_hud_visible 0` from the same guide isn't part of it: it hides the whole HUD (**Hide game display**, under Stream overlay).

**Live test, in this order** (the report's open questions 4 and 5). Each step only goes on if the one before worked.

1. With no P3 option, once the agent drives: `:frame close`, then `:frame far`. Does the zoom change, and how far do 8 steps of
   `spec_dolly_out` go (set `camera.farSteps`)? Then wait for the next cut: does `spec_player` keep the zoom or reset it?
2. `--framing`: does each cut land at the right zoom? If the zoom on the cut's line is lost (applied before the switch), set
   `camera.afterCutMs` to 300 in a profile, which sends it as its own line 300 ms later.
3. During a big fight, `:overview`: does the camera go above it, with the fight's core in the picture and nothing in the way?
   Are the heroes the log line counts in the picture actually in it (that checks `fov`)? After the planned time, or when the
   fight leaves the picture or the director leaves the fight, does `spec_player` bring it back to a hero, and at which zoom? If it
   doesn't come back, `:pause` and take the camera by hand, and leave `--overview` off.
4. `--overview`, then `--clean-feed`: check the HUD, glows and names, the values in `observer_restore.cfg` (and what the client
   printed for them, in the console log), and that they come back at `:quit`.

### When it holds

The agent sends nothing, and whoever is at the keyboard keeps the camera, while any of these is true. It prints why.

| Hold | Why |
|---|---|
| `operator` | You typed `:pause` (`:resume` hands it back) |
| `link` | The console hasn't answered the agent's `echo` check, or refused the camera command. The check repeats every 10 s, so a hung game stops it |
| `telemetry` / `director` | No telemetry yet, or it stopped (the director suspends) |
| `stalled` | The client printed a playback error or stopped its stream (`Stream State … -> Stop`), or its playback ticks stopped (`:resume`, or the client's next playback line, once the picture moves again). For 30 s after the observer's own `playcast` it says the broadcast is loading instead, and clears by itself |
| `sync` | The picture delay is unknown. With the estimate above there always is one, so a normal run no longer holds for this |
| `late` | Telemetry is behind the picture: the measured delay says it arrives more than 3 s after the picture, the broadcast's `/sync` shows it behind where viewers start, or the client watches from a lobby spectator slot (above) |
| `target` | Telemetry hasn't sent the hero's slot (or name) yet, or the slot plus the offset has no place on the top bar (1–12). Or the hero is dead in the picture: within 1 s of the picture's moment (3 s for an estimate you corrected, or while the client may be standing still after a slow buffer line). With only an estimated delay, dead at any moment from 30 s before the estimated picture to 20 s after it, and the planner picks among the other heroes: replaying the four recorded runs with a measured picture on the estimate alone, the old 3 s let 16 cuts through to a hero dead on screen, this lets 1 (where the picture had drifted over a minute), for about a fifth fewer cuts. On the measured delay both let none. With no picture time yet, they must have been alive for the last minute or so of telemetry. Deadlock crashed all three times a camera command named a hero dead in the picture (Tested so far), so this holds an operator `:take` with `:stay on` too, until the respawn (without it the director carries on meanwhile, below), and the hero sent again when another hold ends |
| `roster` | The opening roster is still being checked for this PC's Steam accounts (above). Blocks `:take` and the keyboard too |

An operator `:take` only needs the console (and the roster check), and its hero alive (`target` above): it names a hero, so it
goes out at once even before the delay is known.

**A take or a lock, and deaths** (December 2026). `:take` and `:lock` keep one hero on camera: the planner and the director leave them
alone. (Before this, the planner ignored the lock: 66 cuts after it in a 12-minute test on a recording.) When that hero dies in the
picture, the camera shows the death for `switching.deathHoldSec` (2 s), then the director has it until they respawn, and it goes
back by itself. In the same test that left 11.5 s of 741 on a dead hero instead of 62 to 67 s. `:stay on` (the control room's **Stay when
dead**) keeps the camera on them throughout, until the take or lock ends. It stays too while the cuts are held, since
there is nothing to time a cut on. The camera is never sent to a hero dead in the picture either way.

### Without a console: the numpad

Without a console (Deadlock started without `-insecure`, for one), a person makes the cuts. `npm run observer -- keybinds --write` (or `observer start` when you
pick the dry run) writes three files into Deadlock's `game/citadel/cfg` folder, never replacing ones it didn't write:

- `observer.cfg`: binds numpad 1–9 to the top bar's heroes 1–9 (`citadel_spectate_topbar_player 1`–`9`), numpad 0 to 10, . to 11
  and Enter to 12, and numpad + to `exec observer_cut`. Type `exec observer` in the game's console once; the binds stay in the key
  settings (Steam Cloud syncs them).
- `observer_off.cfg`: `exec observer_off` removes those binds.
- `observer_cut.cfg`: the director's latest cut. A dry run rewrites it whole on each cut (a temporary file renamed over it), and
  resets it to "no cut yet" when a run starts and ends.

Each printed cut then names the key: `DRY RUN, not sent: citadel_spectate_topbar_player 7   → press numpad + (or numpad 7)`.
Numpad + always makes the latest cut, so the person needn't read the number, and it also works with `entity` and `name` targeting
(with the default `entity` targeting a cut names only numpad +, since the numpad 1–12 binds are top bar places).
The key names come from Deadlock's own `inputsystem.dll`.

**Checking the top bar order with the keys:** in a dry run, type `:roster` to list each hero's entity index and `player_slot`,
then press numpad 1 to Enter in the game and note who each shows. If numpad n shows the hero with slot n, `--target topbar`
works; if it's always one off, `:target topbar` with `:offset 1` or `:offset -1`. Otherwise keep the default `entity` (or `name`)
with the cut key, numpad +. **Unverified until tried in the game:** that `exec` reads the file again on each press (a community tool,
gustavijavi/deadlock-director, reports it does), and which of `KP_DEL`/`KP_DECIMAL` is the numpad's ".". The picture delay in a
dry run is assumed 0 s unless `--lead` or the settings give one, so cuts print as soon as the telemetry has them, and the check
for telemetry behind the picture (above) still holds them.

Pressing numpad + from a program (Windows `SendInput` to the focused game) would make this automatic. It isn't built: Steam's
Subscriber Agreement has an automation clause (section 4.C) against scripts, bots and macros, and Valve hasn't said whether a
spectator tool is fine. That's for the observer account's owner to decide.

### Keys

Type, then Enter: Enter alone or `:mark` (kill on screen), `:pause`, `:resume`, `:take <slot|name|hero|#entity>`, `:release`, `:lock`, `:unlock`,
`:stay on|off` (a taken or locked hero who dies: stay on them, or let the director step in), `:cuts late|early|reset` (How it times the cuts),
`:cue <fight>|off` (follow a coming fight; the control room below lists them),
`:clip [title]`, `:clips`, `:clips auto on|off`, `:replay <n>|last [slow|fight]`, `:replay back|setup`, `:reel add|remove|up|down <n>`, `:reel top [n]`, `:reel all|clear|play [slow]` and `:scene <name>` (OBS, below),
`:lead <sec|auto>`, `:offset <n>` and `:target entity|topbar|name` (when the camera shows a different player than the one named ON AIR),
`:watch broadcast|lobby` (where the picture comes from), `:frame close|far` (zoom on the hero on air now; works without
`--framing`, for the live test), `:overview` (a free camera above the director's fight now, then back as above; works without
`--overview`, and says why when no spot frames the fight), `:cleanfeed on|off`, `:status`, `:roster`, `:playcast` (also makes the picture the
broadcast), `!<console command>`, `:help`, `:quit`. Closing the input doesn't stop it, so it
can run unattended; `:quit` or Ctrl+C does.

### Control API (`--control <port>`)

The first piece of the broadcast tools (a control room, a phone remote, overlays): one way in for every screen, built on the
commands above, so a screen can do what the terminal does and nothing the agent doesn't already guard. `--control 3131` (or
`"controlPort": 3131` in the launcher's settings) starts a small HTTP server in the spectator, `control.ts`, with Node's own
`http` and no new dependency. Without it nothing listens, as before. With the launcher and the desktop app the server
belongs to the whole start (`room.ts`): each match plugs into it, and between matches the page, the overlay, the match
setup and the scenes go on working. Remote access and the log lines still end with their match.

- **Local by default.** It listens on `127.0.0.1` and answers only requests that name it (`127.0.0.1:<port>` or
  `localhost:<port>`, against DNS rebinding) and carry `Authorization: Bearer <token>`. The spectator prints the token at
  the start; it is new each run, and the launcher keeps one for all the matches it follows, so a screen reconnects without
  a new one. A request from another site's page (its `Origin`) is refused, and there are no CORS headers, so a web page
  can't drive the camera through the browser. The API carries telemetry ahead of the picture (who the director wants next,
  the run's log), which must stay with the staff. The optional phone listener below uses separate credentials.
- `GET /api/state`: JSON. Always `stage` (the scene on stream and the seconds left). Between matches only `idle` besides, and `obs` while the last match's clips are kept (Reel, below). While the
  roster is being checked, only `{ gate }`, as the terminal shows. Then: the hold and
  pause, the hero on air, the director's mode, action, reason and the hero it wants, the picture (where it comes from, the
  delay and where it came from, the game time it shows, the newest telemetry), the console's state, counts of cuts, queued
  decisions, framing lines and overviews, the clean feed's state, the targeting, and the roster (entity index, slot, name,
  hero, team). For the control room: the operator's take (`manual`) and lock, the heroes in the newest telemetry (`heroes`:
  alive, when they died, health, net worth, ultimate ready), who is dead at the picture's moment (`picture.dead`), the
  coming fights (`upcoming`, below) and the cue.
- `POST /api/command` with JSON `{"line": ":take 3"}`: one line in the terminal's language (Keys, above), at most 200
  characters. The answer is `{"replies": [...]}`, everything the run printed while it ran; the terminal also shows the line,
  as `control API: :take 3`. `:status`, `:roster` and `:help` answer the asker only. Not taken: raw console commands (`!`),
  which only the terminal sends, and an empty line (use `:mark` for a kill on screen).
- `GET /api/events`: server-sent events, `state` (the snapshot above) every second and `log` (`{at, line}`) for each line
  the run prints. Send the token as a header: read it with `fetch`, not `EventSource`, which can't send one. At most 8 at once.
- `GET /overlay` (with its files), `GET /api/overlay` and `GET /api/overlay/show`: the stream overlay (below), with its own key.
- `GET /caster` (with its files) and `GET /api/caster`: the caster page (below), with a key of its own that opens nothing else. `GET /api/caster/link` gives its links,
  with the control token and on this PC only: `url`, `internet` (null when that is off) and `wifi`.
- `GET /icon/<id>`: an ability's or item's icon for the overlay, without a key, this PC only. `GET /map`: the minimap's picture, the same way.
- `GET` and `POST /api/show`: the match setup for the overlay (below), this PC only.
- `GET /api/game`: the setup, the match-up's players (`lineup`) and the match last shown (`seen`: its score at the picture, whether it has
  ended there, and who won when that's known). `POST` with `{"winner": "amber"|"sapphire", "time", "stats"}` adds a finished game (`time` in
  seconds; `stats` true: with the players' numbers), `{"remove": 0}` takes one off the list and `{"turn": 0}` gives it to the other team. This PC only.
- `GET /api/report?game=0`: one game of that list with its story and builds, for the match report (below); without `game`, the match last shown. This PC only.
- `GET /api/renders`: every playable hero with their file in the folder of hero pictures, and the files no hero has. `POST /api/renders/<hero id>` with a PNG, WebP or JPEG as the
  body (12 MB at most) adds one; 409 when the hero has one, unless `?replace=1`. `POST /api/renders/<hero id>/remove` takes it off and `POST /api/renders/open` opens the folder. This PC only.
- `POST /api/scene` with `{"scene": "live"|"soon"|"casters"|"matchup"|"key"|"break"|"result"|"story"|"mvp"|"winner", "seconds", "event", "round"}`: puts a scene on stream (below), this PC only. All
  but `scene` can be left out. `key` takes `"key": {"amber": 0, "sapphire": 0}` (places in `pool` of `GET /api/game`) and `mvp` takes
  `"mvp": {"side": "amber", "player": 0}` (a place in the last game's stats). `casters` takes up to four `"casters": [{"name", "role", "cam"}]`. `{"names": true}` alone shows the
  casters' names over the live match for 12 s, and `false` takes them off. `{"auto": "start"|"stop"|"hold"|"on"}` runs the automatic show, `{"auto": "go"|"skip"|"no", "scene"}` acts on
  the scene that is next (refused when another one is by now), `{"auto": "won", "side"}` says who won and `{"auto": "set", "settings"}` changes it; `stage.auto` of `GET /api/state` is how it stands. `{"strip": "lead"}` alone shows the souls lead over the live match for 20 s,
  `{"strip": "duel", "key": {"amber": 0, "sapphire": 2}}` two players side by side (places in `pool`), and `{"strip": null}` takes either off.
- `GET /`, `/app.js`, `/style.css`, `/scenes.js`, `/scenes.css` and the page's other files: the control room page (below), without the token. It holds no data. Nothing else in its
  folder is served.
- `GET /hero/<hero id>/icon`, `/card`, `/gloat` and `/render`: a hero's portrait for the page, also without the token. An
  `<img>` can't send one, and a portrait is the same public art for everyone. `portraits.ts` fetches it from
  deadlock-api (`GET /v1/assets/heroes`, then the image) the first time a screen asks, and keeps it in memory for the run.
  - `icon` is `icon_image_small`, a 128×128 face; `card` is `icon_hero_card`, the 280×380 card portrait; `gloat` is
    `hero_card_gloat`, the same size, the hero celebrating. All 42 playable heroes have both, with a clear background (checked
    2026-12-28). WebP when offered.
  - `render` is a large picture from the folder `observer-renders` (**Hero renders** below); 404 when it has none.
  - Only raster images (WebP, PNG, JPEG) over https, at most 1 MB: an SVG from this server's address could run script.
  - Nothing is fetched until a screen asks. A failure is kept for a minute, then tried again; until then the answer is
    404 and the page shows the hero's letters.
  - No artwork is stored in the repository, and none is written to disk.

```powershell
$h = @{ Authorization = 'Bearer <token>' }
Invoke-RestMethod http://127.0.0.1:3131/api/state -Headers $h
Invoke-RestMethod http://127.0.0.1:3131/api/command -Method Post -Headers $h -ContentType 'application/json' -Body '{"line": ":take 3"}'
```

- `POST /api/obs` with `{"address": "127.0.0.1:4455", "password": "…"}` connects OBS, and `{"address": null}` disconnects it
  (next section). Only the PC's own address takes it, never a remote guest. An empty password keeps the one already set for that
  address. The state's `obs` has the connection, the replay buffer, the scenes, why fights aren't clipped now (`waiting`) and
  the clips, never the password, and only the name of each clip's file.

Tested with a fake session and a dry run of the synthetic match (`observer.control.test.ts`), not yet with a live client.

### OBS: fight clips and scenes

The spectator can save OBS's replay buffer after each fight the camera showed. It talks to the WebSocket server built into OBS 28
and later (`obs.ts`; what was checked is in [API_FEASIBILITY.md](API_FEASIBILITY.md) §9). **Tested with a real
OBS on a made-up match (32.2.1) and during one live match (33.0.3).**

**Set up OBS** (`obsSetup.ts`), the first step under **Set up** in the control room (also on Scenes and beside the players while OBS is missing), does the steps below for you.
Once everything is ready the control room goes on to the next step by itself. If something is left for you to do, it says what.
It works between matches too. Open OBS first, with its server on (Tools > WebSocket Server Settings > Enable WebSocket server). It then:

- connects, with the login kept from before or the port and password in this PC's own OBS settings
  (`%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json`, read only on this press and sent only to that OBS). If OBS refuses, it asks for the password;
- adds the scene **Castlock**: Deadlock (a Game Capture, or the one you have already) with the overlay over it. If one of your own scenes has the overlay, no scene is added;
  an overlay source with an old address gets the new one;
- adds the replay scene, **Observer Replay** (below);
- makes the replay buffer hold at least 45 s, never less than you had, and restarts a running one if that changed. If the buffer was turned off it is turned on, and
  **OBS then needs one restart**, because it makes the buffer only while starting;
- switches OBS to **Castlock**, unless OBS is streaming or recording.

Your other scenes and sources stay as they are, and a second press adds only what is missing. It doesn't add webcams, microphones or stream settings. For an OBS on another PC,
connect it with **Connect OBS** first; it gets the replay scene and the buffer only. Host only (`POST /api/obs/setup`). Tried with OBS 33.0.3 on 2026-12-29: one with
scenes of its own, which kept them, and an empty one, where it made everything, saved a clip after the restart and left the scene on during a recording.
**Not tried yet**: whether the new match scene shows Deadlock (the game was closed), an OBS that is streaming, and an OBS on another PC.

By hand:

1. In OBS: Tools > WebSocket Server Settings > Enable WebSocket server. Show Connect Info has the password.
2. In OBS: Settings > Output > Replay Buffer: turn it on. A clip holds up to the buffer's length, so 45 s or more suits most fights
   (OBS's default is 20 s). It starts on a video keyframe, so it can be shorter: a 20 s buffer gave clips of 14 and 15 s.
   A keyframe interval of 1 or 2 s (Settings > Output, Advanced mode) keeps it close to the full length. The spectator starts the buffer when it connects. Stopped in OBS afterwards, it stays stopped.
   A new length counts only once the buffer is stopped and started in OBS. Until then the spectator goes on with the old one, and the
   clips line says so. If the length was changed before the spectator connected, it can't tell: restart the buffer to be sure.
3. In the control room, **Set up**: **Connect OBS** under **OBS by hand, or on another PC**. Or `"obsAddress"` and `"obsPassword"` in the launcher's settings, or
   `--obs <host:port>` with the password in `OBS_PASSWORD`. OBS may be on another PC; the connection isn't encrypted, so keep it
   on your own network.

**When a clip is saved** (`clips.ts`). Telemetry runs ahead of the picture, so the moment is taken from the picture's clock (How it
times the cuts). A fight counts while the hero on air is in it, and a kill when the hero on air took part or was in that fight.
Once the picture is `plan.aftermathSec` + 1 s past the last of it, and none of its heroes falls in the next 6 s, the buffer is
saved if at least 2 kills were on camera (`"clipKills"`, `--clip-kills`). When a long fight's first kill may soon be out of the clip
(counting 8.5 s less than the buffer, for the keyframe), that part is saved and the rest can make another clip ("fight goes on").

- With only an **estimated** picture delay it waits 3 s longer, and the clip is marked "estimated timing": it can start or end a few
  seconds off. A `:mark` or measured delay fixes that.
- Nothing is saved by itself while the delay is unknown or assumed (a dry run), on a lobby spectator slot, while the camera is
  paused, or before the roster check passes. The clips line says which.
- When telemetry ends, the clock carries on for 5 s only, so unless the client's own playback lines place the picture, a fight in
  the match's last seconds can be missed. Use **Save a clip**.
- **Save a clip** (C, or `:clip [title]`) saves the buffer now, whatever is on screen. A guest with camera control can use it. Its kills
  don't make an automatic clip too.
- Titles are suggestions from the kills on camera ("Cy: 2 kills", "3v3 fight, Amber 2–1"). OBS names the files; they aren't
  renamed. Each saved clip is a line in `match-<id>-clips-<stamp>.ndjson` beside the recordings, with its title, heroes, file and
  where in the clip the fight starts.
- **Scenes:** the card's buttons and `:scene <name>` switch OBS's program scene. Host only.
- **Replays** (`instantReplay.ts`): **Set up replays** (`:replay setup`) adds one scene to OBS, **Observer Replay**, with a player and a
  REPLAY label, and changes no other scene. **Play clip** on a clip (`:replay <n>`; the newest is `:replay last`) then shows it on
  stream, without sound, and goes back to the scene before it. **Back to live match** (`:replay back`) ends it early. Host only, unless Phone replays is on; nothing plays by itself.
  - You never choose **Observer Replay** in OBS yourself. If you did, the replay goes to the last other scene first and returns there. When OBS has shown
    no other scene since Castlock connected, it asks you to choose the one with your game.
  - It starts about 3 s before the fight, or up to 8 s earlier than that, because OBS starts at a video keyframe.
  - **Fight replay: clip, then stats** above it (`:replay <n> fight`; the newest is `:replay last fight`) plays the clip, shows
    that fight's Team fight scene for 12 seconds and goes back to the live match. The scene goes on while the clip still hides the game.
    It is there for a saved clip of a fight of three kills or more, from 12 s after the fight's last kill on stream, when its
    numbers are known. The clip's own kills say which fight it is; while one of the clip's
    fights isn't over yet, it waits instead of showing an earlier one. **Back to live** ends it at any point, and during the clip
    leaves the scene out. It needs Live match on stream. Another scene put on meanwhile stays, the automatic show waits for it, and no
    clip is made of it. Host only. Tried in a real OBS on 2026-12-30 with a recorded match: clip, scene and back, also
    with Observer Replay chosen by hand before. During a live match (2026-12-31) the clip came on and Back to live ended it; the scene after
    the clip and the return by itself were not seen there.
  - **New clip** (host only): for two minutes after a fight is saved by itself, a bar over the players offers its replay, and says whether it is quiet enough for one now.
    **Not now** puts it aside; the clip stays in the list. It never plays anything by itself.
  - **Slow motion** beside it (`:replay <n> slow`) plays it at half speed. It takes twice as long, and from a 30 fps clip it shows 15 new
    pictures a second.
  - The line above the clips says whether a fight comes meanwhile ("Fight in 9 s. The newest replay takes up to 23 s, or 46 s slow.").
    It knows the same fights as the coming fights on the Live match screen, so only as far as telemetry runs ahead of the picture. It only advises, and says nothing
    with an unknown delay, a lobby slot, or once telemetry stops.
  - **Phone replays** under **Invite a helper** lets the guest with camera control use Play last and Back to live, and nothing else of
    replays. It is off at first, and again after sharing stops or the match ends.
  - Choose another scene in OBS meanwhile and that scene stays. If the clip can't be opened, the stream stays on the game. If OBS doesn't
    say the clip ended, or was closed meanwhile, it still goes back, trying until OBS answers.
  - Clips hold no replays: a fight on camera is saved before the replay takes the stream, and a fight after it is saved once the
    replay has left the replay buffer (45 s with a 45 s buffer). What happens during a replay isn't clipped. A **Save a clip** soon
    after one still holds its end, and playing that clip starts after it.
  - Not while a full-screen scene is on stream. The reel works there too.
  - **Title and transition** (`replayPage.ts`): Set up replays also adds **Observer Replay title**, a browser source over the clip. It shows
    what the replay is ("Cy: 2 kills"), its game time, the hero, half speed and the place in a reel, and a REPLAY cover wipes off when the
    replay comes on and over it before the stream goes back. Your own OBS transitions stay as they are. The page's address has the overlay's
    key. If the page doesn't answer, it is loaded again for up to 1.5 s while the stream still shows the game; then the plain REPLAY label
    shows in its place, without a transition. Switch the source off in OBS to have neither. An OBS on another PC gets the plain label.
    A scene made by an older version gets the source at its next replay.
- **Reel:** **Top plays** (`:reel top`, or `:reel top 8`) fills it with the match's five best clips: the most kills first, then fights at an
  objective, then the latest, played in the match's order. **Add to reel** on saved clips, or **Add all** (oldest first), makes a list by hand; the arrows change its order. **Play reel**
  (`:reel play`, or `:reel play slow`) plays the clips in a row, each from its fight on, then goes back to the scene before it, Break and
  the result screens included. **Back to live** ends all of it, and so does choosing another scene in OBS. Host only.
  - A second player, **Observer Replay clip 2**, is added to the replay scene with the first reel. It opens the next clip unseen while the
    last picture of the clip before it stays for about half a second. A clip that no longer opens is left out, and the log says so.
  - **After a match**, while the observer follows a client, the room keeps OBS, the clips and the reel until the next match starts. Then a
    reel still playing ends, the stream goes back, and the list is empty; the files stay. A start for one typed match ends with that match,
    so it has no reel afterwards. Nothing is kept when this PC turns out to be playing in the match.
- **Test everything** (`check.ts`), under **Set up**, looks at Deadlock's console, the picture delay, OBS, the overlay
  in OBS, the replay buffer, fight clips and the replay scene, and says how to fix what isn't ready. It changes nothing. Between matches it
  connects to OBS for a moment, and asks Deadlock's console for an `echo` unless the client is in a match or joining one: this PC might be
  playing in it. Host only (`POST /api/check`).
- The password is kept in `observer-settings.json` as typed, so don't share that file. It isn't logged, and crash reports have it removed.

Replays are tested in `observer.instantReplay.test.ts` against a made-up OBS, and on 28 December 2026 with a real OBS 33.0.3 that wasn't
streaming: ten in a row from saved clips, among them the same clip three times and a missing file, each back on the right scene; then half speed, which kept its time and went back too;
then a reel of three clips, a single replay after it, and a slow reel ended early. Not yet
tried: on a live match, while streaming, with OBS closed during one, and the label with a text source other than Windows's.
The title, the transition and the pre-show check are tested against the made-up OBS only (`observer.check.test.ts` has the check), not yet with a real one.

Tested in `observer.clips.test.ts`: the client against a made-up OBS, the timing on made-up fights, and a whole run on the synthetic match.
On 28 December 2026 also with a real OBS 32.2.1 on the same PC and a made-up fight: the password, starting the replay buffer, a clip
asked for and an automatic one, both saved as whole 1080p files with sound. Then, with the keyframe allowance and a 20 s buffer, a made-up 60 s fight was saved in two
parts, each asked for 7.5 s after its first kill, in files of 17.8 and 15.2 s; and the scene buttons switched to another scene and
back. The same day on a live match (OBS 33.0.3): with 45 s set but the buffer not restarted, two clips of 12 and 15 s missed kills, which
led to the rule on a new length above; after a restart, clips of 42 and 44 s held all three and all six kills of their fights. Not yet
with a real OBS: a refused password, reconnecting, and the message about a new length.

### Stream overlay

A transparent page for OBS with six pieces: the **team bar** (teams, heroes, kills, souls, the match clock and the souls lead) at the top, **pop-ups** under it when a team wins an objective, the **kill feed** at the top right, a **fight recap** at the top left after a fight, the **player card** (the hero on camera) at the bottom left, and the **minimap** at the bottom right.

A long team or player name gets smaller, then goes over two lines; it's cut short only when even that is too little.

In the team bar the dead are struck out, a small bar under each hero is their health, and a red diamond on one means their ultimate is ready.
A team's kills are its heroes' kills added up. The souls lead is in the colour of the team that's ahead.

When the game is paused the match clock stands still and a **Paused** sign with the time comes up under the bar. After 20 s a panel takes its place: kills in the last fight,
each team's biggest souls lead, damage to heroes, and each team's top player by damage. The panel is left out when telemetry already knows play goes on within 5 s of it.
Pop-ups go at once, the kill feed and item pop-ups after 8 s. Both signs belong to the team bar: hide it and they go too. Who paused, and when play goes on, isn't in the telemetry, so
neither is shown. Seen in a real OBS on a recorded match with a real pause, not yet during a live one.

The kill feed shows up to five kills, newest first, for 8 s of game time each: the killer, small portraits of who assisted, and the victim, each in
their team's colour. The first blood is named. "DIED" means no player is known to have got the kill. A kill shows together with its death on the bar.

The fight recap comes up by itself 12 s after the last kill of a fight of three kills or more, for 10 s of game time: who won it, how much the souls
lead moved, and for each team its kills, the heroes who were there (the ones who died struck out) and their damage. Item pop-ups go below it.

**Objectives** (`objectives.ts`). While a team has the Rejuvenator, a marker under its half of the bar shows the charges left and the time.
A pop-up in the winner's colour stays 7 s for the Rejuvenator (taken, or stolen from the team that killed the Mid-Boss), the Rift, the Soul Urn,
guardians, walkers, base guardians, shrines and the Patron; the Mid-Boss's death has no team. At most three show at once, and wins of one kind
within 10 s are counted in one. live-events doesn't say who won the first three, so all of this comes from deadlock-api's live SQL endpoint
([evidence](API_FEASIBILITY.md); the urn's winner is inferred from its payout). It opens four streams on the same public broadcast after the
roster check, and needs the broadcast's address. If it fails, the log says so and only the marker and pop-ups are missing. The camera never uses it.

The card shows the hero's portrait, the player's name (the hero's when it isn't known), level, souls, health, kills / deaths / assists, hero damage (DMG), last hits (LH), the four abilities with a
mark for each of their three upgrades, and the items, underlined by kind (orange weapon, green vitality, purple spirit). Above the items, Gun, Vitality and Spirit give what
those items cost in souls, from deadlock-api's prices, with bars measured against the highest of the three. The ultimate counts
down its cooldown and turns red when it's ready; an ability not trained yet is faded. What the telemetry doesn't have isn't there: cooldowns
of the other three abilities and of items, unspent souls, and the respawn time. Healing is left out, since what the stream's two healing
totals count is unclear.

The health bars are measured against the highest health seen since the stream last changed `max_health`, because that figure lags: in two
recordings a hero's health was above it in 23–95 % of updates, up to three times as high, and the bar would have stayed full while they were
hurt. So the bar can still be a little off, and the number is the health itself. The director still uses the reported maximum.

The minimap shows every living hero where they are at the picture's moment, ringed in their team's colour; the hero on camera is larger with
a white ring. The dead aren't on it. Under them it draws the game's own map: the streets, the three lanes, and the standing guardians, walkers,
shrines and Patrons in the teams' colours. A lane has a team's colour up to its furthest standing tower and is grey between the two, where the
game's follows the troopers. The pale dots are the neutral camps that are up, larger for stronger ones, and
the pale diamond in the middle is the Mid-Boss while it's up. The guardians in front of each base aren't in telemetry, so they aren't drawn; nor are
the urn and the rift. Both teams always show: it has no fog of war. The picture, size and lanes come from
deadlock-api ([evidence](API_FEASIBILITY.md)); without them there is no minimap. Seen in a real OBS on a live match (162273696).

Icons come from deadlock-api while the spectator runs (`portraits.ts`); none are in the repository. Without them the tiles stay dark, and
without its ability and item lists the card shows the ultimate as text and no items.

**Set up OBS** does this for you ([what it adds](#obs-fight-clips-and-scenes)). By hand:

1. Control room, **Set up**, **OBS by hand, or on another PC**: **Copy OBS link** (this PC only).
2. OBS on the same PC: add a **Browser** source, paste the link, width 1920, height 1080, above the game capture. Turn on "Refresh browser
   when scene becomes active": a source loaded before the spectator ran stays empty until it's refreshed.
3. On the **Scenes** tab, press a piece on the **On stream now** picture to hide or show it: **Team bar**, **Player card**, **Pop-ups**, **Kill feed**, **Minimap**, **Item pop-ups** and **Fight recap** each lie where they do on stream (`:overlay bar|card|popups|feed|map|items|fights on|off`, host only). The choice is kept.
4. **Hide the game's own display**, below it (`:gamehud off`; off by default, and kept as `hideGameDisplay`), hides Deadlock's own display during a match so
   it doesn't show around the overlay. The minimap, the abilities and the items go too. It comes back when you turn it off and at the end of each run.

**Teams and series** (under **Set up**; host only) sets each side's team name, logo and games won, and the series length (best of 1, 3, 5 or 7).
Nothing changes on stream until **Update stream**. **Swap sides** is for teams that change sides between games. Without a name the side's own
shows; the score boxes show from a best of 3. The score is yours: type it here, or confirm each winner under **Game result** (below), which
counts the win too. **Swap sides** moves the games already won along with their teams. **New series** clears the score and the list of games
and keeps the names and logos. A logo can be any picture the
browser opens; the page makes it a PNG of at most 256 px, and it shows at 46 px on the side's colour, so a logo with a transparent background
suits best. It's all kept in `observer-match.json` beside the settings (not committed), for the next match and start; with `spectate
--control` it lasts for the run.

**Colours and logos** (under **Set up**; host only) puts your tournament on every scene: a colour for each team, the tournament's logo and up to four sponsors' logos, with a preview
beside them. The colours replace amber and sapphire on the bar, the cards, the kill feed, the minimap and the scenes; they are in **Teams and series** too and move with their team when it
changes sides. Black text sits on them, so a dark colour is shown lighter, and two that look almost the same get a warning. Starting soon and Break show every sponsor; the other scenes,
and the badge above the player card in a live match (which can be turned off), show one at a time for 8 s. A logo that is hard to see on its background gets a light or dark plate. All of it is kept in `observer-match.json`.

**Match report** (on the **Scenes** tab; host only) makes one picture of a game to post yourself: who won and the series score, the MVP, the teams' kills, damage and souls, the souls
lead with up to three key moments, and every player's numbers and items. Choose the game and the MVP, then **Copy picture** or **Save picture** (Downloads folder). It is drawn in the
control room and sent nowhere. A game needs its players' stats for more than the result, and one confirmed with an older version has no moments or items.

**Scenes** (the **Scenes** tab; host only). A scene fills the whole page, in the same OBS source, so OBS needs no change:

| Scene | Shows |
|---|---|
| **Live match** | The game, with the pieces above |
| **Starting soon** | Both teams, the event, the round, the series length and a countdown |
| **Casters** | Up to four casters with their names and roles, a see-through space for each webcam, both teams and the score |
| **Match-up** | Both teams with their players and heroes, once a match has loaded and the picture shows it; until then the names and logos |
| **Key players** | One player of each team side by side: heroes, kills, deaths, assists, hero damage and souls, the better number brighter |
| **Break** | A countdown, both teams, their games won, the next game's number (from a best of 3; not once the series is won) and the games so far |
| **Game result** | The last game's winner, its length and the score, the winners' heroes, and each player's kills, deaths, assists, hero damage and souls |
| **Turning points** | Up to three fights or objectives that moved the souls lead most: when, who won them, the hero who did most, the souls gained and the lead before and after; below them the lead over the whole match |
| **Team fight** | One fight, chosen from a list (the newest first): the best player in it, both teams' damage over the fight with every kill on it, who used their ultimate and when, and the souls lead before, after and two minutes later |
| **Builds** | All twelve players' items, dearest first, with what they cost, how that splits into Gun, Vitality and Spirit, and each team's most bought |
| **Build against build** | Two players' items side by side, one of each team, with what they cost and how it splits |
| **Build timeline** | When one player bought each item, and their kills and hero damage since |
| **MVP** | One player of the last game: their hero's picture, kills, deaths, assists, souls, hero damage, where those stand in the game, and their part in the team's kills and damage |
| **Series winner** | The team that won the series, the score and every game's winner and length |

The left picture, **On stream now**, shows what viewers see: the scene itself, or over a live match where each piece lies. Press a scene's small
picture and it shows on the right, under **Next**. Type what it asks for below (minutes for a countdown, the event, the round), and press **Put on
stream**. For the scene already on stream that button says **Update on stream**, and **Back to live match** takes any scene off. The small pictures
are drawn from the match at most every 20 s; a lock marks a scene that has nothing to show yet, a plus one that waits for your words (press either
to read why). Only **Put on stream**, **Update on stream** and **Back to live match** change
the scene, unless you start the **automatic show** (below). A countdown that reaches zero changes nothing (it then says "Any moment now" or
"Back any moment"). **Add a minute** lengthens a running countdown. While a scene is on, the live pieces are neither shown nor sent to the page.

**Automatic show.** Press **Automatic show** on the Stream tab, then **Start show**, and the scenes follow each other by themselves (`autoShow.ts`):

| Scene | Comes on | Stays, unless you change it |
|---|---|---|
| Starting soon | When you press Start show; left out if a match is running | Until the players are on stream (countdown 10:00) |
| Match-up | Every player and hero of a new match is on stream, and its clock is at 2:00 or less | 20 s |
| Key players (off at first) | After Match-up | 12 s |
| Live match | Then, or at once when the match was joined later | The whole game |
| Game result, MVP, Turning points | 6 s after the Patron falls on stream, in the order you choose | 25, 15 and 20 s |
| Break | Then, while the series goes on | Until the next match's players are on stream (countdown 5:00) |
| Series winner | Then, instead of Break, once the series is won | It stays |

- **Hold here** stops the countdown and every change until **Carry on**. **Go now** and **Skip** are for the next scene. **Stop show** leaves the scene on stream.
- A scene you put on yourself always wins: the show waits until you press **Carry on**. **All scenes** brings the usual page back meanwhile. A countdown you lengthen doesn't stop it.
- **Ask me before each change** makes it ask instead: **Yes, show it** or **Not now**.
- The finished game is added to the series score, unless you confirmed it already. When the winner isn't known it asks **Who won?** and the live match stays. The
  MVP and key players are the ones the page suggests, unless you chose the MVP. Turning points is left out of a match without any.
- A change waits while a replay plays in OBS. If a scene can't be shown, the show holds and says why. On the other tabs a bar says what comes next.
- Lengths, order and what is on are kept in `observer-auto.json` beside the settings (not committed). The show itself is not: after a restart the scene is still there and the show is off.
- Of 16 recordings, all began with the match clock running, the earliest at 1:03, with every player and hero known within 6 s. What telemetry says
  before kickoff isn't known, so how early the match-up can show in a live match is not verified. The show has been tried on a recorded match, not a live one.

**Casters.** Type the names and roles under **Casters**; they are kept for the next match. Each webcam stays in OBS, *below* the overlay in the
source list (and above the game capture), where it shows through its space. The tab gives the size and position to type in OBS (right-click the
webcam, Transform, Edit Transform) for a 1920×1080 canvas; they change with the number of casters. The spaces are 16:9. Untick **Webcam** for
someone without one and a hero stands in. A space with nothing under it shows the game.
**Caster names**, under **Show for a moment**, shows the names over the live match, beside the player card, for 12 s; press it again to take them off sooner.

**Caster page** (`caster.ts`, `web/control/caster.html`), in the menu and under **Casters**: a page for whoever is casting, beside the game or on a tablet. **Talk about** has up to 10
facts, the most telling first: the last fight, how the lead moved in 3 minutes, a comeback, a big purchase, kills since an item, a kill streak, who keeps
killing whom, who does the most damage and with how few souls, what this game means for the series, the last game's MVP. Tick one when you have said it, and it stays away
until there is more to say. Beside them are both teams' numbers and items (press a player for their whole build) and the souls lead.
- Like the overlay it only knows what the picture has reached, so it can't spoil a fight for a caster who watches **your** picture. Someone who watches the
  public stream instead is behind it, and would read things early.
- What telemetry didn't show is left out. Joined late, streaks start after a player's next death and rivals count "since" the time watching began.
- When the game is paused a bar under the score says so, with the time. The numbers stand still until play goes on.
- The page only reads. Its key is new each time the observer starts. Casters elsewhere need sharing on, under **Invite a helper**: then the dialog has an internet or Wi-Fi link,
  which works until the room closes. Item pictures only show on the host's PC; elsewhere an item has its first letter and its colour.
- It has been tried on recorded matches, not yet during a live one.

**Souls lead** and **Head to head** show over the live match for 20 s, in the place of the player card and the map; press again to take them off
sooner. Souls lead is the graph so far, both teams' biggest leads and how often the lead changed. For Head to head you pick a player of each team
first: souls, hero damage, part in the team's kills, and kills, deaths and assists. The numbers go on with the picture. Only one of these and
the caster names shows at a time, and a full-screen scene or a new match ends them.

**Player's build** is another strip: one player's items, what they cost and how that splits, for 20 s. For it and the build scenes you pick the players;
the lists start on the hero on camera, or whoever spent most.

**How purchases are known** (`items.ts`). Telemetry gives the items each hero holds, not when they were bought, so a purchase is an item that wasn't there
in the update before. What a player had when the observer joined, or after a hole of over 5 s in the telemetry, has no time: the timeline lists it
under "Before" and the clock. An upgrade shows what it was made from. The cost is an item's full price, with the parts it was made from.
Like everything else on the overlay it is read at the picture's moment. **Item pop-ups** show purchases of 6,400 souls or more, for 7 s. They wait 4 s, since a
purchase can be undone at once (one was, after 2 s). Item names, prices and pictures come from deadlock-api; without them there are no builds. The pictures are
fetched ahead, one at a time, once an overlay asks for a match.

**How turning points are picked** (`story.ts`). It's the observer's own reading, not the game's. A fight is three kills or more, each within 15 s and 3000
units of the one before, won by the team with more kills. What it brought is the change of the lead in the next 2 minutes (or up to now, from 30 s
on), so the farm in that time counts too, and two events within 2 minutes are told once, by the larger change. Under 1.5k souls is a mark on the graph
but not a turning point, except for the fight that ended the match. The observer knows only what it has seen: joined mid-match, the graph starts there.
The first 2 s after joining, or after a hole of over 5 s in the telemetry, are left out, since an old snapshot comes first and up to 29k souls and 10
kills follow it at once (four recordings).

**What a fight's numbers count** (`fights.ts`). A fight is the same as for turning points, told from 10 s before its first kill to 4 s after its last.
Telemetry gives each hero's damage to heroes for the whole match, not where or to whom it was done, so the damage is what every hero who came within
3000 units of a kill did in that time, and can include a little done elsewhere. Souls are the whole teams', farm included. An ultimate counts as used when
its cooldown starts; one from up to 5 s before the start is shown as "Opened". The best player is the one of the winning team with the most kills, then
assists, then damage. "Two minutes later" appears once those two minutes have been on stream. The recap waits 12 s because another kill goes on with the
same fight: in 2 of 13 recorded fights one came more than 8 s after the one before. A fight whose start or end fell in a hole in the telemetry, or was
already going when the observer joined, is left out, since its score would be wrong.

**Who won** is yours to confirm, under **Game result**. Once the match has ended *on stream* the tab fills in its length, ticks the players'
stats and outlines the likely winner: the team whose attack brought the Patron down. Before that it says only that the match is still running.
Pressing **<team> won** adds the game to the list and one win to the score; **Put on stream** is a separate press. A game in the list can be given
to the other team or removed, which corrects the score too. Without a series only the last game is kept, and no score is shown. Games you
typed into the score only are counted but not listed; Break and Series winner then leave the list of games out.

**MVP** and **Key players** are your choice too. The lists start on a suggestion: the player with the largest share of their team's kills and
assists, hero damage and souls together, less their share of its deaths. It's the observer's own sum, not the game's. An MVP needs a game
in the list with its players' stats. Key players come from the match on stream, at the picture's moment, or between matches from the last
one; their numbers stay as they were when you pressed **Put on stream**.

**Hero art.** Match-up, Key players, Game result, MVP and Series winner show the heroes that were played. Game result stands the winning team in two
rows, and Series winner puts each player's name under their hero, from that team's newest game with stats. Between games, Break shows heroes of the
last winners, and Starting soon and Casters the heroes each team last played; Turning points shows the teams' heroes once that game is in the list.
These change every few seconds. Where nobody's heroes are known, they are picked at random.

**Hero renders.** The API's largest hero picture is 280×380, soft when it fills a third of the screen. For the teams, the decoration, Key players and MVP put larger
ones in a folder `observer-renders` beside the settings file: PNG, WebP or JPEG, a clear background, up to 12 MB, named after the hero (`Grey
Talon.png`, `GreyTalon.webp`) or their ID (`17.png`). They show without a restart; a hero without one keeps the API's picture. **Hero pictures** under **Set up**
(host only, `renders.ts`) does this for you: it shows which heroes have one, takes any number of dropped files, finds the hero by the file's name and asks when that isn't clear or the hero
has one already. It warns about a picture without a clear background or under 700 px tall. Replaced and removed pictures are kept in the folder's `Replaced` folder. The folder is not
committed: the art is Valve's, so check that you may use what you put there. About 1500 px tall is plenty for a 1080p stream.

**Stats as graphics.** Bars in Game result and MVP are measured against the most in that game, and in Key players against the higher of the two.
MVP's rings are the player's part in the team's kills (kills and assists) and in its hero damage.

The score is the one at the moment the Patron fell; telemetry goes on for about 40 s after it. At a match's end the picture is still behind
telemetry, so the observer goes on counting until the picture gets there. If the picture's delay isn't known, or the Patron's fall wasn't
seen, there is no likely winner. If this PC turns out to be playing in the match, nothing of it is kept.

The strip works between matches while the observer follows a client, and before the first match. A start for one typed match ends with that
match, and the control room with it. The page then keeps the scene and its countdown, and so it does when the app is closed or restarted: to
take it off with the app closed, hide the source in OBS. A scene put on in the last 6 hours is still there at the next start
(`observer-scene.json` beside the settings, not committed); after that it's Live match. Music and webcams stay in OBS.

**Numbers** are in Bahnschrift, which comes with Windows; another system shows its own font. Nothing is downloaded.

**Nothing runs ahead of the picture** (`overlay.ts`). Telemetry does, so the spectator keeps the heroes' last 5 minutes and the objective wins, and the overlay gets the
state at the game time the picture has reached, or up to 0.25 s before it. It never gets a later one.

| Picture delay | Overlay |
|---|---|
| Measured, your mark, or set by you | At the picture |
| From the client's log file, or unsure after a slow buffer line or `:cuts` | 1.5 s or 3 s later |
| Only estimated | 5 s later, with a warning in the control room: on the sixth run the picture fell to 99 s behind telemetry while the estimate stayed at 4–27 s, so it can still run ahead. A `:mark` fixes that |
| Unknown or assumed, a lobby spectator slot, a stopped picture, stopped telemetry, the roster check | Hidden; the control room says why |

The card is also hidden while the camera is paused, during an overview, and with the game's console disconnected, since whose view it is
isn't known then. It follows the spectator's own commands: a hero picked by hand in the game isn't noticed. A team's souls or kills show as "–" while
one hero's are unknown.

**The link** has its own key after `#`. It reads `/api/overlay` and nothing else: it can't send commands, change scenes or see the state or log. Remote guests
can't reach it. It stays the same across starts: the launcher keeps the key (`overlayKey`; set it to null for a new one), and the desktop app
uses port 41730 (`overlayPort`) unless `controlPort` is set. If another program has that port, the app takes a free one for that start and says so.
With `spectate --control` the key is new each run. Crash reports have the key removed.

Tested in `observer.overlay.test.ts`, `observer.items.test.ts`, `observer.fights.test.ts` and `observer.objectives.test.ts`, with whole runs on the synthetic match. The team bar, the card, the kill feed and every scene but Casters were seen in a real OBS (browser source) on a made-up match; the pop-ups, the marker, Casters, the caster names, Turning points, Souls lead and Head to head only in a browser. Everything with items (Item pop-ups, Player's build and the three build scenes) was seen in a real OBS on a recorded match, not yet during a live one. The fight recap and Team fight were seen in a real OBS on a recorded match, not yet during a live one. Turning points were worked out from three recorded
matches as well, but those recordings hold no objectives, so only fights were seen there.
**First live match** (162273696, December 2026, `playcast`, the overlay in a browser next to the game's window): on a delay measured from the client's playback
lines (28 to 30 s), pictures of both taken together showed the same clock, to the second, and the same souls, kills and dead heroes; health was within a few
points except in a fight. A Guardian pop-up came up as well. The telemetry's level is one above the game's own badge, so the card takes one off.
**The pieces sit on top of Deadlock's own display**: its team bar shows above and below ours, and its souls and items around the card.
**Hide game display** clears that with `citadel_hud_visible 0` and, for the health gauge beside the hero, `citadel_hud_hide_own_health 1`; it takes the
minimap and the ability row too. Like the clean feed it waits while the camera may be in free cam, on exit too: then the log gives the line to type. A
new start of the game also shows the display again, since neither setting is archived. The switch sets both to the game's defaults when it shows the
display, not to a value you chose yourself. The button was pressed both ways on that match and the game followed. **Not yet seen live**: the overlay inside OBS, the scenes other than Match-up, and the Rejuvenator, Rift and Soul Urn pop-ups.

### Control room

#### Remote room (phone and internet)

Under **Set up**, open **Invite a helper** on the PC and press **Create invite link** (or use your Wi-Fi only, for trusted networks).
A guest scans the QR code or opens the link from **Copy invite link**. It carries the join code after `#`, which
browsers don't send to servers, so guests only enter their name and wait. Their request appears at the top:
**Let them control** hands over the camera, **Watch only** lets them in as a viewer, **Decline** turns them away.
**More options** has the address and eight-digit code to type by hand, a new invite, and adding Wi-Fi or internet access.
Names are self-reported, not verified identities. Approve only people you expect. Up to 16 guests can join.
Approved guests see the match, logs and participant list. File paths reach them as names only, since a folder can name the
Windows user; the host's screen and the terminal keep the full paths. **Give control** lets one guest tap a hero to show them and use **Follow**,
**Auto camera**, **Stay on player**, **Stop camera**, **See whole fight** and **Kill on screen**. Other guests can request control.
The host can remove guests or take control back; a host camera command also takes control back automatically.
Existing roster, telemetry-delay and dead-player guards still apply. Overview is experimental and may clip through buildings.

Access is off by default and resets when the match or observer ends. The join code and its invite expire after 30 minutes and
locks after ten incorrect guesses; **Replace this invite** renews it without disconnecting approved guests.
Turning on the second kind of access keeps a code that is still valid. Each browser
has its own token, scoped to LAN or internet. Pending guests cannot read telemetry, logs or other people's names.
No token appears in the participant list. Remote guests cannot run host-only commands or manage access.
After 15 seconds without a heartbeat a controller loses control; inactive sessions expire after five minutes.
Pending requests expire after five minutes even if still polling. Handover invalidates commands from the old controller,
including requests still uploading. Commands are never queued for reconnection.

LAN uses a separate private-IPv4 HTTP listener. Use a trusted network because local HTTP is not encrypted;
allow private-network access if Windows asks. Guest Wi-Fi isolation can prevent connections.
Internet sharing uses the bundled, version-pinned cloudflared helper, launched only when requested, forwarding to a
separate loopback-only guest listener. The desktop administration endpoint is never forwarded. Host and Origin checks
apply before authentication; no CORS access is granted. The helper stops when sharing or the observer stops.
The link is shown only once the helper reports a connected tunnel, which needs outbound TCP port 7844.
DNS filters (Pi-hole, AdGuard) often block `trycloudflare.com`; allow it and its subdomains for the PC and guests.
**Stop the internet link only** revokes internet guests while LAN access remains; **Stop sharing** stops both.

Cloudflare Quick Tunnels are experimental: the HTTPS address changes each session and has no uptime guarantee.
No account, domain, router forwarding or guest software is required. Approved guest traffic passes through Cloudflare.
Quick Tunnels do not support SSE, so remote screens poll once a second; the PC retains its local SSE connection.
See [Cloudflare's documented limitations](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).
The packager downloads cloudflared 2026.12.0 from the official release and verifies its pinned SHA-256 before bundling it.
Source developers can run `node app/scripts/fetch-cloudflared.mjs` on Windows or set `OBSERVER_CLOUDFLARED` to their helper.

Tests cover approval, scoped tokens, expiry, controller handover, host takeover, revocation and tunnel teardown using
synthetic sessions. A physical phone controlling a live game still needs verification.

#### Desktop and shared controls

With `--control` the spectator also prints `Control room: http://127.0.0.1:<port>/#token=…`: open it in a browser on this PC.
The page is `web/control` (HTML, CSS and plain JavaScript: no build step, no dependency). It reads the token from the part
of the address after `#`, which a browser never sends to a server, keeps it for the tab only and takes it out of the address
bar; it asks for the token when it has none or the server refuses it. Its content security policy lets it load only its own
files and talk only to this server, and every name on it goes in as text.

A page left open while Castlock is updated loads itself again (`fresh.js`): every answer carries `X-Castlock-Pages`, a hash of the page
files, and another one than at the page's first answer means an update. The control room, the caster page, the overlay and the replay
page all do so. The control room waits while someone types or has a window open. Pages from before 0.2.4 don't have this yet.

- **Top bar**: the game time on screen, the tabs (**1 Set up**, **2 Live match** and **3 Scenes** for the host), the picture delay (yellow with "About" while
  it's only estimated), the scene on stream, what OBS is doing (press it for Set up) and **Help**. When the camera isn't driving, a coloured label
  says why (stopped, holding, disconnected). An answer to a press shows over the bar for a few seconds. The host lands on Set up while no match
  runs and on Live match while one does, and goes from the first to the second as a match opens.
- **Set up** (host): four steps from top to bottom, with what is done ticked and the next one lit: **OBS**, **Teams and series**, **Test everything**, opening a
  match. A tick for OBS between matches means it was set up or connected before, not that it is open now. Beside them, only if wanted: **Colours and logos**,
  **Hero pictures**, **Caster page**, **Invite a helper**, and **OBS by hand, or on another PC** with **Copy OBS link** and **Connect OBS**.
- **Help**: **Take the tour**; **Kill on screen** (K, `:mark`), **Too late** and **Too early** (`:cuts`) for a camera that changes at the wrong moment; what
  the camera is doing, where the delay came from, how far telemetry runs ahead, the console, the cuts; and **Log and commands**.
- **The tour** (`tour.js`): nine short steps for the host and four for a guest, each pointing at the real screen; while no match runs it draws a made-up one,
  marked "Example match". It opens by itself once per browser: for the host between matches or while OBS isn't set up, for a guest once they are in and a match runs.
  Nothing under it can be pressed. The step for OBS runs **Set up OBS** and goes on when it is done.
- **Live match, heroes** by team, from the newest telemetry: portrait, souls, ultimate ready, health. Each team's strip has its
  souls, its lead, who is alive and how many ultimates are ready. The hero on air fills with the team's colour; a label says
  On air, Next (the hero the auto camera wants) or Your pick (a take). Telemetry runs ahead of the picture, so a death still to
  come there reads "Dies in N s", and a hero dead in the picture but back in telemetry reads "Dead, back soon" (from the
  planner's slot at the picture's moment). Click a hero to take them (`:take`) until Auto camera.
- **Live match, on air**: who, for how long, who drives and why, who is next, and with a take or lock **Stay when dead** (`:stay`).
- **Live match, buttons**, each with its key: **Auto camera** (D: the director drives again; ends a take, a cue and the lock),
  **Stay on player** (L, `:lock`), **See whole fight** (O, `:overview`), **Stop camera** (P, `:pause`) and, with OBS, **Save a clip** (C, `:clip`). A lit
  button is on; pressing Stay on player or Stop camera again ends it. **Kill on screen** joins them while the delay isn't measured.
- **Live match, coming fights**: the planner's fights between the picture and the newest telemetry (`upcoming.ts`), on screen
  first, then by when they reach the picture: the sides, heroes closing in, an objective, kills ahead. The line under a face
  marks the hero **Follow this fight** shows. It (`:cue <fight>`) takes the fight's hero worth showing most (the planner's values
  where it starts) `plan.leadInSec` (3.5 s) before it reaches the picture, and hands back to the director `plan.aftermathSec`
  (2 s) after the picture last held it. A take, a release, the lock, unlock or pause end a cue, as does `:cue off`.
- **Live match, clips**: beside the players, the newest on top with its buttons, the others below, and what stops the next one. **Save fights for me** turns automatic
  clips on or off. **All clips and best-of reel** opens the whole list with the reel; on a phone that is the tab **Clips**. After a match the list stays until the next one.
  Each clip has a picture of what OBS showed at its last kill (`GetSourceScreenshot`). The pictures stay in memory for the newest 50 clips, only the host's
  page gets them (`/api/obs/clips/<n>/picture`), and without one the heroes' faces show.
- **Scenes**: what viewers see now beside what comes next, every scene as a small picture by when it's used, what can show for a
  moment over the match, and OBS's own scenes.
- **Log and commands** (Help, or `/` on any screen): the run's lines, and a box for any command above except raw console
  commands (`!`). The hero's face goes before each player a line names the way the spectator names one, `name (Hero, Team,
  slot N)`: on-air lines and `:status`, for example. The text stays as it was. A bare name gets no face, since it could match
  an ordinary word.
- **Portraits** come from `/hero/…`. The hero's letters show until a portrait loads, and stay when there is none (offline, or
  deadlock-api is down).
- **Reading and reach**: text is 14 px or more, apart from the letters inside the smallest portraits and the pictures of scenes. Colour never says
  something alone: what is on, dead, next or on air is also in words. The first Tab stop skips to the camera buttons. In a
  window under 760 px wide the heroes go in two columns, with the camera buttons and the tabs at the bottom. A screen reader
  and a real phone haven't been tried.

It shows the picture's future: a staff screen, off stream and away from the players.

Checked in a browser on a dry run of a recorded match played at game speed, with the picture 20 s behind telemetry: a cue
took its hero 3.5 s before the fight reached the picture and handed back after it, and takes, the lock, pause, Director,
the command box, the token prompt and the disconnected state worked. The portraits were checked the same way, with
deadlock-api's real images, at 1600×900, 1280×800 and phone size. The tabs and portrait cards were checked in Edge on a recorded
match with made-up fights and clips, from 1600×900 down to 320 px wide, and as a guest. Not yet with a live client. Limits: a cue shows one
hero, so the director doesn't choose shots within the fight while it runs; the hero stats are telemetry, ahead of the
picture; in follow mode the server stays up between matches, and the page says it's waiting for one.

### What it leaves behind

The telemetry (a recording, like `record`) and a console log in the probe's format. `npm run observer -- analyze <recording> --probe
<console log>` reports the picture delay over the run (G5), and `replay` reruns the director on the same match for tuning.

### Crash reports
`npm run observer -- report`, or **Crash report** in the app (it saves to Downloads and shows the file), makes one zip
(`src/observer/report.ts`): Deadlock's `console.log`, the newest crash dumps of the last two weeks, the observer's console logs, and the
app window's last five logs (`logs/app-*.log` in its data folder; ten are kept). It only reads, so it can run during a match.
Nothing is sent anywhere. Deadlock starts `console.log` afresh at every launch, so follow mode copies it to
`match-<id>-deadlock-log-<stamp>.log` beside the recordings when the game closes during a match (ten are kept).

`app.json` is never included. The API key, the OBS password, control tokens, the overlay key, invite links, Windows user names, Steam IDs and network addresses
are taken out of the logs; player names stay. Dumps are the game's memory and can't be cleaned, so the zip is for sharing privately.

### Safety

- It only uses the console the game exposes (netcon), the public delayed broadcast and live-events: no injection, no game memory.
  The numpad fallback adds cfg files in Deadlock's cfg folder, which the game runs only when a person types or presses their key.
- Its terminal shows telemetry ahead of the picture, and who is about to die. Run it only on a staff observer PC, never on the PC of
  anyone on either roster, and keep the observer account a spectator. The roster check (above) only knows the Steam accounts that
  signed in on this PC; it backs this rule up and doesn't replace it.
- It reads the game's log file and Steam's account list; it changes neither. The only files it writes in the game's folder are
  the three `observer*.cfg` files above, and `observer_restore.cfg` with `--clean-feed`. The clean feed changes console settings
  only, as the community tournament guide does, and puts them back.

### Tested so far

Unit tests (`observer.spectator.test.ts`, synthetic data) cover the sync clock, the agent's holds and timing (the broadcast
check, a lobby slot's hold, and cuts timed on the client's playback lines, made up in the real format, included), targeting, and the netcon check against local fake consoles; `observer.start.test.ts` covers the launcher with Docker, Steam and the keyboard faked.
`observer.cmd` was also run against the fake observer PC with typed answers, with and without a console. An end-to-end run against a fake observer PC (synthetic stream, fake netcon console with
a picture 4 s behind) measured the delay at 4.0 s from playback ticks, cut 1.4 to 1.5 s before each action, and had both kills on
screen. With Enter marks it held until the first mark, then covered the next kill.

`observer.follow.test.ts` covers the log reader, following the client, the roster check and why the console didn't open, with
made-up log lines in the real format. It also crashes a fake game mid-match: the spectator stops, isn't started again from the
dead game's log, and starts again once the fresh log shows the match. `observer.cmd` in follow mode ran against a fake game log and the fake observer PC: it started
the spectator for a spectated match, stopped it when the client left, never started it for a match the PC played, started it for
the next spectated match, and the keyboard answered only with the hold during the roster check. A test with a fake console checks
that the spectator never connects to it while the roster check holds, or at all when this PC plays.

`observer.relayproxy.test.ts` runs download-ahead against a fake relay on this PC: what it refuses, a run of fragments each
downloaded once and ready before live-events asks, waiting on one still downloading, the live edge (with a fake clock), what
`/sync` fetches, compressed answers kept apart, and the size limit. `observer.start.test.ts` covers the launcher making, reusing,
starting and remaking its container, and going on without download-ahead when the proxy or the container fails.

`observer.fetchtest.test.ts` runs the download test against a fake relay (which fragments, how many at once, the verdicts) and on
made-up recordings. On the real PC it read the last match's 23-minute recording in a few seconds (live-events at 1.06× real time
over its last 2 minutes, 180 s behind the newest tick) and reported that match's broadcast had ended.

On a real PC (November 2026) it found Deadlock and both Steam accounts through Steam. It read the logs of a played match and of a
private lobby match watched from a spectator slot. In that lobby match, a dry run (typed match ID) passed the roster check from
the spectator slot and cut 4 times in its first minute. A replay of the last 14.5 minutes of the same match (28:54 to the end at
43:24) made 62 switches (4.3 a minute, a median 15 s on each player) and had 29 of 32 kills in shot. Follow mode was started on
that PC as the match ended, so it hasn't followed a whole real match yet.

**Against a real client (November 2026, one PC, second account, VAC off):** Deadlock started with `-insecure -netconport 2121
-condebug` opened the console (G3, step 2 above) and played a match's broadcast from the Watch tab. `spectate --watch broadcast
--target slot` passed the roster check, verified the console, and `:take 1` sent `spec_player 1`, which moved the camera to the
hero with `player_slot` 1. Its automatic cuts stayed held the whole run: by "late" (the telemetry was 5–15 s behind the tick the
viewer started at, the download lag `fetchtest` measures; download-ahead wasn't built yet) and by "sync" (no Enter mark or `:lead`
was given). Still open: an
automatic cut on a real client, the other slots (one was tried), G4 (top bar order, for `--target topbar`), G5 (picture delay),
a spectator slot in a lobby while insecure, and following a Watch-tab match with the spectator running (the log reader handled
the real log, above). The run's `:take` also left the director in manual mode for 94% of it, so a test of automatic cuts starts
without one.

**A second run with a real client (November 2026, same PC, a Watch-tab broadcast, download-ahead on):** `observer start` ran
the spectator from match clock 7:24 to 33:33, with targeting then `spec_player <player_slot>`. Download-ahead kept the telemetry
ahead of the picture (§7, Download-ahead), so nothing was held as "late". `tv_debug 1` printed no `Tick:` playback lines in
Deadlock, so G5 stays open: the picture delay came from `:lead 33`, an estimate (inferred, not measured) from the telemetry's
~23.5 s lead over where a viewer starts plus the 9.2 s delay the client's log reports compensating for. With it, 13 automatic
cuts went out in about 2 minutes, each sent 0.7 to 1.5 s before the action reached the picture by that estimate. The first came
34.4 s late: it was the pick that had stood while the cuts were held.

The cuts showed the wrong heroes, which settled G4. The game's log names the hero model the camera loads, to the second, on each
switch: across 12 switches over 7 numbers, `spec_player n` always showed the hero whose player controller has entity index n,
and the slot numbers sent matched only where a player's entity index and `player_slot` happened to be equal (as in the first
run's `:take 1`). Targeting now uses the entity index by default. The game then crashed (an access violation, with a minidump in
`game/bin/win64`) in the same second as one `spec_player` switch. It happened once and the cause is unknown; switching to that
hero by hand from the top bar would show whether the switch itself is the trigger. After the crash, follow mode kept the
spectator running, waiting on the console, instead of stopping it: the log just stopped, with no shutdown line, so it still
showed the match. Follow mode now also checks `deadlock.exe` every 5 s during a run and stops the spectator within about 5 s of
the game exiting (tested with a fake game only).

**A third run (December 2026, same PC, a Watch-tab broadcast, download-ahead on, entity targeting):** follow mode started the
spectator at match clock 17:13. The picture delay was the estimate (28–30 s; G5 stays open), and 26 automatic cuts went out over
4.5 minutes, each 0.2 to 1.5 s before the action reached the picture by that estimate. Over that stretch the replay report had 13 kills, all with
the victim's fight on camera, and 47 % / 53 % screen time for the two teams. Then Deadlock crashed again: an access violation with a
minidump, 43 ms after a `spec_player`, as in the second run (43 ms there too).

Both crashes have the same shape. Over the two runs, 39 camera commands went out, and exactly 2 named a hero who was dead in the
picture (the hero's controller on its observer pawn). Both were the run's last command, and the game exited 43 ms after each; none
of the other 37 crashed it. In the second run, slot targeting sent a number that was a dead hero's entity index. In the third, the
world model took positive health on a dead pawn, 3.2 s after the death, for a respawn (§2, Alive). It treated the hero as alive
for 55 s, and 50 s later the director cut to that hero, 6 s before the real respawn. **Inferred, not proven:** that a camera command
naming a dead hero crashes Deadlock (2 of 2). Two fixes followed. The world model keeps a hero dead until the controller is back on the hero pawn. The agent also holds any cut, an operator take
included, while its hero is dead in the picture (`target`, When it holds). Replays of the four recordings make no cut onto a dead
hero now (one before, in the third run's). Neither had been tried on a live client then.

**A fourth run (December 2026, same PC, a private lobby match):** the observer client took the lobby's spectator slot, and the
match server refused it at once (`NETWORK_DISCONNECT_KICKED_INSECURECLIENT`, step 2 above), and again at each rejoin after
Deadlock restarted. A private lobby match does have a broadcast: loaded from the Watch tab, it played, and follow mode started
the spectator for it (roster check passed, console verified). Telemetry stayed 20–24 s ahead of where the broadcast starts a
viewer, so the lookahead planner cut: 38 cuts in the first 5 minutes, nearly all `planned`, each sent 0.1–0.5 s after its slot
reached the picture by the estimated delay (28–32 s; G5 stays open). That is the planner's 0.5 s slots: it plans the lead-in
itself (`leadInSec`), so it adds no anticipation. The dead-hero hold held one cut until the respawn, and the game didn't crash
over those minutes. Its report over 7.3 minutes of play (untuned profile): 34 switches (4.6/min), median hold 8.3 s, no shot of
30 s or more, the victim or killer on camera for 8 of 12 kills and the victim's fight for 11. The match was then paused for
2.6 minutes, with the camera held, until Deadlock was closed; the run stopped cleanly. Follow mode now loads the broadcast itself
after such a refusal (Following the client).

**A fifth run (December 2026, same PC, a match from the Watch tab), the first with P3 on:** framing, overview and clean feed, from
this repository. Follow mode started the spectator when the client loaded the broadcast; roster check passed, console verified,
clean feed on. Docker Desktop stopped about two minutes after Deadlock started (its log shows no reason), so the first try got no
telemetry; with Docker and the download-ahead container started again, a second try ran for 16 minutes (game time 2:04–18:20):
100 cuts and 13 overviews, every cut with close view (10 then far view), each 0–0.5 s after its slot reached the picture by the
estimated delay (28–31 s). No console errors and no crash; Deadlock was then closed, before the clean feed could be put back
(`exec observer_restore`). From the console log: 112 shots, median 7.7 s, 14 under 4 s, 46 of 4–8 s. On screen the shots were too
short, the overviews too frequent, and the free camera, which `spec_goto` did move, was too far out and sometimes looked at
buildings. That led to the planner's new pacing (§2) and the overview's cooldown and placement (P3 above).

**A sixth run (December 2026, same PC, a match from the Watch tab, P3 on, the new pacing and placement):** about 15 minutes of
driving, until the crash below: 42 `spec_player` lines, each with close view (7 then far view), and 4 overviews; no console
errors. On screen the
pacing was better, but an overview sat for seconds on ground with no action and some free cameras were inside buildings; that
led to the overview rules in P3 above (the core, the heroes in the picture, the lookahead and the early end). Three other
findings:

- **The picture delay drifted far from the estimate.** Measured afterwards from the client's buffer lines (Measuring the
  picture), the picture fell from about 6 s behind the telemetry to 99 s, while the estimate the cuts were timed on stayed
  between 4 and 27 s. The client slowed its playback (its log shows the rate down to 0.20) as its fragment downloads fell
  behind. live-events was slow too: the network to the relay ran below real time. So most cuts later in the run reached the
  picture long before their action. The console's `CSVCMsg_UserCommands_t: command N` lines first looked like the measurement,
  but N turned out to be each player's own command count, not the tick. The agent now times its cuts on the buffer lines.
- **Deadlock crashed again** (an access violation with a minidump), 46 ms after `spec_player 5;spec_dolly_in…`, as in the
  second and third runs (43 ms). By the estimate, and by the command counts, the hero (Bebop) was alive at the picture's
  moment. By the measured picture he had been dead for 6.9 s (killed at tick 82765, on his observer pawn from 83020; the picture
  was at 83206). That is the same shape as the other two crashes. Over the cuts the measured clock can place (the second,
  fourth and sixth runs, 79 cuts), only the two that crashed named a hero dead in the picture. **Still inferred** (3 crashes of
  3), not proven, and the minidump isn't analysed yet.
- **The clean feed read leftovers as "before".** The fifth run had ended without putting the clean feed back, so this run read
  `citadel_unit_status_hero_name_mode 1` and `engine_no_focus_sleep 0` as the values to restore, and `observer_restore.cfg`
  holds them. (`citadel_boss_glow_disabled true` was no leftover: the fifth run read it so before changing anything.) The clean
  feed now keeps a run's saved values when it stopped first (P3 above), and ignores the file this run wrote, which has no state
  line. The two values have to be put back by hand once, in the game's console:
  `citadel_unit_status_hero_name_mode 0; engine_no_focus_sleep 20`.

Still open: G5 on a live client. The measured picture delay from the client's playback lines is built and checked on recordings
only; the stand-still after a slow line is inferred from 7 cases. Also open: the top bar order (for `--target topbar`), a whole
match with the dead-hero hold, proof of what causes the crashes, and how the new overview rules look on screen.
Settled: an `-insecure` client can't use a lobby's spectator slot (the fourth run).

---

## 8. Not built yet

| Piece | Depends on |
|---|---|
| Automatic cuts on a real client | 26 went out with entity targeting on a Watch-tab broadcast (December 2026), until a cut to a dead hero crashed the game (§7, Tested so far; fixed, not yet run live). Still needs a live run with the dead-hero hold and the measured picture delay (G5: built from the client's playback lines, checked on recordings only; §7, How it times the cuts) |
| The lookahead planner on a real client (on by default since December 2026) | Automatic cuts proven live first, with the measured picture delay (G5, as above): its cuts are timed on it, like the director's. Check that the cuts land with the kills' build-up, as on the replays (§5, Two fights at once) |
| Following the client through a whole real match | A run to the end of a lobby match or a Watch-tab broadcast: the third run followed a broadcast for 4.5 minutes, until the crash |
| Decision log in the database | Nothing |
| P3 framing on a real client (built, §7: `--framing`, `--overview`, `--clean-feed`, off by default) | Run live twice (fifth and sixth runs): `spec_goto` moves the free camera, `spec_player` brings it back, the clean feed's reply format is `name = value`. Still to check: the overview rules of the sixth run's fix on screen (the field of view among them), how far a dolly step goes, and the clean feed's saved values after a run that stops first (built, tested against a fake console) |
| The control room with a live client (built, §7) | A live run with `--control`: checked on a dry run of a recording only |
| The desktop app with a live client (built, §7) | A live run from the app: a live match through deadlock-api with download-ahead, following the client, the API key dialog. Checked on a dry run of a recording only; the whole app's memory over a real run isn't measured yet |
| Phone remote on a live client (built) | Optional LAN listener and pairing from the control room; tested with synthetic sessions. Still needs a physical phone through Windows Firewall during a live match |
| OBS clips in a live match (built, §7) | A live run with OBS open: that clips on a measured picture delay hold the whole fight |
| The stream overlay in a live match (team bar, player card and match setup built, §7) | Timing checked live (§7). Still open: a live run in OBS |
| Overlay fight banner | Nothing |
| Pressing the cut key from a program | Steam's automation clause (Subscriber Agreement 4.C); the observer account owner's decision |
| Joining a match automatically with a bot account | Steam and game coordinator automation; not planned |

## Files

`src/observer/` — `frames.ts`, `engagements.ts`, `scoring.ts`, `director.ts`, `planner.ts`, `camera.ts`, `profiles.ts`, `metrics.ts`,
`run.ts`, `replay.ts`, `service.ts`, `access.ts`, the spectator agent's `netcon.ts`, `sync.ts`, `agent.ts`, `framing.ts`, `spectate.ts`, its control
API `control.ts` with `upcoming.ts` for the coming fights and the cue (the control room page is `web/control`), `obs.ts` and `clips.ts` for OBS, `caster.ts` for the caster page, `overlay.ts` for the stream overlay (its page is there too, and the scenes' drawing, `scenes.js`), `room.ts` for what stays up between matches, `story.ts` for the turning points, `fights.ts` for the fights, `show.ts` for its match setup, `renders.ts` for the hero pictures, and its
launcher `start.ts` (with `gamelog.ts` for the game's log, `steam.ts` for Steam's folders and accounts, and `keybinds.ts` for the
numpad fallback), `fetchtest.ts` for the broadcast download test, `relayproxy.ts` for download-ahead, and the `replay`,
`spectate`, `start`, `keybinds`, `fetchtest` and `ahead` commands in `cli.ts`. `observer.cmd` at the repo root runs `start`, and `observer-fetchtest.cmd` runs `fetchtest`. The listener hook is in
`live/ingestor.ts` (`LiveListener`), the routes and the WebSocket topic in `app.ts`, the access rule in `auth/rbac.ts`
(`observerDenial`). Tests with synthetic, labelled fixtures in `test/observer.director.test.ts`, `observer.planner.test.ts`,
`observer.service.test.ts`, `observer.spectator.test.ts`, `observer.framing.test.ts`, `observer.start.test.ts`, `observer.follow.test.ts`,
`observer.keybinds.test.ts`, `observer.fetchtest.test.ts`, `observer.relayproxy.test.ts`, `observer.control.test.ts`, `observer.clips.test.ts`, `observer.overlay.test.ts` and `observer.upcoming.test.ts`. The console is
`apps/web/src/pages/ObserverConsole.vue`.

The desktop app (§7, Desktop app) is in `app/`: the window's page in `app/ui` (`index.html`, `app.js`, `activity.js` for the
log's rows and the question cards, `style.css`), the window in `app/src-tauri` (`src/main.rs`, `tauri.conf.json`,
`capabilities/main.json`, `icons/`), the build in `app/scripts` (`package.mjs`, `bundle-observer.mjs`, `make-icon.mjs`) and
`app/live-events` (`build.mjs`, `patch.mjs`). Its tests are in `test/app.activity.test.ts`; the observer's side
(`appDeps`, `AppMessage`, `startLiveEventsExe`) is in `start.ts` and the `start --app` command in `cli.ts`.
