import { describe, expect, it } from 'vitest';
// The desktop app's launcher page (plain JavaScript, no DOM in this module).
import { Activity, choiceIcon, choiceParts, questionCard } from '../app/ui/activity.js';

const rows = (...lines: string[]) => {
  const a = new Activity();
  return lines.map((l) => a.line(l, false, '12:00:00'));
};

describe('desktop app: activity rows from the log', () => {
  it("turns the launcher's lines into rows, and leaves banners and paragraphs to the full log", () => {
    const [banner, settings, ahead, starting, up, deadlock, closed, wrapped, step] = rows(
      'Smart Observer: the standalone spectator. This checks everything it needs, then starts it.',
      'Settings: C:\\Users\\x\\AppData\\Roaming\\com.deadlockpugs.observer\\observer-settings.json',
      '  Download-ahead: a proxy on this PC fetches the broadcast 3 fragments ahead of live-events ("downloadAhead" in the settings file, 0 turns it off).',
      '  Starting live-events on http://localhost:3002, downloading through the proxy…',
      '  live-events answers at http://localhost:3002.',
      '  Deadlock: G:\\SteamLibrary\\steamapps\\common\\Deadlock (its log: G:\\SteamLibrary\\steamapps\\common\\Deadlock\\game\\citadel\\console.log)',
      '  Deadlock\'s console isn\'t open on port 2121. Deadlock opens it when started with "-insecure -netconport 2121 -condebug".',
      '  a match as a player. Use an account that isn\'t playing.',
      '3/3  The match',
    );
    expect(banner).toBeNull();
    expect(settings).toMatchObject({ icon: 'file', title: 'Settings', detail: 'observer-settings.json', time: '12:00:00' });
    expect(ahead).toMatchObject({ icon: 'download', group: 'feed', title: 'Download-ahead on', detail: '3 fragments ahead of live-events' });
    expect(starting).toMatchObject({ title: 'Starting live-events', detail: 'localhost:3002' });
    expect(up).toMatchObject({ icon: 'check', tone: 'ok', title: 'live-events running', detail: 'localhost:3002' });
    expect(deadlock).toMatchObject({ icon: 'game', title: 'Deadlock found', detail: 'G:\\SteamLibrary\\steamapps\\common\\Deadlock' });
    expect(closed).toMatchObject({ tone: 'warn', group: 'problems', title: "Deadlock's console isn't open", detail: 'Port 2121' });
    expect(wrapped).toBeNull();
    expect(step).toBeNull();
  });

  it("turns the spectator's events into rows: a dry run's key goes with the cut after it", () => {
    const [dry, cut, hold, driving, roster, status, unknown] = rows(
      '18:07:25.3  DRY RUN, not sent: spec_player 8   → press numpad +',
      "18:07:25.3  9:46  ON AIR  Shakira Shakira (Billy, Amber, slot 5)  ambient · initial  → spec_player 8, 0.5 s after the action reached the picture",
      "18:07:26.2  HOLDING (late): telemetry is 864 s behind where Valve's broadcast starts a viewer",
      '18:07:25.3  DRIVING the camera',
      "18:07:23.5  roster checked: none of this PC's Steam accounts plays in this match.",
      '18:05:54.8  [status] holding (roster) · on air nothing yet · 0 cuts',
      '18:09:01.0  no overview of this fight: too few heroes',
    );
    expect(dry).toBeNull();
    expect(cut).toEqual({
      icon: 'camera', tone: 'cam', group: 'camera', title: 'Cut to Billy', key: '', time: '12:00:00', // the app's clock, not the spectator's UTC stamp
      detail: 'Shakira Shakira · slot 5 · ambient, initial · 0.5 s after it reached the picture', tag: 'press numpad +',
    });
    expect(hold).toMatchObject({ icon: 'hold', group: 'camera', title: 'Holding the camera', tag: 'telemetry late', detail: expect.stringMatching(/^Telemetry is 864 s behind/) });
    expect(driving).toMatchObject({ icon: 'play', tone: 'ok', title: 'Driving the camera' });
    expect(roster).toMatchObject({ icon: 'shield', title: 'Roster checked', detail: "None of this PC's Steam accounts plays in this match" });
    expect(status).toBeNull();
    // A time-stamped line with no words of its own here is still shown.
    expect(unknown).toMatchObject({ icon: 'dot', title: 'No overview of this fight: too few heroes', time: '12:00:00' });
    // Without a dry run before it, the cut shows its command.
    const [plain] = rows('18:10:00.0  10:01  ON AIR  controller 12  engaged · fight  → spec_player 12');
    expect(plain).toMatchObject({ title: 'Cut to controller 12', tag: 'spec_player 12', detail: 'engaged, fight' });
  });

  it("answers the operator's commands with rows of their own", () => {
    const [take, release, lock, unlock, cue, sent, notSent] = rows(
      '22:51:10.7  take: hugw (Calico, Amber, slot 3) until :release',
      '22:51:13.5  release',
      '22:51:14.0  lock',
      '22:51:15.0  unlock',
      '22:51:16.0  cue cancelled',
      '22:51:17.0  sent: spec_player 3',
      "22:51:18.0  not sent: Deadlock's console isn't open",
    );
    expect(take).toMatchObject({ icon: 'user', group: 'camera', title: 'Following hugw', detail: 'Calico, Amber, slot 3 · until Back to the director (:release)' });
    expect(release).toMatchObject({ icon: 'back', group: 'camera', title: 'Back to the director' });
    expect(lock).toMatchObject({ title: 'Shot locked' });
    expect(unlock).toMatchObject({ title: 'Shot unlocked' });
    expect(cue).toMatchObject({ title: 'Cue cancelled' });
    expect(sent).toMatchObject({ icon: 'terminal', title: 'Sent to the console', detail: 'spec_player 3' });
    expect(notSent).toMatchObject({ tone: 'warn', group: 'problems', detail: "Deadlock's console isn't open" });
    // The cut a take makes says "manual" once.
    const [manual] = rows('22:51:27.0  11:40  ON AIR  hugw (Calico, Amber, slot 3)  manual · manual  → spec_player 3');
    expect(manual).toMatchObject({ title: 'Cut to Calico', detail: 'hugw · slot 3 · manual' });
  });

  it("keeps the stream's heartbeat and retries as one row each, and hides the control room's token", () => {
    const [waiting, healthy, quiet, problem, lookup, missing, recording, ctrl, ctrlApi] = rows(
      '[stream] [18:05:37] 0 events · tick ? · clock ? · 0 players · 0 kills · last event none yet',
      '[stream] [18:07:30] 66415 events · tick 42854 · clock 10:01 · 14 players · 0 kills · last event 0.2 s ago',
      '[stream] [18:08:30] 66415 events · tick 42854 · clock 10:01 · 14 players · 0 kills · last event 31.0 s ago',
      '[stream] Stream problem: live-events answered 500: {"error":"Internal server error: Request failed.","status":500}. Retrying in 4 s (attempt 3/20).',
      '[stream] Asking https://api.deadlock-api.com for the broadcast URL of match 150910095 (rate limited: about 6 lookups per hour without an API key)…',
      '[stream]   500: no broadcast URL. Response: {"status":500,"error":"Internal server error: Failed to spectate match: \\"k_eNotInGame\\""}',
      '[stream] Recording to C:\\Users\\x\\recordings\\match-150910095-20261209-000527.ndjson.gz',
      'Control room: http://127.0.0.1:9529/#token=ve3Mwpn5RuhW2jctOWgYOe0QFf6jEIFt  (open it in a browser on this PC; the address carries the token, so keep it to the staff)',
      'Control API: http://127.0.0.1:9529/api (this PC only). Scripts send the header "Authorization: Bearer ve3Mwpn5RuhW2jctOWgYOe0QFf6jEIFt".',
    );
    expect(waiting).toMatchObject({ key: 'stream', title: 'Waiting for the stream' });
    expect(healthy).toMatchObject({ key: 'stream', tone: 'feed', title: 'Stream healthy', detail: '66,415 events · clock 10:01 · 14 players · 0 kills', time: '12:00:00' });
    expect(quiet).toMatchObject({ key: 'stream', tone: 'warn', group: 'problems', title: 'Stream quiet' });
    expect(problem).toMatchObject({ key: 'stream-problem', title: 'Stream problem, retrying', detail: 'live-events answered 500 · attempt 3 of 20, next in 4 s' });
    expect(lookup).toMatchObject({ icon: 'search', title: 'Looking up match 150910095', detail: 'Asking api.deadlock-api.com' });
    expect(missing).toMatchObject({ tone: 'warn', title: 'No broadcast address from deadlock-api' });
    expect(missing!.detail).toMatch(/^500: Internal server error: Failed to spectate match/);
    expect(recording).toMatchObject({ icon: 'file', title: 'Recording the match', detail: 'match-150910095-20261209-000527.ndjson.gz' });
    expect(ctrl).toMatchObject({ icon: 'monitor', title: 'Control room ready', detail: '127.0.0.1:9529' });
    expect(JSON.stringify(ctrl)).not.toContain('ve3Mwpn5');
    expect(ctrlApi).toBeNull();
    expect(rows('[stream] Stop with Ctrl+C; the file stays readable.')).toEqual([null]);
  });

  it('shows what the observer printed on its error output as a problem', () => {
    expect(new Activity().line('Error: live-events.exe is missing', true, '12:00:01')).toMatchObject({
      icon: 'x', tone: 'bad', group: 'problems', title: 'live-events.exe is missing', time: '12:00:01',
    });
  });
});

