import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { MAX_MESSAGES } from '../src/chat.js';
import type { VideoHandle } from '../src/player.js';
import { parseSubtitles } from '../src/subtitles.js';
import type { PlaybackState, WatchParty, WatchPartyOptions } from '../src/types.js';

vi.mock('../src/peer.js', () => ({ createPeer: vi.fn() }));
vi.mock('../src/voice.js', () => ({ getUserMic: vi.fn() }));
vi.mock('../src/player.js', () => ({
  isMediaStream: vi.fn(() => false),
  loadVideoFile: vi.fn(),
  wrapMediaStream: vi.fn(),
  emptyStream: vi.fn(() => ({})),
}));

const SECRET = 'ab'.repeat(16);

interface FakeConn {
  peer: string;
  open: boolean;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakeCall {
  peer: string;
  metadata?: { type?: string };
  peerConnection?: unknown;
  close: ReturnType<typeof vi.fn>;
  answer: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakePeer {
  id: string;
  destroy: ReturnType<typeof vi.fn>;
  call: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

function makeConn(peerId: string): FakeConn {
  const h: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    peer: peerId,
    open: true,
    send: vi.fn(),
    close: vi.fn(),
    on(event, cb) {
      const list = h[event] ?? [];
      list.push(cb);
      h[event] = list;
      if (event === 'open') queueMicrotask(() => cb());
    },
    emit(event, arg) {
      for (const cb of h[event] ?? []) cb(arg);
    },
  };
}

function makeCall(peerId: string, pc?: unknown): FakeCall {
  const h: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    peer: peerId,
    peerConnection: pc,
    close: vi.fn(),
    answer: vi.fn(),
    on(event, cb) {
      const list = h[event] ?? [];
      list.push(cb);
      h[event] = list;
      if (event === 'open') queueMicrotask(() => cb());
    },
    emit(event, arg) {
      for (const cb of h[event] ?? []) cb(arg);
    },
  };
}

function makePeer(id: string): FakePeer {
  const h: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    id,
    destroy: vi.fn(),
    call: vi.fn(() => makeCall(id)),
    connect: vi.fn(() => makeConn(id)),
    on(event, cb) {
      const list = h[event] ?? [];
      list.push(cb);
      h[event] = list;
      if (event === 'open') cb();
    },
    emit(event, arg) {
      for (const cb of h[event] ?? []) cb(arg);
    },
  };
}

let createWatchParty: (options?: WatchPartyOptions) => WatchParty;
let createPeerMock: Mock;
let getUserMicMock: Mock;
let loadVideoFileMock: Mock;

