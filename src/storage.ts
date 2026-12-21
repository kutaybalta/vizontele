/**
 * Host persistence (`watchparty:host` in sessionStorage). Versioned record,
 * written after the peer opens, cleared only by `destroy()`. Degrades to
 * in-memory storage when sessionStorage is unavailable or throws.
 */

import { isIdShape, isSecretShape, normalizeSecret } from './signaling.js';

export const HOST_STORAGE_KEY = 'watchparty:host';
export const HOST_STORAGE_VERSION = 1;

export interface HostRecord {
  v: 1;
  id: string;
  secret: string;
}

// Page-lifetime fallback used when sessionStorage is unavailable (private mode,
// quota, disabled). It cannot resume across a refresh, which is expected.
let memoryRecord: HostRecord | null = null;

function getStorage(): Storage | null {
  try {
    return (globalThis as { sessionStorage?: Storage }).sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Read the persisted host record; ignore unknown versions and malformed data. */
export function readHostRecord(): HostRecord | null {
  const storage = getStorage();
  if (storage) {
    let raw: string | null;
    try {
      raw = storage.getItem(HOST_STORAGE_KEY);
    } catch {
      return typeof window !== 'undefined' ? memoryRecord : null;
    }
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as { v?: unknown; id?: unknown; secret?: unknown } | null;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        parsed.v === HOST_STORAGE_VERSION &&
        typeof parsed.id === 'string' &&
        typeof parsed.secret === 'string' &&
        isIdShape(parsed.id) &&
        isSecretShape(parsed.secret)
      ) {
        return { v: 1, id: parsed.id, secret: normalizeSecret(parsed.secret) };
      }
    } catch {
      // malformed JSON in working storage → ignore rather than returning stale memoryRecord
    }
    return null;
  }
  return typeof window !== 'undefined' ? memoryRecord : null;
}

/** Persist the host record; never throws — a storage failure degrades to memory. */
export function writeHostRecord(record: HostRecord): void {
  if (typeof window !== 'undefined') memoryRecord = record;
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(HOST_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // memoryRecord already set above in browser
    }
  }
}

/** Clear the host record (memory + sessionStorage). Only `destroy()` calls this. */
export function clearHostRecord(): void {
  memoryRecord = null;
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(HOST_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
