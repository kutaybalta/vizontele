/**
 * Chat message construction and truncation. Wire <-> store mapping lives in
 * `protocol.ts`; this module owns the store-side limits and local system
 * message derivation.
 */

export const CHAT_MAX_LENGTH = 2000;
export const MAX_MESSAGES = 500;

/** Truncate to `CHAT_MAX_LENGTH` characters without splitting a surrogate pair. */
export function truncateChatText(text: string): string {
  if (typeof text !== 'string') return '';
  if (text.length <= CHAT_MAX_LENGTH) return text;
  const truncated = text.slice(0, CHAT_MAX_LENGTH);
  const lastCode = truncated.charCodeAt(CHAT_MAX_LENGTH - 1);
  // A high surrogate (0xd800–0xdbff) at the boundary would split a pair.
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return truncated.slice(0, -1);
  }
  return truncated;
}
