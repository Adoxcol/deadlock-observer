// The launcher's activity list: the observer's log lines turned into rows of an icon, a short title and a detail line.
// Lines that aren't an event (banners, the paragraphs a question card shows, reports) stay in the full log only.
// No DOM here, so it can be tested (test/app.activity.test.ts).

/**
 * @typedef {'ok' | 'feed' | 'cam' | 'warn' | 'bad' | 'plain'} Tone  the colour: all good, the feed, the camera, waiting or
 *   worth a look, fights and failures, anything else
 * @typedef {'camera' | 'feed' | 'problems' | 'other'} Group  the filter the row is under
 * @typedef {{ icon: string, tone: Tone, group: Group, title: string, detail: string, tag: string, key: string, time: string }} Row
 *   `icon` names a symbol in index.html (`#i-<icon>`); rows with the same `key` replace each other in place.
 */

const WALL = /^(\d\d:\d\d:\d\d)\.\d\s{2}/;
const fileName = (p) => p.trim().replace(/^"|"$/g, '').split(/[\\/]/).pop() ?? p;
const host = (url) => url.replace(/^https?:\/\//, '').replace(/[/.…,]+$/, '');
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const grouped = (n) => Number(n).toLocaleString('en-US');

const HOLD = {
  roster: 'roster check', late: 'telemetry late', telemetry: 'no telemetry yet', link: 'console', sync: 'broadcast timing',
  stalled: 'telemetry stalled', director: 'director', operator: 'paused', target: 'hero not found',
};

/** @returns {Omit<Row, 'time'> & { time?: string }} */
const row = (icon, tone, group, title, detail = '', extra = {}) => ({ icon, tone, group, title, detail, tag: '', key: '', ...extra });

/** A cut: `ON AIR  Name (Hero, Amber, slot 5) (close view)  ambient · initial  → spec_player 8, 0.5 s after …`. */
function cut(m, press) {
  const [, , label, how, rest] = m;
  const who = /^(.*) \(([^,()]+), (Amber|Sapphire|team \S+), slot (\S+)\)(?: \((\w+) view\))?$/.exec(label);
  const [command, ...late] = rest.split(', ');
  const detail = [
    who ? `${who[1]} · slot ${who[4]}` : null,
    [...new Set(how.split(' · '))].join(', '), // "manual · manual" (a take) once
    late.length ? late.join(', ').replace('the action reached', 'it reached') : null,
  ].filter(Boolean).join(' · ');
  return row('camera', 'cam', 'camera', `Cut to ${who ? who[2] : label}`, detail, { tag: press ? `press ${press}` : command });
}

/** One line of the spectator's (time-stamped, or the run's start and end) → a row, or null. */
function spectator(t, stamped, s) {
  let m;
  if ((m = /^(\S+)\s{2}ON AIR\s{2}(.+?)\s{2}(.+?)\s{2}→ (.+)$/.exec(t))) { const r = cut(m, s.press); s.press = null; return r; }
  if ((m = /^DRY RUN, not sent: (.+?)(?:\s+→ press (.+))?$/.exec(t))) { s.press = /^spec_player|^spec_slot/.test(m[1]) ? m[2] ?? null : s.press; return null; }
  if ((m = /^HOLDING \(([\w-]+)\): (.+)$/.exec(t))) return row('hold', 'warn', 'camera', 'Holding the camera', cap(m[2]), { tag: HOLD[m[1]] ?? m[1] });
  if (t === 'DRIVING the camera') return row('play', 'ok', 'camera', 'Driving the camera');
  if ((m = /^roster checked: (.+?)\.?$/.exec(t))) return row('shield', 'ok', 'other', 'Roster checked', cap(m[1]));
  if (/^".+", a Steam account that uses this PC, is in this match on team/.test(t)) return row('shield', 'ok', 'other', 'A PC account is a spectator here: allowed', t);
  if ((m = /^STOPPED: (.+)$/.exec(t))) return row('x', 'bad', 'problems', 'Stopped: this PC may play in this match', m[1]);
  if (/^\[status\]/.test(t)) return null;
  if ((m = /^console (\w+): (.+)$/.exec(t))) {
    return m[1] === 'verified'
      ? row('check', 'ok', 'other', "Deadlock's console answers", cap(m[2]))
      : row('plug', 'plain', 'other', `Console ${m[1]}`, cap(m[2]));
  }
  if ((m = /^sent playcast for (\S+)/.exec(t))) return row('radio', 'feed', 'feed', 'Broadcast loaded in Deadlock', 'playcast sent');
  if ((m = /^playcast not sent: (.+)$/.exec(t))) return row('alert', 'warn', 'problems', 'Playcast not sent', cap(m[1]));
  if (/^No broadcast address/.test(t)) return row('alert', 'warn', 'problems', 'No broadcast address', t.replace(/^No broadcast address \(/, '').replace(/\),? so/, ', so'));
  if ((m = /^WARNING: (.+)$/.exec(t))) {
    return /picture delay isn't measured/.test(m[1])
      ? row('alert', 'warn', 'problems', 'Cuts timed on an estimate', 'Press Enter when a kill appears on the observer screen, or type :lead <seconds>')
      : row('alert', 'warn', 'problems', 'Warning', m[1]);
  }
  if ((m = /^The picture delay is MEASURED .*?: (\S+ s) behind telemetry/.exec(t))) return row('check', 'ok', 'camera', 'Picture delay measured', `${m[1]} behind telemetry`);
  if ((m = /^CUE {2}(.+)$/.exec(t))) return row('camera', 'cam', 'camera', 'Cue', cap(m[1]));
  if ((m = /^OVERVIEW of a (\d+)-hero fight/.exec(t))) return row('camera', 'cam', 'camera', `Overview of a ${m[1]}-hero fight`, '');
  if ((m = /^FRAMING {2}(.+?)\s{2}→/.exec(t))) return row('camera', 'plain', 'camera', 'Framing', cap(m[1]));
  // Replies to the operator's commands.
  if ((m = /^take: (.+?) until :release$/.exec(t))) {
    const who = /^(.+?) \((.+)\)$/.exec(m[1]);
    return row('user', 'cam', 'camera', `Following ${who ? who[1] : m[1]}`, `${who ? `${who[2]} · ` : ''}until Back to the director (:release)`);
  }
  if (t === 'release') return row('back', 'cam', 'camera', 'Back to the director', 'The director picks the shots again');
  if (t === 'lock') return row('hold', 'cam', 'camera', 'Shot locked', 'The director keeps the current hero (:unlock lets it go)');
  if (t === 'unlock') return row('play', 'cam', 'camera', 'Shot unlocked', 'The director picks the shots again');
  if (t === 'cue cancelled') return row('x', 'plain', 'camera', 'Cue cancelled', '');
  if ((m = /^sent: (.+)$/.exec(t))) return row('terminal', 'plain', 'other', 'Sent to the console', m[1]);
  if ((m = /^not sent: (.+)$/.exec(t))) return row('alert', 'warn', 'problems', 'Not sent to the console', cap(m[1]));
  if ((m = /^control API: (.+)$/.exec(t))) return row('you', 'plain', 'other', 'From the control room', m[1]);
  if ((m = /^clean feed (ON|off)/.exec(t))) return row('eye', 'plain', 'other', `Clean feed ${m[1].toLowerCase()}`, '');
  if ((m = /^picture: (.+)$/.exec(t))) return row('eye', 'plain', 'other', 'Picture', cap(m[1]));
  // An event the list has no words for: shown as it is, rather than lost.
  return stamped ? row('dot', 'plain', 'other', cap(t), '') : null;
}

/** One line of the recorder's (`[stream] …`) → a row, or null. */
function stream(t) {
  let m;
  if ((m = /^Asking (\S+) for the broadcast URL of match (\d+)/.exec(t))) return row('search', 'feed', 'feed', `Looking up match ${m[2]}`, `Asking ${host(m[1])}`);
  if (/^\d{3}: broadcast URL found/.test(t)) return row('check', 'ok', 'feed', 'Broadcast found', 'deadlock-api gave its address');
  if ((m = /^(\d{3}|error): no broadcast URL\. Response: (.*)$/.exec(t))) {
    const why = /"error":"([^"]+)"/.exec(m[2])?.[1] ?? m[2];
    return row('alert', 'warn', 'problems', 'No broadcast address from deadlock-api', `${m[1]}: ${why}`.slice(0, 200));
  }
  if (/^Falling back to live-events' own lookup/.test(t)) return row('search', 'feed', 'feed', "Trying live-events' own lookup", '');
  if ((m = /^Recording to (.+)$/.exec(t))) return row('file', 'plain', 'other', 'Recording the match', fileName(m[1]));
  if (/^Connected to live-events/.test(t)) return row('radio', 'feed', 'feed', 'Connected to live-events', /waiting/.test(t) ? 'Waiting for the broadcast to start' : '');
  if ((m = /^\[\d\d:\d\d:\d\d\] (\d+) events · tick (\S+) · clock (\S+) · (\d+) players · (\d+) kills · last event (.+)$/.exec(t))) {
    const [, events, , clock, players, kills, ago] = m;
    if (events === '0') return row('radio', 'feed', 'feed', 'Waiting for the stream', 'No events yet', { key: 'stream' });
    const quiet = /^(\d+(?:\.\d+)?) s ago$/.exec(ago);
    const detail = `${grouped(events)} events · clock ${clock} · ${players} players · ${kills} kills`;
    return quiet && Number(quiet[1]) >= 15
      ? row('radio', 'warn', 'problems', 'Stream quiet', `Last event ${ago} · ${detail}`, { key: 'stream' })
      : row('radio', 'feed', 'feed', 'Stream healthy', detail, { key: 'stream' });
  }
  if ((m = /^Stream problem: (.+?)\. Retrying in (\S+ s) \(attempt (\d+)\/(\d+)\)/.exec(t))) {
    return row('alert', 'warn', 'problems', 'Stream problem, retrying', `${m[1].replace(/:\s*\{.*$/, '')} · attempt ${m[3]} of ${m[4]}, next in ${m[2]}`, { key: 'stream-problem' });
  }
  if ((m = /^live-events sent an error event: (.+)$/.exec(t))) return row('x', 'bad', 'problems', 'live-events reported an error', m[1]);
  if ((m = /^Stopped \((.+?)\)\. (\d+) events in (.+)$/.exec(t))) return row('radio', 'plain', 'feed', 'Stream stopped', `${cap(m[1])} · ${grouped(m[2])} events`);
  return null;
}

