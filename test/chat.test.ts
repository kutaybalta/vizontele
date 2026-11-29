import { describe, expect, it } from 'vitest';

import { CHAT_MAX_LENGTH, truncateChatText } from '../src/chat.js';

describe('chat — truncation', () => {
  it('leaves short text unchanged', () => {
    expect(truncateChatText('hello')).toBe('hello');
  });

  it('truncates to 2000 characters', () => {
    const long = 'x'.repeat(2001);
    expect(truncateChatText(long)).toHaveLength(CHAT_MAX_LENGTH);
    expect(truncateChatText(long)).toBe('x'.repeat(2000));
  });

  it('does not split a surrogate pair at the boundary', () => {
    const emoji = '😀'; // U+1F600, surrogate pair
    const text = 'a'.repeat(CHAT_MAX_LENGTH - 1) + emoji;
    const out = truncateChatText(text);
    expect(out).toHaveLength(CHAT_MAX_LENGTH - 1); // dropped the split pair
    expect(out).toBe('a'.repeat(CHAT_MAX_LENGTH - 1));
  });
});
