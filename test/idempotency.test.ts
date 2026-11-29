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

/** Connect a guest party to `#host-id:SECRET` and return it (plus its conn). */
async function connectedGuest(): Promise<{ party: WatchParty; conn: FakeConn; guestPeer: FakePeer }> {
  const conn = makeConn('host-id');
  const guestPeer = makePeer('guest-id');
  guestPeer.connect.mockReturnValue(conn);
  createPeerMock.mockResolvedValue(guestPeer);
  const party = createWatchParty();
  const pending = party.join(`#host-id:${SECRET}`);
  await flush();
  conn.emit('open');
  conn.emit('data', { type: 'hello', role: 'host', version: 1 });
  await pending;
  return { party, conn, guestPeer };
}

describe('M4 — idempotency + terminal + destroy()', () => {
  it('join() emits connecting → connected', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);
    const party = createWatchParty();
    const seen: string[] = [];
    party.on('state', (s) => seen.push(s));

    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    expect(seen).toContain('connecting');

    conn.emit('open');
    conn.emit('data', { type: 'hello', role: 'host', version: 1 });
    await pending;
    expect(seen).toEqual(['connecting', 'connected']);
  });

  it('join() with the same invite after connected resolves immediately (no new dial)', async () => {
    const { party, guestPeer } = await connectedGuest();

    await expect(party.join(`#host-id:${SECRET}`)).resolves.toBeUndefined();
    expect(guestPeer.connect).toHaveBeenCalledTimes(1);
  });

  it('join() with a different invite after connected rejects invalid-state', async () => {
    const { party } = await connectedGuest();

    await expect(party.join(`#host-id:${'cd'.repeat(16)}`)).rejects.toMatchObject({
      code: 'invalid-state',
    });
  });

  it('concurrent join() calls share one peer and one dial', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);
    const party = createWatchParty();

    const p1 = party.join(`#host-id:${SECRET}`);
    const p2 = party.join(`#host-id:${SECRET}`);
    await flush();
    conn.emit('open');
    conn.emit('data', { type: 'hello', role: 'host', version: 1 });

    await Promise.all([p1, p2]);
    expect(createPeerMock).toHaveBeenCalledTimes(1);
    expect(guestPeer.connect).toHaveBeenCalledTimes(1);
    expect(party.state).toBe('connected');
  });

  it('host() after a successful join rejects invalid-state', async () => {
    const { party } = await connectedGuest();
    await expect(party.host()).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('guest data-connection close moves to reconnecting', async () => {
    const { party, conn } = await connectedGuest();
    conn.emit('close');
    expect(party.state).toBe('reconnecting');
  });

  it('destroy() during a pending join rejects it with invalid-state', async () => {
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);
    const party = createWatchParty();

    const pending = party.join(`#host-id:${SECRET}`);
    await flush(); // join() is awaiting the host hello
    party.destroy();

    await expect(pending).rejects.toMatchObject({ code: 'invalid-state', recoverable: false });
    expect(party.state).toBe('ended');
  });

  it('destroy() during a pending host() rejects it with invalid-state', async () => {
    createPeerMock.mockReturnValue(new Promise(() => {})); // never resolves
    const party = createWatchParty();

    const pending = party.host();
    party.destroy();

    await expect(pending).rejects.toMatchObject({ code: 'invalid-state', recoverable: false });
    expect(party.state).toBe('ended');
  });
});
