import { randomBytes } from 'node:crypto';

export type RemoteTransport = 'lan' | 'internet';
export interface RemoteGuest {
  id: string; token: string; name: string; transport: RemoteTransport;
  approved: boolean; wantsControl: boolean; joinedAt: number; seenAt: number;
}
const ONLINE_MS = 15_000;
const EXPIRE_MS = 5 * 60_000;

/** In-memory, per-match access. Never serialize bearer tokens into the participant list or logs. */
export class RemoteSessions {
  private guests = new Map<string, RemoteGuest>();
  private owner: string | null = null;
  private epoch = 0;

  prune(now = Date.now()) {
    for (const [id, guest] of this.guests) {
      if (now - guest.seenAt > EXPIRE_MS || (!guest.approved && now - guest.joinedAt > EXPIRE_MS)) this.remove(id);
    }
    if (this.owner && (!this.guests.has(this.owner) || now - this.guests.get(this.owner)!.seenAt > ONLINE_MS)) this.takeBack();
  }
  join(name: unknown, transport: RemoteTransport, now = Date.now()): RemoteGuest {
    this.prune(now);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 32 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Enter a name of 1–32 characters.');
    if (this.guests.size >= 16) throw new Error('The room is full (16 remote guests).');
    const guest: RemoteGuest = { id: randomBytes(8).toString('hex'), token: randomBytes(24).toString('base64url'),
      name: name.trim(), transport, approved: false, wantsControl: false, joinedAt: now, seenAt: now };
    this.guests.set(guest.id, guest);
    return guest;
  }
  authenticate(header: string | undefined, transport: RemoteTransport, now = Date.now()): RemoteGuest | null {
    this.prune(now);
    const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
    return [...this.guests.values()].find((g) => g.token === token && g.transport === transport) ?? null;
  }
  heartbeat(guest: RemoteGuest, now = Date.now()) { this.prune(now); if (this.guests.has(guest.id)) guest.seenAt = now; }
  view(guest?: RemoteGuest, now = Date.now()) {
    this.prune(now);
    return { self: guest?.id ?? null, approved: guest?.approved ?? true, controller: this.owner, epoch: this.epoch,
      participants: [...this.guests.values()].filter((g) => !guest || (guest.approved && g.approved) || g.id === guest.id).map((g) => ({
        id: g.id, name: g.name, transport: g.transport, approved: g.approved,
        wantsControl: g.wantsControl, connected: now - g.seenAt <= ONLINE_MS,
      })) };
  }
  manage(id: string, action: string, now = Date.now()) {
    this.prune(now);
    if (action === 'takeback') { this.takeBack(); return; }
    const guest = this.guests.get(id);
    if (!guest) throw new Error('This person has left.');
    if (action === 'approve') guest.approved = true;
    else if (action === 'remove') this.remove(id);
    else if (action === 'control' || action === 'approve-control') {
      if (action === 'approve-control' && now - guest.seenAt <= ONLINE_MS) guest.approved = true;
      if (!guest.approved || now - guest.seenAt > ONLINE_MS) throw new Error('Approve a connected person first.');
      this.owner = id; this.epoch++; guest.wantsControl = false;
    } else throw new Error('Unknown participant action.');
  }
  requestControl(guest: RemoteGuest) { if (guest.approved) guest.wantsControl = true; }
  canControl(guest: RemoteGuest, epoch: unknown, now = Date.now()): boolean {
    this.prune(now);
    return this.guests.get(guest.id) === guest && guest.approved && this.owner === guest.id && epoch === this.epoch;
  }
  takeBack() { this.owner = null; this.epoch++; }
  remove(id: string) { if (this.owner === id) this.takeBack(); this.guests.delete(id); }
  clear(transport?: RemoteTransport) {
    for (const g of this.guests.values()) if (!transport || g.transport === transport) this.remove(g.id);
  }
}
