import { describe, expect, it } from 'vitest';

import { createWatchParty } from '../src/index.js';
import type { State } from '../src/index.js';

/** Capture a synchronous throw and return the thrown value (or fail the test). */
function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected fn to throw');
}

describe('M1 — options validation (programmer errors)', () => {
  it('rejects maxGuests outside 1..6 with RangeError', () => {
    expect(() => createWatchParty({ maxGuests: 0 })).toThrow(RangeError);
    expect(() => createWatchParty({ maxGuests: 7 })).toThrow(RangeError);
    expect(() => createWatchParty({ maxGuests: 1.5 })).toThrow(RangeError);
    expect(() => createWatchParty({ maxGuests: -1 })).toThrow(RangeError);
  });

  it('rejects an invalid defaultQuality with RangeError', () => {
    expect(() => createWatchParty({ defaultQuality: 'ultra' as any })).toThrow(RangeError);
  });

  it('rejects malformed iceServers with TypeError', () => {
    expect(() => createWatchParty({ iceServers: {} as any })).toThrow(TypeError);
    expect(() => createWatchParty({ iceServers: [{ urls: 42 } as any] })).toThrow(TypeError);
  });

  it('accepts an empty iceServers array (no ICE servers)', () => {
    expect(() => createWatchParty({ iceServers: [] })).not.toThrow();
  });

  it('accepts valid options', () => {
    expect(() =>
      createWatchParty({
        maxGuests: 6,
        defaultQuality: 'medium',
        iceServers: [{ urls: 'stun:stun.example.com:19302' }],
      }),
    ).not.toThrow();
  });
});

describe('M1 — instance skeleton', () => {
  it('starts idle with empty state', () => {
    const party = createWatchParty();
    expect(party.state).toBe('idle');
    expect(party.invite).toBeNull();
    expect(party.messages).toEqual([]);
    expect(Number.isNaN(party.duration)).toBe(true);
    expect(party.currentTime).toBe(0);
  });

  it('destroy() transitions to ended and emits state once (idempotent)', () => {
    const party = createWatchParty();
    const seen: State[] = [];
    party.on('state', (s) => seen.push(s));

    party.destroy();
    expect(party.state).toBe('ended');
    expect(seen).toEqual(['ended']);

    party.destroy(); // second call is a no-op
    expect(seen).toEqual(['ended']);
  });

  it('on() returns an unsubscribe function that detaches the handler', () => {
    const party = createWatchParty();
    const seen: State[] = [];
    const off = party.on('state', (s) => seen.push(s));
    off();
    party.destroy();
    expect(seen).toEqual([]); // unsubscribed before the transition
  });

  it('after destroy(), methods throw/reject invalid-state', async () => {
    const party = createWatchParty();
    party.destroy();
    expect(captureThrow(() => party.play())).toMatchObject({ code: 'invalid-state', recoverable: false });
    expect(captureThrow(() => party.sendChat('hi'))).toMatchObject({ code: 'invalid-state', recoverable: false });
    expect(captureThrow(() => party.setQuality('high'))).toMatchObject({
      code: 'invalid-state',
      recoverable: false,
    });
    await expect(party.host()).rejects.toMatchObject({ code: 'invalid-state' });
    await expect(party.loadVideo({} as File)).rejects.toMatchObject({ code: 'invalid-state' });
    await expect(party.loadSubtitles({} as File)).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('destroy() stays idempotent and clears listeners even if a state listener throws', () => {
    const party = createWatchParty();
    party.on('state', () => {
      throw new Error('listener boom');
    });
    expect(() => party.destroy()).toThrow('listener boom');
    expect(party.state).toBe('ended');
    expect(() => party.destroy()).not.toThrow(); // already destroyed & listeners removed
  });
});
