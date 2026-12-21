/**
 * All PeerJS usage lives in this module. The state machine depends on a
 * mockable peer surface, so nothing outside `peer.ts` may import 'peerjs'.
 */

import type { DataConnection, MediaConnection, Peer } from 'peerjs';
import { resolveIceServers } from './ice.js';
import type { WatchPartyOptions } from './types.js';

/** The peer surface the rest of the library sees, kept behind `createPeer`. */
export type PeerInstance = Peer;
/** A data connection (chat + control + handshake). */
export type DataConnectionInstance = DataConnection;
/** A media connection (voice/video calls). */
export type MediaConnectionInstance = MediaConnection;

export interface PeerOptions {
  iceServers?: readonly RTCIceServer[];
  peerServer?: WatchPartyOptions['peerServer'];
  debug?: boolean;
}

/**
 * Construct a PeerJS `Peer`. A lazy dynamic import keeps the browser-only
 * dependency out of the way in unit tests, which inject a mocked peer.
 */
export async function createPeer(id: string | undefined, options: PeerOptions): Promise<Peer> {
  if (typeof window === 'undefined') {
    throw { type: 'browser-incompatible' };
  }
  const [{ Peer: PeerCtor }, iceServers] = await Promise.all([
    import('peerjs'),
    options.iceServers ? resolveIceServers(options.iceServers) : Promise.resolve(undefined),
  ]);
  const peerOptions = {
    debug: options.debug ? 3 : 0,
    config: { iceServers },
    ...(options.peerServer ?? {}),
  };
  return id === undefined ? new PeerCtor(peerOptions) : new PeerCtor(id, peerOptions);
}
