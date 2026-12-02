import type { RecordedLine } from '../../src/live/recording.js';

/**
 * SYNTHETIC TEST DATA, not a real match. 4 heroes at 10 events per game second. Heroes 2 and 4 skirmish quietly in
 * one lane; heroes 1 (Amber) and 3 (Sapphire) close in from 5000 units apart in another, 1 loses 40 HP per step from
 * 7 s, its health reaches 0 at 9.4 s and the kill event (3 kills 1) only arrives at 9.7 s, as can happen when they
 * land in different ticks.
 * `positions: false` drops every pawn event (a stream without hero positions).
 */
export function syntheticRecording(opts: { positions?: boolean } = {}): RecordedLine[] {
  const lines: RecordedLine[] = [{ t: 0, e: '_meta', d: { format: 'synthetic test data' } }];
  const ev = (gt: number, e: string, d: Record<string, unknown>) => lines.push({ t: 1000 + Math.round(gt * 1000), e, d: { tick: Math.round(gt * 64), game_time: gt, ...d } });
  for (const [c, team, slot, name] of [[1, 2, 1, 'Ana'], [2, 2, 2, 'Bo'], [3, 3, 7, 'Cy'], [4, 3, 8, 'Di']] as const) {
    ev(0, 'player_controller_entity_create', { entity_index: c, team, player_slot: slot, steam_name: name, steam_id: `7656119800000000${c}`, pawn: 100 + c, hero_damage: 0 });
  }
  let hp1 = 1000;
  for (let i = 0; i <= 150; i++) {
    const gt = i / 10;
    const x1 = Math.min(-2500 + 300 * gt, -650); const x3 = Math.max(2500 - 300 * gt, 650);
    if (gt >= 7 && hp1 > 0) hp1 = Math.max(0, hp1 - 40);
    if (opts.positions !== false) {
      if (hp1 > 0 || gt < 9.8) ev(gt, i ? 'player_pawn_entity_update' : 'player_pawn_entity_create', { entity_index: 101, controller: 1, position: [x1, 0, 0], health: hp1, max_health: 1000 });
      ev(gt, i ? 'player_pawn_entity_update' : 'player_pawn_entity_create', { entity_index: 102, controller: 2, position: [0, 20000, 0], health: 1000, max_health: 1000 });
      ev(gt, i ? 'player_pawn_entity_update' : 'player_pawn_entity_create', { entity_index: 103, controller: 3, position: [x3, 0, 0], health: 1000, max_health: 1000 });
      ev(gt, i ? 'player_pawn_entity_update' : 'player_pawn_entity_create', { entity_index: 104, controller: 4, position: [600, 20000, 0], health: 1000, max_health: 1000 });
    }
    if (Math.abs(gt - 9.7) < 1e-9) ev(gt, 'hero_killed', { entindex_victim: 101, entindex_attacker: 103 });
    ev(gt, 'tick_end', {});
  }
  ev(15, 'end', {});
  return lines;
}

export async function* iterLines(lines: RecordedLine[]) { for (const l of lines) yield l; }
