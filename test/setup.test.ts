import { afterEach, describe, expect, it, vi } from 'vitest';

import { resolveIceServers } from '../src/ice.js';
import { DEFAULT_ICE_SERVERS, PROTOCOL_VERSION } from '../src/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('package setup (implementation-plan steps 0.1 / 0.2)', () => {
  it('exports PROTOCOL_VERSION = 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('exports frozen multi-provider fallback STUN defaults', () => {
    expect(Object.isFrozen(DEFAULT_ICE_SERVERS)).toBe(true);
    expect(DEFAULT_ICE_SERVERS).toEqual([
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.stunprotocol.org:3478' },
    ]);
  });

  it('races STUN probes in parallel, aborts losers, preserves TURN, and falls back', async () => {
    const probed: string[] = [];
    const closed: string[] = [];
    type CandidateEvent = { candidate: { type?: string; candidate: string } | null };

    class FakeRTCPeerConnection {
      onicecandidate: ((e: CandidateEvent) => void) | null = null;
      private url: string;
      constructor(cfg: { iceServers: RTCIceServer[] }) {
        this.url = String(cfg.iceServers[0].urls);
        probed.push(this.url);
      }
      createDataChannel() {}
      async createOffer() {
        return {};
      }
      async setLocalDescription() {
        queueMicrotask(() => {
          if (this.url.includes('good')) {
            this.onicecandidate?.({
              candidate: { type: 'srflx', candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ srflx' },
            });
          } else if (this.url.includes('dead')) {
            this.onicecandidate?.({ candidate: null });
          }
          // 'slow' hangs until aborted or timed out
        });
      }
      close() {
        closed.push(this.url);
      }
    }
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);

    const turn: RTCIceServer = { urls: 'turn:relay.example:3478', username: 'u', credential: 'p' };
    const result = await resolveIceServers(
      [
        turn,
        { urls: ['stun:dead.example:3478', 'stun:slow.example:3478'] },
        { urls: 'stun:good.example:3478' },
      ],
      500,
    );

    expect(probed).toEqual([
      'stun:dead.example:3478',
      'stun:slow.example:3478',
      'stun:good.example:3478',
    ]);
    expect(result).toEqual([turn, { urls: 'stun:good.example:3478' }]);
    expect(closed).toContain('stun:slow.example:3478');

    // All STUNs unreachable → falls back to full list (preserves LAN / TURN)
    probed.length = 0;
    const allDead: RTCIceServer[] = [
      { urls: 'stun:dead1.example:3478' },
      { urls: 'stun:dead2.example:3478' },
    ];
    expect(await resolveIceServers(allDead, 50)).toEqual(allDead);
    expect(probed).toEqual(['stun:dead1.example:3478', 'stun:dead2.example:3478']);
  });
});
