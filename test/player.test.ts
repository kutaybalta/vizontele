import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { WatchParty, WatchPartyOptions } from '../src/types.js';

vi.mock('../src/peer.js', () => ({ createPeer: vi.fn() }));
vi.mock('../src/player.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/player.js')>();
  return { ...actual, loadVideoFile: vi.fn(), emptyStream: vi.fn(() => ({})) };
});

const SECRET = 'ab'.repeat(16);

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
  peerConnection?: unknown;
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

function makeCall(type = 'voice', peer = 'host-id'): FakeCall {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    metadata: { type },
    peer,
    answer: vi.fn(),
    close: vi.fn(),
    peerConnection: undefined,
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

function makeVideoHandle(durationMs = 10000) {
  const stream = { getTracks: () => [] };
  const element = { play: vi.fn(), pause: vi.fn(), currentTime: 0, duration: durationMs / 1000 };
  return {
    element,
    durationMs,
    _stream: stream,
    captureStream: () => stream,
    setSubtitles: vi.fn(),
    clearSubtitles: vi.fn(),
  };
}

function fakeFile(content: string, name: string): File {
  return { text: async () => content, name } as unknown as File;
}

let createWatchParty: (options?: WatchPartyOptions) => WatchParty;
let createPeerMock: Mock;
let loadVideoFileMock: Mock;
let emptyStreamMock: Mock;

beforeEach(async () => {
  vi.resetModules();
  createWatchParty = (await import('../src/index.js')).createWatchParty;
  createPeerMock = (await import('../src/peer.js')).createPeer as unknown as Mock;
  loadVideoFileMock = (await import('../src/player.js')).loadVideoFile as unknown as Mock;
  emptyStreamMock = (await import('../src/player.js')).emptyStream as unknown as Mock;
  createPeerMock.mockReset();
  loadVideoFileMock.mockReset();
  emptyStreamMock.mockReset();
  emptyStreamMock.mockReturnValue({});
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
  conn.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 2 });
  return { party, conn, hostPeer, invite };
}

async function connectedGuest(): Promise<{ party: WatchParty; guestPeer: FakePeer; conn: FakeConn }> {
  const conn = makeConn('host-id');
  const guestPeer = makePeer('guest-id');
  guestPeer.connect.mockReturnValue(conn);
  createPeerMock.mockResolvedValue(guestPeer);
  const party = createWatchParty();
  const pending = party.join(`#host-id:${SECRET}`);
  await flush();
  conn.emit('open');
  conn.emit('data', { type: 'hello', role: 'host', version: 2 });
  await pending;
  return { party, guestPeer, conn };
}