/** One line of the launcher's (start.ts) or the run's ending → a row, or null. */
function launcher(t) {
  let m;
  if ((m = /^Settings: (.+\.json)$/.exec(t))) return row('file', 'plain', 'other', 'Settings', fileName(m[1]));
  if ((m = /^Settings: (.+)$/.exec(t))) return row('alert', 'warn', 'problems', 'Settings problem', m[1].replace(/\.$/, ''));
  if ((m = /^Download-ahead: a proxy on this PC fetches the broadcast (\d+) fragments ahead/.exec(t))) return row('download', 'feed', 'feed', 'Download-ahead on', `${m[1]} fragments ahead of live-events`);
  if ((m = /^Starting live-events on (\S+?)[,.…]/.exec(t))) return row('radio', 'feed', 'feed', 'Starting live-events', host(m[1]));
  if ((m = /^live-events (?:with download-ahead )?answers at (\S+?)\.?$/.exec(t))) return row('check', 'ok', 'feed', 'live-events running', host(m[1]));
  if (/^(live-events started, but nothing answers|Nothing answers at|The container started, but nothing answers|"[^"]+" started, but nothing answers)/.test(t)) return row('x', 'bad', 'problems', "live-events didn't answer", t);
  if (/^Something else answers at /.test(t)) return row('alert', 'warn', 'problems', 'A port is taken', t);
  if ((m = /^Deadlock: (.+?) \(its log:/.exec(t))) return row('game', 'plain', 'other', 'Deadlock found', m[1]);
  if ((m = /^Deadlock's console isn't open on port (\d+)/.exec(t))) return row('alert', 'warn', 'problems', "Deadlock's console isn't open", `Port ${m[1]}`);
  if ((m = /^Deadlock's console answers on port (\d+)/.exec(t))) return row('check', 'ok', 'other', "Deadlock's console answers", `Port ${m[1]}`);
  if (/type "exec observer" once/.test(t)) return row('keyboard', 'plain', 'other', 'Numpad binds ready', "Type exec observer in Deadlock's console once, then press the key shown with each cut");
  if ((m = /^Control room: (http:\/\/[^\s#/]+)/.exec(t))) return row('monitor', 'feed', 'other', 'Control room ready', host(m[1]));
  if ((m = /^(\d+) camera cuts sent( \(dry run: none really sent\))?\.?$/.exec(t))) return row('camera', 'cam', 'camera', `${m[1]} camera cut${m[1] === '1' ? '' : 's'}`, m[2] ? 'Dry run: none really sent' : 'Sent this run');
  if ((m = /^Telemetry: (.+)$/.exec(t))) return row('file', 'plain', 'other', 'Telemetry saved', fileName(m[1]));
  if ((m = /^Console log: (.+)$/.exec(t))) return row('file', 'plain', 'other', 'Console log', fileName(m[1]));
  return null;
}

/** Turns log lines into rows; keeps what one line leaves for the next (a dry run's key goes with the cut after it). */
export class Activity {
  constructor() { this.state = { press: null }; }

  /**
   * One line the observer printed (`err`: on its error output), at `clock` (HH:MM:SS, the app's local time) → a row, or null.
   * @param {string} text @param {boolean} err @param {string} clock
   * @returns {Row | null}
   */
  line(text, err, clock) {
    let t = text;
    const fromStream = t.startsWith('[stream] ');
    if (fromStream) t = t.slice(9);
    const w = WALL.exec(t);
    if (w) t = t.slice(w[0].length);
    t = t.trim();
    if (!t) return null;
    let r;
    if (err) r = row('x', 'bad', 'problems', t.replace(/^Error: /, ''), '');
    else if (fromStream) r = stream(t);
    else if (/Ctrl\+C/.test(t)) r = null;
    else r = launcher(t) ?? spectator(t, !!w, this.state);
    // The app's clock for every row: the spectator stamps its lines in UTC, everything else is local.
    return r ? { ...r, time: clock } : null;
  }
}

/** What the observer asked, as a card: the paragraph before the question, split into a title, text and a warning. */
export function questionCard(paragraph) {
  const text = paragraph.replace(/\s+/g, ' ').trim();
  // The first sentence is the title ("Where do you watch it?"); what's left, without its brackets, is the text.
  const m = /^(.+?[.?!:])(?:\s+|$)(.*)$/.exec(text);
  const title = (m ? m[1] : text).replace(/[.:]$/, '');
  const rest = (m ? m[2] : '').replace(/^\((.*)\)$/, '$1');
  const sentences = rest.match(/[^.!?]+(?:[.!?]+[)"']*(?=\s|$)|$)/g)?.map((x) => x.trim()).filter(Boolean) ?? [];
  // From a sentence about VAC on, it's a warning, shown apart.
  const vac = sentences.findIndex((x) => /\bVAC\b/.test(x));
  const cut = vac < 0 ? sentences.length : vac;
  return { title: cap(title), body: cap(sentences.slice(0, cut).join(' ')), warning: sentences.slice(cut).join(' ') };
}

/** A choice's words as a title and a description: "Go on without the game (dry run: …)" → "Go on without the game", "Dry run: …". */
export function choiceParts(option) {
  const colon = option.indexOf(': ');
  const paren = option.indexOf(' (');
  const at = [colon, paren].filter((i) => i > 0).sort((a, b) => a - b)[0];
  if (at === undefined) return { title: option, desc: '' };
  if (at === colon) return { title: option.slice(0, at), desc: cap(option.slice(at + 2)) };
  // "Load the broadcast for me (playcast). Best: …": what's in the brackets, then what follows them.
  const close = option.indexOf(')', at);
  const inner = option.slice(at + 2, close < 0 ? undefined : close);
  const after = close < 0 ? '' : option.slice(close + 1).trim();
  return { title: option.slice(0, at), desc: cap(after ? `${inner}${/^[.,;]/.test(after) ? '' : ' '}${after}` : inner) };
}

/** An icon for a choice, from its words. */
export function choiceIcon(option) {
  const o = option.toLowerCase();
  if (/^quit/.test(o)) return 'quit';
  if (/dry run|without the game/.test(o)) return 'eye';
  if (/lobby/.test(o)) return 'users';
  if (/broadcast|playcast/.test(o)) return 'radio';
  if (/myself|show me how/.test(o)) return 'terminal';
  if (/check again/.test(o)) return 'retry';
  if (/start deadlock/.test(o)) return 'play';
  if (/follow/.test(o)) return 'game';
  if (/match id|^type/.test(o)) return 'keyboard';
  return 'next';
}
