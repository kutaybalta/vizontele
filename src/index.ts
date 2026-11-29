/**
 * P2P Watch Party — public entry.
 *
 * Phase 1: M1 (options validation + instance skeleton) and M2 (host()) are
 * implemented; join() and the media/voice/chat methods remain stubs until their
 * milestones.
 */

import { Emitter } from './state.js';
import type { EventKey, Handler } from './state.js';
import { DEFAULT_ICE_SERVERS } from './ice.js';
import { createPeer } from './peer.js';
import type { PeerInstance } from './peer.js';
import { generateSecret, makeInvite } from './signaling.js';
import { clearHostRecord, readHostRecord, writeHostRecord } from './storage.js';
import type {
  ErrorCode,
  ErrorInfo,
  Invite,
  JoinInvite,
  Message,
  Quality,
  State,
  WatchParty,
  WatchPartyOptions,
} from './types.js';

export type {
  ChatMessage,
  ErrorCode,
  ErrorInfo,
  Invite,
  JoinInvite,
  Message,
  Quality,
  State,
  StreamInfo,
  SystemMessage,
  WatchParty,
  WatchPartyOptions,
} from './types.js';
export { PROTOCOL_VERSION } from './protocol.js';

// ── Options validation (programmer errors, thrown synchronously) ────────────

/**
 * Validate construction options. Every failure is a programmer error that
 * throws synchronously — a `RangeError`/`TypeError`, never an `ErrorInfo` — and
 * never reaches the `error` event (API §2, spec §11).
 */
function validateOptions(options: WatchPartyOptions | undefined): void {
  if (options === undefined) return;

  // v1 supports exactly one guest; any other value is a programmer error.
  if (options.maxGuests !== undefined && options.maxGuests !== 1) {
    throw new RangeError(`maxGuests must be 1 in v1 (got ${options.maxGuests})`);
  }

  // The three named quality tiers are the whole set.
  if (
    options.defaultQuality !== undefined &&
    options.defaultQuality !== 'low' &&
    options.defaultQuality !== 'medium' &&
    options.defaultQuality !== 'high'
  ) {
    throw new RangeError(
      `defaultQuality must be 'low' | 'medium' | 'high' (got ${String(options.defaultQuality)})`,
    );
  }

  // `iceServers`, when present, replaces the STUN default entirely (API §2).
  // Each entry must be an object whose `urls` is a string or string[].
  if (options.iceServers !== undefined) {
    if (!Array.isArray(options.iceServers)) {
      throw new TypeError('iceServers must be an array of RTCIceServer objects');
    }
    for (const server of options.iceServers) {
      // The field is typed `RTCIceServer[]`, but malformed input must still throw
      // a TypeError here rather than fail later during RTCPeerConnection setup.
      if (server === null || typeof server !== 'object') {
        throw new TypeError('iceServers entries must be objects with a `urls` field');
      }
      const { urls } = server;
      const urlsValid =
        typeof urls === 'string' ||
        (Array.isArray(urls) && urls.every((entry) => typeof entry === 'string'));
      if (!urlsValid) {
        throw new TypeError('each iceServers entry must define `urls` as a string or string[]');
      }
    }
  }
}

// ── ErrorInfo factory (recoverable map, API §9) ──────────────────────────────

/**
 * The codes whose `recoverable` flag is true. `recoverable` means "this
 * operation may be retried"; it does not by itself decide a state transition —
 * that is the FSM's job (spec §6, API §7.1). Everything not listed here is
 * non-recoverable.
 */
const RECOVERABLE_CODES: ReadonlySet<ErrorCode> = new Set([
  'peer-unavailable',
  'signaling-error',
  'secure-context-required',
  'not-connected',
]);

/** Build an `ErrorInfo` with the correct `recoverable` bit. */
function errorInfo(code: ErrorCode, message: string): ErrorInfo {
  return { code, message, recoverable: RECOVERABLE_CODES.has(code) };
}

/** `invalid-state` helper used by the M1 stubs (and later by the terminal guards). */
function invalidState(message = 'invalid state for this operation'): ErrorInfo {
  return errorInfo('invalid-state', message);
}

