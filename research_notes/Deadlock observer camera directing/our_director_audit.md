# Audit of our Smart Observer director: shot choice, holds, switching and team balance on real recordings

Scope and method. Code read end to end in `apps/server/src/observer/` (director, scoring, engagements, frames, profiles, run, replay,
metrics, camera, agent). The director was replayed with the unchanged project code (`ShadowRun`, the same class the live spectator
uses) on every recording in `recordings/`, through read-only scripts in the scratchpad
(`director-audit/` (temporary, not committed):
`capture.mts` dumps every director step anonymised, `analyze.mts`, `analyze2.mts` and `runs.mts` compute the numbers, `out-*.txt`
hold the outputs). Nothing in the repo was changed. Players are named by team (2 or 3), controller entity index (`cN`) and hero only.

Recordings used (game clock as replayed):

| Label | Recording | Game clock | Steps | Kills |
|---|---|---|---|---|
| A | `match-…-20261129-185736` (the Watch-tab live run) | 6:54–40:05 (33.2 min) | 18,203 | 84 |
| B | `match-…-20261128-211912` | 8:19–26:55 (18.6 min) | 10,207 | 50 |
| C | `match-…-20261128-023650` | 0:14–19:04 (18.8 min) | 10,330 | 43 |
| – | `match-…-…` and `match-…-20261128-023455` | none | 0 | 0 (no timed events; nothing to replay) |

Each replay took 17–31 s. The default profile is marked `untuned: true`: all its radii, weights and thresholds are placeholders
([profiles.ts:53-60](../../apps/server/src/observer/profiles.ts); [OBSERVER.md:12-14](../../docs/OBSERVER.md)).

Source shorthand used below: `SP` = the scratchpad folder above. Data citations point at the saved outputs, for example
A analyze (a local file, not committed).

---

## 1. How the director scores candidates and decides to switch (decision flow, file:line)

