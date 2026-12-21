import { afterEach, describe, expect, it, vi } from 'vitest';

import { truncateChatText } from '../src/chat.js';
import { resolveIceServers } from '../src/ice.js';
import { createWatchParty } from '../src/index.js';
import { chatWireToStore, isCtrlPlayback, isGuestHello, isHostHello } from '../src/protocol.js';
import { isIdShape, isSecretShape, parseInviteString, parseJoinInvite } from '../src/signaling.js';
import { readHostRecord } from '../src/storage.js';
import { parseSubtitles, parseTimestamp } from '../src/subtitles.js';
import type { JoinInvite, WatchPartyOptions } from '../src/types.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeRng(seedInit = 0xdeadbeef) {
  let seed = seedInit;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
  return {
    int: (max: number) => Math.floor(next() * max),
    pick: <T>(arr: readonly T[]) => arr[Math.floor(next() * arr.length)],
  };
}

describe('fuzz & boundary regressions', () => {
  it('rejects null/non-object join invites without throwing TypeError', async () => {
    expect(parseJoinInvite(null as unknown as JoinInvite)).toBeNull();
    expect(parseJoinInvite(undefined as unknown as JoinInvite)).toBeNull();
    expect(parseJoinInvite(123 as unknown as JoinInvite)).toBeNull();

    const party = createWatchParty();
    await expect(party.join(null as unknown as JoinInvite)).rejects.toMatchObject({
      code: 'invalid-invite',
    });
    await expect(party.join(undefined as unknown as JoinInvite)).rejects.toMatchObject({
      code: 'invalid-invite',
    });
    party.destroy();
  });

  it('rejects poisoned sessionStorage host records with invalid id/secret shapes', () => {
    for (const raw of [
      '{"v":1,"id":"","secret":""}',
      '{"v":1,"id":"../../evil!","secret":"not-hex"}',
      '{"v":1,"id":"ok-id","secret":"short"}',
    ]) {
      vi.stubGlobal('sessionStorage', {
        getItem: () => raw,
        setItem: () => {},
        removeItem: () => {},
      });
      expect(readHostRecord()).toBeNull();
    }
  });

  it('rejects non-finite wire numbers and empty chat ids', () => {
    const secret = 'ab'.repeat(16);
    expect(isGuestHello({ type: 'hello', role: 'guest', secret, version: Number.NaN })).toBe(false);
    expect(isGuestHello({ type: 'hello', role: 'guest', secret, version: 1.5 })).toBe(false);
    expect(isHostHello({ type: 'hello', role: 'host', version: Number.POSITIVE_INFINITY })).toBe(
      false,
    );
    expect(
      chatWireToStore({ type: 'chat', id: '', from: 'host', text: 'hi', ts: 1234 }),
    ).toBeNull();
    expect(
      chatWireToStore({ type: 'chat', id: '1', from: 'host', text: 'hi', ts: Number.NaN }),
    ).toBeNull();
    expect(
      chatWireToStore({
        type: 'chat',
        id: '1',
        from: 'host',
        text: 'hi',
        ts: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();
  });

  it('rejects subtitle overflow, invalid MM/SS, inverted cues, and VTT NOTE blocks', async () => {
    expect(parseTimestamp(`${'9'.repeat(400)}:00:00,000`)).toBeNull();
    expect(parseTimestamp('00:99:99,000')).toBeNull();
    expect(parseTimestamp('00:01:60,000')).toBeNull();
    // WebVTT without hours allows MM >= 60
    expect(parseTimestamp('90:00.000')).toBe(5400000);

    const fakeFile = (name: string, text: string) =>
      ({ name, text: async () => text }) as unknown as File;

    const srt = '1\n00:00:05,000 --> 00:00:01,000\nInverted\n';
    expect(await parseSubtitles(fakeFile('a.srt', srt))).toEqual([]);

    const vtt =
      'WEBVTT\n\nNOTE 00:01.000 --> 00:02.000\ncomment\n\n00:03.000 --> 00:04.000\nreal';
    expect(await parseSubtitles(fakeFile('a.vtt', vtt))).toEqual([
      { startMs: 3000, endMs: 4000, text: 'real' },
    ]);
  });

  it('rejects primitive/null options and empty iceServers urls', () => {
    for (const bad of [null, 42, '', true, []]) {
      expect(() => createWatchParty(bad as unknown as WatchPartyOptions)).toThrow(TypeError);
    }
    expect(() => createWatchParty({ iceServers: [{ urls: '' }] })).toThrow(TypeError);
    expect(() => createWatchParty({ iceServers: [{ urls: [] }] })).toThrow(TypeError);
    expect(() => createWatchParty({ iceServers: [{ urls: [''] }] })).toThrow(TypeError);
  });

  it('handles non-string candidate.candidate in resolveIceServers', async () => {
    type CandidateEvent = { candidate: { type?: string; candidate?: string } | null };
    class FakeRTCPeerConnection {
      onicecandidate: ((e: CandidateEvent) => void) | null = null;
      createDataChannel() {}
      async createOffer() {
        return {};
      }
      async setLocalDescription() {
        queueMicrotask(() => {
          this.onicecandidate?.({ candidate: { type: 'host', candidate: undefined } });
          this.onicecandidate?.({ candidate: null });
        });
      }
      close() {}
    }
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    const servers: RTCIceServer[] = [{ urls: 'stun:test.example:3478' }];
    await expect(resolveIceServers(servers, 50)).resolves.toEqual(servers);
  });

  it('holds invariants across seeded mutation fuzzing', async () => {
    const rng = makeRng();
    const chars = 'abc0123-_:#/?.\n\r\0-->9';
    const randStr = (max: number) => {
      const len = rng.int(max);
      let out = '';
      for (let i = 0; i < len; i++) out += chars[rng.int(chars.length)];
      return out;
    };

    for (let i = 0; i < 500; i++) {
      const parsed = parseInviteString(randStr(100));
      if (parsed) {
        expect(isIdShape(parsed.id)).toBe(true);
        expect(isSecretShape(parsed.secret)).toBe(true);
        expect(parsed.secret).toBe(parsed.secret.toLowerCase());
      }

      const chat = chatWireToStore({
        type: rng.pick(['chat', 'other', null]),
        id: rng.pick(['1', '', null, 42]),
        from: rng.pick(['host', 'guest', 'admin']),
        text: randStr(30),
        ts: rng.pick([1000, Number.NaN, Number.POSITIVE_INFINITY, '1000']),
      });
      if (chat) {
        expect(chat.id.length).toBeGreaterThan(0);
        expect(Number.isFinite(chat.ts)).toBe(true);
      }

      const cues = await parseSubtitles({
        name: i % 2 === 0 ? 'fuzz.srt' : 'fuzz.vtt',
        text: async () => randStr(150),
      } as unknown as File);
      for (const c of cues) {
        expect(Number.isFinite(c.startMs)).toBe(true);
        expect(Number.isFinite(c.endMs)).toBe(true);
        expect(c.startMs).toBeGreaterThanOrEqual(0);
        expect(c.endMs).toBeGreaterThanOrEqual(c.startMs);
      }
    }
  });

  it('rejects non-function event handlers, non-string chat text, and parses CR-only SRT', async () => {
    const party = createWatchParty();
    expect(() => party.on('state', null as unknown as () => void)).toThrow(TypeError);
    expect(() => party.destroy()).not.toThrow();

    expect(truncateChatText(null as unknown as string)).toBe('');
    expect(truncateChatText(123 as unknown as string)).toBe('');

    const crSrt = '1\r00:00:01,000 --> 00:00:02,000\rHello\r\r2\r00:00:03,000 --> 00:00:04,000\rWorld';
    const cues = await parseSubtitles({
      name: 'cr.srt',
      text: async () => crSrt,
    } as unknown as File);
    expect(cues).toEqual([
      { startMs: 1000, endMs: 2000, text: 'Hello' },
      { startMs: 3000, endMs: 4000, text: 'World' },
    ]);
  });

  it('handles CRLF/mixed subtitles, preserves math text, avoids tag ReDoS, and bounds playback ctrl', async () => {
    const mixed =
      '1\r\n00:00:01,000 --> 00:00:02,000\r\nIf x < 5 and y > 3 then <i>ok</i>\r\n\r\n' +
      '2\r00:00:03,000 --> 00:00:04,000\r<b>Done</b>';
    const cues = await parseSubtitles({
      name: 'mixed.srt',
      text: async () => mixed,
    } as unknown as File);
    expect(cues).toEqual([
      { startMs: 1000, endMs: 2000, text: 'If x < 5 and y > 3 then ok' },
      { startMs: 3000, endMs: 4000, text: 'Done' },
    ]);

    const t0 = performance.now();
    await parseSubtitles({
      name: 'redos.srt',
      text: async () => `1\n00:00:01,000 --> 00:00:02,000\n${'<'.repeat(50000)}`,
    } as unknown as File);
    expect(performance.now() - t0).toBeLessThan(100);

    const base = {
      type: 'ctrl',
      op: 'playback',
      playing: true,
      currentTimeMs: 0,
      durationMs: 1000,
      playbackRate: 1,
    };
    expect(isCtrlPlayback({ ...base, currentTimeMs: -1 })).toBe(false);
    expect(isCtrlPlayback({ ...base, durationMs: -5 })).toBe(false);
    expect(isCtrlPlayback({ ...base, playbackRate: 10 })).toBe(false);
    expect(isCtrlPlayback({ ...base, playbackRate: 0.1 })).toBe(false);
  });
});