// ── Host lifecycle helpers (M2) ─────────────────────────────────────────────

/** One hosting instance per tab (API §8.1); shared by every instance in this module. */
let hostingActive = false;

/** Host-resume retry delays after `unavailable-id` (spec §6). */
const RESUME_RETRY_DELAYS_MS = [1000, 2000, 3000];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Extract the PeerJS `type` from a thrown error object. */
function errorType(error: unknown): string {
  if (
    error !== null &&
    typeof error === 'object' &&
    'type' in error &&
    typeof (error as { type: unknown }).type === 'string'
  ) {
    return (error as { type: string }).type;
  }
  return 'network';
}

/**
 * Map a raw PeerJS error type to an `ErrorInfo` on the host side (spec §6).
 * Every host-side failure except browser/SSL maps to `signaling-error`; the
 * guest-side `peer-unavailable`/`invalid-id` mappings arrive in M3.
 */
function mapHostPeerError(type: string): ErrorInfo {
  if (type === 'browser-incompatible') {
    return errorInfo('browser-incompatible', 'This browser does not support WebRTC');
  }
  if (type === 'ssl-unavailable') {
    return errorInfo('secure-context-required', 'HTTPS (or localhost) is required');
  }
  return errorInfo('signaling-error', 'Signaling is unavailable');
}

/** Resolve with the peer's id on `open`; reject with the raw error on `error`. */
function waitForPeerOpen(peer: PeerInstance): Promise<string> {
  return new Promise((resolve, reject) => {
    peer.on('open', () => resolve(peer.id));
    peer.on('error', (error) => reject(error));
  });
}

// ── Instance ─────────────────────────────────────────────────────────────────

/**
 * Internal `WatchParty` implementation. Only the public `WatchParty` type is
 * exported; this class stays private to the entry point.
 */
class WatchPartyImpl implements WatchParty {
  private readonly emitter = new Emitter();

  private readonly _options: WatchPartyOptions;
  private _state: State = 'idle';
  private _invite: Invite | null = null;
  private _messages: Message[] = [];
  private _peer: PeerInstance | null = null;

  // Latches to 'host' on host() success (M2); 'guest' on join() success (M3).
  private _role: 'host' | 'guest' | null = null;
  // Reserved for M4: the in-flight host()/join() promise that destroy() rejects.
  // Terminal flag: flipped by destroy(), and by entering failed/ended.
  private _destroyed = false;

  constructor(options: WatchPartyOptions) {
    this._options = options;
  }

  // ── read-only state ──────────────────────────────────────────────────────

  get state(): State {
    return this._state;
  }

  get invite(): Invite | null {
    return this._invite;
  }

  get messages(): readonly Message[] {
    return this._messages;
  }

  get duration(): number {
    return NaN; // media not loaded until Phase 4
  }

  get currentTime(): number {
    return 0;
  }

