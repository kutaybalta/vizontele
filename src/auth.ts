/** Handshake timing and pending-connection limits. */

import type { HelloErrorMessage } from './protocol.js';

/** Milliseconds each side waits for a valid `hello`. */
export const HANDSHAKE_TIMEOUT_MS = 5000;

/** Fallback close delay after sending `hello-error` (never close in the same tick as send). */
export const HELLO_ERROR_CLOSE_MS = 500;

/** Max concurrent unauthenticated DataConnections awaiting handshake on the host. */
export const MAX_PENDING_CONNS = 12;

export type HelloErrorReason = HelloErrorMessage['reason'];
