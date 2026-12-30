// What changed in each release, newest first, in plain words for the people who run the app. One list, three uses: the
// Updates window, what opens after an update, and the notes in the update feed (app/scripts/setup.mjs).
export const CHANGELOG = [
  {
    version: '0.2.4', date: '30 December 2026', title: 'Caster page, fight replays and pauses',
    changes: [
      'New "Caster page" in the Menu: facts to talk about, every player\'s numbers and builds, and the souls lead, timed to your picture. Casters can open it on their own device while the Remote room is open.',
      'New "Fight replay": one button plays the clip of a fight, shows its Team fight scene and goes back to the live match.',
      'Game pauses show on stream: a small Paused sign at once, and a panel with stats after 20 seconds. The caster page shows them too.',
      'The match clock stands still during a pause, and ultimates no longer show as ready too early after one.',
      'Easier start: after OBS is set up you move on to the Stream tab, clips are together with the camera, and a short tour shows new users around. You can take it again from the Menu.',
      'Pages left open during an update now load themselves again. This starts after this version, so this time reload the control room once, and refresh the overlay in OBS.',
      'All of this was tried with recorded matches, not yet during a live match. Try them off stream first.',
    ],
  },
  {
    version: '0.2.3', date: '30 December 2026', title: 'Your look and match reports',
    changes: [
      'New "Your look" in the Menu: a colour for each team, your tournament\'s logo and up to four sponsor logos, on every scene and the live overlay. You see it in a preview before it goes on stream.',
      'Team colours stay with their team when the sides swap. Dark colours are shown lighter so the text on them stays readable.',
      'New "Match report" on the Stream tab: one picture of a finished game with the result, MVP, souls lead, key moments and builds. Copy it into Discord or save it. The app posts nothing itself.',
      'Games finished in an older version have no souls lead, key moments or builds in their report.',
      'New "Hero pictures" in the Menu: see which heroes have a large picture and drop in the missing ones. Replaced and removed pictures are kept in a folder named Replaced.',
      'The new screens were checked with a recorded match, not yet in OBS or during a live match. Try them off stream first.',
    ],
  },
  {
    version: '0.2.2', date: '30 December 2026', title: 'Winning team line-ups',
    changes: [
      'Game result now shows the winning team\'s six heroes standing together, with the score under the team name.',
      'Series winner shows the six winners across the screen, each with their player name and hero.',
      'Break shows heroes the last winners played. Starting soon and Casters show the heroes each team last played.',
      'Turning points shows the teams\' own heroes once that game is in the list of games.',
      'For the large pictures, put your own hero renders in the observer-renders folder. A hero without one shows the smaller official picture.',
      'The new screens were checked with made-up teams, not yet in OBS or after a live match. Try them off stream first.',
    ],
  },
  {
    version: '0.2.1', date: '30 December 2026', title: 'Automatic show',
    changes: [
      'New "Automatic show" button on the Stream tab: the scenes follow each other by themselves, from Starting soon and the match-up to the result, the break and the series winner.',
      'You stay in control: hold it, skip a scene, go to the next one now or stop the show. A scene you put on yourself always wins.',
      '"Ask me before each change" makes every change wait for your yes.',
      'You choose which scenes are in it, how long each stays and the order after a game.',
      'Finished games are added to the series score while the show runs. If it can\'t tell who won, it asks you.',
      'The show was tried on a recorded match, not yet in OBS or during a live match. Try it off stream first.',
    ],
  },
  {
    version: '0.2.0', date: '29 December 2026', title: 'A new name: Castlock',
    changes: [
      'Deadlock Observer is now called Castlock. It is the same app: your settings, recordings, API key and the overlay links in OBS stay as they are.',
      'The desktop and Start menu shortcuts have the new name. If you pinned the app to the taskbar, pin it again.',
      'New "Set up OBS" button in the control room: it adds a match scene with Deadlock and the overlay, a replay scene and clip saving to OBS. Your own scenes stay as they are.',
      'The "Souls lead" strip no longer flickers when the souls change.',
      'Set up OBS was tried with a real OBS, but not yet with Deadlock running. Try it off stream first.',
    ],
  },
  {
    version: '0.1.9', date: '29 December 2026', title: 'A new control room and app window, item screens and fight recaps',
    changes: [
      'New control room with larger text and three tabs: Camera, Stream and Clips. All 12 heroes are large portraits with souls, health and ultimate, and the camera buttons have icons and show their keys. Everything else is in the Menu.',
      'New Stream tab: what viewers see now beside what comes next, with one large "Put on stream" button between them. Every scene is a small picture, and you press a piece of the overlay on the picture to hide or show it.',
      'The control room fits phones, with the camera buttons and tabs at the bottom.',
      'New app window: one large panel says what is happening in words and colour, setup questions have large answer buttons, and Activity and Full log are tabs. Crash report and the data folder are in the Menu.',
      'The overlay shows big item purchases as small pop-ups, and one player\'s items on request.',
      'Three new full-screen scenes about items: Builds, Build against build, and Build timeline.',
      'After a fight of three kills or more, the overlay shows a short recap: who won it, the souls lead, kills and damage. The new "Team fight" scene tells one fight in detail. Item pop-ups and the recap each have a switch under Stream.',
      '"Show now" on coming fights is gone: click a hero instead.',
      'The item and fight screens were tried in OBS on a recorded match, and the new control room in a browser. None of it has been tried during a live match yet. Try it off stream first.',
    ],
  },
  {
    version: '0.1.8', date: '29 December 2026', title: 'Turning points, top plays and a pre-show check',
    changes: [
      'New full-screen scene "Turning points": up to three fights or objectives that moved the souls lead most, over a graph of the lead for the match.',
      '"Souls lead" and "Head to head" (two players you pick) show over the live match for 20 seconds, in the place of the player card and the map.',
      '"Top plays" fills the reel with the match\'s five best clips.',
      'Replays show a title on stream, and wipe in and out. A replay scene made by an older version gets this at its next replay.',
      'New "Pre-show check": looks at Deadlock, the picture delay, OBS, the overlay, clips and replays, and says how to fix what isn\'t ready.',
      'Numbers on the overlay and the scenes are in a cleaner font.',
      'The new screens were tried in a browser only, and the new replay titles and the check with a simulated OBS. None of it has been tried during a live match yet. Try it off stream first.',
    ],
  },
  {
    version: '0.1.7', date: '28 December 2026', title: 'Instant replays and a highlight reel',
    changes: [
      'Play a saved clip on stream, then go back to the scene you were on. Press "Set up replays" once: it adds one scene to OBS and changes none of yours. Replays have no sound, and only a person starts one.',
      '"Slow" plays a replay at half speed, and "Back to live" ends it early.',
      'New reel: pick clips, put them in order and play them in a row. It also works under Break and the result screens, and between matches while the observer follows your game.',
      'Before a replay, the control room says whether a fight is coming and how long the replay takes.',
      '"Phone replays" lets the guest with camera control play the newest clip. It is off until you turn it on.',
      'The overlay minimap shows jungle camps and the Mid-Boss, and long names fit.',
      'Guests in a remote room no longer see folder names from this PC in the log.',
      'Replays and the reel were tried in OBS with saved clips, not yet during a live match or while streaming. Try them off stream first.',
    ],
  },
  {
    version: '0.1.6', date: '28 December 2026', title: 'Stream overlay, scenes and fight clips',
    changes: [
      'New stream overlay for OBS: team bar, player card, kill feed, minimap and objective pop-ups, timed to the picture. Press "Copy OBS link" in the control room and add it as a Browser source, 1920 x 1080.',
      'Full-screen scenes from the same OBS source: Starting soon, Casters with spaces for webcams, Match-up, Key players, Break, Game result, MVP and Series winner. A scene changes only when you change it.',
      '"Match setup" sets team names, logos, series length and score. You confirm who won each game, and the score follows.',
      '"Caster names" shows your casters over the live match for 12 seconds.',
      'The camera now stays behind the player. In wide shots Deadlock\'s camera kept one direction and could end up beside or in front of them, so shots are close now.',
      'The camera goes to the Mid-Boss when a team takes it, and stays with the players in the pit. Before, it could look down at the floor above.',
      'Connect OBS to save a clip of each fight the camera showed, and to switch OBS scenes from the control room.',
      '"Hide game display" hides Deadlock\'s own team bar, items, abilities and minimap during the match, so they don\'t show around the overlay. They come back when the observer stops.',
      'The overlay, minimap, Game result and MVP screens were tried in OBS on live matches. Clips, the Rift and Soul Urn pop-ups and the Casters scene have not been yet. Try them off stream first.',
    ],
  },
  {
    version: '0.1.5', date: '15 December 2026', title: 'Fewer game crashes, and crash reports',
    changes: [
      'The camera keeps well clear of heroes who may be dead on screen. Switching to a dead hero is the likely cause of Deadlock crashing while the observer runs. When the picture delay is only estimated, you will see fewer cuts.',
      'New "Crash report" button: saves Deadlock\'s log, its crash files and the observer\'s logs in one zip in Downloads. Nothing is sent. Share it privately.',
      'Deadlock\'s log is kept when the game closes during a match. Before, starting the game again erased it.',
    ],
  },
  {
    version: '0.1.4', date: '14 December 2026', title: 'Better timing and a Lock that holds',
    changes: [
      'Lock now keeps your hero on camera. Before, the automatic director could still cut away.',
      'If a hero you locked or picked dies, the camera shows the death, follows the match, then returns when they respawn. Choose "Stay when dead" in the control room to keep it on them.',
      'In fights, the camera favours the killer and the victim over heroes nearby.',
      'Cuts are better timed when Deadlock was already watching the match before you pressed Start.',
      'The control room says whether the picture delay is measured or estimated. If cuts land wrong, press "Too late" or "Too early".',
      'The app shows what changed after each update. Open Updates to read it again.',
    ],
  },
  {
    version: '0.1.3', date: '14 December 2026', title: 'Remote control from anywhere',
    changes: [
      'Invite your crew with a link or QR code. They can watch or control the camera from any browser, even away from your Wi-Fi.',
      'You approve each person, and one person controls the camera at a time.',
    ],
  },
  {
    version: '0.1.2', date: '14 December 2026', title: 'Updates inside the app',
    changes: ['The app checks for new versions and installs them when you choose. Your settings and recordings are kept.'],
  },
  {
    version: '0.1.1', date: '13 December 2026', title: 'Phone remote and Windows installer',
    changes: ['Control the camera from a phone on the same Wi-Fi.', 'A Windows installer with shortcuts.'],
  },
];

/** Whether version `a` is newer than `b` (both x.y.z). */
export function isNewer(a, b) {
  const x = a.split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** The update feed's notes for one version: plain text, as apps from v0.1.2 on show it. */
export function feedNotes(version) {
  const e = CHANGELOG.find((x) => x.version === version);
  if (!e) throw new Error(`No entry for ${version} in app/ui/changelog.js: write what changed before releasing.`);
  return [e.title, '', ...e.changes.map((c) => `• ${c}`)].join('\n');
}