### Takeaway
The director is a pure, causal 10 Hz step function. It ranks **one candidate per fight (shot on that fight's "focus" hero) plus one per
hero outside any fight**, then applies an ordered rule ladder (suspend → manual → death-hold/kill-followup → lock/pause → dead target →
refocus → pre-kill lock → cooldown → emergency → min-hold → ambient rotate → hysteresis/confirm). Nothing in scoring or switching knows
about teams, and the current fight's own focus is never a challenger, so inside a fight the camera only changes hero on a death or when
its hero walks out.

### Cited Findings
**World model and stepping**
- Events are applied one at a time; the director steps once all events of a tick are in, before the first event of a newer tick, at most
  `stepHz` (10) times per game second — [run.ts:58-70](../../apps/server/src/observer/run.ts); `stepHz: 10` —
  [profiles.ts:61](../../apps/server/src/observer/profiles.ts).
- `WorldModel` keeps per-hero position, EMA velocity (τ 0.5 s, reset on jumps > 3000 u/s), health ratio, damage taken/dealt in windows
  that halve every 3 s, net worth, alive flag (`respawnGuardSec` 2) — [frames.ts:198-264](../../apps/server/src/observer/frames.ts),
  [profiles.ts:62](../../apps/server/src/observer/profiles.ts). Kills come from `hero_killed`, resolved pawn→controller —
  [frames.ts:282-301](../../apps/server/src/observer/frames.ts). `frame()` is a snapshot at the newest game time and drains kills
  since the last frame — [frames.ts:303-330](../../apps/server/src/observer/frames.ts).

**Engagement detection** ([engagements.ts:61-99](../../apps/server/src/observer/engagements.ts))
- Union-find over hero pairs: allies within `supportRadius` 800 are joined (line 72); opponents within `engageRadius` 1200, or within
  `fireRadius` 2200 while either has lost ≥ 5 % max HP in the damage window, are "engaged" (line 73); opponents within `threatRadius`
  3000 closing at ≥ 50 u/s with time-to-contact ≤ 6 s are joined as a threat link (lines 74-76). Only components with both teams are
  engagements (line 86); a component with no engaged pair is `imminent` (line 93). Defaults: [profiles.ts:63](../../apps/server/src/observer/profiles.ts).
- Identity across frames is greedy Jaccard overlap; an engagement that vanishes keeps its id for `engagementGraceSec` 1.5 s —
  [engagements.ts:115-142](../../apps/server/src/observer/engagements.ts).

**Engagement score** ([scoring.ts:132-173](../../apps/server/src/observer/scoring.ts), weights [profiles.ts:64-78](../../apps/server/src/observer/profiles.ts))
- `total = intensity·1 + killThreat·1.5 + size·0.5 + objective·1 + anticipation·0.8 + momentum·0.4`, with phase multipliers
  (early objective ×0.8; late objective ×1.3, size ×1.2; mid from 10 min, late from 25 min).
  - intensity = 1 − exp(−(health bars lost by members)/0.5) (lines 138-139);
  - killThreat = max over members of (1 − hpRatio) × pressure, pressure = enemies within engage radius / 2, or incoming damage when an
    enemy is within fire radius ([scoring.ts:87-94](../../apps/server/src/observer/scoring.ts), line 142);
  - size = log2(1+n)/log2(13) (line 145); objective = weighted objective damage within 2000 u (line 146, 96-113);
  - anticipation = 1 − ttc/6 for imminent fights, or 0.8 for a gank (line 147); momentum = rise of the base score over 2 s (lines 155-157).
- **Focus** (the hero the fight candidate points the camera at): highest threat, tie → highest damage dealt + taken → lowest controller;
  if no threat, a gank target (lowest controller); else most involved (damage dealt + taken, then nearest the centroid, then lowest
  controller) — [scoring.ts:159-166](../../apps/server/src/observer/scoring.ts).
- **Shot kind**: overhead when ≥ 6 heroes or spread > 2500; POV when each side ≤ 2; else chase —
  [scoring.ts:127-130](../../apps/server/src/observer/scoring.ts).
- **Ambient score** (heroes not in a fight): proximity (enemies within 3000 / 2)·0.3 + lowHealth·0.1 + carry·0.2 + objective·0.4,
  where carry is the hero's net-worth **rank** mapped 1 (richest) → 0 (poorest); sorted by score then controller —
  [scoring.ts:175-188](../../apps/server/src/observer/scoring.ts), [profiles.ts:77](../../apps/server/src/observer/profiles.ts).

**Candidates** ([director.ts:125-132](../../apps/server/src/observer/director.ts))
- One candidate per engagement, key `e:<id>`, target = its focus, score = engagement total; plus one ambient candidate `a:<controller>`
  per hero not in any fight (kind always `pov`). Each is multiplied by `1 − pingPongPenalty` (0.75) if that **hero** was left within the
  last `pingPongWindowSec` 20 s (line 128). Sorted by adjusted score, ties by `key.localeCompare` (string order) (line 132).

**Rule ladder in `step()`** ([director.ts:89-213](../../apps/server/src/observer/director.ts))
1. Stale telemetry / no active hero → `suspend` (lines 103-104).
2. Operator `take` → manual (line 157).
3. Hero on camera died → hold `deathHoldSec` 1.75 s, then cut to the **killer** (`kill-followup`) if usable (lines 120-123, 159-165).
4. Operator lock, game paused → hold (lines 166-167).
5. No shot yet → best candidate (`initial`, line 170). Current hero dead/gone → best candidate (`target-dead`/`target-lost`, lines 173-177).
6. Hero walked out of the fight being shown (and ≥ cooldown since last cut) → cut to that fight's current focus (`refocus`, line 183).
   A fight that reaches the hero on camera is adopted **without a cut** (line 185).
7. Current score = current fight total (or the hero's ambient score) + `continuityBonus` 0.2 (lines 188-190). **Challenger = best
   candidate whose key differs from the current fight's key** (line 191) — the current fight's focus can never challenge.
8. Current fight's killThreat ≥ `lockThreat` 0.6 → hold (`pre-kill-lock`, line 200).
9. < `cooldownSec` 1.5 s since the last cut → hold (line 201).
10. Challenger killThreat ≥ `emergencyThreat` 0.75 while the current base < `calmScore` 0.4 → cut (`emergency`, line 202).
11. < `minHoldSec` 5 s on a fight shot, or < `ambientMinHoldSec` 8 s on an ambient shot → hold (line 203).
12. Ambient shot held ≥ `ambientMaxHoldSec` 15 s → cut to the challenger, whatever it is (`ambient-rotate`, line 204).
13. Challenger adjusted > current × (1 + `hysteresis` 0.3) for `confirmSec` 1 s → cut (`better-shot`); else hold (lines 206-212).
- A shot-kind change on the same hero is a `reframe`, at most every `reframeHoldSec` 2.5 s (lines 192-198). Modes are derived per step
  (lines 142-154). All defaults: [profiles.ts:79-83](../../apps/server/src/observer/profiles.ts).

**What reaches the camera**
- `plannedCommands` turns only `switch` decisions into `spec_player <controller>`; shot kinds are not turned into commands —
  [camera.ts:12, 49-52](../../apps/server/src/observer/camera.ts). The agent queues only `switch` decisions
  ([agent.ts:122-126](../../apps/server/src/observer/agent.ts)), so reframes are dropped.

### Inferences
- Because the fight candidate is keyed per engagement and targets a single focus, a 3v3 fight competes as one candidate; the camera's
  hero inside that fight is whoever it entered with (or the killer after a death), not the current focus.
- With `continuityBonus` 0.2 and `hysteresis` 0.3, a fight at the median total (≈1.4, §2) can only be left for another candidate scoring
  > (1.4 + 0.2) × 1.3 ≈ 2.1, which is around the p75–p90 of fight totals measured below; fight→other-fight cuts are therefore rare.
- `emergency` can practically only interrupt ambient shots: fight totals are rarely below `calmScore` 0.4 (fight total p10 ≈ 0.5, §2).

### Gaps
- None of the radii were validated against video of the matches; whether "engagements" match what a viewer would call a fight is untested.

---

## 2. Measured pacing, team balance, hero share, kill coverage and modes on the real recordings

### Takeaway
On all three matches the director cuts about **5 times a minute** with a **~10 s median shot** and a strong cluster at 15 s (the ambient
maximum hold). Over a whole match it splits screen time nearly evenly between teams (51–58 %) and 57–59 % of its cuts change team, but
the split swings widely over short stretches: in **17 of 36 two-minute windows (47 %) one team had ≥ 65 % of the screen**, and single-team
stretches last up to 88–130 s.

### Cited Findings
**Pacing**
- Switches/min: A 5.2 (174), B 5.1 (95), C 5.0 (94) — A analyze (a local file, not committed), B analyze (a local file, not committed), C analyze (a local file, not committed).
- Shot length: A median 10.4 s, p10 3.2, p25 5.6, p75 15.1, p90 18.3, max 47.1; B median 10.2, p10 3.7, p90 22.5, max 32.3; C median 9.8,
  p10 3.8, p90 21.1, max 68.8. p75 is 15.1 s in all three (the `ambientMaxHoldSec` 15 s). Histogram A: 0–2 s 5, 2–4 s 22, 4–6 s 20,
  6–8 s 16, 8–10 s 19, 10–15 s 35, **15–20 s 45**, 20–30 s 6, 30–45 s 5, 45–60 s 2 — A analyze (a local file, not committed).
- Switch reasons: A refocus 57, kill-followup 37, better-shot 36, ambient-rotate 36, target-dead 4, emergency 3, initial 1; B refocus 31,
  better-shot 26, ambient-rotate 18, kill-followup 16, target-dead 3; C better-shot 38, refocus 29, kill-followup 15, ambient-rotate 9,
  emergency 1, target-dead 1 — A (a local file, not committed), B (a local file, not committed), C (a local file, not committed).
- Time by the reason the director gave each step: A hold 37 %, **min-hold 33 %**, cooldown 11 %, pre-kill-lock 9 %, death-hold 4 %,
  confirming 3 %, paused 2 %; B hold 35 %, min-hold 32 %, pre-kill-lock 12 %, cooldown 11 %; C hold 32 %, min-hold 29 %, cooldown 10 %,
  pre-kill-lock 9 %, paused 8 %, confirming 7 % — same sources.
- For comparison, the doc's earlier replay of a private lobby match's last 14.5 min: 62 switches, 4.3/min, median 15 s per player, 29 of
  32 kills in shot — [OBSERVER.md:580-581](../../docs/OBSERVER.md).

**Team share**
- Overall: A team 2 52 % / team 3 48 %; B 58 / 42; C 51 / 49 — same sources.
- Per 5-min window (team 2 share): A 40, 49, 47, 39, 43, **71, 70** %; B 43, 60, 58, 51, **85** % (last window 1.9 min); C **73**, 53, **27**, 52 % — same sources.
- Per 2-min window, one team ≥ 65 % (or ≤ 35 %): A 8 of 17, B 4 of 9, C 5 of 10 (17 of 36) — A analyze2 (a local file, not committed), B analyze2 (a local file, not committed), C analyze2 (a local file, not committed).
- Cuts that change team: A 103/174 (59 %), 3.1 team changes/min, mean 19.3 s between them; B 54/94 (57 %), 2.9/min, 20.7 s; C 55/93 (59 %),
  2.9/min, 20.5 s — analyze outputs above.
- Run lengths (consecutive shots on the same team): median 1 shot, p90 3 (C 2.5), max 8 in all three; run **duration** median 15.1 s (A),
  15.9 s (B), 13.2 s (C); p90 41.2 / 40.4 / 42.9 s; max **107.5 s (A, team 2 from 33:03), 88.0 s (B, team 2 from 11:34), 129.5 s
  (C, team 2 from 0:14)** — analyze outputs above.

**Hero share** (share of shown time)
- A: Baba (T3) 13 %, Bebop (T2) 13 %, Pocket (T2) 13 %, Lady Geist (T2) 12 %, Drifter (T3) 11 %, Warden (T3) 7 %, Paradox (T3) 7 %,
  Grey Talon (T2) 6 %, Sinclair (T3) 6 %, Dynamo (T2) 5 %, Vindicta (T3) 4 %, Shiv (T2) 3 %.
- B: Lady Geist (T2) 13 %, Wraith (T2) 11 %, Haze (T3) 10 %, Calico (T2) 10 %, Venator (T3) 10 %, Warden (T2) 10 %, Vyper (T3) 9 %,
  Pocket (T2) 8 %, Bebop (T3) 6 %, Lash (T2) 5 %, Abrams (T3) 4 %, Nurse Harrow (T3) 2 %.
- C: Lady Geist (T3) 12 %, Infernus (T2) 12 %, McGinnis (T3) 11 %, Bebop (T2) 10 %, Grey Talon (T2) 9 %, Abrams (T3) 9 %, Lash (T2) 8 %,
  Vindicta (T3) 7 %, Graves (T2) 7 %, Seven (T2) 5 %, Haze (T3) 5 %, Paige (T3) 5 % — analyze outputs above. Every hero was shown at
  least once; the most-shown hero gets 2.5–6.5× the least-shown.

**Kills by team** (in shot = victim or killer on camera, or victim in the fight on camera; [run.ts:90-99](../../apps/server/src/observer/run.ts))
- A: 84 kills; victim-or-killer on camera 48 (57 %), in shot 79 (94 %). Killer team 2: 40 kills, 23 on camera (58 %), 39 in shot (98 %);
  killer team 3: 44, 25 (57 %), 40 (91 %). Victim team 2: 44, 40 in shot (91 %); victim team 3: 40, 39 in shot (98 %). At the kill the
  camera was on the **victim 37 times, the killer 11**.
- B: 50 kills; on camera 24 (48 %), in shot 46 (92 %). Killer T2 28: 12 (43 %) / 27 (96 %); killer T3 20: 11 (55 %) / 17 (85 %);
  2 with no hero killer. Victim T2 20: 17 in shot (85 %); victim T3 30: 29 (97 %). Victim on camera 18, killer 6.
- C: 43 kills; on camera 21 (49 %), in shot 30 (70 %). Killer T2 23: 13 (57 %) / 17 (74 %); killer T3 18: 8 (44 %) / 12 (67 %).
  Victim T2 18: 12 in shot (67 %); victim T3 25: 18 (72 %). Victim on camera 16, killer 5 — analyze outputs above.
- Camera lead on covered kills (time on that target before the kill): median A 8.9 s (p10 1.2), B 12.2 s (p10 2.9), C 12.4 s (p10 1.4);
  covered kills with < 3 s lead: A 19/79, B 5/46, C 5/30 — analyze outputs above.

**Modes and fights**
- Time by mode: A engaged 42 %, objective 24 %, ambient 20 %, imminent 8 %, aftermath 6 %; B engaged 49 %, ambient 23 %, objective 16 %,
  imminent 7 %, aftermath 5 %; C engaged 64 %, ambient 13 %, objective 12 %, imminent 6 %, aftermath 5 %. The shot is attached to a fight
  63 % (A), 66 % (B), 75 % (C) of shown time. At least one engagement exists 73 / 81 / 87 % of the time; two or more at once 22 / 23 / 56 %
  — analyze outputs above.
- Fights lasting ≥ 3 s: A 107, 77 ever on camera (72 %); B 58, 47 (81 %); C 80, 50 (63 %). Fights with a kill: A 42 (40 shown), B 27 (26),
  C 20 (15). Camera arrival after the fight turned hot (first non-forming step): median 0.1 / 0.0 / 0.6 s, p90 8.8 / 11.7 / 21.5 s; for
  fights with a kill, p90 13.1 / 19.7 / 21.1 s — analyze2 outputs above.

**Within a fight vs between fights** (classifying each cut by the old shot's fight and the new hero's fight)
- A (174 cuts): within the same fight 82 (refocus 57, kill-followup 21, target-dead 4); ambient→fight 30; fight→ambient 18; fight→another
  fight 17; ambient→ambient 26 (23 of them ambient-rotate).
- B (95): within 42; ambient→fight 24; fight→ambient 11; fight→fight 7; ambient→ambient 10.
- C (94): within 36; ambient→fight 19; fight→ambient 9; fight→fight 25; ambient→ambient 4 — analyze outputs above.
- Cross-team share per reason: kill-followup **100 %** in all three; refocus 44 / 48 / 55 %; better-shot 50 / 62 / 45 %; ambient-rotate
  53 / 33 / 67 % — analyze outputs above.

**Recommended shot kinds (never sent)**
- A: POV 58 %, overhead 23 %, chase 19 % of shown time, 171 reframes (≈ 5.2/min); B 59 / 23 / 18 %, 103 reframes; C POV 77 %, chase 15 %,
  overhead 8 %, 59 reframes. Fight sizes most on camera in A: 1v1 179 s, 1v2 134 s, 2v2 105 s, 2v1 104 s — analyze2 outputs above.

### Inferences
- The pacing has a mechanical feel: about a quarter of shots in A end at 15–20 s because the ambient max hold expires, and a third of all
  time is spent in `min-hold`. Short cuts (< 3 s) are rare (5–8 % of shots), so jitter is not the issue; the issue is long quiet ambient
  holds and the rigid 5 s / 8 s / 15 s timers.
- Aggregate team balance looks fine, which explains why the existing metrics never flagged a problem: no metric in
  [metrics.ts:25-41](../../apps/server/src/observer/metrics.ts) measures team share or run length.
- Kill coverage "in shot" is high (90–94 % on A/B), but the camera is on the victim or killer only about half the time, and in C (two or
  more fights at once 56 % of the time) in-shot coverage drops to 70 %.

### Gaps
- Without a broadcast-quality judgement or human-labelled shot lists there is no target for "good" pacing or team split; the numbers above
  are telemetry comparisons only ([OBSERVER.md:140-141](../../docs/OBSERVER.md)).
- Recordings B and C start at 8:19 and 0:14 and end before the match end; the early-laning and end-game phases are each covered by one match only.

---

## 3. Why the camera stays on one team: hypotheses tested

### Takeaway
There is no fixed side bias in scoring, ties or entity indices. Long one-team stretches come from **structural rules that are team-blind**:
(1) inside a fight the camera never follows the focus across sides, because the current fight is excluded from the challengers;
(2) `kill-followup` always jumps to the killer and the camera then rides the killer's team for a median 13–17 s (p90 40–52 s);
(3) `ambient-rotate` picks the top candidate of either team and often stays on one team, especially when the other side is dead or pushing;
(4) nothing (score, penalty, state) tracks team screen time. Tuning the existing knobs barely changes the team pattern.

### Cited Findings
**H1: scoring favours one side (attacker/defender, stronger team) — not supported**
- No scoring or switching code reads a team except to count enemies and allies — [scoring.ts:80-94, 116-125, 132-173](../../apps/server/src/observer/scoring.ts), [director.ts:125-213](../../apps/server/src/observer/director.ts). The objective term counts any hero near a damaged objective, whatever its team — [scoring.ts:103-113](../../apps/server/src/observer/scoring.ts).
- Share of screen time on the team ahead in souls (per 2-min window): A 56 %, B 55 %, C 39 %; on the team that made more kills in the window:
  54 %, 58 %, 46 %. Correlation of team 2 screen share with team 2's souls lead: r = 0.57 (A), −0.20 (B), −0.29 (C); with team 2's share of
  kills made: 0.24, 0.45, 0.08 — A analyze2 (a local file, not committed), B (a local file, not committed), C (a local file, not committed). No consistent sign: the camera does not systematically follow the winner or the loser.

**H2: the focus picks the hero with most damage dealt (biasing the stronger team) — mostly not; it picks the hero about to die**
- Focus reason over all engagement-steps in A: kill-threat 11,623 (66 %), most-involved 3,648 (21 %), gank-target 2,367 (13 %); damage dealt
  only matters as a tie-break or in "most-involved" ([scoring.ts:160-166](../../apps/server/src/observer/scoring.ts)) — A analyze (a local file, not committed).
- At the moment of a kill the camera was on the victim 37 vs the killer 11 times (A), 18 vs 6 (B), 16 vs 5 (C) — analyze outputs (§2).

**H3: continuity / hysteresis / holds lock the camera onto one team — the holds are symmetric, but the per-fight lock is real**
- Time a challenger out-scored the current shot's raw score while the camera held: other-team challenger 314 s vs same-team 310 s (A),
  174 vs 185 s (B), 213 vs 196 s (C). Other-team challengers were held back in A by min-hold 156 s, hold (hysteresis margin) 86 s,
  confirming 42 s, cooldown 30 s — A analyze (a local file, not committed). The timers delay both teams alike.
- Inside fights: the camera is on the fight's current focus only 48 % (A), 43 % (B), 49 % (C) of fight-shot time; **the focus is on the other
  team than the camera 38 / 43 / 38 %** of that time (A 237 stretches, total 480 s). The focus changes 787 times inside fights in A
  (570 times to the other team) — about once every 2.2 s of fight time — and none of those changes can produce a cut, because the challenger
  is the best candidate with a key other than the current fight's ([director.ts:188-191](../../apps/server/src/observer/director.ts)) — same source.
- `pre-kill-lock` held the shot 9–12 % of all time (A 174 s, B 137 s, C 106 s) — same sources; it freezes the hero currently on camera
  whenever any member's kill threat ≥ 0.6 ([director.ts:200](../../apps/server/src/observer/director.ts)), even when the threatened hero
  is on the other side.

**H4: kill-followup swings to and then stays with the killer's team — supported as a driver of one-team stretches**
- Every `kill-followup` cut changed team (37/37, 16/16, 15/15). After it, the camera stayed on the killer's team for a median 16.7 s
  (p90 51.9 s) in A, 13.0 s (p90 40.0) in B, 15.0 s (p90 50.9) in C. In A, what next took the camera back to the other team was another
  kill-followup 16 times, refocus 9, better-shot 7, ambient-rotate 5 — analyze2 outputs (H1).
- Variant replay of A with `deathHoldSec: 0` (no kill-followup; the dead target is then replaced by the best candidate): cross-team cuts fall
  from 59 % to 50 % (2.7 vs 3.1 team changes/min), the longest one-team run grows to 118 s; kill coverage on camera rises to 61 % —
  A variant v1 (a local file, not committed). So kill-followup is the main source of team changes, and the camera's staying with the killer afterwards is what makes the long runs.

**H5: ambient selection is biased (carry term) — weakly**
- Carry is a net-worth rank (richest = 1) × 0.2 ([scoring.ts:182, 186](../../apps/server/src/observer/scoring.ts)). In ambient steps the top free
  candidate was decided by carry alone (no proximity or objective term) in 3,524/6,707 steps (53 %) in A, 1,315/3,494 (38 %) in B, 548/2,542
  (22 %) in C. Team 2 ambient screen share vs souls lead: r = 0.48 (A), −0.24 (B), 0.00 (C) — analyze/analyze2 outputs.
- Variant of A with `carry: 0`: team changes 57 % (vs 59 %), team 2 share 55 % (vs 52 %), longest run still 107.5 s —
  A variant v2 (a local file, not committed).
- `ambient-rotate` cuts to the best non-current candidate of any team ([director.ts:204](../../apps/server/src/observer/director.ts)); in A
  23 of its 36 cuts were ambient→ambient, only 53 % changed team (B 33 %) — analyze outputs.

**H6: ties resolved by entity index — not a team bias**
- Exact ties between the top two free ambient candidates: 97 of 16,585 steps (0.6 %) in A, 37/9,298 (0.4 %) in B, 278/8,866 (3.1 %) in C —
  analyze outputs. Candidate ties fall back to string order of keys (`'a:10' < 'a:2'`, [director.ts:132](../../apps/server/src/observer/director.ts)),
  ambient and focus ties to the lower controller ([scoring.ts:161-166, 187](../../apps/server/src/observer/scoring.ts)).
- Controller indices are not sorted by team: A team 2 = {4, 5, 8, 9, 10, 11}, team 3 = {1, 2, 3, 6, 7, 12}; B team 2 = {1, 6, 7, 9, 11, 12};
  C team 2 = {1, 2, 4, 6, 10, 15} — analyze outputs.

**H7: the ping-pong penalty works per hero, not per team**
- The penalty applies to a hero left in the last 20 s ([director.ts:128, 137](../../apps/server/src/observer/director.ts)); returning to a
  teammate of the hero just left costs nothing, so A–B–C–D on one team is unpenalised.

**What the longest runs look like (A)**
- Team 2, 107.5 s from 33:03: kill-followup to c4 (Pocket); a 3–5 v 1–2 fight forms around it and the camera holds on c4 for ~47 s
  (`hold`/`pre-kill-lock`) while the fight's focus moves between team 3 heroes (c12, c2) and team 2 heroes; team 3 is then wiped
  (0 alive at 33:50) and `ambient-rotate` cycles team 2 heroes (c10, c4, c11, c10) even after team 3 respawns (3–4 alive from 34:12),
  because the pushing team 2 heroes score on the objective/carry terms.
- Team 3, 81.3 s from 27:02: kill-followup to c2, then the game is paused about 29 s (27:15–27:44), then two ambient-rotates stay on team 3 (c12, c1).
- In the top four runs (344 s), the other team had ≤ 2 heroes alive for 145 s (42 %); the best challenger was on the other team for 88 s and
  out-scored the current shot's raw score for only 32 s — A runs (a local file, not committed).

**Knob sensitivity (A)**
- Looser switching (`continuityBonus` 0, `hysteresis` 0.1, `minHoldSec` 3): 5.7 cuts/min, cross-team 59 % (unchanged), 3.4 team changes/min,
  run p90 34.0 s (vs 41.2), longest 101.2 s, in-shot kill coverage down to 90 % —
  A variant v3 (a local file, not committed).

### Inferences
- Root causes of poor team balance, in order of effect:
  1. **No team-balance term or state anywhere** ([director.ts:30-46](../../apps/server/src/observer/director.ts) state, [director.ts:128-132](../../apps/server/src/observer/director.ts) candidates); the only anti-repetition is per hero (H7).
  2. **Per-fight candidate with a single focus, current fight excluded from challengers** ([director.ts:130, 188-191](../../apps/server/src/observer/director.ts)): the "other side of the same fight" is never offered as a shot, so a 3v3 is shown from one side until a death.
  3. **Kill-followup to the killer, then sticky** ([director.ts:159-165](../../apps/server/src/observer/director.ts)): every kill moves the camera to the side that won the exchange, and rules 2/pre-kill-lock keep it there.
  4. **Team-blind ambient rotation** ([director.ts:204](../../apps/server/src/observer/director.ts), [scoring.ts:176-188](../../apps/server/src/observer/scoring.ts)), with the objective and carry terms favouring the pushing/richer side in stomps.
  5. Game state that legitimately removes one team (wipes, pauses) — any balance rule needs to discount time when the other team has few live heroes.
- Since tuning `continuityBonus`, `hysteresis`, `minHoldSec`, carry or kill-followup moves cross-team share by at most ±9 points and leaves
  ~100 s runs, balance needs new behaviour (an explicit team term, side-aware fight candidates), not parameter changes.

### Gaps
- No human judgement exists of how balanced a broadcast should be (e.g. whether a stomp should show the winning team more); thresholds for a
  balance term can't be derived from the recordings alone.
- Variants were run on match A only.

---

## 4. Knowledge ahead of the picture: is the director causal-only, and where would a lookahead planner go?

### Takeaway
Yes, strictly causal: each decision uses only events up to its own game time. The live agent then **holds each decision for roughly the
whole picture delay (~31 s in the live run)** and releases it 1.5 s before the picture reaches it, without ever revisiting it with the
future it has already received. A planner that chooses shots for the next 10–20 s with full knowledge fits between `ShadowRun` and the
agent's release queue.

### Cited Findings
- `ShadowRun.event()` steps the director on the world state **before** applying the first event of a newer tick ([run.ts:62-69](../../apps/server/src/observer/run.ts));
  `step(prev, frame, cfg, commands)` reads only the previous state and the current frame, and the file states it never reads the clock or
  random numbers ([director.ts:6-11, 89](../../apps/server/src/observer/director.ts)).
- The agent queues only `switch` decisions ([agent.ts:122-126](../../apps/server/src/observer/agent.ts)); every 100 ms
  ([spectate.ts:299](../../apps/server/src/observer/spectate.ts)) it releases all decisions with `time ≤ clientTime + anticipationSec`
  (default 1.5 s), keeps only the newest due one as `wanted`, and sends at most one command per `minGapMs` (1000 ms)
  ([agent.ts:129-163](../../apps/server/src/observer/agent.ts)).
- Lead available live: telemetry stayed 19.8–23.6 s ahead of where the broadcast starts a viewer ([OBSERVER.md:479-482](../../docs/OBSERVER.md)), and the
  Watch-tab client compensates a further 8.5–9.2 s ([OBSERVER.md:437-440, 597-600](../../docs/OBSERVER.md)); the live run used `:lead 33` as the estimate.
- The feasibility study already anticipated this: "With a positive lead L, the director already sees L seconds of the future" —
  [SMART_OBSERVER_FEASIBILITY.md:268](../../docs/SMART_OBSERVER_FEASIBILITY.md).
- What causality costs, measured: kill-followup cuts come 1.8 s after the kill (median, = `deathHoldSec` 1.75); a better-shot cut comes after
  the new target had already out-scored the current shot for a median 1.1 s (A), 1.7 s (B), 1.1 s (C), p90 3.1–5.1 s; camera arrival at fights
  that produced a kill p90 13.1 s (A), 19.7 s (B), 21.1 s (C) after they turned hot — A analyze2 (a local file, not committed), B (a local file, not committed), C (a local file, not committed).
- Kills a lookahead planner could improve: covered kills with < 3 s camera lead plus kills not in shot — A 19 + 5 = 24 of 84 (29 %), B 5 + 4 = 9
  of 50 (18 %), C 5 + 13 = 18 of 43 (42 %). Of the missed kills, the victim was already in a detected engagement in the 20 s before in 4/5 (A),
  4/4 (B), 12/13 (C); kills with another kill in shot within ±3 s (one camera can't show both): 3, 2, 4 — analyze outputs (§2).

### Inferences
- Insertion points for a lookahead planner (none requires changing the scoring):
  1. **`agent.ts` release path** ([agent.ts:122-141](../../apps/server/src/observer/agent.ts)): instead of a FIFO of finished `Decision`s, buffer per-step
     candidate sets (or `WorldFrame`s) from `ShadowRun`, and at each release time plan the shot sequence for `[picture, telemetry edge]` (≈ 20–31 s)
     with known kills, fight starts and deaths; emit the first planned cut. The planner can place cuts N seconds before each kill and avoid
     cutting to heroes about to die off-screen.
  2. **`run.ts`** ([run.ts:79-123](../../apps/server/src/observer/run.ts)): expose the frame and the scored engagements/ambient list of each step (today only
     the `Decision` leaves the class; the capture script had to wrap `world.frame`), so the planner and an offline "oracle" replay share one data path.
  3. **`director.ts`**: `step()` is pure, so a planner can run it speculatively on buffered frames, or a new `plan(frames, cfg)` can reuse the
     candidate construction at [director.ts:125-132](../../apps/server/src/observer/director.ts) with a dynamic-programming search over targets
     (rewards: kills with lead, fight intensity, team balance; costs: each cut, short shots, ping-pong).
  4. **`replay.ts` / `metrics.ts`**: add a planned/oracle replay mode and team-share/run-length metrics so causal vs lookahead can be compared on
     these recordings ([replay.ts:21-28](../../apps/server/src/observer/replay.ts), [metrics.ts:45-59](../../apps/server/src/observer/metrics.ts)).
- Lookahead also removes the need for `confirmSec`, most of `deathHoldSec` latency and the `emergency` heuristic, since the future is known
  within the lead.

### Gaps
- The picture delay (gate G5) is still an estimate (`:lead 33`); a planner's benefit depends on knowing the true lead to within a second or two
  ([OBSERVER.md:597-600](../../docs/OBSERVER.md)). The lead also shrinks when live-events falls behind (no download-ahead) — a planner must cope
  with a variable horizon.

---

## 5. The live run (match A console log): what the automatic cuts showed

### Takeaway
Only **13 automatic `spec_player` cuts** went out, all in the last ~2 minutes before the game crashed (none in the first 21.4 min). The
director's own picks in that window were 10 of 13 on team 3; because the number sent was the player slot while `spec_player` takes the
controller entity index, **11 of 13 cuts showed a hero of the other team than intended and viewers saw team 2 on 10 of 13 cuts**. Both the
intended and the shown sequences had only 3 team changes in 13 cuts.

### Cited Findings
- Console log: 1,093 lines over 1,999 s; commands: `tv_debug 1` at 0.1 s, then 13 `spec_player` cuts from 1,282.7 s to 1,403.6 s (120.8 s,
  6.0 cuts/min; gaps 12.0, 14.0, 15.2, 4.3, 5.3, 9.1, 11.9, 17.8, 6.5, 11.7, 2.2, 11.0 s); netcon `ECONNRESET` at 1,404.9 s —
  A analyze2 (live section) (a local file, not committed);
  the doc reports the crash and that cuts were held until `:lead 33` was given ([OBSERVER.md:595-608](../../docs/OBSERVER.md)).
- Cuts mapped to game time through the recording's receipt timestamps: telemetry at 28:09–30:09, picture (lead 33 s) at 27:36–29:36 — same source.

| Sent | Director's pick (hero with that slot) | Shown (hero with that entity index) | Model line in the game log |
|---|---|---|---|
| 10 | Paradox, T3 | Lady Geist, T2 | geist |
| 9 | Baba, T3 | Shiv, T2 | shiv |
| 8 | Warden, T3 | Grey Talon, T2 | archer (Grey Talon) |
| 10 | Paradox, T3 | Lady Geist, T2 | geist |
| 5 | Bebop, T2 | Bebop, T2 | bebop |
| 8 | Warden, T3 | Grey Talon, T2 | archer |
| 7 | Drifter, T3 | Drifter, T3 | drifter |
| 9 | Baba, T3 | Shiv, T2 | shiv |
| 8 | Warden, T3 | Grey Talon, T2 | archer |
| 11 | Vindicta, T3 | Dynamo, T2 | dynamo |
| 9 | Baba, T3 | Shiv, T2 | shiv |
| 1 | Lady Geist, T2 | Warden, T3 | warden |
| 6 | Grey Talon, T2 | Sinclair, T3 | (none: game crashed 1.3 s later) |

  — A analyze2 (a local file, not committed). The model names confirm the entity-index reading in 12 of 12 cuts with a log line, as the doc concluded
  ([OBSERVER.md:603-606](../../docs/OBSERVER.md); [camera.ts:8-11](../../apps/server/src/observer/camera.ts)).
- Intended teams `3333233333322` (team 2 on 3/13, 3 team changes); shown teams `2222223222233` (team 2 on 10/13, 3 team changes); the shown hero
  was on the director's team in 2 of 13 cuts (the two where slot = entity index: Bebop s5/c5, Drifter s7/c7). In this match 8 of the 12 slots
  map to an entity index whose hero is on the other team — same source.
- The replay reproduces the live picks: 11 replay switches in the same picture window — 27:49 Baba ambient-rotate, 28:04 Warden ambient-rotate,
  28:18 Paradox better-shot, 28:23 Bebop refocus, 28:28 Warden refocus, 28:36 Drifter refocus, 28:48 Baba refocus, 29:06 Warden refocus,
  29:13 Vindicta target-dead, 29:25 Baba target-dead, 29:28 Lady Geist kill-followup (and 29:39 Grey Talon refocus for the 13th). The first cut
  (Paradox) is the pick that had stood while cuts were held, sent 34.4 s late per the doc — same source; [OBSERVER.md:599-601](../../docs/OBSERVER.md).
- Context of that window (2-min window from 28:00): team 2 made 4 kills, team 3 none, while team 3 led by about 16k souls; the director showed
  team 3 for most of it (team 2 screen share 31 %), mostly through `refocus` cuts to the fight's focus — the team 3 hero under the highest kill
  threat — then `target-dead` when they died — A analyze2 (a local file, not committed).
- Before the first automatic cut (1,282 s), the only camera-pose model lines are 8 loads of an ability model (`grey_talon_owl`), not hero
  switches — console log (scanned by script; no player data copied).

### Inferences
- What the operator saw ("switched to the other team very rarely") is explained by three things together: (a) for the first ~21 min no cut was
  sent at all, so the camera stayed wherever the client/operator left it; (b) in the 2 minutes of automatic cuts, the slot-vs-entity bug mirrored
  the director's team 3 run into a team 2 run (10 of 13 shown on team 2, the first six in a row); (c) the director itself was in a one-sided
  stretch there (10 of 13 picks on team 3) driven by refocus-to-focus during a team 2 push. (b) is fixed in code (entity targeting is now the
  default, [camera.ts:24-26, 37-40](../../apps/server/src/observer/camera.ts)); (c) is the structural issue of §3.
- The 13 cuts' gaps (median ≈ 11 s, 2.2–17.8 s) match the replay's pacing (§2), so the live agent added no pacing problem of its own beyond the
  holds that kept it silent.

### Gaps
- What the camera showed before the first automatic cut can't be told from the console log (no hero model lines). The 13th cut's hero isn't
  confirmed (crash). Mapping cuts to game time depends on the estimated 33 s lead; an error of a few seconds would only shift which replay switch
  a cut matches, and 12 of 13 match the expected pick exactly.

---

## 6. Where new behaviour plugs in (team balance, side-aware fight shots, shot modes)

### Takeaway
All three additions have clear seams: team balance in the candidate scoring and director state; side-aware fight shots in candidate
construction and the challenger exclusion; shot modes in `Shot.kind` → `camera.ts` → the agent, which today drops everything but switches.

### Cited Findings
- Director state has no team accumulators; recent targets are per hero — [director.ts:30-46, 91, 137](../../apps/server/src/observer/director.ts).
- Candidate construction and the per-hero penalty — [director.ts:125-132](../../apps/server/src/observer/director.ts); challenger selection
  excluding the current fight — [director.ts:188-191](../../apps/server/src/observer/director.ts); kill-followup — [director.ts:159-165](../../apps/server/src/observer/director.ts);
  ambient rotation — [director.ts:204](../../apps/server/src/observer/director.ts).
- Switching parameters are validated by `resolveProfile`; new keys are rejected outside a few open maps, so new settings must be added to
  `SwitchConfig`/`DEFAULT_PROFILE` — [profiles.ts:7-39, 79-83, 86-114](../../apps/server/src/observer/profiles.ts).
- Shot kind already exists on `Shot` and as a `reframe` action ([director.ts:19-28, 192-198](../../apps/server/src/observer/director.ts)), computed by
  `shotFor` ([scoring.ts:127-130](../../apps/server/src/observer/scoring.ts)); engagements carry `centroid` and `spread`
  ([engagements.ts:36-38](../../apps/server/src/observer/engagements.ts)) needed for an overhead position.
- Commands: `plannedCommands`/`targetCommand` only emit hero targeting ([camera.ts:37-52](../../apps/server/src/observer/camera.ts)); the agent queues
  only switches and sends one command per tick with a 1 s minimum gap ([agent.ts:122-126, 159](../../apps/server/src/observer/agent.ts)).
- Candidate console commands for modes, from the client's command dump: `spec_dolly_in`/`spec_dolly_out` (in-eye ↔ chase, 16 dolly steps),
  `spec_goto x y z [pitch yaw]` (roaming camera at telemetry coordinates, for overhead), `spec_mode` (numbers undocumented);
  `citadel_spectator_mode` is development-only — [SMART_OBSERVER_FEASIBILITY.md:124-140](../../docs/SMART_OBSERVER_FEASIBILITY.md). None is verified on a
  real client yet — [OBSERVER.md:618-627](../../docs/OBSERVER.md).

### Inferences
- **Team balance term**: add per-team shown-time (decayed, e.g. over 60–120 s) to `DirectorState`, update it each step, and multiply each candidate's
  `adjusted` score by a factor that rewards the under-shown team (director.ts:130-131), discounted when that team has few heroes alive. Apply the same
  factor inside `ambientCandidates` ordering or at `ambient-rotate` (prefer the other team when its best candidate is within X % of the top).
- **Side-aware fight candidates**: emit up to two candidates per engagement (`e:<id>:<team>`, target = the best hero of each side) and let the other
  side of the current fight challenge (change the key test at director.ts:188-191), so a long fight can cut between sides on a focus change instead
  of only on deaths. Kill-followup could choose between killer and "next victim" with the balance term.
- **Instrumentation first**: add team share, run lengths and cross-team cut share to `ReplayMetrics` ([metrics.ts:25-59](../../apps/server/src/observer/metrics.ts))
  and the report ([replay.ts:78-93](../../apps/server/src/observer/replay.ts)) so tuning can target them.
- **Shot modes**: map `Shot.kind` to commands in `camera.ts` (POV → dolly in, chase → dolly out N steps, overhead → `spec_goto` above the engagement
  centroid with height from spread), let the agent queue `reframe` decisions too and send the kind command right after the target command, and
  rate-limit kind changes (171 reframes in A ≈ 5.2/min would double the command rate if all were sent).

### Gaps
- Mode commands are unverified on Deadlock's retail client (gate not yet tested); `spec_goto` would leave hero-follow mode, and returning to a hero
  after an overhead shot is untested. No data on how viewers perceive overhead vs chase in Deadlock.
