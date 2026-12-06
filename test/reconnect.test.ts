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
  reconnect: ReturnType<typeof vi.fn>;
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

/** A conn that auto-fires `error` when its handler registers. */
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

function makePeer(id: string): FakePeer {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    id,
    destroy: vi.fn(),
    reconnect: vi.fn(),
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

describe('Phase 7 — guest reconnect', () => {
  it('reconnects after a data-close and returns to connected', async () => {
    const firstConn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValueOnce(firstConn);
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    firstConn.emit('open');
    firstConn.emit('data', { type: 'hello', role: 'host', version: 1 });
    await pending;
    expect(party.state).toBe('connected');

    const secondConn = makeConn('host-id');
    guestPeer.connect.mockReturnValue(secondConn);
    firstConn.emit('close');
    expect(party.state).toBe('reconnecting');

    await flush();
    secondConn.emit('open');
    secondConn.emit('data', { type: 'hello', role: 'host', version: 1 });
    await flush();
    expect(party.state).toBe('connected');
    expect(guestPeer.connect).toHaveBeenCalledTimes(2);
  });

  it('reconnect exhaustion ends with a local system left', async () => {
    const firstConn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValueOnce(firstConn);
    guestPeer.connect.mockImplementation(() => makeErrorConn('host-id', 'peer-unavailable'));
    createPeerMock.mockResolvedValue(guestPeer);

    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();
    firstConn.emit('open');
    firstConn.emit('data', { type: 'hello', role: 'host', version: 1 });
    await pending;

    const systems: string[] = [];
    party.on('system', (m) => systems.push(m.event));

    vi.useFakeTimers();
    firstConn.emit('close');
    expect(party.state).toBe('reconnecting');

    await vi.runAllTimersAsync();
    expect(party.state).toBe('ended');
    expect(systems).toContain('left');
    expect(guestPeer.connect).toHaveBeenCalledTimes(6); // 1 join + 5 retries
  });

  it('caps peer.reconnect() on signaling disconnects with backoff and emits signaling-error', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty();
    await party.host();

    const errors: unknown[] = [];
    party.on('error', (e) => errors.push(e));

    vi.useFakeTimers();
    for (let i = 0; i < 4; i++) {
      hostPeer.emit('disconnected');
      await vi.runAllTimersAsync();
    }

    expect(hostPeer.reconnect).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([expect.objectContaining({ code: 'signaling-error', recoverable: true })]);
  });
});
