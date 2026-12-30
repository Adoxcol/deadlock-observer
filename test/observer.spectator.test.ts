import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SpectatorAgent, type AgentLink, type AgentNote } from '../src/observer/agent.js';
import { targetCommand, type Targeting } from '../src/observer/camera.js';
import { NetconLink, type NetconState } from '../src/observer/netcon.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { CLIENT_DELAY_SEC, DEFAULT_LEAD_SEC, PlaybackClock } from '../src/observer/sync.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only: the fixture is a made-up 15 s match, and the consoles below are local fakes.

class FakeLink implements AgentLink {
  verified = true;
  sent: string[] = [];
  send(c: string) { if (!this.verified) return false; this.sent.push(c); return true; }
}

/** The agents' fake wall clock (ms), moved by `play`. */
let fakeNow = 0;

/** Plays the synthetic match through an agent on a fake clock (receipt time = 1000 ms + game time), ticking every 100 ms. */
function play(o: { leadSec?: number | null; targeting?: Targeting; link?: FakeLink; untilMs?: number; agent?: SpectatorAgent; fromMs?: number; each?: (now: number) => void; plan?: boolean } = {}) {
  const link = o.link ?? new FakeLink();
  const notes: AgentNote[] = [];
  const agent = o.agent ?? new SpectatorAgent({
    profile: DEFAULT_PROFILE, link, targeting: o.targeting ?? { by: 'entity', offset: 0 },
    clock: new PlaybackClock({ fixedLeadSec: o.leadSec ?? null }), onNote: (n) => notes.push(n), now: () => fakeNow, plan: o.plan,
  });
  const lines = syntheticRecording().filter((l) => !l.e.startsWith('_'));
  const until = o.untilMs ?? 20_000;
  let i = 0;
  for (let now = o.fromMs ?? 0; now <= until; now += 100) {
    while (i < lines.length && lines[i]!.t <= now) { const l = lines[i++]!; if (l.t > (o.fromMs ?? -1)) agent.event(l.e, l.d as Record<string, unknown>, l.t); }
    fakeNow = now; o.each?.(now); agent.tick(now);
  }
  return { agent, link, notes, sent: notes.filter((n): n is Extract<AgentNote, { kind: 'sent' }> => n.kind === 'sent') };
}

