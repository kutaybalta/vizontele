import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { WatchParty, WatchPartyOptions } from '../src/types.js';

vi.mock('../src/peer.js', () => ({ createPeer: vi.fn() }));
vi.mock('../src/voice.js', () => ({ getUserMic: vi.fn() }));

const SECRET = 'ab'.repeat(16);

interface FakeTrack {
  enabled: boolean;
  stop: ReturnType<typeof vi.fn>;
}

interface FakeMic {
  _track: FakeTrack;
  getAudioTracks(): FakeTrack[];
  getTracks(): FakeTrack[];
}

interface FakeConn {
  peer: string;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakeCall {
  metadata: { type: string };
  peer: string;
  answer: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakePeer {
  id: string;
  destroy: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

function makeMic(): FakeMic {
  const track: FakeTrack = { enabled: true, stop: vi.fn() };
  return { _track: track, getAudioTracks: () => [track], getTracks: () => [track] };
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

function makeCall(peer = 'host-id', metadata: { type: string } = { type: 'voice' }): FakeCall {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    metadata,
    peer,
    answer: vi.fn(),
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
    call: vi.fn(() => makeCall()),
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
let getUserMicMock: Mock;

beforeEach(async () => {
  vi.resetModules();
  createWatchParty = (await import('../src/index.js')).createWatchParty;
  createPeerMock = (await import('../src/peer.js')).createPeer as unknown as Mock;
  getUserMicMock = (await import('../src/voice.js')).getUserMic as unknown as Mock;
  createPeerMock.mockReset();
  getUserMicMock.mockReset();
  getUserMicMock.mockResolvedValue(makeMic());
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function connectedHost(): Promise<{ party: WatchParty; conn: FakeConn; hostPeer: FakePeer; invite: { secret: string } }> {
  const hostPeer = makePeer('host-id');
  createPeerMock.mockResolvedValue(hostPeer);
  const party = createWatchParty();
  const invite = await party.host();
  const conn = makeConn('guest-id');
  hostPeer.emit('connection', conn);
  conn.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 1 });
  return { party, conn, hostPeer, invite };
}

async function connectedGuest(): Promise<{ party: WatchParty; guestPeer: FakePeer }> {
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
  return { party, guestPeer };
}

describe('Phase 3 — voice', () => {
  it('enableVoice() before connected rejects not-connected', async () => {
    const party = createWatchParty();
    await expect(party.enableVoice()).rejects.toMatchObject({ code: 'not-connected', recoverable: true });
  });

  it('host enableVoice() calls the guest with the mic and resolves', async () => {
    const { party, hostPeer } = await connectedHost();
    const mic = makeMic();
    getUserMicMock.mockResolvedValue(mic);
    const call = makeCall();
    hostPeer.call.mockReturnValue(call);

    await party.enableVoice();
    expect(getUserMicMock).toHaveBeenCalledTimes(1);
    expect(hostPeer.call).toHaveBeenCalledWith('guest-id', mic, { metadata: { type: 'voice' } });
  });

  it('guest enableVoice() arms without initiating a call', async () => {
    const { party, guestPeer } = await connectedGuest();
    await party.enableVoice();
    expect(getUserMicMock).toHaveBeenCalledTimes(1);
    expect(guestPeer.call).not.toHaveBeenCalled();
  });

  it('guest answers an incoming voice call with its mic and goes live', async () => {
    const { party, guestPeer } = await connectedGuest();
    const mic = makeMic();
    getUserMicMock.mockResolvedValue(mic);
    await party.enableVoice();

    const call = makeCall();
    guestPeer.emit('call', call);
    await flush();
    expect(call.answer).toHaveBeenCalledWith(mic);

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    call.emit('stream', makeMic());
    expect(streams).toEqual([expect.objectContaining({ kind: 'voice' })]);
    expect(party.state).toBe('live');
  });

  it('repeat enableVoice() while active does not create a second call', async () => {
    const { party, hostPeer } = await connectedHost();
    const call = makeCall();
    hostPeer.call.mockReturnValue(call);

    await party.enableVoice();
    await party.enableVoice();
    expect(hostPeer.call).toHaveBeenCalledTimes(1);
  });

  it('setMuted() toggles the mic track and sends a ctrl message', async () => {
    const { party, conn } = await connectedHost();
    const mic = makeMic();
    getUserMicMock.mockResolvedValue(mic);
    await party.enableVoice();

    party.setMuted(true);
    expect(mic._track.enabled).toBe(false);
    expect(conn.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'ctrl', op: 'mic-muted', value: true }),
    );

    party.setMuted(false);
    expect(mic._track.enabled).toBe(true);
  });

  it('guest mic denial during an incoming call emits media-error', async () => {
    const { party, guestPeer } = await connectedGuest();
    // Arm without a mic: the incoming-call handler registers, but getUserMedia fails.
    getUserMicMock.mockRejectedValue(new Error('denied'));
    await expect(party.enableVoice()).rejects.toMatchObject({ code: 'media-error' });

    const errors: unknown[] = [];
    party.on('error', (e) => errors.push(e));
    const call = makeCall();
    guestPeer.emit('call', call);
    await flush();
    expect(call.close).toHaveBeenCalled();
    expect(errors).toEqual([expect.objectContaining({ code: 'media-error' })]);
  });

  it('a getUserMic failure during enableVoice() rejects media-error', async () => {
    const { party } = await connectedHost();
    getUserMicMock.mockRejectedValue(new Error('denied'));
    await expect(party.enableVoice()).rejects.toMatchObject({ code: 'media-error', recoverable: false });
  });

  it('incoming ctrl mic-muted updates remoteMuted and emits remoteMuted', async () => {
    const { party, conn } = await connectedHost();
    const events: boolean[] = [];
    party.on('remoteMuted', (v) => events.push(v));

    expect(party.remoteMuted).toBe(false);
    conn.emit('data', { type: 'ctrl', op: 'mic-muted', value: true, ts: 1 });
    expect(party.remoteMuted).toBe(true);
    conn.emit('data', { type: 'ctrl', op: 'mic-muted', value: false, ts: 2 });
    expect(party.remoteMuted).toBe(false);
    expect(events).toEqual([true, false]);

    // Resets to false and emits when the guest disconnects (and deduplicates repeats).
    conn.emit('data', { type: 'ctrl', op: 'mic-muted', value: true, ts: 3 });
    conn.emit('data', { type: 'ctrl', op: 'mic-muted', value: true, ts: 4 });
    conn.emit('close');
    expect(party.remoteMuted).toBe(false);
    expect(events).toEqual([true, false, true, false]);
  });

  it('guest rejects incoming media calls from non-host peers, before handshake, or with unknown type', async () => {
    // 1. Before handshake completes (connecting state)
    const conn = makeConn('host-id');
    const guestPeer = makePeer('guest-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);
    const party = createWatchParty();
    const pending = party.join(`#host-id:${SECRET}`);
    await flush();

    const preAuthCall = makeCall('host-id');
    guestPeer.emit('call', preAuthCall);
    expect(preAuthCall.close).toHaveBeenCalled();
    expect(getUserMicMock).not.toHaveBeenCalled();

    // Complete handshake
    conn.emit('open');
    conn.emit('data', { type: 'hello', role: 'host', version: 1 });
    await pending;

    // 2. Spoofed peer ID while connected
    const attackerCall = makeCall('attacker-id');
    guestPeer.emit('call', attackerCall);
    expect(attackerCall.close).toHaveBeenCalled();
    expect(getUserMicMock).not.toHaveBeenCalled();

    // 3. Unknown metadata.type from host
    const unknownCall = makeCall('host-id', { type: 'unknown' });
    guestPeer.emit('call', unknownCall);
    expect(unknownCall.close).toHaveBeenCalled();
  });

  it('concurrent enableVoice() calls deduplicate getUserMic() and place only one call', async () => {
    const { party, hostPeer } = await connectedHost();
    let resolveMic!: (m: FakeMic) => void;
    getUserMicMock.mockImplementation(() => new Promise<FakeMic>((r) => { resolveMic = r; }));

    const p1 = party.enableVoice();
    const p2 = party.enableVoice();
    resolveMic(makeMic());
    await Promise.all([p1, p2]);

    expect(getUserMicMock).toHaveBeenCalledTimes(1);
    expect(hostPeer.call).toHaveBeenCalledTimes(1);
  });
});
