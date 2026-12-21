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
import type { DataConnectionInstance, MediaConnectionInstance, PeerInstance } from './peer.js';
import { HANDSHAKE_TIMEOUT_MS, HELLO_ERROR_CLOSE_MS, MAX_PENDING_CONNS } from './auth.js';
import { MAX_MESSAGES, truncateChatText } from './chat.js';
import {
  PROTOCOL_VERSION,
  chatStoreToWire,
  chatWireToStore,
  isCtrlMicMuted,
  isCtrlPlayback,
  isCtrlVideoStopped,
  isGuestHello,
  isHelloError,
  isHostHello,
  makeCtrlMicMuted,
  makeCtrlPlayback,
  makeCtrlVideoStopped,
  makeGuestHello,
  makeHelloError,
  makeHostHello,
} from './protocol.js';
import { generateSecret, makeInvite, normalizeSecret, parseJoinInvite } from './signaling.js';
import { clearHostRecord, readHostRecord, writeHostRecord } from './storage.js';
import { emptyStream, isMediaStream, loadVideoFile, wrapMediaStream } from './player.js';
import type { VideoHandle } from './player.js';
import { parseSubtitles } from './subtitles.js';
import { getUserMic } from './voice.js';
import type {
  ChatMessage,
  ConnectionStats,
  ErrorCode,
  ErrorInfo,
  Invite,
  JoinInvite,
  Message,
  Quality,
  State,
  SystemMessage,
  WatchParty,
  WatchPartyOptions,
} from './types.js';

