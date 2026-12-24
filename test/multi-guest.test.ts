import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { createVoiceMixer } from '../src/mixer.js';
import { HostProbeSession, PROBE_MAX_BYTES, runUploadProbe } from '../src/probe.js';
import { PROTOCOL_VERSION } from '../src/protocol.js';
import {
  HYSTERESIS_SUSTAIN_MS,
  MAX_DEPTH,
  MAX_FANOUT,
  REPARENT_COOLDOWN_MS,
  createPlannerState,
  markPairBlocked,
  planTopology,
} from '../src/topology.js';
import type { PeerMetrics } from '../src/topology.js';
import type { PlaybackState, TopologySnapshot, WatchParty, WatchPartyOptions } from '../src/types.js';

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
  peerConnection?: unknown;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakeCall {
  peer: string;
  metadata?: Record<string, unknown>;
  peerConnection?: unknown;
  close: ReturnType<typeof vi.fn>;
  answer: ReturnType<typeof vi.fn>;
  on(event: string, cb: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
}

interface FakePeer {
  id: string;
  destroyed?: boolean;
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
      (h[event] ??= []).push(cb);
      if (event === 'open') queueMicrotask(() => cb());
    },
    emit(event, arg) {
      for (const cb of h[event] ?? []) cb(arg);
    },
  };
}

function makeCall(peerId: string, metadata?: Record<string, unknown>, pc?: unknown): FakeCall {
  const h: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    peer: peerId,
    metadata,
    peerConnection: pc,
    close: vi.fn(),
    answer: vi.fn(),
    on(event, cb) {
      (h[event] ??= []).push(cb);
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
    call: vi.fn((peerId: string, _stream: unknown, opts?: { metadata?: Record<string, unknown> }) =>
      makeCall(peerId, opts?.metadata),
    ),
    connect: vi.fn((peerId: string) => makeConn(peerId)),
    on(event, cb) {
      (h[event] ??= []).push(cb);
      if (event === 'open') cb();
    },
    emit(event, arg) {
      for (const cb of h[event] ?? []) cb(arg);
    },
  };
}

function metric(id: string, overrides: Partial<PeerMetrics> = {}): PeerMetrics {
  return {
    peerId: id,
    canRelay: true,
    probeUpKbps: 5000,
    upKbps: null,
    rxKbps: 2000,
    rttMs: 20,
    lossPct: 0,
    frozenMs: 0,
    joinedAt: 1000,
    stalled: false,
    ...overrides,
  };
}