describe('Phase 4 — movie streaming', () => {
  it('loadVideo() loads a file, exposes duration, and emits local video stream', async () => {
    const { party } = await connectedHost();
    const video = makeVideoHandle();
    loadVideoFileMock.mockResolvedValue(video);
    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    await party.loadVideo({} as File);
    expect(party.duration).toBe(10000);
    expect(party.currentTime).toBe(0);
    expect(streams).toEqual([{ kind: 'video', stream: video._stream }]);
  });

  it('loadVideo() rejects media-error when the file is unplayable', async () => {
    const { party } = await connectedHost();
    loadVideoFileMock.mockRejectedValue(new Error('unplayable'));
    await expect(party.loadVideo({} as File)).rejects.toMatchObject({ code: 'media-error' });
  });

  it('play() creates one video call when a guest is connected', async () => {
    const { party, hostPeer } = await connectedHost();
    const video = makeVideoHandle();
    loadVideoFileMock.mockResolvedValue(video);
    await party.loadVideo({} as File);
    const call = makeCall('video');
    hostPeer.call.mockReturnValue(call);

    party.play();
    expect(video.element.play).toHaveBeenCalled();
    expect(hostPeer.call).toHaveBeenCalledWith('guest-id', video._stream, {
      metadata: { type: 'video', epoch: expect.any(Number), token: expect.any(String) },
    });
  });

  it('no video call while paused', async () => {
    const { party, hostPeer } = await connectedHost();
    loadVideoFileMock.mockResolvedValue(makeVideoHandle());
    await party.loadVideo({} as File); // loads paused
    expect(hostPeer.call).not.toHaveBeenCalled();
  });

  it('creates the video call when a guest joins mid-movie', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty();
    await party.host();
    loadVideoFileMock.mockResolvedValue(makeVideoHandle());
    await party.loadVideo({} as File);
    party.play(); // no guest yet → no call
    expect(hostPeer.call).not.toHaveBeenCalled();

    const conn = makeConn('guest-id');
    hostPeer.emit('connection', conn);
    conn.emit('data', { type: 'hello', role: 'guest', secret: party.invite!.secret, version: 2 });
    expect(hostPeer.call).toHaveBeenCalledTimes(1);
  });

  it('guest attaches the received video stream', async () => {
    const { party, guestPeer, conn } = await connectedGuest();
    conn.emit('data', {
      type: 'topology',
      epoch: 1,
      parentId: 'host-id',
      parentToken: 'tok-1',
      children: [],
      videoLive: true,
    });
    const call = makeCall('video');
    (call as { metadata: unknown }).metadata = { type: 'video', epoch: 1, token: 'tok-1' };
    guestPeer.emit('call', call);
    await flush();
    expect(call.answer).toHaveBeenCalled(); // answered with an empty stream

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    call.emit('stream', {});
    expect(streams).toEqual([expect.objectContaining({ kind: 'video' })]);
    expect(party.state).toBe('live');
  });

  it('host guest-leave closes the video call and auto-pauses', async () => {
    const { party, conn, hostPeer } = await connectedHost();
    const video = makeVideoHandle();
    loadVideoFileMock.mockResolvedValue(video);
    await party.loadVideo({} as File);
    const call = makeCall('video');
    hostPeer.call.mockReturnValue(call);
    party.play();

    conn.emit('close');
    expect(call.close).toHaveBeenCalled();
    expect(video.element.pause).toHaveBeenCalled();
    expect(party.state).toBe('connecting');
  });

  it('host-only methods are no-ops for a guest', async () => {
    const { party } = await connectedGuest();
    await party.loadVideo({} as File); // resolves, no-op
    expect(loadVideoFileMock).not.toHaveBeenCalled();
    party.play();
    party.pause();
    party.seek(1000);
  });

  it('loadSubtitles() parses and sets cues on the video', async () => {
    const { party } = await connectedHost();
    const video = makeVideoHandle();
    loadVideoFileMock.mockResolvedValue(video);
    await party.loadVideo({} as File);

    await party.loadSubtitles(fakeFile('1\n00:00:01,000 --> 00:00:04,000\nHi', 'subs.srt'));
    expect(video.setSubtitles).toHaveBeenCalledWith([{ startMs: 1000, endMs: 4000, text: 'Hi' }]);
  });

  it('clearSubtitles() clears cues', async () => {
    const { party } = await connectedHost();
    const video = makeVideoHandle();
    loadVideoFileMock.mockResolvedValue(video);
    await party.loadVideo({} as File);

    party.clearSubtitles();
    expect(video.clearSubtitles).toHaveBeenCalled();
  });

  it('setQuality() caps the video sender bitrate', async () => {
    const { party, hostPeer } = await connectedHost();
    loadVideoFileMock.mockResolvedValue(makeVideoHandle());
    await party.loadVideo({} as File);

    const setParameters = vi.fn();
    const sender = { track: { kind: 'video' }, getParameters: () => ({ encodings: [{}] }), setParameters };
    const call = makeCall('video');
    call.peerConnection = { getSenders: () => [sender] };
    hostPeer.call.mockReturnValue(call);

    party.play();
    expect(party.state).toBe('live');
    expect(setParameters).toHaveBeenCalledTimes(1);
    expect(setParameters.mock.calls[0][0].encodings[0].maxBitrate).toBe(8_000_000);
    party.setQuality('low');
    expect(setParameters).toHaveBeenCalledTimes(2);
    expect(setParameters.mock.calls[1][0].encodings[0].maxBitrate).toBe(2_000_000);
  });

  it('setQuality() is a no-op for a guest', () => {
    createWatchParty().setQuality('low'); // idle instance: no-op, no throw
  });
});