beforeEach(async () => {
  vi.resetModules();
  createWatchParty = (await import('../src/index.js')).createWatchParty;
  createPeerMock = (await import('../src/peer.js')).createPeer as unknown as Mock;
  getUserMicMock = (await import('../src/voice.js')).getUserMic as unknown as Mock;
  loadVideoFileMock = (await import('../src/player.js')).loadVideoFile as unknown as Mock;
  createPeerMock.mockReset();
  getUserMicMock.mockReset();
  loadVideoFileMock.mockReset();
  vi.stubGlobal('sessionStorage', {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function setupConnectedHost() {
  const hostPeer = makePeer('host-id');
  createPeerMock.mockResolvedValue(hostPeer);
  const party = createWatchParty();
  const invite = await party.host();
  const conn = makeConn('guest-id');
  hostPeer.emit('connection', conn);
  conn.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: 2 });
  return { party, hostPeer, conn, invite };
}

describe('playback, subtitle offset, stats, and kick', () => {
  it('#1 disableVoice() stops mic tracks, closes voice call, and returns live -> connected', async () => {
    const stop = vi.fn();
    getUserMicMock.mockResolvedValue({ getTracks: () => [{ stop }], getAudioTracks: () => [] });
    const { party, hostPeer } = await setupConnectedHost();
    const call = makeCall('guest-id');
    hostPeer.call.mockReturnValueOnce(call);

    await party.enableVoice();
    call.emit('stream', {});
    expect(party.state).toBe('live');

    party.disableVoice();
    expect(call.close).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(party.state).toBe('connected');
  });

  it('#2 strips subtitle HTML/VTT tags and forwards setSubtitleOffset before/after loadVideo', async () => {
    const cues = await parseSubtitles({
      name: 'tags.srt',
      text: async () => '1\n00:00:01,000 --> 00:00:02,000\n<i>Hello</i> <b>world</b>\n',
    } as unknown as File);
    expect(cues).toEqual([{ startMs: 1000, endMs: 2000, text: 'Hello world' }]);

    const setSubtitleOffset = vi.fn();
    const handle: VideoHandle = {
      element: { play: vi.fn(), pause: vi.fn(), currentTime: 0, playbackRate: 1 } as unknown as HTMLVideoElement,
      durationMs: 60000,
      captureStream: () => ({}) as MediaStream,
      setSubtitles: vi.fn(),
      clearSubtitles: vi.fn(),
      setSubtitleOffset,
      destroy: vi.fn(),
    };
    loadVideoFileMock.mockResolvedValue(handle);

    const { party } = await setupConnectedHost();
    party.setSubtitleOffset(-1500);
    await party.loadVideo({} as File);
    expect(setSubtitleOffset).toHaveBeenCalledWith(-1500);

    party.setSubtitleOffset(500);
    expect(setSubtitleOffset).toHaveBeenCalledWith(500);
  });

  it('#3 & #6 host play/pause/seek/setPlaybackRate emit playback sync and guest receives playback events', async () => {
    const el = { play: vi.fn(), pause: vi.fn(), currentTime: 0, playbackRate: 1 };
    const handle: VideoHandle = {
      element: el as unknown as HTMLVideoElement,
      durationMs: 10000,
      captureStream: () => ({}) as MediaStream,
      setSubtitles: vi.fn(),
      clearSubtitles: vi.fn(),
      destroy: vi.fn(),
    };
    loadVideoFileMock.mockResolvedValue(handle);

    const { party: host, conn } = await setupConnectedHost();
    await host.loadVideo({} as File);

    expect(() => host.setPlaybackRate(5)).toThrow(RangeError);
    host.setPlaybackRate(1.5);
    expect(el.playbackRate).toBe(1.5);
    host.play();
    host.seek(4000);
    host.pause();

    const playbackMsgs = conn.send.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((m) => m.type === 'ctrl' && m.op === 'playback');
    expect(playbackMsgs[playbackMsgs.length - 1]).toMatchObject({
      op: 'playback',
      playing: false,
      currentTimeMs: 4000,
      durationMs: 10000,
      playbackRate: 1.5,
    });

    // Guest side receives playback event
    const guestPeer = makePeer('guest-id');
    const guestConn = makeConn('host-id');
    guestPeer.connect.mockReturnValue(guestConn);
    createPeerMock.mockResolvedValue(guestPeer);
    const guest = createWatchParty();
    const joinP = guest.join(`#host-id:${SECRET}`);
    await vi.waitFor(() => expect(guestConn.send).toHaveBeenCalled());
    guestConn.emit('data', { type: 'hello', role: 'host', version: 2 });
    await joinP;

    const seen: PlaybackState[] = [];
    guest.on('playback', (s) => seen.push(s));
    guestConn.emit('data', {
      type: 'ctrl',
      op: 'playback',
      playing: true,
      currentTimeMs: 2500,
      durationMs: null,
      playbackRate: 1.5,
      ts: 1,
    });
    expect(seen).toEqual([
      { playing: true, currentTimeMs: 2500, durationMs: Number.NaN, playbackRate: 1.5 },
    ]);
    guest.destroy();
  });

  it('#4 caps chat history at MAX_MESSAGES', async () => {
    const { party } = await setupConnectedHost();
    for (let i = 0; i < MAX_MESSAGES + 25; i++) {
      party.sendChat(`msg-${i}`);
    }
    expect(party.messages.length).toBe(MAX_MESSAGES);
    expect(party.messages[party.messages.length - 1]).toMatchObject({
      text: `msg-${MAX_MESSAGES + 24}`,
    });
  });

  it('#5 getStats() computes rtt, candidateType, packetLoss, and delta bitrateKbps', async () => {
    const idle = createWatchParty();
    expect(await idle.getStats()).toBeNull();
    idle.destroy();

    let callIdx = 0;
    const pc = {
      getStats: vi.fn(async () => {
        callIdx++;
        return new Map<string, Record<string, unknown>>([
          [
            'cand-local',
            { id: 'cand-local', type: 'local-candidate', candidateType: 'srflx' },
          ],
          [
            'pair',
            {
              id: 'pair',
              type: 'candidate-pair',
              nominated: true,
              currentRoundTripTime: 0.042,
              localCandidateId: 'cand-local',
            },
          ],
          [
            'out',
            {
              id: 'out',
              type: 'outbound-rtp',
              kind: 'video',
              bytesSent: callIdx === 1 ? 10000 : 135000,
              timestamp: callIdx === 1 ? 1000 : 2000,
            },
          ],
          [
            'rem',
            { id: 'rem', type: 'remote-inbound-rtp', kind: 'video', fractionLost: 0.02 },
          ],
        ]);
      }),
    };

    const { party, hostPeer } = await setupConnectedHost();
    const call = makeCall('guest-id', pc);
    hostPeer.call.mockReturnValueOnce(call);
    getUserMicMock.mockResolvedValue({ getTracks: () => [], getAudioTracks: () => [] });
    await party.enableVoice();

    expect(await party.getStats()).toEqual({
      rttMs: 42,
      bitrateKbps: null,
      packetLoss: 0.02,
      candidateType: 'srflx',
    });
    expect(await party.getStats()).toEqual({
      rttMs: 42,
      bitrateKbps: 1000, // (135000 - 10000) * 8 / 1000ms
      packetLoss: 0.02,
      candidateType: 'srflx',
    });

    // Sanitizes NaN/negative/out-of-range values and returns null on rejection
    pc.getStats.mockResolvedValueOnce(
      new Map<string, Record<string, unknown>>([
        ['p1', { type: 'candidate-pair', nominated: true, currentRoundTripTime: -0.5 }],
        ['r1', { type: 'remote-inbound-rtp', kind: 'video', fractionLost: 2.5 }],
      ]),
    );
    expect(await party.getStats()).toEqual({
      rttMs: null,
      bitrateKbps: null,
      packetLoss: 1,
      candidateType: null,
    });

    pc.getStats.mockRejectedValueOnce(new Error('stats failed'));
    expect(await party.getStats()).toBeNull();
  });

  it('#6 kick() drops guest, emits left, and keeps host room alive', async () => {
    const { party, conn, invite } = await setupConnectedHost();
    party.kick();
    expect(conn.close).toHaveBeenCalledTimes(1);
    expect(party.state).toBe('connecting');
    expect(party.invite).toEqual(invite);
    expect(party.messages[party.messages.length - 1]).toMatchObject({
      kind: 'system',
      event: 'left',
    });
  });
});
