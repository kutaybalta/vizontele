import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { WatchParty, WatchPartyOptions } from '../src/types.js';

// Mock the peer seam: host() calls createPeer from peer.ts; tests return fakes.
vi.mock('../src/peer.js', () => ({ createPeer: vi.fn() }));

const HOST_KEY = 'watchparty:host';

interface FakeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

function makeSessionStorage(): FakeStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
}

interface FakePeer {
  id: string;
  destroy: ReturnType<typeof vi.fn>;
  on: (event: string, cb: (arg?: unknown) => void) => void;
}

/** A fake peer that fires `open` or `error` synchronously when a handler registers. */
function makePeer(id: string, behavior: { open?: boolean; error?: string } = {}): FakePeer {
  return {
    id,
    destroy: vi.fn(),
    on(event, cb) {
      if (event === 'open' && behavior.open) cb();
      if (event === 'error' && behavior.error) cb({ type: behavior.error });
    },
  };
}

let createWatchParty: (options?: WatchPartyOptions) => WatchParty;
let createPeerMock: Mock;
let storage: FakeStorage;

beforeEach(async () => {
  // Re-import to reset module state (hostingActive, memory record) between tests.
  vi.resetModules();
  createWatchParty = (await import('../src/index.js')).createWatchParty;
  createPeerMock = (await import('../src/peer.js')).createPeer as unknown as Mock;
  createPeerMock.mockReset();
  vi.unstubAllGlobals();
  storage = makeSessionStorage();
  vi.stubGlobal('sessionStorage', storage);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('M2 — host()', () => {
  it('resolves the invite after open, persists it, and stays connecting', async () => {
    createPeerMock.mockResolvedValue(makePeer('abc-123', { open: true }));
    const party = createWatchParty();
    const invite = await party.host();

    expect(invite.id).toBe('abc-123');
    expect(invite.secret).toMatch(/^[0-9a-f]{32}$/);
    expect(party.state).toBe('connecting');
    expect(party.invite).toEqual(invite);
    expect(JSON.parse(storage.getItem(HOST_KEY)!)).toEqual({
      v: 1,
      id: 'abc-123',
      secret: invite.secret,
    });
  });

  it('repeat host() returns the same invite and reuses the peer', async () => {
    createPeerMock.mockResolvedValue(makePeer('abc-123', { open: true }));
    const party = createWatchParty();
    const first = await party.host();
    const second = await party.host();

    expect(second).toEqual(first);
    expect(createPeerMock).toHaveBeenCalledTimes(1);
  });

  it('a second hosting instance rejects invalid-state without a peer', async () => {
    createPeerMock.mockResolvedValue(makePeer('abc-123', { open: true }));
    await createWatchParty().host();

    await expect(createWatchParty().host()).rejects.toMatchObject({ code: 'invalid-state' });
    expect(createPeerMock).toHaveBeenCalledTimes(1);
  });

  it('resumes the persisted record', async () => {
    storage.setItem(HOST_KEY, JSON.stringify({ v: 1, id: 'resume-id', secret: 'ab'.repeat(16) }));
    createPeerMock.mockImplementation(async (id: unknown) => makePeer(String(id), { open: true }));
    const party = createWatchParty();

    const invite = await party.host();
    expect(invite.id).toBe('resume-id');
    expect(invite.secret).toBe('ab'.repeat(16));
    expect(createPeerMock.mock.calls[0][0]).toBe('resume-id');
  });

  it('host resume on unavailable-id retries 1s/2s/3s then signaling-error, id unchanged', async () => {
    storage.setItem(HOST_KEY, JSON.stringify({ v: 1, id: 'resume-id', secret: 'ab'.repeat(16) }));
    createPeerMock.mockImplementation(async (id: unknown) =>
      makePeer(String(id), { error: 'unavailable-id' }),
    );
    vi.useFakeTimers();
    const party = createWatchParty();
    const pending = party.host();
    // Attach the rejection handler before the timers run, so the promise is
    // never briefly unhandled while runAllTimersAsync advances the retries.
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'signaling-error',
      recoverable: true,
    });

    await vi.runAllTimersAsync();
    await assertion;

    expect(createPeerMock).toHaveBeenCalledTimes(4);
    expect(createPeerMock.mock.calls.map((call) => call[0])).toEqual([
      'resume-id',
      'resume-id',
      'resume-id',
      'resume-id',
    ]);
    expect(party.state).toBe('idle');
  });

  it('recoverable failure returns to idle and the same instance can retry', async () => {
    createPeerMock
      .mockResolvedValueOnce(makePeer('x', { error: 'network' }))
      .mockResolvedValueOnce(makePeer('abc-123', { open: true }));
    const party = createWatchParty();

    await expect(party.host()).rejects.toMatchObject({ code: 'signaling-error', recoverable: true });
    expect(party.state).toBe('idle');

    const invite = await party.host();
    expect(invite.id).toBe('abc-123');
  });

  it('non-recoverable failure destroys the peer and moves to failed', async () => {
    const fake = makePeer('x', { error: 'browser-incompatible' });
    createPeerMock.mockResolvedValue(fake);
    const party = createWatchParty();

    await expect(party.host()).rejects.toMatchObject({
      code: 'browser-incompatible',
      recoverable: false,
    });
    expect(fake.destroy).toHaveBeenCalled();
    expect(party.state).toBe('failed');
  });

  it('succeeds via the memory fallback when sessionStorage throws', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    });
    createPeerMock.mockResolvedValue(makePeer('abc-123', { open: true }));
    const party = createWatchParty();

    const invite = await party.host();
    expect(invite.id).toBe('abc-123');
    expect(party.state).toBe('connecting');
  });

  it('ignores malformed or null JSON in sessionStorage without crashing', async () => {
    const store = makeSessionStorage();
    store.setItem('watchparty:host', 'null');
    vi.stubGlobal('sessionStorage', store);
    createPeerMock.mockResolvedValue(makePeer('fresh-id', { open: true }));

    const party = createWatchParty();
    const invite = await party.host();
    expect(invite.id).toBe('fresh-id');
    expect(createPeerMock).toHaveBeenCalledWith(undefined, expect.any(Object));
  });
});