describe('observer playback clock (synthetic telemetry)', () => {
  /** Played to 100 s, paused for 60 s, played on: one payload a second, `ticks` one second apart. The picture is 10 s behind. */
  const paused = (o: ConstructorParameters<typeof PlaybackClock>[0], until: number) => {
    const c = new PlaybackClock(o);
    for (let s = 90; s <= until; s++) c.telemetry(s * 64, s < 100 ? s : Math.max(100, s - 60), s * 1000, s >= 100 && s < 160 ? 6400 : undefined);
    return c;
  };

  it('stands still while the picture is in a pause, and says for how long already', () => {
    expect(paused({ fixedLeadSec: 10 }, 105).shown(105_000)).toEqual({ time: 95, pausedSec: null }); // telemetry is in the pause, the picture not yet
    expect(paused({ fixedLeadSec: 10 }, 110).shown(110_000)).toEqual({ time: 100, pausedSec: 0 });
    const c = paused({ fixedLeadSec: 10 }, 165);
    expect(c.shown(165_000)).toEqual({ time: 100, pausedSec: 55 }); // and the other way round
    expect(c.shown(165_000, 3)).toEqual({ time: 100, pausedSec: 52 }); // 3 s earlier
    expect(c.clientTime(165_000)).toBe(100); expect(c.edge(165_000)).toBe(105);
    expect(paused({ fixedLeadSec: 10 }, 175).shown(175_000)).toEqual({ time: 105, pausedSec: null });
    expect([c.timeOfTick(99 * 64), c.timeOfTick(130 * 64), c.timeOfTick(161 * 64)]).toEqual([99, 100, 101]);
  });

  it('keeps the delay the console and marks give through a pause', () => {
    const c = paused({}, 165);
    c.consoleTick(155 * 64, 165_000);
    expect(c.lead(165_000)?.sec).toBeCloseTo(10); expect(c.shown(165_000)).toEqual({ time: 100, pausedSec: 55 });
    const m = paused({}, 163); m.kill(99, 99_000, 99 * 64); m.kill(103, 163_000, 163 * 64); m.telemetry(170 * 64, 110, 170_000);
    expect(m.mark(173_000)?.leadSec).toBeCloseTo(10);
  });

  it('maps ticks to game time across a pause and carries the edge forward for a few seconds', () => {
    const c = new PlaybackClock();
    c.telemetry(640, 10, 1000);
    c.telemetry(1280, 15, 2000); // 10 s of ticks but only 5 s of game time: a 5 s pause
    expect(c.timeOfTick(768)).toBeCloseTo(12);
    expect(c.timeOfTick(1600)).toBeCloseTo(20);
    expect(c.edge(2000)).toBeCloseTo(15);
    expect(c.edge(4500)).toBeCloseTo(17.5);
    expect(c.edge(60_000)).toBeCloseTo(20); // capped at 5 s past the newest telemetry
  });

  it('measures the lead from console playback ticks while they keep coming', () => {
    const c = new PlaybackClock({ fixedLeadSec: 9 });
    c.telemetry(64 * 100, 100, 10_000);
    expect(c.consoleTick(64 * 97, 10_000)).toBeCloseTo(3);
    c.consoleTick(64 * 98, 11_000); // edge 101, picture 98
    expect(c.lead(11_000)).toMatchObject({ source: 'console', samples: 2 });
    expect(c.lead(11_000)!.sec).toBeCloseTo(3);
    expect(c.clientTime(11_000)).toBeCloseTo(98);
    expect(c.consoleStalled(15_000)).toBe(false);
    expect(c.consoleStalled(22_000)).toBe(true);
    expect(c.lead(22_000)).toMatchObject({ source: 'fixed', sec: 9 }); // stale console ticks no longer count
  });

  it('matches an operator mark to a recent kill, and the latest manual source wins', () => {
    const c = new PlaybackClock();
    expect(c.mark(1000)).toBeNull(); // no telemetry yet
    c.telemetry(null, 20, 1000); c.kill(20, 1000);
    c.telemetry(null, 24, 5000);
    expect(c.mark(5000)).toEqual({ leadSec: 4, killTime: 20 });
    expect(c.lead(5000)).toMatchObject({ source: 'marks', sec: 4 });
    c.setFixed(2);
    expect(c.lead(5000)).toMatchObject({ source: 'fixed', sec: 2 });
    c.setFixed(null);
    expect(c.lead(5000)).toBeNull();
    c.telemetry(null, 60, 60_000);
    expect(c.mark(60_000)).toBeNull(); // the only kill is older than the 30 s window
  });

  it('measures how far telemetry trails the broadcast from its /sync answers, in ticks', () => {
    const c = new PlaybackClock({ assumedLeadSec: 0 });
    expect(c.lead(0)).toMatchObject({ source: 'assumed', sec: 0 });
    c.broadcastSync({ tick: 6400, maxtick: 7000, tps: 64 }, 1000);
    expect(c.behindBroadcast(1000)).toBeNull(); // no telemetry tick yet to compare it with
    c.telemetry(64 * 50, 50, 10_000);
    // 2 s later the telemetry is taken to be at tick 64 × 52; the broadcast starts viewers at 64 × 102 and holds 64 × 130.
    c.broadcastSync({ tick: 64 * 102, maxtick: 64 * 130, tps: 64 }, 12_000);
    expect(c.behindBroadcast(12_000)).toEqual({ joinSec: 50, newestSec: 78, samples: 1 });
    c.broadcastSync({ tick: 'soon' }, 13_000); // not a tick: ignored
    expect(c.behindBroadcast(13_000)!.samples).toBe(1);
    expect(c.behindBroadcast(40_000)).toBeNull(); // older than 20 s
    // Anything measured or set replaces the assumption.
    c.setFixed(4);
    expect(c.lead(0)).toMatchObject({ source: 'fixed', sec: 4 });
    c.setFixed(null);
    expect(c.lead(0)).toMatchObject({ source: 'assumed' });
  });

  it('estimates the lead from the /sync gap and the client start delay when nothing measured it', () => {
    const c = new PlaybackClock({ estimate: true });
    // No /sync answer yet: the typical delay.
    expect(c.lead(0)).toMatchObject({ source: 'estimated', sec: DEFAULT_LEAD_SEC, samples: 0 });
    // Telemetry 20 s ahead of where the broadcast starts a viewer, plus the client's typical start delay.
    c.telemetry(64 * 100, 100, 10_000);
    c.broadcastSync({ tick: 64 * 80, tps: 64 }, 10_000);
    expect(c.lead(10_000)!.sec).toBeCloseTo(20 + CLIENT_DELAY_SEC, 5);
    expect(c.estimated(10_000)!.basis).toMatch(/20\.0 s ahead of where the broadcast starts a viewer, plus the 8\.5 s the client typically adds/);
    // The client said its delay: that replaces the typical one. The last gap stands after the answers go stale.
    c.clientDelay(9.19);
    expect(c.lead(60_000)).toMatchObject({ source: 'estimated', samples: 0 });
    expect(c.lead(60_000)!.sec).toBeCloseTo(29.19, 5);
    expect(c.estimated(60_000)!.basis).toMatch(/last \/sync answer.*9\.2 s the client said it adds/);
    // Anything measured or set replaces the estimate.
    c.setFixed(33);
    expect(c.lead(60_000)).toMatchObject({ source: 'fixed', sec: 33 });
    expect(new PlaybackClock().lead(0)).toBeNull();
  });

  // The playback lines below are SYNTHETIC, made up in the format the Deadlock client prints (OBSERVER.md §7).
  const buffer = (fragment: number, rate: number, ticks: number) =>
    `[${fragment}] Stream buffered fragments falling behind, adjusting target playback rate to ${rate.toFixed(2)}. ( buffered: ${(ticks / 64).toFixed(6)}s, ${ticks} ticks)`;

  it("places the picture by the client's playback lines and carries it forward as telemetry drifts", () => {
    const c = new PlaybackClock({ estimate: true });
    c.telemetry(64 * 100, 100, 10_000);
    // A buffer line before any /sync answer waits for the fragments to be placed.
    expect(c.playbackLine(buffer(46, 0.8, 320), 10_000)).toBe('moving');
    expect(c.lead(10_000)).toMatchObject({ source: 'estimated' });
    // Fragment 45 starts at 90 s, each 3 s long: fragment 46 + 2 starts at 99 s, so the picture is 320 ticks (5 s) before.
    c.broadcastSync({ tick: 64 * 90, fragment: 45, keyframe_interval: 3, tps: 64 }, 10_000);
    expect(c.pictureTick(10_000)).toBe(64 * 94);
    expect(c.lead(10_000)).toMatchObject({ source: 'playback', samples: 1 });
    expect(c.lead(10_000)!.sec).toBeCloseTo(6, 5);
    // 0.8x for half a second, then 1x.
    expect(c.pictureTick(12_000)! / 64).toBeCloseTo(95.9, 5);
    // The telemetry catches up (10 s in 5 s) while the picture plays on: the lead grows with it, where an estimate wouldn't.
    c.telemetry(64 * 110, 110, 15_000);
    expect(c.lead(15_000)!.sec).toBeCloseTo(110 - 98.9, 5);
    // The client's own tick as its stream enters delta frames places the picture too; other lines say nothing.
    expect(c.playbackLine('6528. Stream State Before Delta Frames -> Delta Frames, fragment 49', 15_000)).toBe('moving');
    expect(c.lead(15_000)).toMatchObject({ source: 'playback', samples: 2 });
    expect(c.lead(15_000)!.sec).toBeCloseTo(8, 5);
    expect(c.playbackLine('3491. Stream State Waiting For Keyframe -> Full Frame, fragment 49', 15_000)).toBeNull(); // the previous map's tick
    expect(c.playbackLine('CSVCMsg_UserCommands_t: command 5000 for slot 3 follows command 4999', 15_000)).toBeNull(); // a player's own count
    expect(c.lead(15_000)!.sec).toBeCloseTo(8, 5);
    // The stream stopped: the estimate again until the next line.
    expect(c.playbackLine('6600. Stream State Delta Frames -> Stop, fragment 50', 16_000)).toBe('stopped');
    expect(c.lead(16_000)).toMatchObject({ source: 'estimated' });
  });

  it('moves the cuts by the operator\'s correction, for the source it was given on', () => {
    const c = new PlaybackClock({ estimate: true });
    expect(c.nudge(-1, 0)).toBe(-1);
    expect(c.nudge(-1, 0)).toBe(-2); // cuts still late: the picture is closer to the telemetry
    expect(c.lead(0)).toMatchObject({ source: 'estimated', sec: DEFAULT_LEAD_SEC - 2 });
    c.telemetry(64 * 100, 100, 10_000);
    c.playbackLine('5760. Stream State Before Delta Frames -> Delta Frames, fragment 30', 10_000);
    expect(c.lead(10_000)).toMatchObject({ source: 'playback', sec: 10 }); // measured now: the estimate's correction is out
    expect(c.nudge(1, 10_000)).toBe(1);
    expect(c.lead(10_000)!.sec).toBe(11);
    expect(c.nudge(100, 10_000)).toBe(15);
    expect(c.nudge(null, 10_000)).toBeNull();
    expect(c.lead(10_000)!.sec).toBe(10);
    c.nudge(2, 10_000); c.setFixed(8, 11_000);
    expect(c.lead(11_000)).toMatchObject({ source: 'fixed', sec: 8 });
  });

  it('stands still after a slow buffer line, and a lead the operator gives later counts until the next line', () => {
    const c = new PlaybackClock({ fixedLeadSec: 20 });
    c.telemetry(64 * 100, 100, 10_000);
    c.broadcastSync({ tick: 64 * 90, fragment: 45, keyframe_interval: 3, tps: 64 }, 10_000);
    c.playbackLine(buffer(46, 0.25, 320), 10_000);
    // Measured, so it wins over the --lead given at the start.
    expect(c.lead(10_000)).toMatchObject({ source: 'playback' });
    expect(c.lead(10_000)!.sec).toBeCloseTo(6, 5);
    // After 0.25x the client stood still about 3.5 s before playing at 1x again, and the clock is unsure around then.
    expect(c.pictureTick(13_000)).toBe(64 * 94);
    expect(c.pictureTick(14_500)).toBe(64 * 95);
    expect(c.pictureUnsure(15_500)).toBe(true);
    expect(c.pictureUnsure(15_600)).toBe(false);
    // :lead after the newest line counts instead, until the client's next line.
    c.setFixed(12, 11_000);
    expect(c.lead(11_000)).toMatchObject({ source: 'fixed', sec: 12 });
    c.playbackLine(buffer(46, 0.9, 256), 12_000);
    expect(c.lead(12_000)).toMatchObject({ source: 'playback' });
    expect(c.lead(12_000)!.sec).toBeCloseTo(102 - 95, 5);
    expect(c.pictureUnsure(12_000)).toBe(false);
    // Fresh console Tick lines still come first.
    c.consoleTick(64 * 99, 12_000);
    expect(c.lead(12_000)).toMatchObject({ source: 'console' });
  });
});