export type {
  ChatMessage,
  ConnectionStats,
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
export { DEFAULT_ICE_SERVERS, PROTOCOL_VERSION };

// ── Options validation (programmer errors, thrown synchronously) ────────────

/**
 * Validate construction options. Every failure is a programmer error that
 * throws synchronously — a `RangeError`/`TypeError`, never an `ErrorInfo` — and
 * never reaches the `error` event (API §2, spec §11).
 */
function validateOptions(options: WatchPartyOptions | undefined): void {
  if (options === undefined) return;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }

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
        (typeof urls === 'string' && urls.length > 0) ||
        (Array.isArray(urls) &&
          urls.length > 0 &&
          urls.every((entry) => typeof entry === 'string' && entry.length > 0));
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
/** Local signaling reconnect backoff delays after `peer.on('disconnected')`. */
const SIGNALING_RETRY_DELAYS_MS = [1000, 2000, 4000];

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

// ── Guest join helpers (M3) ─────────────────────────────────────────────────

/** Initial join attempts and backoff (spec §6). */
const JOIN_ATTEMPTS = 5;
const JOIN_BACKOFF_MS = [1000, 2000, 4000, 5000];

/** Quality → max bitrate in Mbps (spec §8.4). */
const QUALITY_BITRATE_MBPS: Record<Quality, number> = { low: 2, medium: 5, high: 8 };

/** Map a raw PeerJS error type to an `ErrorInfo` on the guest side (spec §6). */
function mapGuestPeerError(type: string): ErrorInfo {
  if (type === 'peer-unavailable') return errorInfo('peer-unavailable', 'Waiting for host…');
  if (type === 'invalid-id') return errorInfo('invalid-invite', 'Invalid invite');
  if (type === 'browser-incompatible') {
    return errorInfo('browser-incompatible', 'This browser does not support WebRTC');
  }
  if (type === 'ssl-unavailable') return errorInfo('secure-context-required', 'HTTPS (or localhost) is required');
  return errorInfo('signaling-error', 'Signaling is unavailable');
}

/** Map a `hello-error` reason to its `ErrorInfo` (all non-recoverable). */
function helloErrorToInfo(reason: 'auth-failed' | 'version-mismatch' | 'room-full'): ErrorInfo {
  if (reason === 'auth-failed') return errorInfo('auth-failed', 'Secret does not match');
  if (reason === 'version-mismatch') return errorInfo('version-mismatch', 'Protocol version mismatch');
  return errorInfo('room-full', 'Room is full');
}

/** Send `hello-error`, then close after a fallback (never in the same tick as send). */
function sendHelloError(
  conn: DataConnectionInstance,
  reason: 'auth-failed' | 'version-mismatch' | 'room-full',
): void {
  conn.send(makeHelloError(reason));
  setTimeout(() => conn.close(), HELLO_ERROR_CLOSE_MS);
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
  private _messages: readonly Message[] = [];
  private _peer: PeerInstance | null = null;
  private _conn: DataConnectionInstance | null = null;
  private readonly _pendingConns = new Set<DataConnectionInstance>();
  private _guestAdmitted = false; // host: the single guest slot (admitted only post-hello)
  private _voiceCall: MediaConnectionInstance | null = null;
  private _micStream: MediaStream | null = null;
  private _micPromise: Promise<MediaStream> | null = null;
  private _video: VideoHandle | null = null;
  private _videoCall: MediaConnectionInstance | null = null;
  private _loadSeq = 0;
  private _playing = false;
  private _subtitleOffsetMs = 0;
  private _playbackRate = 1;
  private _voiceSeq = 0;
  private _lastStats: { bytes: number; ts: number } | null = null;
  private _remoteMuted = false;
  private _quality: Quality;

  // Latches to 'host' on host() success (M2); 'guest' on join() success (M3).
  private _role: 'host' | 'guest' | null = null;
  private _guestInvite: { id: string; secret: string } | null = null;
  // The in-flight host()/join() promise plus its rejecter, so a repeat call
  // shares the operation and destroy() can reject it (no promise outlives us).
  private _inFlight: Promise<unknown> | null = null;
  private _rejectInFlight: ((info: ErrorInfo) => void) | null = null;
  // Terminal flag: flipped by destroy(), and by entering failed/ended.
  private _destroyed = false;

  constructor(options: WatchPartyOptions) {
    this._options = options;
    this._quality = options.defaultQuality ?? 'high';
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

  get remoteMuted(): boolean {
    return this._remoteMuted;
  }

  get duration(): number {
    return this._video ? this._video.durationMs : NaN;
  }

  get currentTime(): number {
    return this._video?.element ? this._video.element.currentTime * 1000 : 0;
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

  /** Wrap a lifecycle attempt so a repeat call shares it and destroy() can reject it. */
  private track<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this._rejectInFlight = reject;
      void run()
        .then(resolve, reject)
        .finally(() => {
          this._inFlight = null;
          this._rejectInFlight = null;
        });
    });
  }

  async host(): Promise<Invite> {
    // Idempotent: an already-hosting instance returns its invite unchanged.
    if (this._role === 'host' && this._invite) {
      return this._invite;
    }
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
    // Concurrent host() calls share the in-flight attempt.
    if (this._inFlight) {
      return this._inFlight as Promise<Invite>;
    }
    const promise = this.track(() => this.runHost());
    this._inFlight = promise;
    return promise;
  }

  private async runHost(): Promise<Invite> {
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
        if (this._destroyed) {
          peer.destroy();
          throw invalidState('destroyed');
        }
        const id = await waitForPeerOpen(peer);
        if (this._destroyed) {
          peer.destroy();
          throw invalidState('destroyed');
        }
        const openedPeer = peer; // narrow to non-undefined for the closures below
        openedPeer.on('connection', (conn) => this.handleIncomingConnection(conn));
        openedPeer.on('call', (call) => this.handleIncomingCall(call));
        this.attachSignalingReconnect(openedPeer);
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
          if (this._destroyed) throw invalidState('destroyed');
          continue;
        }
        lastError = mapHostPeerError(type);
        break;
      }
    }

    this.failInitial(lastError ?? invalidState('host failed'));
    throw lastError ?? invalidState('host failed');
  }

  async join(inviteInput: JoinInvite): Promise<void> {
    // Parse first: a malformed invite fails before any network work.
    const parsed = parseJoinInvite(inviteInput);
    if (!parsed) {
      const info = errorInfo('invalid-invite', 'Invalid or malformed invite');
      this.failInitial(info);
      throw info;
    }
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role === 'host') {
      throw invalidState('this instance is already a host');
    }
    if (this._role === 'guest') {
      return this.rejoin(parsed); // idempotency matrix (API §7.1)
    }
    // Concurrent join() calls share the in-flight attempt.
    if (this._inFlight) {
      return this._inFlight as Promise<void>;
    }
    const promise = this.track(() => this.runJoin(parsed));
    this._inFlight = promise;
    return promise;
  }

  private async runJoin(parsed: { id: string; secret: string }): Promise<void> {
    this.setState('connecting'); // the "joining" phase maps to `connecting`

    try {
      await this.ensureGuestPeer();
    } catch (error) {
      this.failInitial(error as ErrorInfo);
      throw error;
    }

    let lastError: ErrorInfo | null = null;
    for (let attempt = 0; attempt < JOIN_ATTEMPTS; attempt++) {
      try {
        await this.guestAttempt(parsed);
        this._role = 'guest';
        this._guestInvite = parsed;
        this.setState('connected');
        this.emitSystem('joined');
        this._conn?.on('data', (raw) => this.handleDataMessage(raw));
        this._conn?.on('close', () => this.guestDisconnected());
        return;
      } catch (error) {
        const info = error as ErrorInfo;
        if (info.code === 'peer-unavailable' && attempt < JOIN_BACKOFF_MS.length) {
          await delay(JOIN_BACKOFF_MS[attempt]);
          if (this._destroyed) return;
          continue;
        }
        lastError = info;
        break;
      }
    }

    this.failInitial(lastError ?? invalidState('join failed'));
    throw lastError ?? invalidState('join failed');
  }

  /** Same-invite idempotency after the guest role latches (API §7.1). */
  private async rejoin(parsed: { id: string; secret: string }): Promise<void> {
    const same =
      this._guestInvite &&
      this._guestInvite.id === parsed.id &&
      this._guestInvite.secret === parsed.secret;
    if (!same) {
      throw invalidState('different invite');
    }
    if (this._state === 'connected' || this._state === 'live') {
      return; // live session → resolve immediately
    }
    if (this._inFlight) {
      return this._inFlight as Promise<void>; // connecting/reconnecting → share
    }
    throw invalidState('guest session is not active');
  }

  /** Create and open the guest's peer once; reused across attempts and retries. */
  private async ensureGuestPeer(): Promise<void> {
    if (this._peer) return;
    const peer = await createPeer(undefined, {
      iceServers: this._options.iceServers ?? DEFAULT_ICE_SERVERS,
      peerServer: this._options.peerServer,
      debug: this._options.debug,
    });
    if (this._destroyed) {
      peer.destroy();
      throw invalidState('destroyed');
    }
    this._peer = peer;
    try {
      await waitForPeerOpen(peer);
      if (this._destroyed) {
        peer.destroy();
        this._peer = null;
        throw invalidState('destroyed');
      }
      peer.on('call', (call) => this.handleIncomingCall(call));
      this.attachSignalingReconnect(peer);
    } catch (error) {
      peer.destroy();
      this._peer = null;
      throw mapGuestPeerError(errorType(error));
    }
  }

  /** Bounded backoff reconnect on local PeerJS signaling disconnects. */
  private attachSignalingReconnect(peer: PeerInstance): void {
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    peer.on('open', () => {
      attempts = 0;
    });
    peer.on('disconnected', () => {
      if (peer.destroyed || this._destroyed || timer !== undefined) return;
      if (attempts >= SIGNALING_RETRY_DELAYS_MS.length) {
        this.emitter.emit('error', errorInfo('signaling-error', 'Signaling is unavailable'));
        return;
      }
      const wait = SIGNALING_RETRY_DELAYS_MS[attempts++];
      timer = setTimeout(() => {
        timer = undefined;
        if (!peer.destroyed && !this._destroyed) peer.reconnect();
      }, wait);
    });
  }

  /** One dial + handshake: send guest `hello`, wait for the host reply. */
  private guestAttempt(parsed: { id: string; secret: string }): Promise<void> {
    const peer = this._peer;
    if (!peer) return Promise.reject(invalidState('peer not ready'));
    const conn = peer.connect(parsed.id, { serialization: 'json' });
    this._conn = conn;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const onPeerError = (error: unknown) => {
        finish(() => {
          conn.close();
          reject(mapGuestPeerError(errorType(error)));
        });
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        (peer as { off?: (e: string, cb: (err: unknown) => void) => void }).off?.('error', onPeerError);
        fn();
      };
      // PeerJS reports peer-unavailable / invalid-id / signaling failures on Peer, not DataConnection.
      peer.on('error', onPeerError);
      timeout = setTimeout(() => {
        finish(() => {
          conn.close();
          reject(errorInfo('peer-unavailable', 'Waiting for host…'));
        });
      }, HANDSHAKE_TIMEOUT_MS);

      conn.on('open', () => conn.send(makeGuestHello(parsed.secret)));

      conn.on('data', (raw) => {
        if (settled) return;
        if (isHostHello(raw)) {
          if (raw.version !== PROTOCOL_VERSION) {
            finish(() => {
              sendHelloError(conn, 'version-mismatch');
              reject(errorInfo('version-mismatch', 'Protocol version mismatch'));
            });
          } else {
            finish(resolve);
          }
        } else if (isHelloError(raw)) {
          // Settle BEFORE conn.close(): PeerJS emits 'close' synchronously inside close().
          finish(() => {
            conn.close();
            reject(helloErrorToInfo(raw.reason));
          });
        }
      });

      conn.on('error', (error) => {
        finish(() => reject(mapGuestPeerError(errorType(error))));
      });

      conn.on('close', () => {
        // Host closed before a valid hello → recoverable "not there".
        finish(() => reject(errorInfo('peer-unavailable', 'Waiting for host…')));
      });
    });
  }

  /** Host side: validate + admit/reject one incoming guest connection. */
  private handleIncomingConnection(conn: DataConnectionInstance): void {
    if (this._pendingConns.size >= MAX_PENDING_CONNS) {
      conn.close();
      return;
    }
    this._pendingConns.add(conn);

    let handshook = false;
    const timeout = setTimeout(() => {
      this._pendingConns.delete(conn);
      conn.close(); // a silent connection never owns the slot
    }, HANDSHAKE_TIMEOUT_MS);

    conn.on('data', (raw) => {
      if (handshook || !isGuestHello(raw)) return; // ignore non-hello and post-handshake hellos
      handshook = true;
      this._pendingConns.delete(conn);
      clearTimeout(timeout);

      if (raw.version !== PROTOCOL_VERSION) {
        sendHelloError(conn, 'version-mismatch');
        return;
      }
      if (normalizeSecret(raw.secret) !== this._invite?.secret) {
        sendHelloError(conn, 'auth-failed');
        return;
      }
      if (this._guestAdmitted) {
        this.emitSystem('room-full');
        sendHelloError(conn, 'room-full');
        return;
      }

      // Admit the guest: reserve the slot, reply (no secret echo), go connected.
      this._guestAdmitted = true;
      this._conn = conn;
      conn.send(makeHostHello());
      this.setState('connected');
      this.emitSystem('joined');
      conn.on('data', (raw) => this.handleDataMessage(raw));
      this.createVideoCall(); // already playing → join mid-movie
      this.emitPlayback();
    });

    conn.on('close', () => {
      this._pendingConns.delete(conn);
      clearTimeout(timeout);
      if (this._conn === conn) {
        this._conn = null;
        this._guestAdmitted = false;
        this.emitSystem('left');
        this.closeMedia(); // data loss closes media and auto-pauses the movie
        this.setState('connecting'); // host returns to waiting for a guest
      }
    });
  }

  /** Update remoteMuted and emit only on change. */
  private setRemoteMuted(next: boolean): void {
    if (this._remoteMuted === next) return;
    this._remoteMuted = next;
    this.emitter.emit('remoteMuted', next);
  }

  /** Append to `_messages` while capping history at `MAX_MESSAGES`. */
  private appendMessage(message: Message): void {
    const next = [...this._messages, message];
    this._messages = next.length > MAX_MESSAGES ? next.slice(next.length - MAX_MESSAGES) : next;
  }

  /** Host side: send current playback state to the connected guest. */
  private emitPlayback(): void {
    if (this._role !== 'host' || !this._video || !this._conn || this._conn.open === false) return;
    this._conn.send(
      makeCtrlPlayback(this._playing, this.currentTime, this.duration, this._playbackRate),
    );
  }

  /** Dispatch post-handshake data messages: chat and `ctrl`. */
  private handleDataMessage(raw: unknown): void {
    if (isCtrlMicMuted(raw)) {
      this.setRemoteMuted(raw.value);
      return;
    }
    if (isCtrlVideoStopped(raw)) {
      if (this._role === 'guest' && !this._destroyed && this._videoCall) {
        this.closeVideoCall();
        this.updateMediaState();
        this.emitter.emit('stream', { kind: 'video', stream: null });
      }
      return;
    }
    if (isCtrlPlayback(raw)) {
      if (this._role === 'guest' && !this._destroyed) {
        this.emitter.emit('playback', {
          playing: raw.playing,
          currentTimeMs: raw.currentTimeMs,
          durationMs: raw.durationMs ?? Number.NaN,
          playbackRate: raw.playbackRate,
        });
      }
      return;
    }
    const chat = chatWireToStore(raw);
    if (chat) {
      chat.from = this._role === 'host' ? 'guest' : 'host'; // bind to remote peer's role
      chat.text = truncateChatText(chat.text); // truncate on receipt
      this.appendMessage(chat);
      this.emitter.emit('chat', chat);
    }
  }

  /** Emit a local-only system message (joined / left / room-full). */
  private emitSystem(event: SystemMessage['event']): void {
    const message: SystemMessage = {
      id: crypto.randomUUID(),
      kind: 'system',
      event,
      ts: Date.now(),
    };
    this.appendMessage(message);
    this.emitter.emit('system', message);
  }

  /** Acquire and cache the local mic stream (reused & deduplicated across calls). */
  private ensureMic(): Promise<MediaStream> {
    if (this._micStream) return Promise.resolve(this._micStream);
    if (!this._micPromise) {
      const seq = this._voiceSeq;
      this._micPromise = getUserMic()
        .then((stream) => {
          if (this._destroyed || seq !== this._voiceSeq) {
            stream.getTracks().forEach((t) => {
              t.stop();
            });
            throw invalidState('instance is no longer usable');
          }
          this._micStream = stream;
          return stream;
        })
        .finally(() => {
          this._micPromise = null;
        });
    }
    return this._micPromise;
  }

  /** `ensureMic` with the getUserMedia failure mapped to `media-error`. */
  private async acquireMic(): Promise<MediaStream> {
    try {
      return await this.ensureMic();
    } catch {
      throw errorInfo('media-error', 'Microphone access denied');
    }
  }

  /** Attach remote-stream + close handling to a voice call. */
  private attachVoiceCall(call: MediaConnectionInstance): void {
    call.on('stream', (remote) => {
      this.emitter.emit('stream', { kind: 'voice', stream: remote });
      this.setState('live');
    });
    call.on('close', () => {
      if (this._voiceCall === call) {
        this._voiceCall = null; // active guard resets
        this.updateMediaState();
      }
    });
  }

  /** Guest side: dispatch an incoming media call by its metadata type. */
  private handleIncomingCall(call: MediaConnectionInstance): void {
    // Only an active guest accepts calls, and only from the authenticated host.
    if (
      this._role !== 'guest' ||
      (this._state !== 'connected' && this._state !== 'live') ||
      call.peer !== this._guestInvite?.id
    ) {
      call.close();
      return;
    }
    if (call.metadata?.type === 'video') {
      this.handleIncomingVideo(call);
    } else if (call.metadata?.type === 'voice') {
      this.handleIncomingVoice(call);
    } else {
      call.close();
    }
  }

  /** Guest side: answer an incoming voice call with the local mic. */
  private handleIncomingVoice(call: MediaConnectionInstance): void {
    if (this._voiceCall) {
      call.close(); // at most one active voice call
      return;
    }
    this._voiceCall = call;
    this.attachVoiceCall(call);
    this.ensureMic()
      .then((mic) => {
        if (this._destroyed || this._voiceCall !== call) {
          call.close();
          return;
        }
        call.answer(mic);
      })
      .catch(() => {
        call.close();
        this._voiceCall = null;
        this.emitter.emit('error', errorInfo('media-error', 'Microphone access denied'));
      });
  }

  /** Guest side: answer a receive-only video call, replacing any stale call from the host. */
  private handleIncomingVideo(call: MediaConnectionInstance): void {
    this.closeVideoCall();
    this._videoCall = call;
    this.attachVideoCall(call);
    call.answer(emptyStream());
  }

  /** Attach remote-stream + close handling to a video call. */
  private attachVideoCall(call: MediaConnectionInstance): void {
    call.on('stream', (remote) => {
      this.emitter.emit('stream', { kind: 'video', stream: remote });
      this.setState('live');
      this.applyBitrate();
    });
    call.on('close', () => {
      if (this._videoCall !== call) return;
      this._videoCall = null;
      if (this._role === 'guest' && !this._destroyed) {
        this.updateMediaState();
        this.emitter.emit('stream', { kind: 'video', stream: null });
      }
    });
  }

  /** Cap the video sender's bitrate (host-only, after negotiation; spec §8.4). */
  private applyBitrate(): void {
    const pc = this._videoCall?.peerConnection;
    if (!pc) return;
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (!sender) return;
    const maxBitrate = QUALITY_BITRATE_MBPS[this._quality] * 1_000_000;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = maxBitrate;
      (params as { degradationPreference?: string }).degradationPreference = 'maintain-resolution';
      Promise.resolve(sender.setParameters(params)).catch(() => {});
    } catch {
      // feature-detect: Firefox limits setParameters; ignore.
    }
  }

  /** Host side: create the single video call when playing and a guest is connected. */
  private createVideoCall(): void {
    if (this._videoCall || !this._video || !this._playing) return;
    const peer = this._peer;
    const guestId = this._conn?.peer;
    if (!peer || !guestId) return;
    const call = peer.call(guestId, this._video.captureStream(), {
      metadata: { type: 'video' },
    });
    this._videoCall = call;
    this.attachVideoCall(call);
    // Guest answers with an empty stream so host never gets a 'stream' event; mark live & cap bitrate here.
    this.setState('live');
    this.applyBitrate();
    call.peerConnection?.addEventListener?.('signalingstatechange', () => {
      if (call.peerConnection?.signalingState === 'stable') this.applyBitrate();
    });
  }

  private closeVideoCall(notifyGuest = false): void {
    const call = this._videoCall;
    this._videoCall = null;
    call?.close();
    if (notifyGuest && call && this._role === 'host' && this._conn && this._conn.open !== false) {
      this._conn.send(makeCtrlVideoStopped());
    }
  }

  /** Stop and clear the active host video/screen source, notifying local UI and guest. */
  private clearVideo(): void {
    this._loadSeq++;
    const hadVideo = this._video !== null || this._videoCall !== null;
    this.closeVideoCall(true);
    this._video?.destroy?.();
    this._video = null;
    this._playing = false;
    this.updateMediaState();
    if (hadVideo) this.emitter.emit('stream', { kind: 'video', stream: null });
  }

  /** Close all media and pause file playback (data loss / destroy). */
  private closeMedia(): void {
    const voice = this._voiceCall;
    this._voiceCall = null;
    voice?.close();
    const hadGuestVideo = this._role === 'guest' && this._videoCall !== null;
    this.closeVideoCall();
    if (this._video?.element) {
      this._playing = false;
      this._video.element.pause();
    } else if (!this._video) {
      this._playing = false;
    }
    this.setRemoteMuted(false);
    this._lastStats = null;
    if (hadGuestVideo && !this._destroyed) {
      this.emitter.emit('stream', { kind: 'video', stream: null });
    }
  }

  /** Recompute state after a media change (connected / live / connecting). */
  private updateMediaState(): void {
    if (this._state === 'failed' || this._state === 'ended') return;
    if (this._voiceCall || this._videoCall) this.setState('live');
    else if (this._guestAdmitted || (this._role === 'guest' && this._state === 'live')) {
      this.setState('connected');
    } else if (this._role === 'host') {
      this.setState('connecting');
    }
  }

  /** Guest side: a dropped data connection starts the re-dial retry loop. */
  private guestDisconnected(): void {
    if (this._role !== 'guest') return;
    if (this._state !== 'connected' && this._state !== 'live') return;
    this.setState('reconnecting');
    this.closeMedia();
    if (this._inFlight) return; // a retry is already running
    const promise = this.track(() => this.reconnectLoop());
    this._inFlight = promise;
  }

  /** Re-dial the same host and re-run hello, ≤5 attempts (spec §6). */
  private async reconnectLoop(): Promise<void> {
    const parsed = this._guestInvite;
    if (!parsed) return;
    for (let attempt = 0; attempt < JOIN_ATTEMPTS; attempt++) {
      if (this._destroyed || !this._peer) return;
      try {
        await this.guestAttempt(parsed);
        if (this._destroyed) return;
        this.setState('connected');
        this._conn?.on('data', (raw) => this.handleDataMessage(raw));
        this._conn?.on('close', () => this.guestDisconnected());
        return;
      } catch (error) {
        const info = error as ErrorInfo;
        if (info.code === 'peer-unavailable' && attempt < JOIN_BACKOFF_MS.length) {
          await delay(JOIN_BACKOFF_MS[attempt]);
          continue;
        }
        break;
      }
    }
    if (this._destroyed) return;
    // Exhaustion → ended (the host is gone) + local system left.
    this.emitSystem('left');
    this.setState('ended');
    this._peer?.destroy();
    this._peer = null;
  }

  /** Settle an initial lifecycle failure: recoverable → idle; non-recoverable → failed. */
  private failInitial(info: ErrorInfo): void {
    if (info.recoverable) {
      this.setState('idle'); // initial recoverable failure → retryable from idle
      return;
    }
    this.setState('failed');
    this._peer?.destroy();
    this._peer = null;
    this._conn = null;
  }

  /**
   * Tear down and move to terminal `ended` (from any state, spec §6). Idempotent.
   */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    // Reject any pending host()/join() so no promise outlives the instance.
    this._rejectInFlight?.(invalidState('destroyed'));
    this._rejectInFlight = null;
    this._inFlight = null;
    this._peer?.destroy();
    this._peer = null;
    this._conn?.close();
    this._conn = null;
    this._pendingConns.forEach((c) => {
      c.close();
    });
    this._pendingConns.clear();
    this._voiceCall?.close();
    this._voiceCall = null;
    this._videoCall?.close();
    this._videoCall = null;
    this._video?.destroy?.();
    this._video = null;
    this._micStream?.getTracks().forEach((track) => {
      track.stop();
    });
    this._micStream = null;
    this._lastStats = null;
    if (this._role === 'host') {
      clearHostRecord(); // destroy() is the only thing that clears the record
      hostingActive = false;
    }
    try {
      if (this._state !== 'ended') {
        this._state = 'ended';
        this.emitter.emit('state', 'ended');
      }
    } finally {
      this.emitter.removeAllListeners();
    }
  }

  // ── media (host-only) ────────────────────────────────────────────────────
  // Implemented in Phases 4–5.

  async loadVideo(source: File | MediaStream | null): Promise<void> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return; // host-only: no-op for a guest
    if (source === null) {
      this.clearVideo();
      return;
    }
    const seq = ++this._loadSeq;
    const isLive = isMediaStream(source);
    const hadVideo = this._video !== null || this._videoCall !== null;
    const hadVideoCall = this._videoCall !== null;
    // Notify guest immediately when switching to a paused file (no replacement call yet).
    this.closeVideoCall(!isLive);
    this._video?.destroy?.();
    this._video = null;
    this._playing = false;
    let loaded: VideoHandle;
    try {
      loaded = isLive
        ? wrapMediaStream(source, () => {
            if (!this._destroyed && this._video === loaded) this.clearVideo();
          })
        : await loadVideoFile(source);
    } catch {
      if (seq === this._loadSeq && !this._destroyed) {
        if (isLive && hadVideoCall && this._conn && this._conn.open !== false) {
          this._conn.send(makeCtrlVideoStopped());
        }
        this.updateMediaState();
        if (hadVideo) this.emitter.emit('stream', { kind: 'video', stream: null });
      }
      throw errorInfo('media-error', isLive ? 'Stream has no active tracks' : 'Cannot play this file');
    }
    if (this._destroyed) {
      loaded.destroy?.();
      throw invalidState('instance is no longer usable');
    }
    if (seq !== this._loadSeq) {
      loaded.destroy?.();
      return;
    }
    this._video = loaded;
    this._playing = isLive;
    if (this._subtitleOffsetMs !== 0) loaded.setSubtitleOffset?.(this._subtitleOffsetMs);
    if (loaded.element && this._playbackRate !== 1) loaded.element.playbackRate = this._playbackRate;
    this.updateMediaState();
    this.emitter.emit('stream', { kind: 'video', stream: this._video.captureStream() });
    if (isLive) this.createVideoCall();
  }

  async loadSubtitles(file: File): Promise<void> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return; // host-only
    if (!this._video) return; // needs a video to burn into
    const cues = await parseSubtitles(file);
    if (this._destroyed || !this._video) return;
    this._video.setSubtitles(cues);
  }

  clearSubtitles(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    this._video?.clearSubtitles();
  }

  setSubtitleOffset(ms: number): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    this._subtitleOffsetMs = Number.isFinite(ms) ? ms : 0;
    this._video?.setSubtitleOffset?.(this._subtitleOffsetMs);
  }

  play(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return; // host-only
    if (!this._video) return; // nothing loaded
    this._playing = true;
    if (this._video.element) Promise.resolve(this._video.element.play()).catch(() => {});
    this.createVideoCall();
    this.emitPlayback();
  }

  pause(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (!this._video?.element) return; // live streams cannot be paused
    this._playing = false;
    this._video.element.pause();
    this.emitPlayback();
  }

  seek(ms: number): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (this._video?.element) {
      this._video.element.currentTime = ms / 1000;
      this.emitPlayback();
    }
  }

  setPlaybackRate(rate: number): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) {
      throw new RangeError('playbackRate must be between 0.25 and 4');
    }
    if (this._role !== 'host') return;
    this._playbackRate = rate;
    if (this._video?.element) this._video.element.playbackRate = rate;
    this.emitPlayback();
  }

  kick(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host' || !this._conn) return;
    const conn = this._conn;
    this._conn = null;
    this._guestAdmitted = false;
    this.closeMedia();
    this.emitSystem('left');
    this.setState('connecting');
    conn.close();
  }

  // ── voice ────────────────────────────────────────────────────────────────
  // Implemented in Phase 3.

  async enableVoice(): Promise<void> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._state !== 'connected' && this._state !== 'live') {
      throw errorInfo('not-connected', 'Not connected yet');
    }
    // At most one active voice call: idempotent while one is active.
    if (this._voiceCall) return;

    if (this._role === 'host') {
      // Check cheap sync condition before prompting for microphone access.
      if (!this._conn?.peer) throw errorInfo('not-connected', 'No guest connected');
      const mic = await this.acquireMic();
      if (this._destroyed) throw invalidState('instance is no longer usable');
      if (this._voiceCall) return;
      const peer = this._peer;
      const guestId = this._conn?.peer;
      if (!peer || !guestId) throw errorInfo('not-connected', 'No guest connected');
      const call = peer.call(guestId, mic, { metadata: { type: 'voice' } });
      this._voiceCall = call;
      this.attachVoiceCall(call);
      return;
    }

    // Guest: acquire the mic and arm (the incoming-call handler was registered
    // when the guest peer opened).
    await this.acquireMic();
  }

  disableVoice(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    this._voiceSeq++;
    const call = this._voiceCall;
    this._voiceCall = null;
    call?.close();
    this._micStream?.getTracks().forEach((track) => {
      track.stop();
    });
    this._micStream = null;
    this.updateMediaState();
  }

  setMuted(muted: boolean): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    const track = this._micStream?.getAudioTracks()[0];
    if (track) track.enabled = !muted;
    if (this._conn && this._conn.open !== false) this._conn.send(makeCtrlMicMuted(muted));
  }

  // ── chat ─────────────────────────────────────────────────────────────────
  // Implemented in Phase 2.

  sendChat(text: string): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._state !== 'connected' && this._state !== 'live') {
      this.emitter.emit('error', errorInfo('not-connected', 'Not connected yet'));
      return;
    }
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      kind: 'chat',
      from: this._role as 'host' | 'guest',
      text: truncateChatText(text),
      ts: Date.now(),
    };
    this.appendMessage(message);
    this.emitter.emit('chat', message);
    this._conn?.send(chatStoreToWire(message));
  }

  // ── quality & diagnostics ────────────────────────────────────────────────

  setQuality(quality: Quality): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return; // host-only
    if (this._quality === quality) return;
    this._quality = quality;
    this.applyBitrate();
  }

  async getStats(): Promise<ConnectionStats | null> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    const pc =
      this._videoCall?.peerConnection ??
      this._voiceCall?.peerConnection ??
      (this._conn as { peerConnection?: RTCPeerConnection } | null)?.peerConnection;
    if (!pc?.getStats) return null;

    type StatRecord = Record<string, unknown>;
    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch {
      return null;
    }
    let rttMs: number | null = null;
    let candidateType: ConnectionStats['candidateType'] = null;
    let packetLoss: number | null = null;
    let remoteLoss: number | null = null;
    let bytes = 0;
    let ts = 0;
    let hasVideoRtp = false;

    for (const stat of report.values() as Iterable<StatRecord>) {
      if (
        stat.type === 'candidate-pair' &&
        (stat.nominated === true || stat.state === 'succeeded')
      ) {
        if (
          typeof stat.currentRoundTripTime === 'number' &&
          Number.isFinite(stat.currentRoundTripTime) &&
          stat.currentRoundTripTime >= 0
        ) {
          rttMs = Math.round(stat.currentRoundTripTime * 1000);
        }
        if (typeof stat.localCandidateId === 'string') {
          const local = (report as unknown as Map<string, StatRecord>).get(stat.localCandidateId);
          const ct = local?.candidateType;
          if (ct === 'host' || ct === 'srflx' || ct === 'prflx' || ct === 'relay') {
            candidateType = ct;
          }
        }
      } else if (stat.type === 'outbound-rtp' || stat.type === 'inbound-rtp') {
        const isVideo = stat.kind === 'video' || stat.mediaType === 'video';
        const rawBytes = stat.type === 'outbound-rtp' ? stat.bytesSent : stat.bytesReceived;
        if (
          typeof rawBytes === 'number' &&
          Number.isFinite(rawBytes) &&
          rawBytes >= 0 &&
          (isVideo || !hasVideoRtp)
        ) {
          if (isVideo) hasVideoRtp = true;
          bytes = rawBytes;
          if (
            typeof stat.timestamp === 'number' &&
            Number.isFinite(stat.timestamp) &&
            stat.timestamp > 0
          ) {
            ts = stat.timestamp;
          }
        }
        if (
          stat.type === 'inbound-rtp' &&
          typeof stat.packetsLost === 'number' &&
          Number.isFinite(stat.packetsLost) &&
          typeof stat.packetsReceived === 'number' &&
          Number.isFinite(stat.packetsReceived) &&
          (isVideo || packetLoss === null)
        ) {
          const total = stat.packetsLost + stat.packetsReceived;
          if (total > 0) packetLoss = Math.min(1, Math.max(0, stat.packetsLost / total));
        }
      } else if (
        stat.type === 'remote-inbound-rtp' &&
        typeof stat.fractionLost === 'number' &&
        Number.isFinite(stat.fractionLost) &&
        (stat.kind === 'video' || remoteLoss === null)
      ) {
        remoteLoss = Math.min(1, Math.max(0, stat.fractionLost));
      }
    }

    let bitrateKbps: number | null = null;
    if (this._lastStats && ts > this._lastStats.ts && bytes >= this._lastStats.bytes) {
      bitrateKbps = Math.round(((bytes - this._lastStats.bytes) * 8) / (ts - this._lastStats.ts));
    }
    if (ts > 0) this._lastStats = { bytes, ts };

    return { rttMs, bitrateKbps, packetLoss: packetLoss ?? remoteLoss, candidateType };
  }

  // ── events ───────────────────────────────────────────────────────────────

  /**
   * Subscribe to a typed event and return an unsubscribe function. The public
   * `WatchParty` interface narrows this generic method to its five specific
   * overloads; internally one handler covers every event.
   */
  on<K extends EventKey>(event: K, handler: Handler<K>): () => void {
    if (this._destroyed) return () => {};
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
