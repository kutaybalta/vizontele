/**
 * Handshake validation: `hello` / `hello-error` exchange, deadlines, and the
 * two-user cap enforcement. Behavioral logic lands in Phase 1.
 */

import type { HelloErrorMessage } from './protocol.js';

/** Milliseconds each side waits for a valid `hello`. */
export const HANDSHAKE_TIMEOUT_MS = 5000;

/** Fallback close delay after sending `hello-error` (never close in the same tick as send). */
export const HELLO_ERROR_CLOSE_MS = 500;

/** Max concurrent unauthenticated DataConnections awaiting handshake on the host. */
// ponytail: fixed cap of 12 pending handshakes; add per-peer rate limiting if rooms become publicly discoverable.
export const MAX_PENDING_CONNS = 12;

export type HelloErrorReason = HelloErrorMessage['reason'];
