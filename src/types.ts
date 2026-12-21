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
  text: string;
  ts: number;
}

export interface SystemMessage {
  id: string;
  kind: 'system';
  event: 'joined' | 'left' | 'room-full';
  ts: number;
}

export type Message = ChatMessage | SystemMessage;

export interface WatchPartyOptions {
  /**
   * ICE servers. Replaces `DEFAULT_ICE_SERVERS` (spread `DEFAULT_ICE_SERVERS`
   * to keep built-in fallbacks). STUN entries are probed in parallel before
   * peering. Empty array = no ICE servers; malformed input throws TypeError.
   */
  iceServers?: RTCIceServer[];
  /**
   * Maximum simultaneous guests. v1 supports exactly 1; omit or pass 1.
   * Any other value throws a RangeError from createWatchParty.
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
  kick(): void;
  destroy(): void;

  // read-only state
  readonly state: State;
  readonly invite: Invite | null;
  readonly messages: readonly Message[];
  readonly remoteMuted: boolean;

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

  // chat
  sendChat(text: string): void;

  // quality & diagnostics
  setQuality(quality: Quality): void;
  getStats(): Promise<ConnectionStats | null>;

  // events — on() returns an unsubscribe function
  on(event: 'state', handler: (state: State) => void): () => void;
  on(event: 'stream', handler: (info: StreamInfo) => void): () => void;
  on(event: 'chat', handler: (message: ChatMessage) => void): () => void;
  on(event: 'system', handler: (message: SystemMessage) => void): () => void;
  on(event: 'error', handler: (error: ErrorInfo) => void): () => void;
  on(event: 'remoteMuted', handler: (muted: boolean) => void): () => void;
  on(event: 'playback', handler: (state: PlaybackState) => void): () => void;
}