function treeDepth(hostId: string, parents: Readonly<Record<string, string>>, id: string): number {
  let depth = 0;
  let cur: string | undefined = id;
  const seen = new Set<string>();
  while (cur && cur !== hostId) {
    if (seen.has(cur)) return Infinity;
    seen.add(cur);
    cur = parents[cur];
    depth++;
  }
  return cur === hostId ? depth : Infinity;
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('topology planner', () => {
  it('enforces depth <= 2 and fan-out <= 2 for 1..6 guests', () => {
    for (let count = 1; count <= 6; count++) {
      const peers = Array.from({ length: count }, (_, i) =>
        metric(`g${i + 1}`, { probeUpKbps: (7 - i) * 1000, joinedAt: i * 100 }),
      );
      const res = planTopology(createPlannerState('host'), peers, 5000);
      expect(res.unplaceable).toEqual([]);
      expect(Object.keys(res.parents)).toHaveLength(count);
      for (const [node, children] of Object.entries(res.childrenByNode)) {
        expect(children.length, `fanout for ${node}`).toBeLessThanOrEqual(MAX_FANOUT);
      }
      for (const p of peers) {
        expect(treeDepth('host', res.parents, p.peerId)).toBeLessThanOrEqual(MAX_DEPTH);
      }
    }
  });

  it('prevents flapping via hysteresis & cooldown, and reroutes or rejects NAT-blocked peers', () => {
    const basePeers = [
      metric('g1', { probeUpKbps: 5000, joinedAt: 1 }),
      metric('g2', { probeUpKbps: 4000, joinedAt: 2 }),
      metric('g3', { probeUpKbps: 3000, joinedAt: 3 }),
      metric('g4', { probeUpKbps: 1000, joinedAt: 4 }),
    ];
    let state = planTopology(createPlannerState('host'), basePeers, 1000).nextState;
    expect(state.tier1Ids).toEqual(['g1', 'g2']);

    // Challenger g3 beats g2 by >=25%, but only after sustain + cooldown
    const boosted = basePeers.map((p) => (p.peerId === 'g3' ? { ...p, upKbps: 8000 } : p));
    const beforeCooldown = planTopology(state, boosted, 2000);
    expect(beforeCooldown.nextState.tier1Ids).toEqual(['g1', 'g2']);
    state = beforeCooldown.nextState;

    const afterCooldown = planTopology(
      state,
      boosted,
      2000 + REPARENT_COOLDOWN_MS + HYSTERESIS_SUSTAIN_MS,
    );
    expect(afterCooldown.nextState.tier1Ids).toContain('g3');

    // NAT-blocked pair reroutes to alternate Tier-1; blocking both Tier-1s makes leaf unplaceable
    const t1 = afterCooldown.nextState.tier1Ids;
    let blocked = markPairBlocked(afterCooldown.nextState, t1[0], 'g4', 40_000);
    let rerouted = planTopology(blocked, boosted, 40_001);
    expect(rerouted.unplaceable).toEqual([]);

    blocked = markPairBlocked(rerouted.nextState, t1[1], 'g4', 40_002);
    rerouted = planTopology(blocked, boosted, 40_003);
    expect(rerouted.unplaceable).toEqual(['g4']);
  });
});

describe('upload probe', () => {
  it('caps bytes at PROBE_MAX_BYTES and settles on complete or timeout', () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    const fakeConn = {
      open: true,
      send: (msg: unknown) => sent.push(msg),
    } as unknown as Parameters<typeof runUploadProbe>[0];

    let now = 1000;
    const cancel = runUploadProbe(fakeConn, {
      probeId: 'p1',
      maxBytes: PROBE_MAX_BYTES * 2,
      durationMs: 1000,
      now: () => now,
    });
    for (let i = 0; i < 40; i++) {
      now += 10;
      vi.advanceTimersByTime(10);
    }
    cancel();

    const chunks = sent.filter((m: any) => m.type === 'probe-chunk');
    const totalChunkBytes = chunks.reduce((acc: number, c: any) => acc + c.payload.length, 0);
    expect(totalChunkBytes).toBeLessThanOrEqual(PROBE_MAX_BYTES);

    const results: Array<{ upKbps: number; timedOut: boolean }> = [];
    const session = new HostProbeSession(
      'p2',
      (upKbps, timedOut) => results.push({ upKbps, timedOut }),
      () => now,
      500,
    );
    expect(session.recordChunk('wrong', 100)).toBe(false);
    expect(session.recordChunk('p2', 4000)).toBe(true);
    now += 100;
    session.complete('p2');
    expect(results).toEqual([{ upKbps: 320, timedOut: false }]);

    const timedOutResults: Array<{ upKbps: number; timedOut: boolean }> = [];
    new HostProbeSession(
      'p3',
      (upKbps, timedOut) => timedOutResults.push({ upKbps, timedOut }),
      () => now,
      500,
    );
    vi.advanceTimersByTime(500);
    expect(timedOutResults).toEqual([{ upKbps: 0, timedOut: true }]);
  });
});

