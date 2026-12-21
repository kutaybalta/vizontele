/**
 * Invite generation/parsing and secret encoding.
 *
 * - The secret is 128 bits from `crypto.getRandomValues`, encoded as 32
 *   lowercase hex characters.
 * - The peer ID must match PeerJS's accepted shape.
 * - `#<id>:<secret>` is the fragment form; `toUrl(base)` replaces any existing
 *   fragment while preserving path/query.
 */

import type { Invite, JoinInvite } from './types.js';

const ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/;
const SECRET_PATTERN = /^[0-9a-f]{32}$/i;

export interface ParsedInvite {
  id: string;
  secret: string;
}

/** 128-bit secret → 32 lowercase hex characters. */
export function generateSecret(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

export function isIdShape(id: string): boolean {
  return ID_PATTERN.test(id);
}

export function isSecretShape(secret: string): boolean {
  return SECRET_PATTERN.test(secret);
}

export function normalizeSecret(secret: string): string {
  return secret.toLowerCase();
}

/**
 * Parse a fragment string (`#id:secret`) or a full/relative URL whose fragment
 * contains `#id:secret`. A bare `id:secret` (no `#`) is invalid. Returns null
 * when the invite is malformed.
 */
export function parseInviteString(input: string): ParsedInvite | null {
  const hashIndex = input.indexOf('#');
  if (hashIndex === -1) return null; // bare `id:secret` — no fragment
  const fragment = input.slice(hashIndex + 1);
  const colonIndex = fragment.indexOf(':');
  if (colonIndex === -1) return null;
  const id = fragment.slice(0, colonIndex);
  const secret = fragment.slice(colonIndex + 1);
  if (!isIdShape(id) || !isSecretShape(secret)) return null;
  return { id, secret: normalizeSecret(secret) };
}

/** Validate and normalize any `JoinInvite` form into `{ id, secret }`. */
export function parseJoinInvite(input: JoinInvite): ParsedInvite | null {
  if (typeof input === 'string') return parseInviteString(input);
  if (!input || typeof input !== 'object') return null;
  if (typeof input.id !== 'string' || typeof input.secret !== 'string') return null;
  if (!isIdShape(input.id) || !isSecretShape(input.secret)) return null;
  return { id: input.id, secret: normalizeSecret(input.secret) };
}

export function toFragment(id: string, secret: string): string {
  return `#${id}:${secret}`;
}

/** Preserves base path/query and replaces any existing fragment. */
export function toUrl(base: string, id: string, secret: string): string {
  const hashIndex = base.indexOf('#');
  const baseWithoutFragment = hashIndex === -1 ? base : base.slice(0, hashIndex);
  return `${baseWithoutFragment}#${id}:${secret}`;
}

class InviteImpl implements Invite {
  readonly id: string;
  readonly secret: string;

  constructor(id: string, secret: string) {
    this.id = id;
    this.secret = normalizeSecret(secret);
  }

  toFragment(): string {
    return toFragment(this.id, this.secret);
  }

  toUrl(base: string): string {
    return toUrl(base, this.id, this.secret);
  }
}

export function makeInvite(id: string, secret: string): Invite {
  return new InviteImpl(id, secret);
}
