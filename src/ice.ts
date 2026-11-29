/**
 * Internal ICE server configuration. Single source of truth for the STUN
 * default; consumers replace it at construction if they need TURN.
 * Not exported from the package entry.
 */

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];
