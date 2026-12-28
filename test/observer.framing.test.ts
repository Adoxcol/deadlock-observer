import { describe, expect, it } from 'vitest';
import { SpectatorAgent, type AgentLink, type AgentNote } from '../src/observer/agent.js';
import type { Decision } from '../src/observer/director.js';
import {
  acrossYaw, briefCommand, cameraEstimate, CleanFeed, CLEAN_FEED, convarReply, fightCore, framingCommand, GameDisplay, GroundMap, HIDE_DISPLAY, heroesInFrame,
  inFrame, openShare, overviewCommand, parseRestoreCfg, overviewEnds, overviewPose, planOverview, reframeTo, SHOW_DISPLAY, viewFor, wantsOverview, type FightShape, type ShotOnAir,
} from '../src/observer/framing.js';
import { DEFAULT_PROFILE, resolveProfile, type DirectorConfig } from '../src/observer/profiles.js';
import { replayRecording } from '../src/observer/replay.js';
import { PlaybackClock } from '../src/observer/sync.js';
import { iterLines, syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only: hand-made fights and console replies, and the made-up 15 s match of the fixture.

// Far view is off by default (`farShots`); its rules are tested with it on.
const CAM = { ...DEFAULT_PROFILE.camera, farShots: true };
const IN = 'spec_dolly_in';
const OUT = 'spec_dolly_out';
const closeLine = Array(16).fill(IN).join(';');
const farLine = `${closeLine};${Array(8).fill(OUT).join(';')}`;

const fight = (o: Partial<FightShape> = {}): FightShape => ({
  id: 1, members: [1, 2, 3, 4, 5, 6], centroid: [0, 0, 100], spread: 1000, objective: false,
  teamCentroids: { 2: [0, -500, 100], 3: [0, 500, 100] }, ...o,
});

describe('observer framing: views and commands (P3)', () => {
  it('frames POV shots close, chase and overhead far, and keeps the listed heroes close', () => {
    expect(viewFor('pov', 1, CAM)).toBe('close');
    expect(viewFor('chase', 1, CAM)).toBe('far');
    expect(viewFor('overhead', null, CAM)).toBe('far');
    expect(viewFor('chase', 17, CAM)).toBe('close'); // Grey Talon, the guide's example
  });

  it('keeps every shot in close view by default, since far view does not turn with the player', () => {
    for (const kind of ['pov', 'chase', 'overhead'] as const) expect(viewFor(kind, 1, DEFAULT_PROFILE.camera)).toBe('close');
  });

  it('builds absolute dolly recipes that fit one console line with the cut in front', () => {
    expect(framingCommand('close', CAM)).toBe(closeLine);
    expect(framingCommand('far', CAM)).toBe(farLine);
    expect(framingCommand('close', { ...CAM, closeSteps: 0 })).toBe('');
    const most = framingCommand('far', { ...CAM, closeSteps: 16, farSteps: 16 });
    expect(`spec_player 31;${most}`.length).toBeLessThan(500);
    expect(briefCommand(`spec_player 5;${farLine}`)).toBe('spec_player 5;spec_dolly_in ×16;spec_dolly_out ×8');
  });

  it('opens an overview for 6+ heroes, or 4+ at an objective under attack', () => {
    expect(wantsOverview(fight(), CAM)).toBe(true);
    expect(wantsOverview(fight({ members: [1, 2, 3, 4] }), CAM)).toBe(false);
    expect(wantsOverview(fight({ members: [1, 2, 3, 4], objective: true }), CAM)).toBe(true);
    expect(wantsOverview(fight({ members: [1, 2, 3], objective: true }), CAM)).toBe(false);
    expect(wantsOverview(null, CAM)).toBe(false);
  });

  it('places the overview behind the fight, steeply above it, looking across it with Amber on the left', () => {
    // Amber at y −500, Sapphire at y +500: looking along −x, the left is −y.
    expect(acrossYaw(fight())).toBeCloseTo(180);
    // 600 + 0.6 × the spread (1000) is over distMax: 1100 away at 60°, so 550 back and 953 up; the angles go twice.
    expect(overviewCommand(fight(), CAM)).toBe('spec_goto 550 0 1053 60.0 180.0;spec_setang 60.0 180.0');
    // Swapped sides look the other way; with no sides it looks along defaultYaw; a tight fight is distMin (600) away.
    expect(acrossYaw(fight({ teamCentroids: { 2: [0, 500, 0], 3: [0, -500, 0] } }))).toBeCloseTo(0);
    expect(overviewCommand(fight({ spread: 4000, teamCentroids: {} }), CAM)).toBe('spec_goto 0 -550 1053 60.0 90.0;spec_setang 60.0 90.0');
    expect(overviewPose(fight({ spread: 0 }), CAM)).toMatchObject({ x: expect.closeTo(300, 6), z: expect.closeTo(100 + 600 * Math.sin(Math.PI / 3), 6), open: null });
  });

  it('turns the overview to look down a street heroes have walked rather than across the buildings beside it', () => {
    // A street along y at x ≈ 0: the sides at y ±500 put the camera east of the fight (yaw 180), over cells no hero reached.
    const street = new GroundMap();
    for (let y = -3000; y <= 3000; y += 50) for (const x of [-100, -50, 0, 50, 100]) street.add([x, y, 0]);
    const f = fight();
    // Sampled every 50 units out to the camera's spot: looking across, only the first 100 units are over the street.
    expect(openShare(street, f.centroid, 180, 550, 953)).toBeCloseTo(2 / 11);
    expect(openShare(street, f.centroid, 270, 550, 953)).toBe(1);
    // It turns only as far as it must for a clear sight line: 255°, 15° short of straight down the street, still over it.
    const v = overviewPose(f, CAM, street);
    expect(v).toMatchObject({ yaw: 255, open: 1 });
    expect(overviewCommand(f, CAM, street)).toBe(`spec_goto ${Math.round(v.x)} ${Math.round(v.y)} 1053 60.0 255.0;spec_setang 60.0 255.0`);
    // Where the preferred direction is open too, it keeps it. With no ground seen yet, every direction is closed.
    const open = new GroundMap();
    for (let x = -3000; x <= 3000; x += 50) for (let y = -3000; y <= 3000; y += 50) open.add([x, y, 0]);
    expect(overviewPose(f, CAM, open)).toMatchObject({ yaw: 180, open: 1 });
    expect(overviewPose(f, CAM, new GroundMap())).toMatchObject({ yaw: 180, open: 0 });
    expect(planOverview(f, CAM, new GroundMap())).toEqual({ skip: expect.stringMatching(/no clear spot/) });
    // A cell is open only with room above it: a rooftop as high as the sight line blocks it.
    const roof = new GroundMap();
    for (let y = -3000; y <= 3000; y += 50) for (const x of [-100, -50, 0, 50, 100]) roof.add([x, y, 1000]);
    expect(openShare(roof, f.centroid, 270, 550, 953)).toBe(0);
  });

  it("checks the sight line all the way to the camera's own spot", () => {
    // The sixth live run: a street that stops short of the camera. Samples every 150 units (150, 300, 450) all landed on
    // it; the camera, 550 back, sat over cells no hero had reached.
    const short = new GroundMap(50);
    for (let y = 0; y < 500; y += 25) for (const x of [-100, 0, 100]) short.add([x, y, 0]);
    const f = fight();
    expect(openShare(short, f.centroid, 270, 550, 953)).toBeCloseTo(9 / 11);
    expect(planOverview(f, { ...CAM, overview: { ...CAM.overview, defaultYaw: 270 } }, short)).toEqual({ skip: expect.stringMatching(/no clear spot/) });
  });

  it('frames the core of a strung-out fight, not the empty middle of it', () => {
    // Four heroes brawling around (2000, 0) and two stragglers far out: the centroid of all six is empty ground.
    const heroes = {
      1: { team: 2, position: [1900, -100, 0] }, 2: { team: 2, position: [2000, 100, 0] }, 3: { team: 3, position: [2100, -100, 0] },
      4: { team: 3, position: [2050, 150, 0] }, 5: { team: 2, position: [-2500, 0, 0] }, 6: { team: 3, position: [-2000, 2500, 0] },
    } as FightShape['heroes'];
    const f = fight({ centroid: [258, 425, 0], spread: 3000, heroes });
    const core = fightCore(f, CAM.overview.coreRadius);
    expect(core.members).toEqual([1, 2, 3, 4]);
    expect(core.centre[0]).toBeCloseTo(2012.5);
    const v = overviewPose(f, CAM);
    expect(v.target).toEqual(core.centre);
    // Close in on the core (its spread, not the fight's, sets the distance), and the four are in the picture.
    expect(Math.hypot(v.x - core.centre[0], v.y - core.centre[1], v.z - core.centre[2])).toBeCloseTo(CAM.overview.distMin + CAM.overview.distPerSpread * core.spread);
    expect(heroesInFrame(f, v, CAM)).toBe(4);
    const plan = planOverview(f, CAM, null);
    expect(plan).toMatchObject({ framed: 4, holdSec: CAM.overview.maxSec });
    // Without positions it falls back to the whole fight's centroid, as before.
    expect(fightCore(fight(), 700)).toMatchObject({ members: [1, 2, 3, 4, 5, 6], centre: [0, 0, 100], spread: 1000 });
  });

  it('opens no overview over a fight in the Mid-Boss pit, and ends one whose heroes went down there', () => {
    const at = (team: number, x: number, y: number) => ({ team, position: [x, y, 0] as [number, number, number] });
    const f = fight({ heroes: { 1: at(2, -100, -100), 2: at(2, 0, -100), 3: at(2, 100, -100), 4: at(3, -100, 100), 5: at(3, 0, 100), 6: at(3, 100, 100) } });
    const plan = planOverview(f, CAM, null);
    expect(plan).toMatchObject({ framed: 6 });
    expect(planOverview({ ...f, inPit: [1, 2, 3, 4] }, CAM, null)).toEqual({ skip: expect.stringMatching(/Mid-Boss pit/) });
    if (!('pose' in plan)) throw new Error('no overview');
    expect(overviewEnds(f, plan.pose, CAM)).toBe(null);
    expect(overviewEnds({ ...f, inPit: [1, 2, 3, 4, 5] }, plan.pose, CAM)).toMatch(/only 1/);
  });

  it('decides which heroes are in the picture from the camera pose and its field of view', () => {
    // Looking along +x from 1000 units back, steeply down at the origin.
    const v = { x: -500, y: 0, z: 866, pitch: 60, yaw: 0 };
    expect(inFrame(v, [0, 0, 0], 90)).toBe(true);
    expect(inFrame(v, [0, 600, 0], 90)).toBe(true); // to the left, within the width
    expect(inFrame(v, [0, 2000, 0], 90)).toBe(false); // well out to the side
    expect(inFrame(v, [-1500, 0, 0], 90)).toBe(false); // behind the camera
    expect(inFrame(v, [0, 600, 0], 40)).toBe(false); // a narrower lens loses it
  });

  it('skips an overview with too few heroes in the picture, or one the fight would soon leave', () => {
    const heroes = { 1: { team: 2, position: [0, 0, 0] }, 2: { team: 3, position: [100, 0, 0] }, 3: { team: 2, position: [5000, 0, 0] }, 4: { team: 3, position: [0, 5000, 0] } } as FightShape['heroes'];
    const f = fight({ members: [1, 2, 3, 4], centroid: [1275, 1250, 0], spread: 4000, heroes });
    expect(planOverview(f, CAM, null)).toEqual({ skip: 'only 2 of its 4 heroes would be in the picture' });
    // Four together, but telemetry (ahead of the picture) shows them scattered 1.5 s later.
    const together = fight({ members: [1, 2, 3, 4], heroes: { ...heroes, 3: { team: 2, position: [50, 100, 0] }, 4: { team: 3, position: [-50, 100, 0] } } });
    const scattered = fight({ members: [1, 2, 3, 4], heroes: { ...heroes, 2: { team: 3, position: [-5000, 0, 0] } } });
    const ahead = [0.5, 1].map((sec) => ({ sec, fight: together })).concat([{ sec: 1.5, fight: scattered }]);
    expect(planOverview(together, CAM, null, ahead)).toEqual({ skip: 'the fight would leave its picture within 1.5 s' });
    // Ending 5 s on is long enough (minHoldSec 2): it is planned for those 5 s.
    const later = [0.5, 1, 2, 3, 4].map((sec) => ({ sec, fight: together })).concat([{ sec: 5, fight: null }]);
    expect(planOverview(together, CAM, null, later)).toMatchObject({ holdSec: 5 });
  });

  it('ends an overview on air once its fight ends or leaves the picture, and only then', () => {
    const heroes = { 1: { team: 2, position: [0, 0, 0] }, 2: { team: 3, position: [100, 0, 0] }, 3: { team: 2, position: [0, 100, 0] } } as FightShape['heroes'];
    const f = fight({ members: [1, 2, 3], heroes });
    const v = overviewPose(f, CAM);
    expect(overviewEnds(f, v, CAM)).toBeNull();
    expect(overviewEnds(undefined, v, CAM)).toBeNull(); // the picture's slot isn't known: it stays
    expect(overviewEnds(null, v, CAM)).toBe('the fight ended');
    const gone = fight({ members: [1, 2, 3], heroes: { 1: heroes![1]!, 2: { team: 3, position: [9000, 0, 0] }, 3: { team: 2, position: [0, -9000, 0] } } });
    expect(overviewEnds(gone, v, CAM)).toBe('only 1 of its heroes in the picture');
    // Heroes still closing in don't open one at all.
    expect(wantsOverview(fight({ imminent: true }), CAM)).toBe(false);
  });

  it('reframes close and far once per shot, after it has run long enough, never in a pre-kill lock', () => {
    const d = (kind: 'pov' | 'chase', killThreat = 0, target = 1) => ({
      action: 'reframe', shot: { target, engagementId: 7, kind }, engagements: [{ id: 7, terms: { killThreat } }],
    }) as unknown as Decision;
    const air = (o: Partial<ShotOnAir> = {}): ShotOnAir => ({ controller: 1, view: 'close', engagementId: 7, at: 0, reframed: false, ...o });
    const P = { ...DEFAULT_PROFILE, camera: CAM };
    expect(reframeTo(air(), d('chase'), 1, 3, P)).toBe('far');
    expect(reframeTo(air(), d('chase'), 1, 2.9, P)).toBeNull(); // too soon
    expect(reframeTo(air({ reframed: true }), d('chase'), 1, 9, P)).toBeNull(); // once per shot
    expect(reframeTo(air(), d('chase', 0.6), 1, 9, P)).toBeNull(); // pre-kill lock
    expect(reframeTo(air(), d('pov'), 1, 9, P)).toBeNull(); // already close
    expect(reframeTo(air(), d('chase'), 17, 9, P)).toBeNull(); // kept close
    expect(reframeTo(air({ view: 'overview' }), d('chase'), 1, 9, P)).toBeNull();
    expect(reframeTo(air({ view: 'hero' }), d('chase'), 1, 9, P)).toBeNull(); // framing off
    expect(reframeTo(air(), d('chase', 0, 2), 1, 9, P)).toBeNull(); // another hero
  });

  it('validates the camera settings', () => {
    expect(resolveProfile({ camera: { farSteps: 4, closeHeroes: [3] } }).camera).toMatchObject({ farSteps: 4, closeHeroes: [3] });
    expect(() => resolveProfile({ camera: { closeSteps: 17 } })).toThrow(/0 to 16/);
    expect(() => resolveProfile({ camera: { closeSteps: 0 } })).toThrow(/greater than 0/);
    expect(() => resolveProfile({ camera: { overview: { distMax: 500 } } })).toThrow(/distMax/);
    expect(() => resolveProfile({ camera: { overview: { pitch: 90 } } })).toThrow(/pitch/);
    expect(() => resolveProfile({ camera: { overview: { cooldownSec: -1 } } })).toThrow(/cooldownSec/);
    expect(() => resolveProfile({ camera: { overview: { backMax: 1500 } } })).toThrow(/unknown setting/);
    expect(resolveProfile({ camera: { overview: { minInFrame: 2, minOpenShare: 0.8, minHoldSec: 0 } } }).camera.overview).toMatchObject({ minInFrame: 2, minOpenShare: 0.8, minHoldSec: 0, keepInFrame: 2 });
    expect(() => resolveProfile({ camera: { overview: { fov: 180 } } })).toThrow(/fov/);
    expect(() => resolveProfile({ camera: { overview: { minOpenShare: 1.5 } } })).toThrow(/minOpenShare/);
    expect(() => resolveProfile({ camera: { overview: { minInFrame: 2.5 } } })).toThrow(/minInFrame/);
    expect(() => resolveProfile({ camera: { overview: { coreRadius: 0 } } })).toThrow(/coreRadius/);
    expect(() => resolveProfile({ camera: { overview: { minHoldSec: -1 } } })).toThrow(/minHoldSec/);
    expect(() => resolveProfile({ camera: { closeHeroes: [1.5] } })).toThrow(/hero IDs/);
  });
});

describe("hiding Deadlock's own display", () => {
  it('sends each change once, waits while it may not, and sends again after a reconnect', () => {
    const sent: string[] = []; let open = true;
    const d = new GameDisplay((c) => { if (open) sent.push(c); return open; }, false);
    expect(d.tick(true)).toBeNull(); // shown already: the game is left alone
    d.hide = true;
    expect(d.tick(false)).toBeNull(); // free cam, or no console
    expect(d.tick(true)).toBe('hidden');
    expect(d.tick(true)).toBeNull();
    d.reconnected(); // perhaps a new start of the game, which shows its display
    expect(d.tick(true)).toBe('hidden');
    d.hide = false; open = false;
    expect(d.tick(true)).toBeNull();
    expect(d.state).toBe('hidden'); // not sent, so still hidden
    open = true;
    expect(d.tick(true)).toBe('shown');
    expect(sent).toEqual([HIDE_DISPLAY, HIDE_DISPLAY, SHOW_DISPLAY]);
  });
});

describe('observer clean feed (P3)', () => {
  it('reads each setting first, sets the clean values, and puts back what it read', () => {
    const sent: string[] = [];
    const feed = new CleanFeed((c) => { sent.push(c); return true; });
    expect(feed.start(0)).toBe(true);
    expect(sent[0]).toBe(CLEAN_FEED.map((s) => s.name).join('; '));
    // Three reply formats; a value that isn't a plain word isn't taken.
    feed.line('citadel_hide_replay_hud = false');
    feed.line('"citadel_unit_status_hero_name_mode" = "2" ( def. "0" ) client archive');
    feed.line('[Console] engine_no_focus_sleep : 15 : , "a" : the sleep');
    feed.line('citadel_player_glow_disabled = "1;quit"');
    expect(feed.tick(1000)).toBeNull(); // still waiting for the rest
    expect(feed.tick(2000)).toEqual({ unread: ['citadel_player_glow_disabled', 'citadel_trooper_glow_disabled', 'citadel_boss_glow_disabled'], saved: [] });
    expect(sent[1]).toBe(CLEAN_FEED.map((s) => `${s.name} ${s.value}`).join('; '));
    expect(feed.state).toBe('on');
    const back = 'citadel_hide_replay_hud 0; citadel_unit_status_hero_name_mode 2; citadel_player_glow_disabled 0; citadel_trooper_glow_disabled 0; citadel_boss_glow_disabled 0; engine_no_focus_sleep 15';
    expect(feed.restoreLine()).toBe(back);
    expect(feed.restoreCfg()).toMatch(/^citadel_player_glow_disabled 0 \/\/ the client did not say its value/m);
    expect(feed.restoreCfg()).toMatch(/^engine_no_focus_sleep 15$/m);
    expect(feed.restore()).toBe(true);
    expect(sent[2]).toBe(back);
    expect(feed.state).toBe('off');
    expect(feed.restoreLine()).toBeNull();
  });

  it('sets the values as soon as every setting answered, and parses only the named setting', () => {
    const sent: string[] = [];
    const feed = new CleanFeed((c) => { sent.push(c); return true; });
    feed.start(0);
    for (const s of CLEAN_FEED) feed.line(`${s.name} = ${s.before}`);
    expect(feed.tick(10)).toEqual({ unread: [], saved: [] });
    expect(convarReply('citadel_hide_replay_hud_extra = 1', 'citadel_hide_replay_hud')).toBeNull();
    expect(convarReply('Console:  citadel_hide_replay_hud = true', 'citadel_hide_replay_hud')).toBe('1');
  });

  // What the fifth and sixth live runs printed (December 2026): the fifth read the game's own values (boss glow already
  // off), turned the clean feed on and was closed before it put it back; the sixth then read the clean values back.
  const FIFTH = ['citadel_hide_replay_hud = false', 'citadel_unit_status_hero_name_mode = 0', 'citadel_player_glow_disabled = false',
    'citadel_trooper_glow_disabled = false', 'citadel_boss_glow_disabled = true', 'engine_no_focus_sleep = 20'];
  const SIXTH = ['citadel_hide_replay_hud = false', 'citadel_unit_status_hero_name_mode = 1', 'citadel_player_glow_disabled = false',
    'citadel_trooper_glow_disabled = false', 'citadel_boss_glow_disabled = true', 'engine_no_focus_sleep = 0'];
  const GAME = 'citadel_hide_replay_hud 0; citadel_unit_status_hero_name_mode 0; citadel_player_glow_disabled 0; citadel_trooper_glow_disabled 0; citadel_boss_glow_disabled 1; engine_no_focus_sleep 20';
  const feedOn = (lines: string[], saved: ReadonlyMap<string, string> | null = null) => {
    const feed = new CleanFeed(() => true);
    feed.start(0, saved);
    for (const l of lines) feed.line(l);
    return { feed, r: feed.tick(2000) };
  };

  it("keeps a run's saved values when it stopped before putting the clean feed back", () => {
    // The fifth run: nothing saved, so a clean value the game prints (boss glow off) is the player's own and goes back.
    const fifth = feedOn(FIFTH);
    expect(fifth.r).toEqual({ unread: [], saved: [] });
    expect(fifth.feed.restoreLine()).toBe(GAME);
    const left = parseRestoreCfg(fifth.feed.restoreCfg()!);
    expect(left.state).toBe('pending');
    // The sixth run, with that file still pending: the game shows the clean values the fifth left, so the saved ones go back.
    const sixth = feedOn(SIXTH, left.values);
    expect(sixth.r).toEqual({ unread: [], saved: ['citadel_unit_status_hero_name_mode', 'citadel_boss_glow_disabled', 'engine_no_focus_sleep'] });
    expect(sixth.feed.restoreLine()).toBe(GAME);
    expect(sixth.feed.restoreCfg()).toMatch(/^engine_no_focus_sleep 20 \/\/ kept from a run that did not put it back$/m);
    // A value the player changed since (not the clean one) is taken as printed; one not printed takes the saved value.
    const since = feedOn(SIXTH.map((l) => l.replace('engine_no_focus_sleep = 0', 'engine_no_focus_sleep = 10')).filter((l) => !l.startsWith('citadel_hide')), left.values);
    expect(since.r).toEqual({ unread: [], saved: ['citadel_hide_replay_hud', 'citadel_unit_status_hero_name_mode', 'citadel_boss_glow_disabled'] });
    expect(since.feed.before.get('engine_no_focus_sleep')).toEqual({ value: '10', from: 'read' });
    expect(since.feed.before.get('citadel_hide_replay_hud')).toEqual({ value: '0', from: 'saved' });
  });

  it('marks the file put back once the settings are back, so the next run reads the game again', () => {
    const { feed } = feedOn(FIFTH);
    expect(feed.restoreCfg('put back')).toMatch(/^\/\/ state: put back/m);
    expect(feed.restore()).toBe(true);
    expect(feed.restoreCfg()).toBeNull(); // nothing pending once it's off
    const done = parseRestoreCfg(feed.restoreCfg('put back')!);
    expect(done).toMatchObject({ state: 'put back' });
    expect(done.values.get('engine_no_focus_sleep')).toBe('20');
    expect(new CleanFeed(() => true).restoreCfg('put back')).toBeNull(); // never on: nothing to write
  });

  it('reads a restore file: its state line, the known settings and only safe values', () => {
    // A file from before the state line: its values aren't trusted (the spectator ignores it).
    const old = ['// Written by the Smart Observer spectator (--clean-feed).', 'citadel_unit_status_hero_name_mode 1', 'engine_no_focus_sleep 0', ''].join('\n');
    expect(parseRestoreCfg(old)).toEqual({ state: 'unknown', values: new Map([['citadel_unit_status_hero_name_mode', '1'], ['engine_no_focus_sleep', '0']]) });
    // Windows line ends; a setting it doesn't own and a value that isn't a plain word are left out.
    const odd = ['// state: pending', 'sv_cheats 1', 'citadel_player_glow_disabled 0 // the client did not say its value', 'engine_no_focus_sleep 20;quit', ''].join('\r\n');
    expect(parseRestoreCfg(odd)).toEqual({ state: 'pending', values: new Map([['citadel_player_glow_disabled', '0']]) });
  });
});

// ---------- The agent ----------

class FakeLink implements AgentLink {
  verified = true;
  sent: string[] = [];
  send(c: string) { if (!this.verified) return false; this.sent.push(c); return true; }
}

let fakeNow = 0;
const prof = (o: { camera?: object; [k: string]: unknown }) => resolveProfile({ ...o, camera: { farShots: true, ...o.camera } });

/** The synthetic match through an agent, 3 s of picture delay, ticking every 100 ms (receipt time = 1000 ms + game time). */
function play(o: { profile?: DirectorConfig; framing?: boolean; overview?: boolean; plan?: boolean; leadSec?: number; untilMs?: number; each?: (now: number, a: SpectatorAgent) => void } = {}) {
  const link = new FakeLink(); const notes: AgentNote[] = [];
  const agent = new SpectatorAgent({
    profile: o.profile ?? DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, framing: o.framing, overview: o.overview, plan: o.plan,
    clock: new PlaybackClock({ fixedLeadSec: o.leadSec ?? 3 }), onNote: (n) => notes.push(n), now: () => fakeNow,
  });
  const lines = syntheticRecording().filter((l) => !l.e.startsWith('_'));
  let i = 0;
  for (let now = 0; now <= (o.untilMs ?? 20_000); now += 100) {
    while (i < lines.length && lines[i]!.t <= now) { const l = lines[i++]!; agent.event(l.e, l.d as Record<string, unknown>, l.t); }
    fakeNow = now; agent.tick(now); o.each?.(now, agent);
  }
  const kinds = (k: AgentNote['kind']) => notes.filter((n) => n.kind === k);
  return { agent, link, notes, kinds };
}

describe('observer spectator agent with P3 framing (synthetic telemetry)', () => {
  it('puts close or far view on each cut line, so a cut stays one console line', () => {
    const off = play();
    const on = play({ framing: true });
    // The same cuts at the same moments; each line now carries the zoom (all POV shots here: close view).
    expect(on.link.sent).toEqual(off.link.sent.map((c) => `${c};${closeLine}`));
    expect(on.kinds('sent').map((n) => (n as { view?: string }).view)).toEqual(off.link.sent.map(() => 'close'));
    // Overhead shots (every fight counts as one with overheadMinHeroes 2) are far.
    const far = play({ framing: true, profile: prof({ score: { overheadMinHeroes: 2 } }) });
    const byDefault = play({ framing: true, profile: resolveProfile({ score: { overheadMinHeroes: 2 } }) });
    expect(byDefault.link.sent.some((c) => c.startsWith('spec_player'))).toBe(true);
    expect(byDefault.link.sent.some((c) => c.includes(OUT))).toBe(false);
    expect(far.link.sent.some((c) => c.endsWith(farLine))).toBe(true);
  });

  it('with camera.afterCutMs, sends the zoom as its own line that long after the cut, dropped when the hero changes first', () => {
    const r = play({ framing: true, profile: prof({ camera: { afterCutMs: 300 } }) });
    const sent = r.kinds('sent') as Extract<AgentNote, { kind: 'sent' }>[];
    const framed = r.kinds('framed') as Extract<AgentNote, { kind: 'framed' }>[];
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) expect(s.command).toMatch(/^spec_player \d+$/);
    expect(framed).toHaveLength(sent.length);
    framed.forEach((f, k) => { expect(f).toMatchObject({ why: 'cut', view: 'close', command: closeLine, controller: sent[k]!.controller }); expect(f.at - sent[k]!.at).toBe(300); });
  });

  it("turns down the director's reframe in a pre-kill lock, and sends it once the shot has run long enough otherwise", () => {
    // A tighter overhead spread: the 1v1 opens overhead (far) at 6 s and the director reframes it to POV at 8.5 s,
    // with the kill threat at 0.64 (DEFAULT lockThreat 0.6).
    const score = { overheadSpread: 680 };
    const locked = play({ framing: true, profile: prof({ score }) });
    expect(locked.kinds('framed')).toEqual([]);
    const free = play({ framing: true, profile: prof({ score, switching: { lockThreat: 0.7 } }) });
    const framed = free.kinds('framed') as Extract<AgentNote, { kind: 'framed' }>[];
    expect(framed).toHaveLength(1);
    expect(framed[0]).toMatchObject({ why: 'reframe', view: 'close', command: closeLine, controller: 1 });
    const cut = (free.kinds('sent') as Extract<AgentNote, { kind: 'sent' }>[]).find((s) => s.controller === 1)!;
    expect(cut.view).toBe('far');
    // The reframe reached the picture 2.5 s into the shot and waited for camera.reframeMinSec (3 s).
    expect(framed[0]!.at - cut.at).toBeGreaterThanOrEqual(3000);
    // Without --framing, reframes aren't even queued.
    expect(play({ profile: prof({ score, switching: { lockThreat: 0.7 } }) }).link.sent.every((c) => /^spec_player \d+$/.test(c))).toBe(true);
  });

  // The synthetic match's ground map is two short strips: the sight-line rule is loosened here (minOpenShare 0) to test
  // the way in and out, and checked on its own below.
  const loose = { minHeroes: 2, minInFrame: 2, minOpenShare: 0 };

  it('opens the first cut into a big fight with an overview, stays while the director keeps to it, then returns to the hero', () => {
    const profile = prof({ camera: { overview: { ...loose, maxSec: 2, cooldownSec: 0 } } });
    const r = play({ overview: true, profile });
    const ov = r.kinds('overview') as Extract<AgentNote, { kind: 'overview' }>[];
    // Both fights of the synthetic match are 1v1s. The first one's first cut opens with an overview, both heroes in its
    // picture; the second's comes while its heroes are still closing in (imminent), so it opens without one.
    expect(ov.map((o) => [o.fight, o.heroes, o.framed, o.why])).toEqual([[1, 2, 2, 'fight']]);
    expect(ov[0]!.command).toMatch(/^spec_goto -?\d+ -?\d+ -?\d+ \d+\.\d \d+\.\d;spec_setang \d+\.\d \d+\.\d$/);
    // With the default sight-line rule, the strips around fight 1 leave no clear spot: noted, and the cut goes to the hero.
    const strict = play({ overview: true, profile: prof({ camera: { overview: { minHeroes: 2, minInFrame: 2, maxSec: 2, cooldownSec: 0 } } }) });
    expect(strict.kinds('overview')).toEqual([]);
    expect(strict.kinds('overview-skipped')).toMatchObject([{ fight: 1, why: expect.stringMatching(/no clear spot/) }]);
    expect(strict.link.sent[0]).toMatch(/^spec_player \d+$/);
    // Then, after camera.overview.maxSec, back to the hero with spec_player and close view (framing off, but the free cam must end).
    const k = r.link.sent.indexOf(ov[0]!.command);
    expect(r.link.sent[k + 1]).toBe(`spec_player ${ov[0]!.controller};${closeLine}`);
    const back = (r.kinds('sent') as Extract<AgentNote, { kind: 'sent' }>[]).find((s) => s.command === r.link.sent[k + 1])!;
    expect(back.at - ov[0]!.at).toBe(2000);
    expect(r.agent.freeCam).toBe(false);
    // Off by default: no spec_goto at all.
    expect(play({ profile }).link.sent.some((c) => c.startsWith('spec_goto'))).toBe(false);
  });

  it('lets the planner open an overview too (its slots carry where each fight is)', () => {
    // Fight 1 is the only one fighting at its first cut, and the planner means to hold that shot under minPlannedSec.
    const r = play({ overview: true, plan: true, leadSec: 10, profile: prof({ camera: { overview: { ...loose, minPlannedSec: 0 } } }) });
    expect(r.agent.planning).toBe(true);
    expect(r.kinds('overview').length).toBeGreaterThan(0);
  });

  it('frames and overviews on operator command, with the options off too, and refuses when it cannot', () => {
    let frame: ReturnType<SpectatorAgent['frameNow']> | null = null;
    let ov: ReturnType<SpectatorAgent['overviewNow']> | null = null;
    let early: ReturnType<SpectatorAgent['frameNow']> | null = null;
    let during: ReturnType<SpectatorAgent['frameNow']> | null = null;
    const r = play({
      profile: prof({ camera: { overview: { minInFrame: 2, minOpenShare: 0 } } }),
      each: (now, a) => {
        if (now === 0) early = a.frameNow('far', now);
        if (now === 7000) frame = a.frameNow('far', now);
        if (now === 8000) { ov = a.overviewNow(now); during = a.frameNow('close', now); }
      },
    });
    expect(early).toMatchObject({ refused: expect.stringMatching(/./) });
    expect(frame).toEqual({ command: farLine });
    expect(ov).toMatchObject({ command: expect.stringMatching(/^spec_goto /) });
    expect(during).toMatchObject({ refused: expect.stringMatching(/overview/) });
    expect(r.kinds('framed')).toMatchObject([{ why: 'operator', view: 'far' }]);
    expect(r.kinds('overview')).toMatchObject([{ why: 'operator' }]);
    // The way back: spec_player with close view after camera.overview.maxSec (8 s) or once the director leaves the fight.
    const k = r.link.sent.findIndex((c) => c.startsWith('spec_goto'));
    expect(r.link.sent[k + 1]).toMatch(new RegExp(`^spec_player \\d+;${closeLine}$`));
    // Where an automatic overview would be skipped, the operator's is refused with the reason (a 1v1, minInFrame 3).
    let refused: ReturnType<SpectatorAgent['overviewNow']> | null = null;
    play({ profile: prof({ camera: { overview: { minOpenShare: 0 } } }), each: (now, a) => { if (now === 8000) refused = a.overviewNow(now); } });
    expect(refused).toEqual({ refused: 'only 2 of its 2 heroes would be in the picture' });
  });

  it('ends an overview early once its fight leaves the picture, and comes back to the hero', () => {
    // A 2v2 at the origin that breaks up at 3 s: three of its heroes run 2000+ units away, one stays.
    const link = new FakeLink(); const notes: AgentNote[] = [];
    const agent = new SpectatorAgent({
      profile: prof({ camera: { overview: { minHeroes: 4, minInFrame: 3, keepInFrame: 2, minOpenShare: 0, cooldownSec: 0 } } }),
      link, targeting: { by: 'entity', offset: 0 }, overview: true, clock: new PlaybackClock({ fixedLeadSec: 3 }), onNote: (n) => notes.push(n), now: () => fakeNow,
    });
    const at = (t: number) => 1000 + t * 1000;
    const ev = (name: string, t: number, d: Record<string, unknown>) => agent.event(name, { tick: Math.round(t * 64), game_time: t, ...d }, at(t));
    for (const [c, team] of [[1, 2], [2, 2], [3, 3], [4, 3]] as const) ev('player_controller_entity_create', 0, { entity_index: c, team, player_slot: c, pawn: 100 + c });
    const start: Record<number, [number, number]> = { 1: [-150, 0], 2: [-150, 150], 3: [150, 0], 4: [150, 150] };
    // From 3 s, heroes 2, 3 and 4 each run off their own way at 600 units a second; hero 1 stays. The overview opens before
    // telemetry shows that (lead 3 s), so only the check on air can end it.
    const run: Record<number, [number, number]> = { 1: [0, 0], 2: [0, 1], 3: [1, 0], 4: [0, -1] };
    for (let t = 0; t <= 20 + 1e-9; t = Math.round((t + 0.25) * 100) / 100) {
      for (const c of [1, 2, 3, 4]) {
        const [x, y] = start[c]!; const [dx, dy] = run[c]!; const d = t < 3 ? 0 : (t - 3) * 600;
        ev('player_pawn_entity_update', t, { entity_index: 100 + c, controller: c, team: c <= 2 ? 2 : 3, position: [x + dx * d, y + dy * d, 0], health: 1000, max_health: 1000 });
      }
      fakeNow = at(t); agent.tick(fakeNow);
    }
    const ov = notes.filter((n) => n.kind === 'overview') as Extract<AgentNote, { kind: 'overview' }>[];
    expect(ov).toHaveLength(1);
    expect(ov[0]!.framed).toBe(4);
    const ended = notes.find((n) => n.kind === 'overview-ended') as Extract<AgentNote, { kind: 'overview-ended' }> | undefined;
    expect(ended).toMatchObject({ fight: ov[0]!.fight, why: expect.stringMatching(/of its heroes in the picture|the fight ended/) });
    // Before camera.overview.maxSec (8 s): the picture (3 s behind) shows the break-up from 7 s on the agent's clock.
    expect(ended!.at - ov[0]!.at).toBeLessThan(7000);
    const back = notes.find((n) => n.kind === 'sent' && n.at >= ended!.at) as Extract<AgentNote, { kind: 'sent' }> | undefined;
    expect(back?.command).toMatch(/^spec_player \d+;spec_dolly_in/);
    expect(agent.freeCam).toBe(false);
  });

  // A hold that ends sends the hero again; that cut, too, must wait while the hero is dead in the picture.
  it('checks for a dead hero when a hold ends and the hero on air is sent again', () => {
    const link = new FakeLink();
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'entity', offset: 0 }, clock: new PlaybackClock({ fixedLeadSec: 10 }), now: () => fakeNow });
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
    feed(0, 12); // the picture at 2 s: hero 2 alive
    agent.command({ kind: 'take', target: 2 }, fakeNow);
    expect(link.sent.at(-1)).toBe('spec_player 2');
    const n = link.sent.length;
    link.verified = false; // the console stops answering (a hold that ends by itself, unlike :pause)
    feed(12.5, 17); // the picture reaches 7 s: hero 2 died at 5 s
    expect(agent.hold?.reason).toBe('link');
    link.verified = true;
    feed(17.5, 17.5);
    expect(link.sent).toHaveLength(n);
    expect(agent.hold).toMatchObject({ reason: 'target', note: expect.stringMatching(/dead in the picture/) });
    feed(18, 32); // the picture reaches 22 s: alive again
    expect(link.sent.at(-1)).toBe('spec_player 2');
  });
});

