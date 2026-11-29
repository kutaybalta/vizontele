import { describe, expect, it } from 'vitest';

import {
  generateSecret,
  isIdShape,
  isSecretShape,
  makeInvite,
  parseInviteString,
  parseJoinInvite,
} from '../src/signaling.js';

const SECRET = 'ab'.repeat(16);

describe('signaling — invite encoding/parsing', () => {
  it('generates a 32-char lowercase hex secret', () => {
    const secret = generateSecret();
    expect(secret).toMatch(/^[0-9a-f]{32}$/);
  });

  it('validates the PeerJS ID shape', () => {
    expect(isIdShape('abc-123_XYZ')).toBe(true);
    expect(isIdShape('a')).toBe(true);
    expect(isIdShape('-abc')).toBe(false);
    expect(isIdShape('abc-')).toBe(false);
    expect(isIdShape('a b')).toBe(false);
  });

  it('validates the 32-hex secret shape case-insensitively', () => {
    expect(isSecretShape('a'.repeat(32))).toBe(true);
    expect(isSecretShape('A'.repeat(32))).toBe(true);
    expect(isSecretShape('a'.repeat(31))).toBe(false);
    expect(isSecretShape('g'.repeat(32))).toBe(false);
  });

  it('accepts a fragment and normalizes the secret to lowercase', () => {
    const parsed = parseInviteString('#abc-DEF:ABCDEF1234567890ABCDEF1234567890');
    expect(parsed).toEqual({ id: 'abc-DEF', secret: 'abcdef1234567890abcdef1234567890' });
  });

  it('accepts a full URL and splits at the first colon', () => {
    const parsed = parseInviteString(`https://site/watch?x=1#my-id:${SECRET}`);
    expect(parsed).toEqual({ id: 'my-id', secret: SECRET });
  });

  it('rejects a bare id:secret (no #)', () => {
    expect(parseInviteString(`my-id:${SECRET}`)).toBeNull();
  });

  it('rejects malformed ids and secrets', () => {
    expect(parseInviteString(`#!!!:${SECRET}`)).toBeNull();
    expect(parseInviteString('#my-id:short')).toBeNull();
    expect(parseInviteString('#my-id')).toBeNull();
    expect(parseInviteString('#:1234abcd1234abcd1234abcd1234abcd')).toBeNull();
  });

  it('parses the object form and normalizes hex case', () => {
    expect(parseJoinInvite({ id: 'my-id', secret: 'AB'.repeat(16) })).toEqual({
      id: 'my-id',
      secret: SECRET,
    });
    expect(parseJoinInvite({ id: '!!!', secret: SECRET })).toBeNull();
  });

  it('toUrl preserves path/query and replaces an existing fragment', () => {
    const invite = makeInvite('my-id', SECRET);
    expect(invite.toFragment()).toBe(`#my-id:${SECRET}`);
    expect(invite.toUrl('https://site/watch?x=1#old')).toBe(
      `https://site/watch?x=1#my-id:${SECRET}`,
    );
  });

  it('toFragment and toUrl are consistent', () => {
    const invite = makeInvite('id1', 'cd'.repeat(16));
    expect(invite.toUrl('https://example.com')).toBe(
      `https://example.com#id1:${'cd'.repeat(16)}`,
    );
  });
});