describe('observer camera targeting', () => {
  it('builds spec_player by entity index (with an offset) or by quoted name, and refuses unsafe names', () => {
    // spec_player takes the player controller's entity index, not the player slot (gate G4).
    expect(targetCommand({ by: 'entity', offset: 0 }, { controller: 6, slot: 12, name: 'Cy' })).toBe('spec_player 6');
    expect(targetCommand({ by: 'entity', offset: -1 }, { controller: 6, slot: 12, name: 'Cy' })).toBe('spec_player 5');
    expect(targetCommand({ by: 'entity', offset: 0 }, { controller: 6, slot: null, name: null })).toBe('spec_player 6');
    expect(targetCommand({ by: 'entity', offset: 0 }, undefined)).toBeNull();
    expect(targetCommand({ by: 'name' }, { controller: 6, slot: 7, name: 'Cy' })).toBe('spec_player "Cy"');
    expect(targetCommand({ by: 'name' }, { controller: 6, slot: 7, name: 'a"; quit' })).toBeNull();
    expect(targetCommand({ by: 'name' }, undefined)).toBeNull();
    // The top bar has places 1-12 only.
    expect(targetCommand({ by: 'topbar', offset: 0 }, { controller: 6, slot: 7, name: 'Cy' })).toBe('citadel_spectate_topbar_player 7');
    expect(targetCommand({ by: 'topbar', offset: -1 }, { controller: 6, slot: 1, name: 'Cy' })).toBeNull();
    expect(targetCommand({ by: 'topbar', offset: 1 }, { controller: 6, slot: 12, name: 'Cy' })).toBeNull();
    expect(targetCommand({ by: 'topbar', offset: 0 }, { controller: 6, slot: null, name: 'Cy' })).toBeNull();
  });
});

