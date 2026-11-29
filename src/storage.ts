/**
 * Host persistence (`watchparty:host` in sessionStorage). Versioned record,
 * written after the peer opens, cleared only by `destroy()`. Degrades to
 * in-memory storage when sessionStorage is unavailable.
 */

export const HOST_STORAGE_KEY = 'watchparty:host';
export const HOST_STORAGE_VERSION = 1;

export interface HostRecord {
  v: 1;
  id: string;
  secret: string;
}
