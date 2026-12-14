import { describe, expect, it } from 'vitest';
import { RemoteSessions } from '../src/observer/remoteSessions.js';

describe('remote room access', () => {
  it('separates approval, viewing, control, transport and revocation', () => {
    const room = new RemoteSessions();
    const a = room.join('Alice', 'internet', 0), b = room.join('Bob', 'lan', 0);
    expect(room.view(a, 0).participants.map(p => p.name)).toEqual(['Alice']);
    expect(JSON.stringify(room.view(undefined, 0))).not.toContain(a.token);
    expect(room.authenticate(`Bearer ${a.token}`, 'lan', 0)).toBeNull();
    expect(() => room.manage(a.id, 'control', 0)).toThrow();
    room.manage(a.id, 'approve', 0); room.manage(b.id, 'approve', 0);
    room.manage(a.id, 'control', 0);
    const epoch = room.view(a, 0).epoch;
    expect(room.canControl(a, epoch, 0)).toBe(true);
    room.manage(b.id, 'control', 0);
    expect(room.canControl(a, epoch, 0)).toBe(false);
    room.manage(a.id, 'control', 0);
    expect(room.canControl(a, epoch, 0)).toBe(false); // stale commands cannot survive a round trip
    room.clear('internet');
    expect(room.authenticate(`Bearer ${a.token}`, 'internet', 0)).toBeNull();
    expect(room.authenticate(`Bearer ${b.token}`, 'lan', 0)).toBe(b);
  });
  it('releases offline controllers and expires inactive or unapproved sessions', () => {
    const room = new RemoteSessions();
    const a = room.join('Alice', 'internet', 0), b = room.join('Bob', 'internet', 0);
    room.manage(a.id, 'approve', 0); room.manage(a.id, 'control', 0);
    expect(room.view(a, 15001).controller).toBeNull();
    room.heartbeat(a, 200000); room.heartbeat(b, 200000);
    expect(room.authenticate(`Bearer ${a.token}`, 'internet', 300001)).toBe(a);
    expect(room.authenticate(`Bearer ${b.token}`, 'internet', 300001)).toBeNull();
    expect(room.authenticate(`Bearer ${a.token}`, 'internet', 500001)).toBeNull();
  });
  it('approves and hands over control in one step, only to someone connected', () => {
    const room = new RemoteSessions();
    const a = room.join('Alice', 'internet', 0), b = room.join('Bob', 'internet', 0);
    expect(() => room.manage(a.id, 'approve-control', 15_001)).toThrow();
    expect(a.approved).toBe(false);
    room.heartbeat(b, 15_001); room.manage(b.id, 'approve-control', 15_001);
    const view = room.view(b, 15_001);
    expect(view.controller).toBe(b.id); expect(room.canControl(b, view.epoch, 15_001)).toBe(true);
  });
  it('bounds names and room capacity', () => {
    const room = new RemoteSessions();
    for (const name of ['', ' ', 'a\nb', 'x'.repeat(33), null]) expect(() => room.join(name, 'lan', 0)).toThrow();
    for (let i = 0; i < 16; i++) room.join(`Guest ${i}`, 'lan', 0);
    expect(() => room.join('More', 'lan', 0)).toThrow(/full/);
  });
});