describe('desktop app: questions as cards', () => {
  it('splits the paragraph before a question into a title, text and the VAC warning', () => {
    expect(questionCard(
      'Deadlock\'s console isn\'t open on port 2121. Deadlock opens it when started with "-insecure -netconport 2121 -condebug". '
      + '"-insecure" turns VAC off until Deadlock restarts: it still plays broadcasts (the Watch tab, playcast), but it can\'t join '
      + 'a match as a player. Use an account that isn\'t playing.',
    )).toEqual({
      title: "Deadlock's console isn't open on port 2121",
      body: 'Deadlock opens it when started with "-insecure -netconport 2121 -condebug".',
      warning: '"-insecure" turns VAC off until Deadlock restarts: it still plays broadcasts (the Watch tab, playcast), but it can\'t join a match as a player. Use an account that isn\'t playing.',
    });
    expect(questionCard('Where do you watch it? (cuts wait while telemetry is behind your picture)')).toEqual({
      title: 'Where do you watch it?', body: 'Cuts wait while telemetry is behind your picture', warning: '',
    });
    // A sentence that ends inside brackets is kept whole.
    expect(questionCard('Start it. Then start Deadlock. (If it was open, close it first.) Take the option out again.').body)
      .toBe('Then start Deadlock. (If it was open, close it first.) Take the option out again.');
  });

  it('splits a choice into a title and a description, and picks its icon', () => {
    expect(choiceParts("Start Deadlock for me with those options, through Steam (close Deadlock first if it's open)"))
      .toEqual({ title: 'Start Deadlock for me with those options, through Steam', desc: "Close Deadlock first if it's open" });
    expect(choiceParts("I'll start it myself: show me how")).toEqual({ title: "I'll start it myself", desc: 'Show me how' });
    expect(choiceParts('Go on without the game (dry run: prints what it would send)')).toEqual({ title: 'Go on without the game', desc: 'Dry run: prints what it would send' });
    expect(choiceParts('Load the broadcast for me (playcast). Best: the camera can be timed to the picture'))
      .toEqual({ title: 'Load the broadcast for me', desc: 'Playcast. Best: the camera can be timed to the picture' });
    expect(choiceParts('Type a match ID')).toEqual({ title: 'Type a match ID', desc: '' });
    expect(['Quit', 'Go on without the game (dry run)', "I'll start it myself: show me how", 'Start Deadlock for me', 'The broadcast (the Watch tab)', 'From a lobby spectator slot', "Follow this PC's client: start for each match", 'Type a match ID', 'Check again'].map(choiceIcon))
      .toEqual(['quit', 'eye', 'terminal', 'play', 'radio', 'users', 'game', 'keyboard', 'retry']);
  });
});
