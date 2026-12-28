// The replay scene's own page, a browser source over the clip (web/control/replay.html): the replay's title, and the
// cover that wipes on and off, so the change to a replay and back doesn't cut. The page asks and is answered once there
// is something new to draw; asking again says it has drawn that, so a replay never waits for a page that isn't there.

import { randomBytes } from 'node:crypto';

/** What the page draws. */
export interface ReplayCard {
  title: string;
  /** Game time when the clip was saved; null when unknown. */
  time: number | null;
  slow: boolean;
  reel: { at: number; of: number } | null;
  /** The team and the hero it is about. */
  team: number | null;
  heroId: number | null;
  /** The cover hides the clip. */
  cover: boolean;
}

/** An answer comes at the latest after this: the page then asks again, so a dead connection is noticed. */
const HOLD_MS = 10_000;
/** Pages answered at once; one is meant to ask, a second may be open in a browser. */
const MAX_WAITING = 8;

export class ReplayPage {
  /** The page's address with the overlay's key; null while the server is off. */
  url: string | null = null;
  // Another run's numbers must not pass for this one's: the page outlives the observer.
  private readonly runId = randomBytes(6).toString('base64url');
  private n = 0;
  private card: ReplayCard | null = null;
  private waiting = new Set<() => void>();
  private drawn = -1;
  private reachedBy = new Set<() => void>();

  private get version() { return `${this.runId}.${this.n}`; }

  /** Has the page draw this; null between replays, when it shows the cover. */
  show(card: ReplayCard | null) {
    this.card = card; this.n++;
    for (const answer of [...this.waiting]) answer();
  }

  /** Whether the page has drawn what it was last told, waiting up to `ms` for it. */
  async reached(ms: number): Promise<boolean> {
    const n = this.n;
    if (this.drawn >= n) return true;
    let done = () => {}; let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => { done = () => { if (this.drawn >= n) resolve(); }; this.reachedBy.add(done); timer = setTimeout(resolve, ms); });
    clearTimeout(timer); this.reachedBy.delete(done);
    return this.drawn >= n;
  }

  /** The page asks for what comes after `after`; null when too many ask. */
  async next(after: string, holdMs = HOLD_MS): Promise<{ version: string; card: ReplayCard | null } | null> {
    if (after === this.version) {
      this.drawn = this.n;
      for (const done of [...this.reachedBy]) done();
      if (this.waiting.size >= MAX_WAITING) return null;
      let answer = () => {}; let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => { answer = resolve; this.waiting.add(answer); timer = setTimeout(resolve, holdMs); timer.unref(); });
      clearTimeout(timer); this.waiting.delete(answer);
    }
    return { version: this.version, card: this.card };
  }
}