describe('mix-minus voice mixer', () => {
  it('routes host mic + other guests without self-echo and disconnects cleanly on removeGuest', () => {
    const connections: Array<{ from: string; to: string }> = [];
    const disconnections: Array<{ from: string; to?: string }> = [];
    let destSeq = 0;
    const gains: Array<{ value: number }> = [];
    const fakeCtx = {
      state: 'running',
      createGain: () => {
        const node = {
          gain: { value: 1 },
          connect(dest: unknown) {
            connections.push({ from: 'gain', to: (dest as { label?: string }).label ?? 'unknown' });
          },
          disconnect(dest?: unknown) {
            disconnections.push({ from: 'gain', to: (dest as { label?: string } | undefined)?.label });
          },
        };
        gains.push(node.gain);
        return node;
      },
      createMediaStreamSource: (stream: MediaStream) => {
        const label = (stream as unknown as { label: string }).label;
        return {
          connect(dest: unknown) {
            connections.push({ from: label, to: (dest as { label?: string }).label ?? 'gain' });
          },
          disconnect(dest?: unknown) {
            disconnections.push({ from: label, to: (dest as { label?: string } | undefined)?.label });
          },
        };
      },
      createMediaStreamDestination: () => {
        const label = `dest-${++destSeq}`;
        return {
          label,
          stream: { label } as unknown as MediaStream,
          connect() {},
          disconnect() {},
        };
      },
    };

    const mixer = createVoiceMixer(fakeCtx);
    mixer.setHostMic({ label: 'host-mic' } as unknown as MediaStream);
    const outA = mixer.addGuest('A') as unknown as { label: string };
    const outB = mixer.addGuest('B') as unknown as { label: string };
    mixer.setGuestStream('A', { label: 'mic-A' } as unknown as MediaStream);
    mixer.setGuestStream('B', { label: 'mic-B' } as unknown as MediaStream);

    // A never receives mic-A; B never receives mic-B; host dest-1 receives both
    expect(connections).not.toContainEqual({ from: 'mic-A', to: outA.label });
    expect(connections).not.toContainEqual({ from: 'mic-B', to: outB.label });
    expect(connections).toContainEqual({ from: 'mic-A', to: outB.label });
    expect(connections).toContainEqual({ from: 'mic-B', to: outA.label });
    expect(connections).toContainEqual({ from: 'host-mic', to: outA.label });
    expect(connections).toContainEqual({ from: 'mic-A', to: 'gain' });
    expect(connections).toContainEqual({ from: 'gain', to: 'dest-1' });

    mixer.setGuestGain('A', 1.4);
    expect(gains[0].value).toBe(1.4);
    mixer.setGuestGain('A', 5);
    expect(gains[0].value).toBe(2); // clamped

    mixer.removeGuest('A');
    expect(disconnections).toContainEqual({ from: 'mic-A', to: undefined });
    expect(disconnections).toContainEqual({ from: 'host-mic', to: outA.label });
    mixer.destroy();
  });
});