describe('observer replay camera estimate (synthetic telemetry)', () => {
  it('counts the console lines framing and overviews add to the cuts', async () => {
    const lines = async (p: DirectorConfig) => (await replayRecording(iterLines(syntheticRecording()), p)).log;
    const hero = () => null;
    const log = await lines(DEFAULT_PROFILE);
    const cuts = log.filter((d) => d.action === 'switch').length;
    expect(cameraEstimate(log, hero, DEFAULT_PROFILE, { framing: true, overview: false })).toMatchObject({ cuts, lines: cuts, linesWithout: cuts, overviews: 0 });
    const own = prof({ camera: { afterCutMs: 300 } });
    expect(cameraEstimate(log, hero, own, { framing: true, overview: false }).lines).toBe(2 * cuts);
    // An overview replaces a fight's first cut and adds a return cut. Only the first fight gets one: the second's first
    // cut comes while its two heroes are still closing in (imminent).
    const ov = prof({ camera: { overview: { minHeroes: 2, cooldownSec: 0, minInFrame: 2 } } });
    const e = cameraEstimate(log, hero, ov, { framing: false, overview: true });
    expect(e.overviews).toBe(1);
    expect(e.lines).toBe(e.cuts + e.overviews);
    // With the default minInFrame (3), a 1v1 never fills the picture enough for one.
    expect(cameraEstimate(log, hero, prof({ camera: { overview: { minHeroes: 2, cooldownSec: 0 } } }), { framing: false, overview: true }).overviews).toBe(0);
    // The reframe of the 1v1: turned down in the pre-kill lock, sent with a higher lock.
    const score = { overheadSpread: 680 };
    const rl = await lines(prof({ score }));
    expect(cameraEstimate(rl, hero, prof({ score }), { framing: true, overview: false })).toMatchObject({ reframes: 0, reframesSkipped: 1 });
    const loose = prof({ score, switching: { lockThreat: 0.7 } });
    expect(cameraEstimate(await lines(loose), hero, loose, { framing: true, overview: false })).toMatchObject({ reframes: 1, reframesSkipped: 0 });
  });
});
