import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { WatchParty, WatchPartyOptions } from '../src/types.js';

vi.mock('../src/peer.js', () => ({ createPeer: vi.fn() }));

const SECRET = 'ab'.repeat(16);

interface FakeConn {
  peer: string;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakePeer {
  id: string;
  destroy: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

/** A data connection the test drives manually via emit(). */
function makeConn(peerId: string): FakeConn {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    peer: peerId,
    send: vi.fn(),
    close: vi.fn(),
    on(event, cb) {
      (handlers[event] ??= []).push(cb);
    },
    emit(event, arg) {
      (handlers[event] ?? []).forEach((cb) => cb(arg));
    },
  };
}

/** A data connection that auto-fires `error` when its handler registers. */
function makeErrorConn(peerId: string, type: string): FakeConn {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    peer: peerId,
    send: vi.fn(),
    close: vi.fn(),
    on(event, cb) {
      if (event === 'error') cb({ type });
      else (handlers[event] ??= []).push(cb);
    },
    emit(event, arg) {
      (handlers[event] ?? []).forEach((cb) => cb(arg));
    },
  };
}

/** A peer that auto-fires `open` when its handler registers. */
function makePeer(id: string): FakePeer {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    id,
    destroy: vi.fn(),
    connect: vi.fn(() => makeConn(id)),
    on(event, cb) {
      (handlers[event] ??= []).push(cb);
      if (event === 'open') cb();
    },
    emit(event, arg) {
      (handlers[event] ?? []).forEach((cb) => cb(arg));
    },
  };
}

let createWatchParty: (options?: WatchPartyOptions) => WatchParty;
let createPeerMock: Mock;

beforeEach(async () => {
  vi.resetModules();
  createWatchParty = (await import('../src/index.js')).createWatchParty;
  createPeerMock = (await import('../src/peer.js')).createPeer as unknown as Mock;
  createPeerMock.mockReset();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('M3 — join() + handshake', () => {
  it('guest connects, sends hello, and resolves on a valid host hello', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    conn.emit('open');
    expect(conn.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'hello', role: 'guest', secret: SECRET, version: 2 }),
    );

    conn.emit('data', { type: 'hello', role: 'host', version: 2 });
    await expect(pending).resolves.toBeUndefined();
    expect(party.state).toBe('connected');
  });

  it('host admits a valid guest hello and replies (no secret echo)', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty();
    const invite = await party.host();

    const conn = makeConn('guest-id');
    hostPeer.emit('connection', conn);
    conn.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 2 });

    expect(party.state).toBe('connected');
    expect(conn.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'hello', role: 'host', version: 2 }));
    expect(JSON.stringify(conn.send.mock.calls[0][0])).not.toContain('secret');
  });

  it('guest rejects a host hello with a different version', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    conn.emit('data', { type: 'hello', role: 'host', version: 99 });

    await expect(pending).rejects.toMatchObject({ code: 'version-mismatch', recoverable: false });
    expect(party.state).toBe('failed');
  });

  it('guest rejects a hello-error (auth-failed) and moves to failed', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    conn.emit('data', { type: 'hello-error', reason: 'auth-failed' });

    await expect(pending).rejects.toMatchObject({ code: 'auth-failed', recoverable: false });
    expect(party.state).toBe('failed');
  });

  it('host refuses a second valid guest with room-full when maxGuests is 1', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty({ maxGuests: 1 });
    const invite = await party.host();

    const first = makeConn('guest-1');
    hostPeer.emit('connection', first);
    first.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 2 });
    expect(party.state).toBe('connected');

    const second = makeConn('guest-2');
    hostPeer.emit('connection', second);
    second.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 2 });

    expect(second.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'hello-error', reason: 'room-full' }),
    );
    expect(party.state).toBe('connected'); // still the first guest
  });

  it('host closes a silent connection after 5s without reserving the slot', async () => {
    vi.useFakeTimers();
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty();
    await party.host();

    const silent = makeConn('guest-id');
    hostPeer.emit('connection', silent);
    await vi.advanceTimersByTimeAsync(5000);
    expect(silent.close).toHaveBeenCalled();
    expect(party.state).toBe('connecting'); // never admitted

    // a later valid guest still gets the slot
    const valid = makeConn('guest-id');
    hostPeer.emit('connection', valid);
    valid.emit('data', { type: 'hello', role: 'guest', secret: party.invite!.secret, version: 2 });
    expect(party.state).toBe('connected');
  });

  it('malformed invite rejects invalid-invite before any network work', async () => {
    const party = createWatchParty();
    await expect(party.join('bare-id')).rejects.toMatchObject({
      code: 'invalid-invite',
      recoverable: false,
    });
    expect(party.state).toBe('failed');
    expect(createPeerMock).not.toHaveBeenCalled();
  });

  it('peer-unavailable retries with backoff then returns to idle (5 attempts)', async () => {
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockImplementation(() => makeErrorConn('host-id', 'peer-unavailable'));
    createPeerMock.mockResolvedValue(guestPeer);

    vi.useFakeTimers();
    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'peer-unavailable',
      recoverable: true,
    });

    await vi.runAllTimersAsync();
    await assertion;

    expect(guestPeer.connect).toHaveBeenCalledTimes(5);
    expect(party.state).toBe('idle');
  });

  it('hello-error still rejects auth-failed when conn.close() synchronously emits close', async () => {
    const conn = makeConn('host-id');
    conn.close.mockImplementation(() => conn.emit('close'));
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    conn.emit('open');
    conn.emit('data', { type: 'hello-error', reason: 'auth-failed' });

    await expect(pending).rejects.toMatchObject({ code: 'auth-failed', recoverable: false });
    expect(guestPeer.connect).toHaveBeenCalledTimes(1);
    expect(party.state).toBe('failed');
  });

  it('peer-level error during connect fails fast without waiting for handshake timeout', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    guestPeer.emit('error', { type: 'invalid-id' });

    await expect(pending).rejects.toMatchObject({ code: 'invalid-invite', recoverable: false });
    expect(party.state).toBe('failed');
  });

  it('host caps concurrent pending pre-auth DataConnections at 12', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty();
    await party.host();

    const conns = Array.from({ length: 13 }, (_, i) => makeConn(`p-${i}`));
    conns.forEach((c) => hostPeer.emit('connection', c));

    for (let i = 0; i < 12; i++) expect(conns[i].close).not.toHaveBeenCalled();
    expect(conns[12].close).toHaveBeenCalled();

    // Closing one frees a pending slot
    conns[0].emit('close');
    const next = makeConn('p-next');
    hostPeer.emit('connection', next);
    expect(next.close).not.toHaveBeenCalled();
  });
});
