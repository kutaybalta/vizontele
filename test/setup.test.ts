import { describe, expect, it } from 'vitest';

import { DEFAULT_ICE_SERVERS } from '../src/ice.js';
import { PROTOCOL_VERSION } from '../src/index.js';

describe('package setup (implementation-plan steps 0.1 / 0.2)', () => {
  it('exports PROTOCOL_VERSION = 1', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('ships the internal Google STUN default', () => {
    expect(DEFAULT_ICE_SERVERS).toEqual([
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ]);
  });
});