  /**
   * Transition the lifecycle state and emit `state` on change. `failed` and
   * `ended` are terminal (spec §6): once entered, no transition leaves them.
   */
  private setState(next: State): void {
    if (this._state === 'failed' || this._state === 'ended') return;
    if (next === this._state) return;
    this._state = next;
    this.emitter.emit('state', next);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async host(): Promise<Invite> {
    // Idempotent: an already-hosting instance returns its invite unchanged.
    if (this._role === 'host' && this._invite) {
      return this._invite;
    }
    // Terminal or opposite role: no new lifecycle attempt.
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role === 'guest') {
      throw invalidState('this instance is already a guest');
    }
    // One hosting instance per tab.
    if (hostingActive) {
      throw invalidState('another instance in this tab is already hosting');
    }

    const record = readHostRecord();
    const secret = record ? record.secret : generateSecret();
    const resumeId = record ? record.id : undefined;

    const peerOptions = {
      iceServers: this._options.iceServers ?? DEFAULT_ICE_SERVERS,
      peerServer: this._options.peerServer,
      debug: this._options.debug,
    };

    // Fresh host: one attempt. Resume: 1 + three `unavailable-id` retries.
    const attempts = resumeId === undefined ? 1 : RESUME_RETRY_DELAYS_MS.length + 1;
    let lastError: ErrorInfo | null = null;

    for (let attempt = 0; attempt < attempts; attempt++) {
      let peer: PeerInstance | undefined;
      try {
        peer = await createPeer(resumeId, peerOptions);
        const id = await waitForPeerOpen(peer);
        // Success: latch the role, persist, resolve.
        const invite = makeInvite(id, secret);
        writeHostRecord({ v: 1, id, secret });
        this._peer = peer;
        this._invite = invite;
        this._role = 'host';
        hostingActive = true;
        this.setState('connecting');
        return invite;
      } catch (error) {
        peer?.destroy(); // a failed host() never leaks its partial peer
        const type = errorType(error);
        // Host resume on `unavailable-id` retries briefly, never regenerating the id.
        if (
          resumeId !== undefined &&
          type === 'unavailable-id' &&
          attempt < RESUME_RETRY_DELAYS_MS.length
        ) {
          await delay(RESUME_RETRY_DELAYS_MS[attempt]);
          continue;
        }
        lastError = mapHostPeerError(type);
        break;
      }
    }

    // Recoverable failure → back to `idle` (role never latched); non-recoverable → terminal.
    if (lastError && !lastError.recoverable) {
      this.setState('failed');
    }
    throw lastError ?? invalidState('host failed');
  }

  async join(_invite: JoinInvite): Promise<void> {
    throw invalidState('join() is not implemented yet (Phase 1 M3)');
  }

  /**
   * Tear down and move to terminal `ended` (from any state, spec §6). Idempotent.
   * M4 extends this to close data/media connections and reject the in-flight promise.
   */
  destroy(): void {
    if (this._destroyed) return;
    this._peer?.destroy();
    this._peer = null;
    if (this._role === 'host') {
      clearHostRecord(); // destroy() is the only thing that clears the record
      hostingActive = false;
    }
    if (this._state !== 'ended') {
      this._state = 'ended';
      this.emitter.emit('state', 'ended');
    }
    this._destroyed = true;
  }

  // ── media (host-only) ────────────────────────────────────────────────────
  // Implemented in Phases 4–5.

  async loadVideo(_file: File): Promise<void> {
    throw invalidState('loadVideo() is not implemented yet');
  }

  async loadSubtitles(_file: File): Promise<void> {
    throw invalidState('loadSubtitles() is not implemented yet');
  }

  clearSubtitles(): void {
    throw invalidState('clearSubtitles() is not implemented yet');
  }

  play(): void {
    throw invalidState('play() is not implemented yet');
  }

  pause(): void {
    throw invalidState('pause() is not implemented yet');
  }

  seek(_ms: number): void {
    throw invalidState('seek() is not implemented yet');
  }

  // ── voice ────────────────────────────────────────────────────────────────
  // Implemented in Phase 3.

  async enableVoice(): Promise<void> {
    throw invalidState('enableVoice() is not implemented yet');
  }

  setMuted(_muted: boolean): void {
    throw invalidState('setMuted() is not implemented yet');
  }

  // ── chat ─────────────────────────────────────────────────────────────────
  // Implemented in Phase 2.

  sendChat(_text: string): void {
    throw invalidState('sendChat() is not implemented yet');
  }

  // ── quality ──────────────────────────────────────────────────────────────
  // Implemented in Phase 6.

  setQuality(_quality: Quality): void {
    throw invalidState('setQuality() is not implemented yet');
  }

  // ── events ───────────────────────────────────────────────────────────────

  /**
   * Subscribe to a typed event and return an unsubscribe function. The public
   * `WatchParty` interface narrows this generic method to its five specific
   * overloads; internally one handler covers every event.
   */
  on<K extends EventKey>(event: K, handler: Handler<K>): () => void {
    return this.emitter.on(event, handler);
  }
}

/**
 * Create an independent watch-party instance. Each call returns a fully
 * independent instance; multiple instances may coexist in one page (API §1).
 */
export function createWatchParty(options?: WatchPartyOptions): WatchParty {
  validateOptions(options);
  return new WatchPartyImpl(options ?? {});
}