describe('observer spectator agent (synthetic match, fake console)', () => {
  it('holds while the picture delay is unknown', () => {
    const { link, agent } = play({ untilMs: 12_000 });
    expect(link.sent).toEqual([]);
    expect(agent.hold?.reason).toBe('sync');
  });

  it('cuts on an estimated delay instead of holding, says so once, and takes the client delay from its console', () => {
    const link = new FakeLink(); const notes: AgentNote[] = [];
    const clock = new PlaybackClock({ estimate: true });
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock, onNote: (n) => notes.push(n), now: () => fakeNow });
    agent.consoleLine('GetStreamStartReference: Compensating for delay of 2.5 seconds', 0);
    // Telemetry 0.5 s ahead of where the broadcast starts a viewer, so the estimate is 3 s.
    const sync = (now: number) => { if (!(now % 1000)) clock.broadcastSync({ tick: Math.round(((now - 1000) / 1000 - 0.5) * 64), tps: 64 }, now); };
    play({ agent, link, untilMs: 15_000, each: sync });
    expect(link.sent.length).toBeGreaterThan(0);
    expect(agent.status().lead).toMatchObject({ source: 'estimated' });
    expect(agent.status().lead!.sec).toBeCloseTo(3, 1);
    const est = notes.filter((n) => n.kind === 'estimate');
    expect(est).toHaveLength(1);
    expect(est[0]).toMatchObject({ basis: expect.stringMatching(/2\.5 s the client said it adds/) });
  });

  it('cuts as the picture reaches each decision, a little ahead of the action', () => {
    const { sent, link, agent } = play({ leadSec: 3, untilMs: 15_000 });
    expect(sent.length).toBeGreaterThan(0);
    const switches = agent.run.result().log.filter((d) => d.action === 'switch');
    // Each cut is the director's switch, sent when the picture (3 s behind) is about 1.5 s short of it.
    for (const s of sent) {
      expect(switches).toContain(s.decision);
      expect(s.lateSec!).toBeGreaterThan(-1.75);
      expect(s.lateSec!).toBeLessThan(-1.25);
      expect(s.at - (1000 + s.decision.time * 1000)).toBeGreaterThanOrEqual(1300);
    }
    expect(link.sent).toEqual(sent.map((s) => `spec_player ${s.controller}`));
  });

  it('with plan on, lets the lookahead planner cut when the lead allows, and the director otherwise', () => {
    const planned = play({ leadSec: 10, plan: true, untilMs: 20_000 });
    expect(planned.agent.planner).not.toBeNull();
    expect(planned.sent.length).toBeGreaterThan(0);
    const switches = planned.agent.run.result().log.filter((d) => d.action === 'switch');
    for (const s of planned.sent) {
      expect(switches).not.toContain(s.decision);
      expect(['initial', 'planned', 'target-dead', 'target-lost']).toContain(s.decision.why);
      expect(s.decision.shot!.target).toBe(s.controller);
    }
    expect(planned.link.sent).toEqual(planned.sent.map((s) => `spec_player ${s.controller}`));
    expect(planned.agent.status(fakeNow)).toMatchObject({ planning: true });
    // A picture 3 s behind is too close for the planner (plan.minLeadSec): the director's cuts go out as before.
    const near = play({ leadSec: 3, plan: true, untilMs: 15_000 });
    const nearSwitches = near.agent.run.result().log.filter((d) => d.action === 'switch');
    expect(near.sent.length).toBeGreaterThan(0);
    for (const s of near.sent) expect(nearSwitches).toContain(s.decision);
    expect(near.agent.planning).toBe(false);
  });

  it('targets by name when asked', () => {
    const { sent, link, agent } = play({ leadSec: 3, targeting: { by: 'name' }, untilMs: 15_000 });
    expect(link.sent).toEqual(sent.map((s) => `spec_player "${agent.hero(s.controller)!.name}"`));
  });

  it('holds when telemetry arrives after the picture (a real-time spectator)', () => {
    const { link, agent } = play({ leadSec: -6, untilMs: 12_000 });
    expect(link.sent).toEqual([]);
    expect(agent.hold?.reason).toBe('late');
  });

  /** An agent as a dry run makes it (the lead assumed 0), with `/sync` answers placing the broadcast `aheadSec(now)` ahead of the telemetry. */
  const watching = (picture: 'broadcast' | 'lobby' | null, o: { leadSec?: number } = {}) => {
    const link = new FakeLink(); const notes: AgentNote[] = [];
    const clock = new PlaybackClock({ assumedLeadSec: 0, fixedLeadSec: o.leadSec ?? null });
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock, picture, onNote: (n) => notes.push(n), now: () => fakeNow });
    // The synthetic telemetry's tick is 64 × (receipt ms − 1000) / 1000; the broadcast holds 24 s more than where it starts a viewer.
    const sync = (aheadSec: (now: number) => number) => (now: number) => {
      if (now % 1000) return;
      const join = ((now - 1000) / 1000 + aheadSec(now)) * 64;
      clock.broadcastSync({ tick: Math.round(join), maxtick: Math.round(join + 24 * 64), tps: 64 }, now);
    };
    return { link, notes, agent, sync, holds: () => notes.filter((n): n is Extract<AgentNote, { kind: 'hold' }> => n.kind === 'hold') };
  };

  it('holds while the broadcast starts viewers ahead of the telemetry, and drives once the telemetry catches up', () => {
    const w = watching('broadcast');
    play({ agent: w.agent, link: w.link, untilMs: 8000, each: w.sync(() => 60) });
    expect(w.link.sent).toEqual([]);
    expect(w.agent.hold).toMatchObject({ reason: 'late', note: expect.stringMatching(/^telemetry is 60 s behind where Valve's broadcast starts a viewer/) });
    // Said once, not again each time the gap moves by a second.
    expect(w.holds().filter((n) => n.hold.reason === 'late')).toHaveLength(1);
    // The kill on screen hasn't arrived, so a mark would match an earlier one.
    expect(w.agent.mark(8000)).toEqual({ refused: expect.stringMatching(/60 s behind the broadcast/) });
    expect(w.agent.clock.lead(8000)).toMatchObject({ source: 'assumed' });
    // live-events catches up: the broadcast now starts viewers 20 s behind the telemetry (the median of 5 answers turns at the third).
    play({ agent: w.agent, link: w.link, fromMs: 8000, untilMs: 14_000, each: w.sync(() => -20) });
    expect(w.notes.some((n) => n.kind === 'driving' && n.at >= 10_000 && n.at < 11_000)).toBe(true);
    expect(w.link.sent.length).toBeGreaterThan(0);
    expect(w.agent.status().broadcast).toMatchObject({ joinSec: expect.closeTo(-20, 0), newestSec: expect.closeTo(4, 0) });
  });

  it('lets a lead the operator set override the broadcast check, but not an unknown picture', () => {
    const set = watching(null, { leadSec: 2 });
    play({ agent: set.agent, link: set.link, untilMs: 8000, each: set.sync(() => 60) });
    expect(set.link.sent.length).toBeGreaterThan(0);
    const unknown = watching(null);
    play({ agent: unknown.agent, link: unknown.link, untilMs: 8000, each: unknown.sync(() => 60) });
    expect(unknown.agent.hold?.reason).toBe('late');
    expect(unknown.link.sent).toEqual([]);
  });

  it('always holds the cuts for a lobby spectator slot, takes still go out, and :watch broadcast lets it drive', () => {
    const w = watching('lobby');
    play({ agent: w.agent, link: w.link, untilMs: 6000 });
    expect(w.link.sent).toEqual([]);
    expect(w.agent.hold).toMatchObject({ reason: 'late', note: expect.stringMatching(/lobby spectator slot.*ahead of Valve's broadcast/) });
    expect(w.agent.hold!.note).not.toMatch(/newest tick/); // no /sync answers, so no numbers
    expect(w.agent.mark(6000)).toEqual({ refused: expect.stringMatching(/lobby spectator slot is ahead/) });
    w.agent.command({ kind: 'take', target: 4 }, 6000);
    expect(w.link.sent).toEqual(['spec_player 4']);
    w.agent.command({ kind: 'release' }, 6100);
    expect(w.agent.hold?.reason).toBe('late');
    play({ agent: w.agent, link: w.link, fromMs: 6100, untilMs: 8000, each: w.sync(() => 30) });
    expect(w.agent.hold!.note).toMatch(/it's also 54 s behind the broadcast's newest tick/);
    w.agent.setPicture('broadcast', 8000);
    expect(w.agent.hold?.reason).toBe('late'); // the broadcast check now: 30 s behind where it starts a viewer
    const fresh = watching('lobby');
    play({ agent: fresh.agent, link: fresh.link, untilMs: 6000 });
    fresh.agent.setPicture('broadcast', 6000);
    expect(fresh.agent.hold).toBeNull();
    expect(fresh.link.sent).toHaveLength(1);
  });

  it("sends nothing until the console answers, then the current target", () => {
    const link = new FakeLink(); link.verified = false;
    const first = play({ leadSec: 3, link, untilMs: 8000 });
    expect(link.sent).toEqual([]);
    expect(first.agent.hold?.reason).toBe('link');
    link.verified = true;
    first.agent.tick(8100);
    expect(link.sent).toHaveLength(1);
    expect(link.sent[0]).toBe(`spec_player ${first.agent.hero(first.agent.wanted!.controller)!.slot}`);
  });

  it('pauses for the operator and sends the current target again on resume', () => {
    const { agent, link } = play({ leadSec: 3, untilMs: 8000 });
    const before = link.sent.length;
    expect(before).toBeGreaterThan(0);
    agent.pause();
    expect(agent.hold?.reason).toBe('operator');
    play({ agent, fromMs: 8000, untilMs: 12_000 });
    expect(link.sent).toHaveLength(before);
    agent.resume();
    expect(link.sent).toHaveLength(before + 1);
    expect(link.sent.at(-1)).toBe(`spec_player ${agent.hero(agent.wanted!.controller)!.slot}`);
  });

  it('sends an operator take at once, even before the picture delay is known', () => {
    const { agent, link } = play({ untilMs: 5000 });
    expect(link.sent).toEqual([]);
    agent.command({ kind: 'take', target: 4 }, 5000);
    expect(link.sent).toEqual(['spec_player 4']);
    agent.command({ kind: 'release' }, 5100);
    expect(agent.hold?.reason).toBe('sync');
    expect(() => agent.command({ kind: 'take', target: 99 }, 5200)).toThrow(/not in this match/);
  });

  // SYNTHETIC: four heroes far apart; hero 2 dies at 40 s and respawns at 70 s. The picture is 15 s behind.
  for (const plan of [true, false]) for (const kind of ['lock', 'take'] as const) {
    it(`keeps a ${kind === 'lock' ? 'locked' : 'taken'} hero on camera, steps aside while they are dead and goes back (planner ${plan ? 'on' : 'off'})`, () => {
      const run = (stay: boolean) => {
        const link = new FakeLink(); const notes: AgentNote[] = []; const shown: Array<{ ct: number; hero: number }> = [];
        const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock: new PlaybackClock({ fixedLeadSec: 15 }), onNote: (n) => notes.push(n), now: () => fakeNow, plan });
        const at = (t: number) => 1000 + t * 1000;
        const ev = (name: string, t: number, d: Record<string, unknown>) => agent.event(name, { tick: Math.round(t * 64), game_time: t, ...d }, at(t));
        for (const c of [1, 2, 3, 4]) ev('player_controller_entity_create', 0, { entity_index: c, team: c % 2 ? 2 : 3, player_slot: c, pawn: 100 + c });
        for (let i = 0; i <= 220; i++) {
          const t = i / 2; const dead = t >= 40 && t < 70;
          if (t === 40) { ev('player_pawn_entity_update', t, { entity_index: 102, controller: 2, health: 0 }); ev('hero_killed', t, { entindex_victim: 102, entindex_attacker: 101 }); }
          if (t === 44) ev('player_controller_entity_update', t, { entity_index: 2, pawn: 3900 });
          if (t === 70) ev('player_controller_entity_update', t, { entity_index: 2, pawn: 102 });
          for (const c of [1, 2, 3, 4]) if (c !== 2 || !dead) ev('player_pawn_entity_update', t, { entity_index: 100 + c, controller: c, team: c % 2 ? 2 : 3, position: [c * 20_000, 0, 0], health: 1000, max_health: 1000 });
          fakeNow = at(t); agent.tick(fakeNow);
          if (t === 20) {
            agent.command({ kind: 'take', target: 2 }, fakeNow);
            // The lock keeps the hero on air, whatever the director itself would show.
            if (kind === 'lock') { agent.command({ kind: 'release' }, fakeNow); agent.command({ kind: 'lock' }, fakeNow); }
            if (stay) agent.setStay(true, fakeNow);
          }
          if (t > 20) shown.push({ ct: t - 15, hero: agent.onAir!.controller });
        }
        return { agent, link, notes, shown };
      };
      const r = run(false);
      const heroes = (from: number, to: number) => [...new Set(r.shown.filter((x) => x.ct >= from && x.ct <= to).map((x) => x.hero))];
      expect(heroes(5.5, 41.5)).toEqual([2]); // held, well past the longest shot either would give
      expect(heroes(45, 69.5)).not.toContain(2); // the death shown, then away
      expect(heroes(72, 95)).toEqual([2]); // back after the respawn
      expect(r.notes.filter((n) => n.kind === 'pin')).toMatchObject([{ controller: 2, away: true }, { controller: 2, away: false }]);
      r.agent.command({ kind: kind === 'lock' ? 'unlock' : 'release' }, fakeNow);
      expect(r.agent.pin).toBeNull();
      expect(new Set(run(true).shown.map((x) => x.hero))).toEqual(new Set([2]));
    });
  }

  it("takes the picture from the client's log when the console missed it, and the console's own lines over the log's", () => {
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link: new FakeLink(), targeting: { by: 'entity', offset: 0 }, clock: new PlaybackClock({ estimate: true }), now: () => fakeNow });
    agent.clock.telemetry(64 * 100, 100, 100_000);
    agent.logLine('4800. Stream State Before Delta Frames -> Delta Frames, fragment 25', 90_000); // 75 s, 10 s ago
    expect(agent.clock.lead(100_000)).toMatchObject({ source: 'playback', sec: 15 });
    expect(agent.clock.pictureCoarse).toBe(true);
    agent.consoleLine('5504. Stream State Before Delta Frames -> Delta Frames, fragment 28', 100_000); // 86 s
    expect(agent.clock.pictureCoarse).toBe(false);
    agent.logLine('5440. Stream State Before Delta Frames -> Delta Frames, fragment 28', 100_500); // the same moment, from the log
    agent.logLine(null, 100_500);
    expect(agent.clock.lead(100_000)).toMatchObject({ source: 'playback', sec: 14 });
    agent.logLine(null, 102_000); // the client left the broadcast
    expect(agent.clock.lead(102_000)).toMatchObject({ source: 'estimated' });
  });

  it("times its cuts on the picture the client's playback lines measure, over the estimate and the broadcast check", () => {
    const link = new FakeLink(); const notes: AgentNote[] = [];
    const clock = new PlaybackClock({ estimate: true });
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock, onNote: (n) => notes.push(n), now: () => fakeNow });
    // Each second a /sync answer has the broadcast start viewers about 10 s ahead of the telemetry (which alone holds the
    // cuts as late), on fragments of 192 ticks with fragment f at tick 192 f. From 4 s, SYNTHETIC buffer lines put the
    // client's picture 3 s behind the telemetry.
    const feed = (now: number) => {
      if (now % 1000 || now < 1000) return;
      const tel = ((now - 1000) / 1000) * 64;
      const f = Math.floor((tel + 10 * 64) / 192);
      clock.broadcastSync({ tick: f * 192, fragment: f, keyframe_interval: 3, tps: 64 }, now);
      if (now < 4000) return;
      const picture = tel - 3 * 64; const F = Math.ceil(picture / 192); const ticks = (F + 2) * 192 - picture;
      agent.consoleLine(`[${F}] Stream buffered fragments falling behind, adjusting target playback rate to 0.90. ( buffered: ${(ticks / 64).toFixed(6)}s, ${ticks} ticks)`, now);
    };
    play({ agent, link, untilMs: 3900, each: feed });
    expect(agent.hold?.reason).toBe('late');
    expect(link.sent).toEqual([]);
    play({ agent, link, fromMs: 3900, untilMs: 15_000, each: feed });
    expect(agent.status().lead).toMatchObject({ source: 'playback' });
    expect(agent.status().lead!.sec).toBeCloseTo(3, 5);
    expect(link.sent.length).toBeGreaterThan(0);
    const measured = notes.filter((n) => n.kind === 'measured');
    expect(measured).toEqual([{ kind: 'measured', at: 4000, sec: expect.closeTo(3, 5) }]);
    // The first hero goes out as the measurement releases the hold; later cuts about 1.5 s ahead of each decision, as on
    // a lead of 3 s set by hand.
    const [first, ...later] = notes.filter((n): n is Extract<AgentNote, { kind: 'sent' }> => n.kind === 'sent');
    expect(first).toMatchObject({ at: 4000, decision: { why: 'initial' } });
    expect(later.length).toBeGreaterThan(0);
    for (const s of later) {
      expect(s.lateSec!).toBeGreaterThan(-1.8);
      expect(s.lateSec!).toBeLessThan(-1.2);
    }
    // The stream stops: held as stalled. It starts again: driving on the client's tick, measured once more.
    agent.consoleLine('832. Stream State Delta Frames -> Stop, fragment 4', 15_100);
    agent.tick(15_100);
    expect(agent.hold?.reason).toBe('stalled');
    expect(agent.clock.lead(15_100)).toMatchObject({ source: 'estimated' });
    agent.consoleLine('717. Stream State Before Delta Frames -> Delta Frames, fragment 4', 15_200);
    agent.tick(15_200);
    expect(agent.hold).toBeNull();
    expect(agent.clock.lead(15_200)).toMatchObject({ source: 'playback' });
    expect(agent.clock.lead(15_200)!.sec).toBeCloseTo(14.2 - 717 / 64, 5);
    expect(notes.filter((n) => n.kind === 'measured')).toHaveLength(2);
    // A broken playcast forgets the measured picture as well as holding.
    agent.consoleLine('Playcast cannot retrieve fragment 5', 15_300);
    agent.tick(15_300);
    expect(agent.hold?.reason).toBe('stalled');
    expect(agent.clock.lead(15_300)).toMatchObject({ source: 'estimated' });
  });

  // Deadlock crashed both times a camera command named a hero dead in the picture (OBSERVER.md §7). Hand-made events:
  // hero 2 dies at 5 s, its controller moves to an observer pawn at 9 s and back at the respawn, 20 s.
  it('never cuts to a hero who is dead in the picture, an operator take included', () => {
    const link = new FakeLink(); const notes: AgentNote[] = [];
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock: new PlaybackClock({ fixedLeadSec: 10 }), onNote: (n) => notes.push(n), now: () => fakeNow });
    const at = (t: number) => 1000 + t * 1000;
    const ev = (name: string, t: number, d: Record<string, unknown>) => agent.event(name, { tick: Math.round(t * 64), game_time: t, ...d }, at(t));
    ev('player_controller_entity_create', 0, { entity_index: 1, team: 2, player_slot: 1, pawn: 101 });
    ev('player_controller_entity_create', 0, { entity_index: 2, team: 3, player_slot: 2, pawn: 102 });
    const feed = (from: number, to: number) => {
      for (let t = from; t <= to + 1e-9; t = Math.round((t + 0.5) * 10) / 10) {
        if (t === 5) { ev('player_pawn_entity_update', 5, { entity_index: 102, controller: 2, health: 0 }); ev('hero_killed', 5, { entindex_victim: 102, entindex_attacker: 101 }); }
        if (t === 9) ev('player_controller_entity_update', 9, { entity_index: 2, pawn: 3900 });
        if (t === 20) ev('player_controller_entity_update', 20, { entity_index: 2, pawn: 102 });
        ev('player_pawn_entity_update', t, { entity_index: 101, controller: 1, team: 2, position: [0, 0, 0], health: 1000, max_health: 1000 });
        if (t < 5 || t >= 20) ev('player_pawn_entity_update', t, { entity_index: 102, controller: 2, team: 3, position: [30000, 0, 0], health: 1000, max_health: 1000 });
        fakeNow = at(t); agent.tick(fakeNow);
      }
    };
    feed(0, 25); // telemetry at 25 s, the picture at 15 s: hero 2 is alive in telemetry, dead in the picture
    const before = link.sent.length;
    agent.command({ kind: 'take', target: 2 }, fakeNow);
    expect(link.sent).toHaveLength(before);
    // The director keeps the camera meanwhile, rather than holding it until the respawn.
    expect(agent.hold).toBeNull();
    expect(agent.pin).toEqual({ target: 2, stay: false, away: true });
    // Told to stay, it waits for the respawn as before: still no cut to a dead hero.
    expect(agent.setStay(true, fakeNow)).toBe(true);
    expect(agent.hold).toMatchObject({ reason: 'target', note: expect.stringMatching(/dead in the picture/) });
    expect(link.sent).toHaveLength(before);
    feed(25.5, 32); // the picture reaches 22 s: alive since 20 s, past the 1 s margin
    expect(link.sent.at(-1)).toBe('spec_player 2');
  });

  // The estimate was up to 34 s ahead of the measured picture and tens of seconds behind it on recorded runs.
  it('with only an estimated delay, keeps clear of a hero who was dead anywhere the picture may be', () => {
    const link = new FakeLink();
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock: new PlaybackClock({ estimate: true }), now: () => fakeNow });
    const at = (t: number) => 1000 + t * 1000;
    const ev = (name: string, t: number, d: Record<string, unknown>) => agent.event(name, { tick: Math.round(t * 64), game_time: t, ...d }, at(t));
    for (const c of [1, 2]) ev('player_controller_entity_create', 0, { entity_index: c, team: c + 1, player_slot: c, pawn: 100 + c });
    const feed = (from: number, to: number) => {
      for (let t = from; t <= to; t += 0.5) {
        if (t === 50) ev('player_pawn_entity_update', t, { entity_index: 102, controller: 2, health: 0 });
        if (t === 54) ev('player_controller_entity_update', t, { entity_index: 2, pawn: 3900 });
        if (t === 60) ev('player_controller_entity_update', t, { entity_index: 2, pawn: 102 });
        for (const c of [1, 2]) if (c === 1 || t < 50 || t >= 60) ev('player_pawn_entity_update', t, { entity_index: 100 + c, controller: c, team: c + 1, position: [c * 20_000, 0, 0], health: 1000, max_health: 1000 });
        fakeNow = at(t); agent.tick(fakeNow);
      }
    };
    feed(0, 100); // no /sync: the estimate is 28 s, so the picture is taken to be at 72 s, 12 s after the respawn
    expect(agent.clock.lead(fakeNow)).toMatchObject({ source: 'estimated', sec: 28 });
    const n = link.sent.length;
    agent.command({ kind: 'take', target: 2 }, fakeNow);
    expect(agent.pin).toMatchObject({ target: 2, away: true }); // the director carries on until it's safe
    expect(agent.hold).toBeNull();
    agent.setStay(true, fakeNow);
    expect(agent.hold).toMatchObject({ reason: 'target', note: expect.stringMatching(/may be dead in the picture/) });
    expect(link.sent.slice(n)).not.toContain('spec_player 2');
    feed(100.5, 120); // the picture at 92 s by the estimate: the death is more than 30 s back
    expect(link.sent.at(-1)).toBe('spec_player 2');
  });

  // The game's own lines when the observer was restarted on a match it was already playing (162273696, December 2026).
  const OLD_STOPS = ['58798. Stream State Delta Frames -> Stop, fragment 291', 'Disconnecting from server: NETWORK_DISCONNECT_HLTVSTOP'];

  it('says the broadcast is loading after its own playcast, and drives again by itself once it plays', () => {
    const { agent, link } = play({ untilMs: 6000 });
    agent.broadcastLoading(6000);
    for (const l of OLD_STOPS) agent.consoleLine(l, 6050);
    agent.tick(6100);
    expect(agent.hold).toMatchObject({ reason: 'stalled', note: expect.stringMatching(/loading the broadcast/) });
    expect(agent.hold!.note).not.toMatch(/:resume/);
    const n = link.sent.length;
    for (const l of ['18101. Stream State Stop -> Sync, fragment 291', '0. Stream State Start -> Map Loaded, fragment 293', '160. Stream State Map Loaded -> Waiting For Keyframe, fragment 294']) agent.consoleLine(l, 6200);
    agent.tick(6300);
    expect(agent.hold?.reason).toBe('stalled'); // still loading
    expect(link.sent.length).toBe(n);
    agent.consoleLine(`${Math.round((agent.clock.edge(6400)! - 2) * 64)}. Stream State Full Frame -> Before Delta Frames, fragment 294`, 6400);
    agent.tick(6400);
    expect(agent.hold).toBeNull(); // no resume
  });

  it('still asks for :resume when a broadcast stops on its own, never loads, or cannot be read', () => {
    const stop = (agent: SpectatorAgent, at: number) => { for (const l of OLD_STOPS) agent.consoleLine(l, at); agent.tick(at); };
    const alone = play({ untilMs: 6000 }).agent;
    stop(alone, 6100);
    expect(alone.hold?.note).toMatch(/:resume/);
    const slow = play({ untilMs: 6000 }).agent;
    slow.broadcastLoading(-25_000);
    stop(slow, 4900); expect(slow.hold?.note).toMatch(/loading the broadcast/);
    slow.tick(5100); expect(slow.hold?.note).toMatch(/:resume/);
    const failed = play({ untilMs: 6000 }).agent;
    failed.broadcastLoading(6000);
    failed.consoleLine('Playcast cannot retrieve fragment 13', 6100); failed.tick(6100);
    expect(failed.hold?.note).toMatch(/cannot retrieve.*:resume/);
  });

  it('reads the console: playback ticks set the delay, a broken playcast or a refused spec_player holds', () => {
    const { agent, link } = play({ untilMs: 6000 });
    const edge = agent.clock.edge(6000)!;
    agent.consoleLine(`0.00, Tick: ${Math.round((edge - 2) * 64)}. playcast: Play delta Fragment 12`, 6000);
    expect(agent.clock.lead(6000)).toMatchObject({ source: 'console' });
    expect(agent.clock.lead(6000)!.sec).toBeCloseTo(2, 1);
    agent.tick(6000);
    expect(agent.hold).toBeNull();
    expect(link.sent.length).toBeGreaterThan(0);

    agent.consoleLine('Playcast cannot retrieve fragment 13', 6100);
    agent.tick(6100);
    expect(agent.hold?.reason).toBe('stalled');
    agent.resume();
    agent.consoleLine(`0.00, Tick: ${Math.round((edge - 1.9) * 64)}. playcast: Play delta Fragment 13`, 6200);
    agent.tick(6200);
    expect(agent.hold).toBeNull();
    agent.tick(17_000); // no playback tick for 10 s
    expect(agent.hold?.reason).toBe('stalled');
    expect(agent.hold?.note).toMatch(/stopped printing/);
    agent.setLead(2, 17_000);
    agent.resume(); // the operator says the picture moves again
    expect(agent.hold?.reason).not.toBe('stalled');

    agent.consoleLine("Unknown command 'spec_player'", 17_100);
    agent.tick(17_100);
    expect(agent.hold?.reason).toBe('link');
    expect(agent.hold?.note).toMatch(/refused spec_player/);

    // The top bar command is a camera command too.
    const top = play({ untilMs: 6000 }).agent;
    top.consoleLine('Unknown command "citadel_spectate_topbar_player"!', 6000);
    top.tick(6000);
    expect(top.hold).toMatchObject({ reason: 'link', note: expect.stringMatching(/refused citadel_spectate_topbar_player/) });
  });
});

