# Instant replays: plan

Status: all three stages are built (2026-12-28; how they work is in OBSERVER.md, under OBS), but not yet tried on a live match. It follows the "Production tools" step: play a saved clip on stream, then go back.

## What you'd see

1. A fight ends and its clip is saved, as today.
2. The Clips card in the control room gets a **Play replay** button on each saved clip, and **Play last** for the newest. The phone remote gets **Play last** too.
3. OBS switches to a Replay scene, which plays the fight with a REPLAY label.
4. When it ends, OBS goes back to the scene you were on. **Back to live** ends it early.

Only a person starts a replay. Nothing goes on air by itself.

## Suggested choices

| Question | Suggestion | Why |
|---|---|---|
| Who builds the Replay scene in OBS? | The app, after you press **Set up replays** | It adds one new scene and never changes yours |
| Sound | Muted | A clip holds your casters' voices from the fight, and they'd talk over themselves |
| Speed | Full speed first, half speed as a second button | OBS's media source has a speed setting; how half speed looks has to be tried |
| Start | 3 s before the fight, not the clip's first second | The app already knows where in the clip the fight begins, when it saw the start |
| Overlay | Only the REPLAY label | The clip is a recording of the stream, so the old score, health bars and kill feed are already in it |

## What needs care

- **You miss live action during a replay.** Telemetry is usually ahead of the picture (about 22 s on the last match), so the button can say "quiet for 15 s" or "fight in 6 s" before you press it.
  It only advises, and says nothing when the picture delay is unknown.
- **Clips must not contain replays.** OBS's replay buffer records what's on stream, replays included. While one plays, and until it has left the buffer,
  automatic clips have to wait or start after it. A fight during a replay gets no clip.
- **Going back must be safe.** If you change scene yourself during a replay, the app must leave it there. If the file is missing, OBS reports an error or the
  end is never reported, it returns to live after the clip's length plus a few seconds. If OBS disconnects meanwhile, it can't switch back, and says so.
- **Full-screen scenes.** A single replay can't start while Starting soon, Break or a result screen is on. A reel can, and goes back to it.

## What OBS offers

Read in the obs-websocket 5 documentation and OBS's source on 2026-12-28. The scene, seeking, mute and the end event have since been tried in OBS 33.0.3 (API_FEASIBILITY.md §9); so has half speed.

| Need | OBS |
|---|---|
| Make the scene and its player | `CreateScene`, `CreateInput` (media source) |
| Choose the clip, and its speed | `SetInputSettings` with `local_file` and `speed_percent` (1 to 200) |
| Start at the fight | `SetMediaInputCursor`; it doesn't check that the position is inside the file |
| Mute | `SetInputMute` |
| Know when it ends | `MediaInputPlaybackEnded` (the app must subscribe to media events), and `GetMediaInputStatus` as a check |

## Steps

| Stage | What | Done when |
|---|---|---|
| 0 | Check on a live match that clips save and hold the whole fight | One full match with OBS open gives usable clips. **Everything else depends on this** |
| 1 | Set up replays, Play replay, Play last, Back to live, REPLAY label, sound off, clips kept free of replays | Tests pass against a made-up OBS, then ten replays in a row in your OBS return to the right scene |
| 2 | "Quiet for" advice, half speed, the phone button | Tried on a live match, off stream |
| 3 | Several clips in a row, for breaks and after a game | A list you can order and play as one reel |
| 4 | Top plays, a title on each replay, and a transition into and out of replays | Tests pass against a made-up OBS, then replays in your OBS show the title and both wipes |

Stage 1 needs no new dependency: it extends `obs.ts`, `clips.ts`, the control room's Clips card and its server.

## Not included

Another camera angle, trimming a clip, or a preview of the video on the phone.

## Decided for stage 2

Replays from the phone are off until the host turns on **Phone replays**; then only the guest with camera control can play the newest clip and go back to live.

## Decided for stage 3

The host picks and orders the clips, the reel also plays under a full-screen scene, and the last match's clips stay in the room until the next match starts.

## Decided for stage 4

One browser source over the clip draws both the title and the transition, so your own OBS transitions stay as they are. Replays never wait on it for long: without the page they have the plain label.

## Decided for stage 1

1. The app adds a replay scene to OBS, after **Set up replays** is pressed.
2. Sound is off during replays. Game sound only needs your voices on a separate track in OBS, and it isn't known yet whether the media source can pick a track.
