# Spectating several fights, dead heroes and split view

_Researched 2026-12-14 on v0.1.3 (`e9947a1`). Research only: no code was changed._

_Later the same day, the first three improvements of [section 6](#6-ranked-improvements) were built: the picture delay from the client's log with a "measured" or "estimated" label and timing corrections, takes and locks that hold and step aside on a death, and `fightKillShare` 0.5. The text and code references below describe the app before that; [OBSERVER.md](../OBSERVER.md) describes it now._

Labels used below:

- **Verified**: read in the code, or measured on recordings of real matches.
- **Inferred**: follows from the evidence but hasn't been shown directly.
- **Live test**: needs a real Deadlock client. The list is in [section 8](#8-live-tests-to-run).

## 1. Short answer

**Fix the timing first, not the fight picking.** On recordings the planner already shows 95% of kills in the fight on camera, and it leaves a dead hero after about 2 seconds. Live, it can be far worse when the app has the wrong idea of how far the picture is behind telemetry. With the same planner on the same three real runs:

| Picture delay taken from | Time on dead heroes | Kills with the victim or killer on camera |
|---|---|---|
| The client's own playback lines (measured) | 96 of 2,639 s (3.6%) | 67 of 98 (68%) |
| The app's estimate | 254 of 2,639 s (9.6%) | 35 of 98 (36%) |

The client doesn't always print those lines. In three of the six live runs with automatic cuts it printed none that could be used, so the whole run was timed on the estimate.

| Question | Answer |
|---|---|
| Several fights at once | The planner misses 18 of 369 kills, and 16 of those come within 5 s of a kill it did show. One camera is close to its limit there. The larger loss is inside fights: in 104 kills the camera was on a bystander. One setting recovers about half of those |
| Dead heroes | About 2 s per death is intended. The waste comes from wrong timing, from a take that stays on a hero who dies, and from **Lock, which doesn't work while the planner is driving** (a bug found here) |
| Split view | One client can't do it, as far as we found. It needs a second client, best on a second PC. It would pay off about once every 4 minutes for 10 s, so it's an optional extra |

**Top pick:** a small "spend less time on the wrong hero" release: reliable picture timing, the Lock and dead-take fix, and the `fightKillShare` change. All three work on one PC with no extra account.

## 2. What was measured

Eleven recordings (nine matches, one of them in two pieces, and one broadcast check): 136 minutes of unpaused play and 369 kills. They were replayed with the default profile, using the same `ShadowRun` and `planReplay` code as the `replay` command. One recording was checked against `replay --plan 20` and gave the same figures. One duplicate recording and one 2-minute piece without kills were left out.

Seven runs also have the client's console log. For those, the commands really sent were compared with the picture, and today's agent was run again with the same arrival times.

Limits:

- The replays assume the picture delay is known exactly and is 20 s. Live it isn't.
- "In the fight on camera" means the same group of heroes, not that the kill was visible. Telemetry has no map geometry or view direction.
- Nobody has judged these shots by eye. Every profile number is still an untuned placeholder.
- The settings in section 6 were tried on the same recordings they are reported on.
- The synthetic fixture (`test/fixtures/observerSynthetic.ts`) is one 15-second scene with four heroes and one kill. It can prove rules, such as "Lock holds", but says nothing about match statistics.

### Baseline

| Measure | Reactive director | Planner, 20 s ahead |
|---|---|---|
| Kills in the fight on camera | 343 of 369 (93%) | 351 of 369 (95%) |
| Victim or killer on camera | 225 (61%) | 247 (67%) |
| …or the victim within 800 units of the hero shown | 75% | 82% |
| Kills in the shot with under 3 s of lead-in | 101 | 25 |
| Cuts onto a hero who dies within 2 s | 45 | 0 |
| Fights with a kill never shown | 8 of 178 | 8 of 177 |
| Time on dead heroes | 342 s (4.2%) | 282 s (3.5%) |
| Longest stay on one dead hero | 2.1 s | 2.6 s |
| On a live hero outside every fight while a fight is on | 333 s | 112 s |
| Cuts a minute | 6.6 | 5.5 |
| Shots under 4 s | 117 | 2 |

The planner drives by default when telemetry is at least 6 s ahead of the picture. The reactive director is the fallback.

## 3. Several fights at once

### How it chooses now (verified)

- **Finding fights.** Nearby opposing heroes are grouped into fights ([engagements.ts](../../src/observer/engagements.ts)), and each fight gets an explainable score ([scoring.ts](../../src/observer/scoring.ts)).
- **Reactive director.** It never leaves a fight that is about to produce a kill ([director.ts:314](../../src/observer/director.ts)). It jumps early to another fight only if a kill is imminent there and the current shot is calm ([director.ts:325](../../src/observer/director.ts)). Otherwise the minimum hold applies ([director.ts:331](../../src/observer/director.ts)).
- **Planner.** Twice a second it picks the best sequence of shots over the seconds telemetry already knows ([planner.ts:176](../../src/observer/planner.ts)). A shot lasts at least 5 s unless the hero dies or leaves ([planner.ts:182](../../src/observer/planner.ts)).
- **By hand.** The control room lists coming fights, and Follow takes one when it reaches the picture and then hands the camera back ([upcoming.ts:54](../../src/observer/upcoming.ts), [upcoming.ts:133](../../src/observer/upcoming.ts)).

### How often fights overlap (verified)

- Two or more real fights are under way for **26% of play** (2,080 of 8,139 s), three or more for 6%.
- **72 of 369 kills (20%)** come within 5 s of a kill in another fight.

### Where good moments are lost (verified)

| What happened to the 369 kills (planner) | Kills |
|---|---|
| Victim or killer on camera | 247 |
| Same fight, but the camera was on someone else | 104 |
| …of those, the victim was more than 1,200 units away | 30 |
| Missed, within 5 s of another kill it showed | 16 |
| Missed with no such excuse | 2 |

**Choosing the hero inside the fight matters more than choosing the fight.** The planner pays 80% of a kill's reward for showing any other member of the fight (`fightKillShare`, [planner.ts:124](../../src/observer/planner.ts), [profiles.ts:256](../../src/observer/profiles.ts)). So it has little reason to move from a bystander to the two heroes who matter.

### What would improve it

| Idea | Result on the recordings | View |
|---|---|---|
| **Pay less for bystanders** (`fightKillShare` 0.8 → 0.5) | Victim or killer on camera 67 → 82%: higher on 10 of 11 recordings, equal on one. Team balance slipped in one match (2 two-minute windows went 65% or more to one team, from 0). Cuts a minute 5.5 → 5.6. Short lead-ins 25 → 33; time on dead heroes up 46 s in 136 min, as more deaths are on camera | **Do it**, after watching it |
| Pay more for any kill seen (`killSeenReward` 4 → 8) | Missed kills 18 → 10, short lead-ins 25 → 34 | Good second step |
| Use more of the lead (30 s instead of 20 s) | On-hero 67 → 70%, missed 18 → 15 | Comes free with a longer measured delay. Don't add delay for it |
| Return to an unfinished fight more freely (`pingPongCost` 4 → 0) | Missed 18 → 16, but quick back-and-forth returns 14 → 115 | No. Only 7 fights were left or joined late with an unseen kill |
| Shorter minimum shot (5 → 3 s) | Missed 18 → 13, shots under 4 s 2 → 16 | No. It brings back the choppy cutting seen live |

**Cueing the next fight** already works for an operator. For viewers, a small "fight elsewhere" label would cost nothing on camera, but it must follow the picture's clock: telemetry is ahead, and a label on telemetry time would spoil the fight.

**Spoiler check.** Paying less for bystanders uses knowledge of who will be in the kill. The killer's share of on-hero kills stays balanced (44 → 47%), so it doesn't give away who wins. It may still feel as if the camera knows too much, which only people watching can judge.

## 4. Time on dead heroes

### Intended

| Hold | Length | Where |
|---|---|---|
| Planner keeps a dead hero showable | 2 s, in 0.5 s steps, so up to 2.6 s | `aftermathSec`, [planner.ts:135](../../src/observer/planner.ts) |
| Reactive director stays on the death, then follows the killer, a teammate or the best other shot | 2 s | `deathHoldSec`, [director.ts:253](../../src/observer/director.ts) |

On recordings the planner spent 282 s on dead heroes over 138 deaths, a median of 2.2 s each. Only 32 s of that was past the intended 2 s. About 73% of the time on dead heroes fell while a fight was going on somewhere.

Valve's older SourceTV director does the same: it makes its next decision 2 s after a death ([hltvdirector.cpp](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.cpp)).

### Waste

**1. Wrong picture timing: the largest cause found (verified on three runs).** If the app thinks the picture is further behind than it is, every cut lands late and the camera sits on the body. Shifting the planned cuts shows the cost:

| Cuts land | Time on dead heroes | Kills in the fight on camera | Victim or killer on camera |
|---|---|---|---|
| 4 s early | 0.1% | 64% | 21% |
| 2 s early | 0.5% | 91% | 62% |
| On time | 3.0% | 95% | 67% |
| 2 s late | 6.7% | 92% | 66% |
| 4 s late | 10.5% | 86% | 59% |
| 8 s late | 16.6% | 68% | 44% |

(On time reads 3.0% here rather than 3.5% because this test counts in half-second steps.)

It matches the real runs:

- **Run 147518727.** The measured picture was typically 6.5 s closer than the estimate. Two deaths stayed on screen for 8.0 and 7.7 s. Today's agent with the measured delay stays 2.4 s at most.
- **Run 148478851.** The picture drifted to about 100 s behind. One dead hero stayed on camera for 38 s. Today's agent stays 3.4 s at most.

The agent already uses the client's playback lines when it gets them ([sync.ts](../../src/observer/sync.ts)). The gap is the runs without them. When playback is healthy, the client prints only its stream-start line, and in those runs the app's console log doesn't have it, probably because the app connected too late (inferred).

**2. A take on a hero who dies (verified in code, and in one simulated run).** A take never ends by itself ([director.ts:249](../../src/observer/director.ts)), and the planner is off while it lasts ([agent.ts:215](../../src/observer/agent.ts)). Deaths last a median of 29 s, and heroes are dead 12% of the time. Holding one hero for 12 minutes spent 62 of 741 s on their body (8.3%).

**3. Lock doesn't work with the planner (verified; a bug).** The check that lets the planner drive looks for a take but not for a lock ([agent.ts:215](../../src/observer/agent.ts)). With a lock set 4 minutes into a real recording, the agent still made **66 cuts**. With the planner off, Lock holds, but then it also holds through every death: 67 of 741 s (9.0%).

**4. Small or rare causes:**

- **Holds** (stopped telemetry, stalled playback) freeze the camera, dead hero or not. In the simulated runs they came to 0 to 26 s a run.
- **The dead-hero guard** stops a cut to a hero who is dead in the picture ([agent.ts:380](../../src/observer/agent.ts)). It caused no delay in the simulated runs. **Keep it**: all three crashes followed a command naming a dead hero.
- **Cooldowns and minimum holds** don't delay leaving a dead hero in either mode.
- **After a crash** recordings run on. Stays of 60 to 80 s in run 145759954 are mostly that, so they aren't counted as waste.

### Would a shorter aftermath help?

A little. Cutting it from 2 to 1.5 s saves 41 s over 136 minutes, and 1 s saves 99 s. The price is leaving almost every kill sooner. Try 1.5 s only after the timing is fixed.

## 5. Split view of two fights

### Is it worth it? (verified on recordings)

Two fights each had a kill within 8 s of the other **37 times in 141 minutes**: about once every 4 minutes, for 10 s each, or 4.5% of the match. A simulated second camera showed 13 of the 18 kills the first one missed.

Counting kills missed or more than 1,200 units away, there were 48 moments. For 43 of them, a 7 s replay would have fitted into a quiet gap within a minute, after a median wait of 10 s.

### Options

| Option | Feasible? | Needs | Sync | Effort | Risk |
|---|---|---|---|---|---|
| **A. One client, live split** | **No evidence it can.** No second-view command was found in the [observing guides](https://forums.playdeadlock.com/resources/guide-to-deadlock-esports-and-content-creation-observing-and-camera-controls.28/) or our notes (inferred) | – | – | – | – |
| **B. One client, overview of two close fights** | Partly. `--overview` exists, for one fight | Nothing extra | None | Small | Low value: it can't show distant fights |
| **C. One client, replay of what it showed** | Yes, with OBS's replay buffer | OBS | Simple | Medium | It **can't show a fight the camera missed** |
| **D. One client, rewind for the missed fight** | Unknown. `demo_gototick` is [reported for downloaded replays](https://github.com/gustavijavi/deadlock-director), not live broadcasts | Nothing extra | The main picture is lost meanwhile | Medium | High on air. Test only |
| **E. Two clients on one PC** | Uncertain. A [community workaround](https://tsfreddie.com/blog/test-steam-networking/) runs two Steam clients, undocumented by Valve | Second account with Deadlock, strong PC | As F | Large | High: performance, fragile setup, nothing to promise ordinary hosts |
| **F. Second PC, picture-in-picture in OBS** | Likely; standard broadcast practice | Second PC and account, video link to OBS | Measure each client's delay and hold back the earlier one | Large | Medium |
| **G. Second PC, short delayed replay of the second fight** | Likely | As F | **Easiest of the two-client options**: a replay needn't match to the second | Large | Medium. Needs a "Replay" label |

Notes:

- **OBS can do its part (verified in its docs).** Its [remote-control protocol](https://raw.githubusercontent.com/obsproject/obs-websocket/master/docs/generated/protocol.md) can save the replay buffer, return the file name, show or hide a source, move it and restart a clip.
- **Sync is the hard part of F.** In one run the picture delay ranged from near 0 to 100 s, so two clients can drift apart. The timing work in section 6 is needed first.
- **Accounts.** Steam's [Subscriber Agreement](https://store.steampowered.com/subscriber_agreement/) calls an account "strictly personal", and section 4.C restricts automation. That question already applies to the app; a second automated account doubles it. This is the account owner's decision.
- **Hardware.** Valve lists Deadlock's requirements as "TBD" ([store page](https://store.steampowered.com/app/1422450/Deadlock/)), so there is no official figure to size a two-client PC.

**View:** don't build split view for ordinary hosts. If the app later gets a second-PC mode, start with **G**, then **F**. Use a small inset rather than an even split, so the main fight stays readable.

### What others do

- **League of Legends (LCK).** The main observer works with a sub observer who reports other fights. The fight that started first gets the main screen, and they use picture-in-picture when there's no time to move ([interview, 2020](https://www.invenglobal.com/articles/12061/interview-meet-jonnastrong-the-main-observer-of-the-lck-an-observer-is-like-a-cameraman-plus-director)).
- **League of Legends Worlds 2026.** Observers and replay are separate jobs in the production centre ([SVG](https://www.sportsvideo.org/2026/11/16/riot-games-continues-to-blaze-the-remote-production-trail-with-league-of-legends-worlds-grand-final-at-barclays-center/)).
- **Dota 2.** In 27 professional matches, human directors cut 7.9 times a minute and caught 50% of kills. An automatic director caught 89% at 6.7 cuts a minute ([DirCast, 2026](https://arxiv.org/html/2610.31734v1)). Its definition of "caught" isn't ours, so don't compare the numbers directly.
- **Counter-Strike and other Source games.** Valve's older SourceTV director looks up to 8 s ahead, picks one event by priority, and keeps shots between 4 and 8 s ([header](https://raw.githubusercontent.com/ValveSoftware/source-sdk-2013/master/src/game/server/hltvdirector.h)). No primary source on CS2 multi-observer setups could be read.

The shared pattern: **one clear main picture, with a second person or client feeding an inset or a replay.**

## 6. Ranked improvements

| # | Change | Expected benefit | Effort | Risk | How to measure it |
|---|---|---|---|---|---|
| **1** | **Reliable picture timing.** Catch the stream-start line on every run (for example from the game's log, which follow mode already reads). Show "measured" or "estimated" clearly. Add simple "cuts are late / early" buttons | Up to: dead time 9.6 → 3.6%, on-hero kills 36 → 68% (three runs, estimate against measured) | Medium | Low to medium. Where to catch the line needs a live test | Re-run the recorded console logs with and without playback lines; compare against the measured picture |
| **2** | **Fix Lock, and let a take or lock step aside on death.** About 2 s after the death, hand the camera to the director and return at the respawn. Keep an explicit "stay here" option | Lock works. Saves most of the 8 to 9% of time on a body while one hero is held | Small | Low. The dead-hero guard must cover the return | Unit test: lock with the planner on makes no cuts. Then repeat the 12-minute take and lock runs |
| **3** | **`fightKillShare` 0.8 → 0.5** | Victim or killer on camera 67 → 82% | Tiny | Low to medium: how it feels to watch | `replay --plan 20` with a profile; on-hero share, short lead-ins, cuts a minute |
| **4** | Add better measures to the replay report: seconds on dead heroes, distance to the victim, missed kills near another kill | Makes 1 to 3 easy to track | Small | Very low | Compare with the figures here |
| **5** | `killSeenReward` 4 → 8, tried together with 3 | Missed kills 18 → 10 on its own | Tiny | Medium: more late arrivals | As 3 |
| **6** | A "fight elsewhere" label on the picture's clock | Viewers know about the second fight at no camera cost | Medium | Spoilers if it runs on telemetry time | Check that no label appears before its fight does |
| **7** | `aftermathSec` 2 → 1.5 | 41 s saved in 136 min | Tiny | Less time to take in a kill | Seconds on dead heroes; people watching |
| **8** | Second PC: replay of the missed fight (option G) | Up to 43 extra moments in 141 min | Large | Medium | Missed or distant kills that fit a quiet gap |
| **9** | Second PC: live inset (option F) | 37 overlaps of about 10 s in 141 min | Large | Medium to high | Overlaps shown, and the delay between the two pictures |

Numbers 1, 2 and 3 belong together. Do 1 before judging 3 live: with wrong timing, better choices still land on the wrong moment.

## 7. What is and isn't known

| Verified | Inferred | Needs a live client |
|---|---|---|
| The baseline, overlap and dead-hero figures above | Wrong timing is also the main cause on runs with no playback lines | Whether the stream-start line can be caught every time |
| Lock doesn't hold while the planner drives | One client can't draw two views | What the client shows by itself after the hero dies |
| The measured delay beats the estimate on three runs | A second PC would work for F and G | Whether a live broadcast can be rewound |
| The effect of each setting on the recordings | Commands naming dead heroes cause the crashes (3 of 3) | Whether the new shots look better |

The measured picture comes from the client's playback lines, checked in [API_FEASIBILITY.md §8](../API_FEASIBILITY.md). The same clock was used both to drive and to judge the "measured" rows, so small errors in that clock wouldn't show.

## 8. Live tests to run

Use the observer PC and a Watch-tab broadcast, never an account that plays in the match. Tests 1 to 3 matter most.

1. **Timing line.** Start the observer first, then open the broadcast. Does the app say the picture delay is *measured*? Repeat with the broadcast opened first.
2. **Timing by eye.** On five kills, note whether the camera arrives before the fight and how long it stays on the body. Around 2 s is right; 5 s or more means the cuts are late.
3. **Lock.** Press Lock with the director driving and wait 30 s. It is expected to cut away (the bug).
4. **Death of the watched hero.** Press Pause, so the app sends nothing, and wait for that hero to die. Does Deadlock stay on the body, move to the killer or do something else? What happens at the respawn?
5. **The new setting.** Watch 10 minutes with a profile that sets `"plan": { "fightKillShare": 0.5 }` and 10 without. Which is easier to follow? Does it ever feel as if the camera knows too much?
6. **Rewind, only off air.** On a live broadcast, look for a timeline, then try `demo_gototick` with a slightly earlier tick. Does it go back, and can it return to live?
7. **Second PC, only if you have one.** Open the same broadcast on both. How far apart are the pictures at the start and after 15 minutes?

## 9. Sources that could not be read

A DramaLock spectator guide, a Red Bull article on Dota 2 observers, PC Gamer's article on Dota 2's commentator pop-ups, and reports on two-angle broadcasts at the 2026 CS2 Singapore Major were blocked, missing or incomplete. Nothing here relies on them.
