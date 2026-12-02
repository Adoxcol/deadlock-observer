import type { Decision } from './director.js';

/**
 * Camera controllers turn director decisions into observer-client commands. The director never knows how
 * (or whether) they are delivered.
 *
 * Two commands are planned, both in Deadlock's client.dll: `spec_player` ("name or slot") and
 * `citadel_spectate_topbar_player` (the Nth hero on the top bar). Delivering them over netcon is gate G3, which holds with
 * `-insecure`. Which number shows the hero telemetry names is gate G4: on a Watch-tab broadcast (November 2026, 12 switches
 * over 7 numbers) `spec_player <n>` always showed the hero whose player controller has entity index n, and telemetry's
 * `player_slot` matched only where the two happened to be equal.
 * Shot kinds (POV/chase/overhead) become close or far view only with the spectator's `--framing` (framing.ts), since
 * the dolly commands are untested live.
 */

export interface CameraController {
  readonly name: string;
  /** False for controllers that only log (shadow mode). */
  readonly sendsCommands: boolean;
  /** Returns the commands sent (or, for shadow mode, the ones that would have been sent). */
  apply(decision: Decision): Promise<string[]>;
}

/**
 * How the camera command names a hero.
 * - `entity` (default): `spec_player <entity index of the hero's player controller + offset>`, the number `spec_player`
 *   takes (gate G4, checked on one match, above). Telemetry sends it with every player controller event.
 * - `name`: `spec_player "<name>"`.
 * - `topbar`: `citadel_spectate_topbar_player <player_slot + offset>`. Deadlock's client.dll describes it as "While spectating,
 *   switch to the Nth hero on the top bar, numbered 1-12 from left to right", and the game's own spectator keys use it.
 *   Telemetry's player slots also run 1-12 (Amber 1-6, Sapphire 7-12). Whether the top bar is in player_slot order is unverified.
 * `offset` covers a consistent n±1 difference.
 */
export type Targeting = { by: 'entity'; offset: number } | { by: 'topbar'; offset: number } | { by: 'name' };

export const TOPBAR_COMMAND = 'citadel_spectate_topbar_player';

/** The camera command for one hero, or null when telemetry hasn't sent what the targeting needs (or the top bar has no such place). */
export function targetCommand(t: Targeting, hero: { controller: number; slot: number | null; name: string | null } | undefined): string | null {
  if (!hero) return null;
  if (t.by === 'entity') return `spec_player ${hero.controller + t.offset}`;
  if (t.by === 'topbar') {
    const n = hero.slot === null ? null : hero.slot + t.offset;
    return n !== null && n >= 1 && n <= 12 ? `${TOPBAR_COMMAND} ${n}` : null;
  }
  // A quote or a console separator in the name would break the command, so such names can't be targeted.
  return hero.name && !/["\\;\r\n]/.test(hero.name) ? `spec_player "${hero.name}"` : null;
}

/** The commands a decision would produce: `spec_player` with the target's controller entity index (`entity` targeting). */
export function plannedCommands(d: Decision): string[] {
  return d.action === 'switch' && d.shot ? [`spec_player ${d.shot.target}`] : [];
}

/** Shadow mode: records what it would send and sends nothing. */
export class NullController implements CameraController {
  readonly name = 'shadow';
  readonly sendsCommands = false;
  readonly log: Array<{ time: number; commands: string[] }> = [];
  async apply(d: Decision): Promise<string[]> {
    const commands = plannedCommands(d);
    if (commands.length) this.log.push({ time: d.time, commands });
    return commands;
  }
}
