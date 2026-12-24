/**
 * P2P Watch Party — public types (v1).
 *
 * Single source of truth for the library surface. Matches
 * `watch-party-api.md` / `watch-party-api.d.ts`; do not hand-edit a
 * `src/index.d.ts` — declarations are generated from this file.
 */

export type Quality = 'low' | 'medium' | 'high';
// low = 2 Mbps, medium = 5 Mbps, high = 8 Mbps

export type State =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'live'
  | 'reconnecting'
  | 'ended'
  | 'failed';

export type ErrorCode =
  | 'invalid-invite'
  | 'peer-unavailable'
  | 'signaling-error'
  | 'browser-incompatible'
  | 'secure-context-required'
  | 'room-full'
  | 'relay-unavailable'
  | 'auth-failed'
  | 'version-mismatch'
  | 'media-error'
  | 'not-connected'
  | 'unsupported'
  | 'invalid-state';

export interface ErrorInfo {
  code: ErrorCode;
  /** User-safe: never contains the secret, invite fragment, or host record. */
  message: string;
  /** true → this operation may be retried; after ended/failed, retry needs a new instance. */
  recoverable: boolean;
}

export type StreamInfo =
  | { kind: 'video'; stream: MediaStream | null }
  | { kind: 'voice'; stream: MediaStream };

export interface PlaybackState {
  playing: boolean;
  currentTimeMs: number;
  durationMs: number;
  playbackRate: number;
}

export interface ConnectionStats {
  rttMs: number | null;
  bitrateKbps: number | null;
  packetLoss: number | null;
  candidateType: 'host' | 'srflx' | 'prflx' | 'relay' | null;
}

export interface Invite {
  /** PeerJS ID: starts/ends alphanumeric; `-`/`_` allowed inside. */
  readonly id: string;
  /** 128-bit secret, encoded as 32 lowercase hex characters. */
  readonly secret: string;
  /** Returns "#<id>:<secret>". */
  toFragment(): string;
  /** Preserves path/query and replaces any existing fragment. */
  toUrl(base: string): string;
}

export type JoinInvite = string | { id: string; secret: string } | Invite;

export interface ChatMessage {
  id: string;
  kind: 'chat';
  from: 'host' | 'guest';
  /** Authenticated peer ID of the sender (v2 multi-guest). */
  fromPeerId?: string;
  /** Human-readable room label (e.g. "Host", "Guest 1"). */
  senderLabel?: string;
  text: string;
  ts: number;
}

export interface SystemMessage {
  id: string;
  kind: 'system';
  event: 'joined' | 'left' | 'room-full';
  peerId?: string;
  senderLabel?: string;
  ts: number;
}

export type Message = ChatMessage | SystemMessage;

/** Public, secret-free view of the current video relay tree. */
export interface TopologySnapshot {
  readonly epoch: number;
  /** Map of childPeerId -> parentPeerId (host peer ID or Tier-1 relay peer ID). */
  readonly parents: Readonly<Record<string, string>>;
  /** Number of currently admitted guests (0..maxGuests). */
  readonly guestCount: number;
}

/** Maximum guests supported by the depth-2 binary relay tree (2 Tier-1 + 4 Tier-2). */
export const MAX_SUPPORTED_GUESTS = 6;

export interface WatchPartyOptions {
  /**
   * ICE servers. Replaces `DEFAULT_ICE_SERVERS` (spread `DEFAULT_ICE_SERVERS`
   * to keep built-in fallbacks). STUN entries are probed in parallel before
   * peering. Empty array = no ICE servers; malformed input throws TypeError.
   */
  iceServers?: RTCIceServer[];
  /**
   * Maximum simultaneous guests. v2 supports integers 1..6 (default 6: 2 Tier-1
   * relays + 4 Tier-2 leaves). Any other value throws a RangeError.
   */
  maxGuests?: number;
  /** Initial quality. Default 'high'; any other value throws RangeError. */
  defaultQuality?: Quality;
  /** PeerJS signaling server. Defaults to 0.peerjs.com. */
  peerServer?: {
    host?: string;
    port?: number;
    path?: string;
    key?: string;
  };
  /** Console logging. Default false. Never logs secrets or the host record. */
  debug?: boolean;
}

export interface WatchParty {
  // lifecycle
  host(): Promise<Invite>;
  join(invite: JoinInvite): Promise<void>;
  kick(peerId?: string): void;
  destroy(): void;

  // read-only state
  readonly state: State;
  readonly invite: Invite | null;
  readonly peerId: string | null;
  readonly messages: readonly Message[];
  readonly remoteMuted: boolean;
  readonly topology: TopologySnapshot;

  // media (host-only)
  loadVideo(source: File | MediaStream | null): Promise<void>;
  loadSubtitles(file: File): Promise<void>;
  clearSubtitles(): void;
  setSubtitleOffset(ms: number): void;
  play(): void;
  pause(): void;
  seek(ms: number): void;
  setPlaybackRate(rate: number): void;
  readonly duration: number;
  readonly currentTime: number;

  // voice
  enableVoice(): Promise<void>;
  disableVoice(): void;
  setMuted(muted: boolean): void;
  setGuestVolume(peerId: string, volume: number): void;

  // chat
  sendChat(text: string): void;

  // quality & diagnostics
  setQuality(quality: Quality): void;
  getStats(peerId?: string): Promise<ConnectionStats | null>;

  // events — on() returns an unsubscribe function
  on(event: 'state', handler: (state: State) => void): () => void;
  on(event: 'stream', handler: (info: StreamInfo) => void): () => void;
  on(event: 'chat', handler: (message: ChatMessage) => void): () => void;
  on(event: 'system', handler: (message: SystemMessage) => void): () => void;
  on(event: 'error', handler: (error: ErrorInfo) => void): () => void;
  on(event: 'remoteMuted', handler: (muted: boolean) => void): () => void;
  on(event: 'playback', handler: (state: PlaybackState) => void): () => void;
  on(event: 'topology', handler: (snapshot: TopologySnapshot) => void): () => void;
}