describe('observer netcon link (local fake console)', () => {
  const servers: net.Server[] = [];
  const links: NetconLink[] = [];
  afterEach(() => { for (const l of links.splice(0)) l.stop(); for (const s of servers.splice(0)) s.close(); });

  /** A fake console on a free local port. `answer` decides whether `echo` is answered. */
  async function fakeConsole(answer: (n: number) => boolean) {
    const got: string[] = []; let echoes = 0;
    const server = net.createServer((sock) => {
      let buf = '';
      sock.write('Deadlock console (fake)\n');
      sock.on('data', (c) => {
        buf += c.toString();
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          sock.write(`] ${line}\n`); // consoles may echo what was typed
          const m = /^echo (.*)$/.exec(line);
          if (m) { if (answer(echoes++)) sock.write(`${m[1]}\n`); } else got.push(line);
        }
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { port: (server.address() as net.AddressInfo).port, got };
  }

  function connect(port: number, o: { heartbeatMs?: number; answerMs?: number } = {}) {
    const states: Array<[NetconState, string]> = []; const lines: string[] = [];
    const link = new NetconLink({ host: '127.0.0.1', port, reconnectMs: 50, ...o, onLine: (l) => lines.push(l), onState: (s, n) => states.push([s, n]) });
    links.push(link); link.start();
    const until = (p: () => boolean, ms = 2000) => new Promise<void>((resolve, reject) => {
      const t0 = Date.now();
      const i = setInterval(() => { if (p()) { clearInterval(i); resolve(); } else if (Date.now() - t0 > ms) { clearInterval(i); reject(new Error(`timed out; states ${JSON.stringify(states)}`)); } }, 10);
    });
    return { link, states, lines, until };
  }

  it('refuses a console on another machine unless allowed', () => {
    expect(() => new NetconLink({ host: '10.0.0.5', port: 2121 })).toThrow(/no password/);
    expect(() => new NetconLink({ host: '10.0.0.5', port: 2121, allowRemote: true })).not.toThrow();
  });

  it('verifies the console with an echo check before sending anything', async () => {
    const fake = await fakeConsole(() => true);
    const c = connect(fake.port);
    expect(c.link.send('spec_player 1')).toBe(false);
    await c.until(() => c.link.verified);
    expect(c.link.send('spec_player 3')).toBe(true);
    await c.until(() => fake.got.includes('spec_player 3'));
    expect(fake.got).toEqual(['spec_player 3']);
    await c.until(() => c.lines.includes('] spec_player 3'));
    expect(c.lines.some((l) => l.includes('dbd-observer-'))).toBe(false); // its own checks stay out of the log
    expect(c.lines[0]).toBe('Deadlock console (fake)');
  });

  it('holds commands when the console never answers', async () => {
    const fake = await fakeConsole(() => false);
    const c = connect(fake.port, { answerMs: 100 });
    await c.until(() => c.states.some(([, n]) => n.includes("didn't answer")));
    expect(c.link.verified).toBe(false);
    expect(c.link.send('spec_player 3')).toBe(false);
    expect(fake.got).toEqual([]);
  });

  it('drops back to unverified when the console stops answering', async () => {
    const fake = await fakeConsole((n) => n === 0);
    const c = connect(fake.port, { heartbeatMs: 150, answerMs: 100 });
    await c.until(() => c.link.verified);
    await c.until(() => !c.link.verified);
    expect(c.link.state).toBe('unverified');
  });
});
