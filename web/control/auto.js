// What the automatic show says and which buttons it offers (autoShow.ts decides). No page code here, so tests can read it.
import { mmss } from './scenes.js';

/** Under a minute: whole seconds, rounded up, so 1 is the last one seen. */
const long = (sec) => { const s = Math.ceil(sec); return s < 60 ? [String(s), s === 1 ? 'second' : 'seconds'] : [mmss(s), 'minutes']; };
const WAITS = { match: 'When the players are on stream', over: 'When the Patron falls' };

/**
 * `a`: the show's status, `now` on stream, `names`: scenes by id, `teams`: { amber, sapphire }. Gives `look` (run, wait, hold, you, ask),
 * the words, `num` and `unit` of a countdown, `part` (0 to 1, how much of it is over) and the buttons, the main one first.
 */
export function autoView(a, now, names, teams) {
  const { next: n, question, match: m } = a; const name = n && names[n.scene]; const same = n?.scene === 'live' && now === 'live';
  const skip = a.canSkip ? [['skip', 'Skip']] : []; const go = n?.ready ? [['go', 'Go now']] : [];
  if (a.mode === 'hold') return { look: 'hold', title: 'On hold', text: a.problem ?? `${names[now]} stays on`, buttons: [['on', a.problem ? 'Try again' : 'Carry on'], ...go, ...skip] };
  if (a.mode === 'you') return { look: 'you', title: 'You took over', text: 'Nothing changes by itself now', buttons: [['on', a.resume ? `Carry on with ${names[a.resume]}` : 'Carry on']] };
  if (question === 'who') return { look: 'ask', title: 'Who won?', text: "The match ended, but its data doesn't say who won", buttons: [['amber', teams.amber], ['sapphire', teams.sapphire]] };
  if (question === 'show') {
    const [title, why] = n.by === 'over' ? ['The game is over', `${m?.winner ? `${teams[m.winner]} won in ${mmss(m.time)}. ` : ''}`] : n.by === 'match' ? ['The match is on', ''] : ['Time is up', ''];
    return { look: 'ask', title, text: `${why}Show ${name}?`, buttons: [['yes', 'Yes, show it'], ['no', 'Not now'], ...skip] };
  }
  if (!n) return { look: 'wait', title: 'The show is over', text: `${names[now]} stays on`, buttons: [] };
  const hold = [['hold', 'Hold here']];
  if (a.busy) return { look: 'wait', title: `Next: ${name}`, text: 'When the replay is over', buttons: [...hold, ...go, ...skip] };
  if (same) return { look: 'wait', title: 'Live match', text: 'Stays on until the next match', buttons: hold };
  if (n.left === null) return { look: 'wait', title: `Next: ${name}`, text: WAITS[n.by], buttons: [...hold, ...go, ...skip] };
  // Not now was pressed.
  if (n.left === 0 && a.settings.ask) return { look: 'wait', title: `Next: ${name}`, text: 'When you press Go now', buttons: [...go, ...skip] };
  const [num, unit] = long(n.left); const all = n.by === 'over' ? 6 : a.settings.steps[a.step]?.sec;
  return { look: 'run', title: `${name} in`, num, unit, text: `${names[now]} is on stream`, part: all ? Math.min(1, Math.max(0, 1 - n.left / all)) : 0, buttons: [...hold, ...go, ...skip] };
}

/** What starts each scene, for the running order and the settings. */
export const autoWhen = (by) => ({ start: 'You start the show', match: 'Players are on stream', over: 'The Patron falls', time: 'Then', more: 'More games to play', series: 'The series is won' })[by];
export const autoLength = (sec) => (sec === null ? 'Whole game' : sec < 60 ? `${sec} s` : mmss(sec));
