/**
 * P2P Watch Party — public entry.
 *
 * Phase 1, M1: options validation, the instance skeleton (state + emitter +
 * getters), the `ErrorCode → recoverable` map, and stub methods that throw/reject
 * `invalid-state` until M2–M5 implement them. A minimal, idempotent `destroy()`
 * is included so the state machine has one real, testable transition.
 */

import { Emitter } from './state.js';
import type { EventKey, Handler } from './state.js';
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

// ── Instance ─────────────────────────────────────────────────────────────────

/**
 * Internal `WatchParty` implementation. Only the public `WatchParty` type is
 * exported; this class stays private to the entry point.
 */
class WatchPartyImpl implements WatchParty {
  private readonly emitter = new Emitter();

  private _state: State = 'idle';
  private _invite: Invite | null = null;
  private _messages: Message[] = [];

  // Reserved for later milestones (left out now so they aren't dead code):
  // - `_role` latches to 'host' | 'guest' after host()/join() succeed (M2/M3).
  // - `_inFlight` holds the pending host()/join() promise so destroy() can
  //   reject it (M4).
  //
  // Terminal flag: flipped by destroy() now, and by entering failed/ended in M4.
  private _destroyed = false;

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
  // host() lands in M2, join() in M3. Until then they reject `invalid-state`.

  async host(): Promise<Invite> {
    throw invalidState('host() is not implemented yet (Phase 1 M2)');
  }

  async join(_invite: JoinInvite): Promise<void> {
    throw invalidState('join() is not implemented yet (Phase 1 M3)');
  }

  /**
   * Minimal teardown for the M1 skeleton: mark the instance terminal and emit
   * `ended`. M4 extends this to close the peer/connections, clear
   * `watchparty:host`, and reject the in-flight promise. Idempotent (API §7.2).
   */
  destroy(): void {
    if (this._destroyed) return;
    this.setState('ended'); // emit before flipping the terminal flag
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
  return new WatchPartyImpl();
}
