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
    expect(agent.hold).toMatchObject({ reason: 'target', note: expect.stringMatching(/dead in the picture/) });
    feed(25.5, 32); // the picture reaches 22 s: alive since 20 s, past the 1 s margin
    expect(link.sent.at(-1)).toBe('spec_player 2');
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