function makeFakeMediaStream(readyState: 'live' | 'ended' = 'live') {
  const listeners: Record<string, Array<() => void>> = {};
  const track = {
    kind: 'video',
    readyState,
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
    addEventListener(event: string, cb: () => void) {
      (listeners[event] ??= []).push(cb);
    },
    removeEventListener(event: string, cb: () => void) {
      listeners[event] = (listeners[event] ?? []).filter((fn) => fn !== cb);
    },
    fireEnded() {
      track.readyState = 'ended';
      [...(listeners.ended ?? [])].forEach((fn) => fn());
    },
  };
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

describe('Screen share / live MediaStream', () => {
  it('loadVideo(MediaStream) starts live immediately and dials connected guest', async () => {
    const { party, hostPeer } = await connectedHost();
    const call = makeCall('video');
    hostPeer.call.mockReturnValue(call);
    const { stream } = makeFakeMediaStream();

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    await party.loadVideo(stream);

    expect(Number.isNaN(party.duration)).toBe(true);
    expect(party.currentTime).toBe(0);
    expect(party.state).toBe('live');
    expect(streams).toEqual([{ kind: 'video', stream }]);
    expect(hostPeer.call).toHaveBeenCalledWith('guest-id', stream, {
      metadata: { type: 'video', epoch: expect.any(Number), token: expect.any(String) },
    });
    // pause/seek on live stream are safe no-ops
    party.pause();
    party.seek(5000);
    expect(party.state).toBe('live');
  });

  it('loadVideo(null) stops tracks, closes call, notifies guest, and emits stream: null', async () => {
    const { party, hostPeer, conn } = await connectedHost();
    const call = makeCall('video');
    hostPeer.call.mockReturnValue(call);
    const { stream, track } = makeFakeMediaStream();
    await party.loadVideo(stream);

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    await party.loadVideo(null);

    expect(track.stop).toHaveBeenCalled();
    expect(call.close).toHaveBeenCalled();
    expect(conn.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'ctrl', op: 'video-stopped' }));
    expect(party.state).toBe('connected');
    expect(streams).toEqual([{ kind: 'video', stream: null }]);
  });

  it('native track ended (browser "Stop sharing") cleans up and emits stream: null', async () => {
    const { party, hostPeer } = await connectedHost();
    const call = makeCall('video');
    hostPeer.call.mockReturnValue(call);
    const { stream, track } = makeFakeMediaStream();
    await party.loadVideo(stream);

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    track.fireEnded();

    expect(call.close).toHaveBeenCalled();
    expect(party.state).toBe('connected');
    expect(streams).toEqual([{ kind: 'video', stream: null }]);
  });

  it('rejects empty or already-ended MediaStream with media-error', async () => {
    const { party } = await connectedHost();
    const { stream } = makeFakeMediaStream('ended');
    await expect(party.loadVideo(stream)).rejects.toMatchObject({ code: 'media-error' });
  });

  it('dials a guest who joins after loadVideo(MediaStream) and resumes after guest reconnect', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const party = createWatchParty();
    await party.host();
    const { stream } = makeFakeMediaStream();
    await party.loadVideo(stream);
    expect(hostPeer.call).not.toHaveBeenCalled();

    const conn1 = makeConn('guest-id');
    hostPeer.emit('connection', conn1);
    conn1.emit('data', { type: 'hello', role: 'guest', secret: party.invite!.secret, version: 2 });
    expect(hostPeer.call).toHaveBeenCalledTimes(1);

    conn1.emit('close');
    const conn2 = makeConn('guest-id');
    hostPeer.emit('connection', conn2);
    conn2.emit('data', { type: 'hello', role: 'guest', secret: party.invite!.secret, version: 2 });
    expect(hostPeer.call).toHaveBeenCalledTimes(2);
  });

  it('guest emits stream: null and returns to connected on video-stopped ctrl or call close', async () => {
    const { party, guestPeer, conn } = await connectedGuest();
    conn.emit('data', {
      type: 'topology',
      epoch: 1,
      parentId: 'host-id',
      parentToken: 'tok-1',
      children: [],
      videoLive: true,
    });
    const call = makeCall('video');
    (call as { metadata: unknown }).metadata = { type: 'video', epoch: 1, token: 'tok-1' };
    guestPeer.emit('call', call);
    await flush();
    call.emit('stream', {});
    expect(party.state).toBe('live');

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    conn.emit('data', { type: 'ctrl', op: 'video-stopped', ts: Date.now() });

    expect(call.close).toHaveBeenCalled();
    expect(party.state).toBe('connected');
    expect(streams).toEqual([{ kind: 'video', stream: null }]);
  });

  it('guest replaces stale video call when host switches sources', async () => {
    const { party, guestPeer, conn } = await connectedGuest();
    conn.emit('data', {
      type: 'topology',
      epoch: 1,
      parentId: 'host-id',
      parentToken: 'tok-1',
      children: [],
      videoLive: true,
    });
    const call1 = makeCall('video');
    (call1 as { metadata: unknown }).metadata = { type: 'video', epoch: 1, token: 'tok-1' };
    guestPeer.emit('call', call1);
    await flush();
    call1.emit('stream', { id: 'first' });

    const streams: unknown[] = [];
    party.on('stream', (s) => streams.push(s));
    conn.emit('data', {
      type: 'topology',
      epoch: 2,
      parentId: 'host-id',
      parentToken: 'tok-2',
      children: [],
      videoLive: true,
    });
    const call2 = makeCall('video');
    (call2 as { metadata: unknown }).metadata = { type: 'video', epoch: 2, token: 'tok-2' };
    guestPeer.emit('call', call2);
    await flush();
    call2.emit('stream', { id: 'second' });

    expect(call1.close).toHaveBeenCalled();
    expect(call2.answer).toHaveBeenCalled();
    expect(streams).toEqual([{ kind: 'video', stream: { id: 'second' } }]);
  });

  it('ignores a slow loadVideo(file) that resolves after a newer loadVideo(stream)', async () => {
    const { party, hostPeer } = await connectedHost();
    let resolveFile!: (v: ReturnType<typeof makeVideoHandle>) => void;
    loadVideoFileMock.mockImplementation(
      () => new Promise((resolve) => { resolveFile = resolve; }),
    );
    const slowFile = makeVideoHandle();
    const destroySlow = vi.fn();
    (slowFile as { destroy?: () => void }).destroy = destroySlow;

    const pendingFile = party.loadVideo({} as File);
    const { stream } = makeFakeMediaStream();
    await party.loadVideo(stream);
    resolveFile(slowFile);
    await pendingFile;

    expect(destroySlow).toHaveBeenCalled();
    expect(hostPeer.call).toHaveBeenCalledWith('guest-id', stream, {
      metadata: { type: 'video', epoch: expect.any(Number), token: expect.any(String) },
    });
    expect(Number.isNaN(party.duration)).toBe(true);
  });
});