describe('WatchParty multi-guest orchestration', () => {
  it('admits 6 guests, rejects 7th, sequences chat, broadcasts playback, kicks one, queries stats, and disables voice', async () => {
    const hostPeer = makePeer('host-id');
    createPeerMock.mockResolvedValue(hostPeer);
    const host = createWatchParty();
    const invite = await host.host();

    const conns: FakeConn[] = [];
    for (let i = 1; i <= 6; i++) {
      const c = makeConn(`g${i}`);
      c.peerConnection = {
        getStats: vi.fn(async () => new Map([['p', { type: 'candidate-pair', nominated: true, currentRoundTripTime: i * 0.01 }]])),
      };
      conns.push(c);
      hostPeer.emit('connection', c);
      c.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: PROTOCOL_VERSION });
    }
    expect(host.topology.guestCount).toBe(6);

    const g7 = makeConn('g7');
    hostPeer.emit('connection', g7);
    g7.emit('data', { type: 'hello', role: 'guest', secret: invite.secret, version: PROTOCOL_VERSION });
    expect(g7.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'hello-error', reason: 'room-full' }));

    // Host-sequenced chat attribution + broadcast to all guests
    conns[0].emit('data', { type: 'chat', id: 'm1', from: 'host', text: 'hey all', ts: 100 });
    for (const c of conns) {
      expect(c.send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'chat',
          id: 'm1',
          from: 'guest',
          fromPeerId: 'g1',
          senderLabel: 'Guest 1',
          text: 'hey all',
        }),
      );
    }

    // Playback sync broadcasts to all guests
    loadVideoFileMock.mockResolvedValue({
      element: { play: vi.fn(), pause: vi.fn(), currentTime: 2, playbackRate: 1 },
      durationMs: 12000,
      captureStream: () => ({}) as MediaStream,
      setSubtitles: vi.fn(),
      clearSubtitles: vi.fn(),
    });
    await host.loadVideo({} as File);
    host.setPlaybackRate(1.25);
    for (const c of conns) {
      expect(c.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'ctrl', op: 'playback', playbackRate: 1.25 }),
      );
    }

    // getStats(peerId) queries target guest
    expect(await host.getStats('g3')).toMatchObject({ rttMs: 30 });

    // enableVoice + disableVoice tears down all voice calls
    const stop = vi.fn();
    getUserMicMock.mockResolvedValue({ getTracks: () => [{ stop }], getAudioTracks: () => [] });
    await host.enableVoice();
    host.disableVoice();
    expect(stop).toHaveBeenCalled();

    // kick(peerId) drops one guest while room stays live
    host.kick('g6');
    expect(conns[5].close).toHaveBeenCalled();
    expect(host.topology.guestCount).toBe(5);
    host.destroy();
  });

  it('guest enforces epoch/token auth, stashes early calls, relays to Tier-2, handles playback, and handles relay-unavailable kick', async () => {
    const guestPeer = makePeer('t1-peer');
    const conn = makeConn('host-id');
    guestPeer.connect.mockReturnValue(conn);
    createPeerMock.mockResolvedValue(guestPeer);

    const guest = createWatchParty();
    const joinP = guest.join(`#host-id:${SECRET}`);
    await flush();
    conn.emit('data', { type: 'hello', role: 'host', version: PROTOCOL_VERSION, peerId: 'host-id' });
    await joinP;

    const snapshots: TopologySnapshot[] = [];
    const playbacks: PlaybackState[] = [];
    guest.on('topology', (s) => snapshots.push(s));
    guest.on('playback', (p) => playbacks.push(p));

    // Early call for epoch 2 arrives before topology frame -> stashed and accepted when topology arrives
    const earlyCall = makeCall('host-id', { type: 'video', epoch: 2, token: 'tok-e2' });
    guestPeer.emit('call', earlyCall);
    expect(earlyCall.close).not.toHaveBeenCalled();

    // Wrong token for epoch 1 is rejected once epoch >= 1, and stale epoch 1 is rejected after epoch 2
    conn.emit('data', {
      type: 'topology',
      epoch: 2,
      parentId: 'host-id',
      parentToken: 'tok-e2',
      children: [{ peerId: 'leaf-1', token: 'tok-leaf' }],
      videoLive: true,
    });
    expect(earlyCall.answer).toHaveBeenCalled();
    expect(snapshots[snapshots.length - 1]).toEqual({
      epoch: 2,
      parents: { 't1-peer': 'host-id', 'leaf-1': 't1-peer' },
      guestCount: 1,
    });

    const staleCall = makeCall('host-id', { type: 'video', epoch: 1, token: 'tok-e1' });
    guestPeer.emit('call', staleCall);
    expect(staleCall.close).toHaveBeenCalled();

    const wrongTokenCall = makeCall('host-id', { type: 'video', epoch: 2, token: 'wrong' });
    guestPeer.emit('call', wrongTokenCall);
    expect(wrongTokenCall.close).toHaveBeenCalled();

    // Upstream stream arrives -> Tier-1 relays to Tier-2 leaf
    const relayStream = { id: 'relay-stream' } as unknown as MediaStream;
    earlyCall.emit('stream', relayStream);
    expect(guestPeer.call).toHaveBeenCalledWith('leaf-1', relayStream, {
      metadata: { type: 'video', epoch: 2, token: 'tok-leaf' },
    });

    // Playback event works in v2
    conn.emit('data', {
      type: 'ctrl',
      op: 'playback',
      playing: true,
      currentTimeMs: 500,
      durationMs: 1000,
      playbackRate: 1,
      ts: 1,
    });
    expect(playbacks).toEqual([{ playing: true, currentTimeMs: 500, durationMs: 1000, playbackRate: 1 }]);

    // relay-unavailable kick transitions guest to failed
    const errors: unknown[] = [];
    guest.on('error', (e) => errors.push(e));
    conn.emit('data', { type: 'ctrl', op: 'kicked', reason: 'relay-unavailable', ts: 2 });
    expect(guest.state).toBe('failed');
    expect(errors).toEqual([expect.objectContaining({ code: 'relay-unavailable', recoverable: false })]);
  });
});
