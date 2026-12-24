/**
 * P2P Watch Party — public entry (Protocol v2: adaptive binary relay tree).
 *
 * Control & voice run in a Host-rooted Star (with Host WebAudio mix-minus for
 * voice so guests never need peer-to-peer NAT traversal to talk). Video runs in
 * a Host-planned adaptive binary tree (depth <= 2, fan-out <= 2, up to 6 guests)
 * with active 1s join upload probing, runtime `getStats()` stall detection,
 * epoch fencing, per-edge relay tokens, and strict fan-out <= 2 admission.
 */

import { Emitter } from './state.js';
import type { EventKey, Handler } from './state.js';
import { DEFAULT_ICE_SERVERS } from './ice.js';
import { createPeer } from './peer.js';
import type { DataConnectionInstance, MediaConnectionInstance, PeerInstance } from './peer.js';
import { HANDSHAKE_TIMEOUT_MS, HELLO_ERROR_CLOSE_MS, MAX_PENDING_CONNS } from './auth.js';
import { MAX_MESSAGES, truncateChatText } from './chat.js';
import { createVoiceMixer } from './mixer.js';
import type { VoiceMixer } from './mixer.js';
import {
  HostProbeSession,
  PROBE_DURATION_MS,
  PROBE_MAX_BYTES,
  PROBE_TIMEOUT_MS,
  runUploadProbe,
} from './probe.js';
import {
  PROTOCOL_VERSION,
  chatStoreToWire,
  chatWireToStore,
  isCtrlKicked,
  isCtrlMicMuted,
  isCtrlPeerEvent,
  isCtrlPlayback,
  isCtrlVideoStopped,
  isGuestHello,
  isHelloError,
  isHostHello,
  isPing,
  isPong,
  isProbeChunk,
  isProbeDone,
  isProbeStart,
  isRelayStatus,
  isStats,
  isTopology,
  makeCtrlKicked,
  makeCtrlMicMuted,
  makeCtrlPeerEvent,
  makeCtrlPlayback,
  makeCtrlVideoStopped,
  makeGuestHello,
  makeHelloError,
  makeHostHello,
  makePing,
  makePong,
  makeProbeStart,
  makeRelayStatus,
  makeStats,
  makeTopology,
} from './protocol.js';
import type { TopologyChild, TopologyMessage } from './protocol.js';
import { generateSecret, makeInvite, normalizeSecret, parseJoinInvite } from './signaling.js';
import { clearHostRecord, readHostRecord, writeHostRecord } from './storage.js';
import { emptyStream, isMediaStream, loadVideoFile, wrapMediaStream } from './player.js';
import type { VideoHandle } from './player.js';
import { parseSubtitles } from './subtitles.js';
import {
  STALL_FROZEN_MS,
  STALL_LOSS_PCT,
  blockKey,
  createPlannerState,
  markPairBlocked,
  planTopology,
} from './topology.js';
import type { PeerMetrics, TopologyPlannerState } from './topology.js';
import { getUserMic } from './voice.js';
import { MAX_SUPPORTED_GUESTS } from './types.js';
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
  TopologySnapshot,
  WatchParty,
  WatchPartyOptions,
} from './types.js';

export { DEFAULT_ICE_SERVERS, MAX_SUPPORTED_GUESTS, PROTOCOL_VERSION };
export type {
  ChatMessage,
  ConnectionStats,
  ErrorCode,
  ErrorInfo,
  Invite,
  JoinInvite,
  Message,
  PlaybackState,
  Quality,
  State,
  StreamInfo,
  SystemMessage,
  TopologySnapshot,
  WatchParty,
  WatchPartyOptions,
} from './types.js';

// ── Options validation (programmer errors, thrown synchronously) ────────────

function validateOptions(options: WatchPartyOptions | undefined): void {
  if (options === undefined) return;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }

  if (
    options.maxGuests !== undefined &&
    (!Number.isInteger(options.maxGuests) ||
      options.maxGuests < 1 ||
      options.maxGuests > MAX_SUPPORTED_GUESTS)
  ) {
    throw new RangeError(
      `maxGuests must be an integer between 1 and ${MAX_SUPPORTED_GUESTS} (got ${String(options.maxGuests)})`,
    );
  }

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

  if (options.iceServers !== undefined) {
    if (!Array.isArray(options.iceServers)) {
      throw new TypeError('iceServers must be an array of RTCIceServer objects');
    }
    for (const server of options.iceServers) {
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

// ── ErrorInfo factory ────────────────────────────────────────────────────────

const RECOVERABLE_CODES: ReadonlySet<ErrorCode> = new Set([
  'peer-unavailable',
  'signaling-error',
  'secure-context-required',
  'not-connected',
]);

function errorInfo(code: ErrorCode, message: string): ErrorInfo {
  return { code, message, recoverable: RECOVERABLE_CODES.has(code) };
}

function invalidState(message = 'invalid state for this operation'): ErrorInfo {
  return errorInfo('invalid-state', message);
}

// ── Constants & helpers ──────────────────────────────────────────────────────

/** One hosting instance per tab; shared by every instance in this module. */
let hostingActive = false;

const RESUME_RETRY_DELAYS_MS = [1000, 2000, 3000];
const SIGNALING_RETRY_DELAYS_MS = [1000, 2000, 4000];
const JOIN_ATTEMPTS = 5;
const JOIN_BACKOFF_MS = [1000, 2000, 4000, 5000];
const QUALITY_BITRATE_MBPS: Record<Quality, number> = { low: 2, medium: 5, high: 8 };

const PING_INTERVAL_MS = 2000;
const PEER_LIVENESS_TIMEOUT_MS = 5000;
const STATS_INTERVAL_MS = 3000;
const STATS_MIN_INTERVAL_MS = 1000;
const RELAY_ATTACH_TIMEOUT_MS = 2500;
const MAKE_BEFORE_BREAK_CLOSE_MS = 500;
const EARLY_CALL_STASH_MS = 1500;
const MAX_STASHED_CALLS = 4;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function mapHostPeerError(type: string): ErrorInfo {
  if (type === 'browser-incompatible') {
    return errorInfo('browser-incompatible', 'This browser does not support WebRTC');
  }
  if (type === 'ssl-unavailable') {
    return errorInfo('secure-context-required', 'HTTPS (or localhost) is required');
  }
  return errorInfo('signaling-error', 'Signaling is unavailable');
}

function mapGuestPeerError(type: string): ErrorInfo {
  if (type === 'peer-unavailable') return errorInfo('peer-unavailable', 'Waiting for host…');
  if (type === 'invalid-id') return errorInfo('invalid-invite', 'Invalid invite');
  if (type === 'browser-incompatible') {
    return errorInfo('browser-incompatible', 'This browser does not support WebRTC');
  }
  if (type === 'ssl-unavailable') {
    return errorInfo('secure-context-required', 'HTTPS (or localhost) is required');
  }
  return errorInfo('signaling-error', 'Signaling is unavailable');
}

function helloErrorToInfo(reason: 'auth-failed' | 'version-mismatch' | 'room-full'): ErrorInfo {
  if (reason === 'auth-failed') return errorInfo('auth-failed', 'Secret does not match');
  if (reason === 'version-mismatch') {
    return errorInfo('version-mismatch', 'Protocol version mismatch');
  }
  return errorInfo('room-full', 'Room is full');
}

function sendSafe(conn: DataConnectionInstance | null | undefined, msg: unknown): boolean {
  if (!conn || conn.open === false) return false;
  try {
    conn.send(msg);
    return true;
  } catch {
    return false;
  }
}

function closeSafe(target: { close(): void } | null | undefined): void {
  try {
    target?.close();
  } catch {
    // ignore already closed
  }
}

function sendHelloError(
  conn: DataConnectionInstance,
  reason: 'auth-failed' | 'version-mismatch' | 'room-full',
): void {
  sendSafe(conn, makeHelloError(reason));
  setTimeout(() => closeSafe(conn), HELLO_ERROR_CLOSE_MS);
}

function waitForPeerOpen(peer: PeerInstance): Promise<string> {
  return new Promise((resolve, reject) => {
    peer.on('open', () => resolve(peer.id));
    peer.on('error', (error) => reject(error));
  });
}

function parseVideoCallMeta(call: MediaConnectionInstance): { epoch: number; token: string } | null {
  const m = call.metadata as Record<string, unknown> | null | undefined;
  if (!m || m.type !== 'video') return null;
  if (typeof m.epoch !== 'number' || !Number.isSafeInteger(m.epoch) || m.epoch <= 0) return null;
  if (typeof m.token !== 'string' || m.token.length === 0) return null;
  return { epoch: m.epoch, token: m.token };
}

interface GuestSlot {
  readonly peerId: string;
  readonly label: string;
  readonly conn: DataConnectionInstance;
  metrics: PeerMetrics;
  muted: boolean;
  voiceCall: MediaConnectionInstance | null;
  probe: HostProbeSession | null;
  lastStatsAt: number;
  lastHeardAt: number;
  pendingPings: Map<number, number>;
  lastRelayReportKey: string;
  healthyOnParent: boolean;
}

interface StashedCall {
  call: MediaConnectionInstance;
  epoch: number;
  token: string;
  timer: ReturnType<typeof setTimeout>;
}

// ── Instance ─────────────────────────────────────────────────────────────────

class WatchPartyImpl implements WatchParty {
  private readonly emitter = new Emitter();

  private readonly _options: WatchPartyOptions;
  private readonly _maxGuests: number;
  private _state: State = 'idle';
  private _invite: Invite | null = null;
  private _messages: readonly Message[] = [];
  private _peer: PeerInstance | null = null;
  private _role: 'host' | 'guest' | null = null;
  private _quality: Quality;
  private _remoteMuted = false;

  // Host state (multi-guest star control + voice, binary-tree video)
  private readonly _pendingConns = new Set<DataConnectionInstance>();
  private readonly _guests = new Map<string, GuestSlot>();
  private _guestSeq = 0;
  private _planner: TopologyPlannerState | null = null;
  private readonly _edgeTokens = new Map<string, { epoch: number; token: string }>();
  private readonly _hostVideoCalls = new Map<string, MediaConnectionInstance>();
  private _mixer: VoiceMixer | null = null;
  private _voiceActive = false;
  private _hostVoiceOutputEmitted = false;
  private _pingSeq = 0;
  private _pingTimer: ReturnType<typeof setInterval> | undefined;
  private _video: VideoHandle | null = null;
  private _loadSeq = 0;
  private _playing = false;
  private _subtitleOffsetMs = 0;
  private _playbackRate = 1;
  private _voiceSeq = 0;
  private _lastStats: { bytes: number; ts: number } | null = null;

  // Guest state (host control + voice, epoch-fenced video receive + optional Tier-1 relay)
  private _conn: DataConnectionInstance | null = null;
  private _guestInvite: { id: string; secret: string } | null = null;
  private _voiceCall: MediaConnectionInstance | null = null;
  private _currentEpoch = 0;
  private _expectedParentId: string | null = null;
  private _expectedParentToken: string | null = null;
  private _desiredChildren: TopologyChild[] = [];
  private _activeVideoCall: MediaConnectionInstance | null = null;
  private _pendingVideoCall: MediaConnectionInstance | null = null;
  private _pendingAttachTimer: ReturnType<typeof setTimeout> | undefined;
  private _pendingAttachParentId: string | null = null;
  private _pendingAttachEpoch = 0;
  private readonly _stashedCalls = new Map<string, StashedCall>();
  private _receivedVideoStream: MediaStream | null = null;
  private readonly _childVideoCalls = new Map<
    string,
    { call: MediaConnectionInstance; epoch: number; stream: MediaStream }
  >();
  private _cancelProbe: (() => void) | null = null;
  private _statsTimer: ReturnType<typeof setInterval> | undefined;
  private _lastRxBytes = 0;
  private _lastTxBytes = 0;
  private _lastPacketsLost = 0;
  private _lastPacketsReceived = 0;
  private _lastStatsPollAt = 0;
  private _lastFramesDecoded = 0;
  private _lastFrameAt = 0;

  // Shared mic cache
  private _micStream: MediaStream | null = null;
  private _micPromise: Promise<MediaStream> | null = null;

  // Lifecycle tracking
  private _inFlight: Promise<unknown> | null = null;
  private _rejectInFlight: ((info: ErrorInfo) => void) | null = null;
  private _destroyed = false;

  // Public safe topology snapshot
  private _topology: TopologySnapshot = { epoch: 0, parents: {}, guestCount: 0 };

  constructor(options: WatchPartyOptions) {
    this._options = options;
    this._maxGuests = options.maxGuests ?? MAX_SUPPORTED_GUESTS;
    this._quality = options.defaultQuality ?? 'high';
  }

  private nowMs(): number {
    return Date.now();
  }

  // ── read-only state ──────────────────────────────────────────────────────

  get state(): State {
    return this._state;
  }

  get invite(): Invite | null {
    return this._invite;
  }

  get peerId(): string | null {
    return this._peer?.id ?? null;
  }

  get messages(): readonly Message[] {
    return this._messages;
  }

  get remoteMuted(): boolean {
    return this._remoteMuted;
  }

  get topology(): TopologySnapshot {
    return this._topology;
  }

  get duration(): number {
    return this._video ? this._video.durationMs : NaN;
  }

  get currentTime(): number {
    return this._video?.element ? this._video.element.currentTime * 1000 : 0;
  }

  private setState(next: State): void {
    if (this._state === 'failed' || this._state === 'ended') return;
    if (next === this._state) return;
    this._state = next;
    this.emitter.emit('state', next);
  }

  private setTopologySnapshot(snapshot: TopologySnapshot): void {
    this._topology = snapshot;
    this.emitter.emit('topology', snapshot);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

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
    if (this._role === 'host' && this._invite) {
      return this._invite;
    }
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role === 'guest') {
      throw invalidState('this instance is already a guest');
    }
    if (hostingActive) {
      throw invalidState('another instance in this tab is already hosting');
    }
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
        const openedPeer = peer;
        openedPeer.on('connection', (conn) => this.handleIncomingConnection(conn));
        openedPeer.on('call', (call) => this.handleIncomingCall(call));
        this.attachSignalingReconnect(openedPeer);

        const invite = makeInvite(id, secret);
        writeHostRecord({ v: 1, id, secret });
        this._peer = peer;
        this._invite = invite;
        this._role = 'host';
        this._planner = createPlannerState(id);
        hostingActive = true;
        this.setState('connecting');
        return invite;
      } catch (error) {
        peer?.destroy();
        const type = errorType(error);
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
      return this.rejoin(parsed);
    }
    if (this._inFlight) {
      return this._inFlight as Promise<void>;
    }
    const promise = this.track(() => this.runJoin(parsed));
    this._inFlight = promise;
    return promise;
  }

  private async runJoin(parsed: { id: string; secret: string }): Promise<void> {
    this.setState('connecting');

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
        this.emitSystem('joined');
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

  private async rejoin(parsed: { id: string; secret: string }): Promise<void> {
    const same =
      this._guestInvite &&
      this._guestInvite.id === parsed.id &&
      this._guestInvite.secret === parsed.secret;
    if (!same) {
      throw invalidState('different invite');
    }
    if (this._state === 'connected' || this._state === 'live') {
      return;
    }
    if (this._inFlight) {
      return this._inFlight as Promise<void>;
    }
    throw invalidState('guest session is not active');
  }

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

  private guestAttempt(parsed: { id: string; secret: string }): Promise<void> {
    const peer = this._peer;
    if (!peer) return Promise.reject(invalidState('peer not ready'));
    const conn = peer.connect(parsed.id, { serialization: 'json', reliable: true });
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
        (peer as { off?: (e: string, cb: (err: unknown) => void) => void }).off?.(
          'error',
          onPeerError,
        );
        fn();
      };
      peer.on('error', onPeerError);
      timeout = setTimeout(() => {
        finish(() => {
          conn.close();
          reject(errorInfo('peer-unavailable', 'Waiting for host…'));
        });
      }, HANDSHAKE_TIMEOUT_MS);

      conn.on('open', () => sendSafe(conn, makeGuestHello(parsed.secret, true)));

      conn.on('data', (raw) => {
        if (settled) return;
        if (isHostHello(raw)) {
          if (raw.version !== PROTOCOL_VERSION) {
            finish(() => {
              sendHelloError(conn, 'version-mismatch');
              reject(errorInfo('version-mismatch', 'Protocol version mismatch'));
            });
          } else {
            finish(() => {
              // Latch guest role/state and bind listeners synchronously before resolve()
              // so back-to-back probe-start/topology/video frames cannot miss the window.
              this._role = 'guest';
              this._guestInvite = parsed;
              this.setState('connected');
              this.bindGuestConnection(conn);
              resolve();
            });
          }
        } else if (isHelloError(raw)) {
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
        finish(() => reject(errorInfo('peer-unavailable', 'Waiting for host…')));
      });
    });
  }

  private bindGuestConnection(conn: DataConnectionInstance): void {
    conn.on('data', (raw) => this.handleGuestDataMessage(raw));
    conn.on('close', () => {
      if (this._conn === conn) this.guestDisconnected();
    });
    this.startGuestStatsLoop();
  }

  // ── Host connection admission, probe & topology ──────────────────────────

  private handleIncomingConnection(conn: DataConnectionInstance): void {
    if (this._destroyed || this._role !== 'host') {
      conn.close();
      return;
    }
    if (this._pendingConns.size >= MAX_PENDING_CONNS) {
      conn.close();
      return;
    }
    this._pendingConns.add(conn);

    let handshook = false;
    let admitted = false;
    let rejected = false;
    const timeout = setTimeout(() => {
      if (handshook) return;
      rejected = true;
      this._pendingConns.delete(conn);
      conn.close();
    }, HANDSHAKE_TIMEOUT_MS);

    conn.on('data', (raw) => {
      if (this._destroyed || rejected) return;
      if (!handshook) {
        if (!isGuestHello(raw)) return;
        handshook = true;
        this._pendingConns.delete(conn);
        clearTimeout(timeout);

        if (raw.version !== PROTOCOL_VERSION) {
          rejected = true;
          sendHelloError(conn, 'version-mismatch');
          return;
        }
        if (normalizeSecret(raw.secret) !== this._invite?.secret) {
          rejected = true;
          sendHelloError(conn, 'auth-failed');
          return;
        }
        const existingSlot = this._guests.get(conn.peer);
        if (!existingSlot && this._guests.size >= this._maxGuests) {
          rejected = true;
          this.emitSystem('room-full');
          sendHelloError(conn, 'room-full');
          return;
        }
        if (existingSlot) {
          // Same peerId reconnecting cleanly before old socket closed: evict stale slot first.
          this.removeGuest(conn.peer, false);
        }

        admitted = true;
        this.admitGuest(conn, raw.canRelay !== false);
        return;
      }

      if (!admitted) return;
      const slot = this._guests.get(conn.peer);
      if (!slot || slot.conn !== conn) return;
      this.handleHostDataMessage(slot, raw);
    });

    conn.on('close', () => {
      this._pendingConns.delete(conn);
      clearTimeout(timeout);
      const slot = this._guests.get(conn.peer);
      if (slot && slot.conn === conn) {
        this.removeGuest(conn.peer, true);
      }
    });
  }

  private admitGuest(conn: DataConnectionInstance, canRelay: boolean): void {
    const peerId = conn.peer;
    const label = `Guest ${++this._guestSeq}`;
    const now = this.nowMs();

    const slot: GuestSlot = {
      peerId,
      label,
      conn,
      metrics: {
        peerId,
        canRelay,
        probeUpKbps: 0,
        upKbps: null,
        rxKbps: 0,
        rttMs: 50,
        lossPct: 0,
        frozenMs: 0,
        joinedAt: now,
        stalled: false,
      },
      muted: false,
      voiceCall: null,
      probe: null,
      lastStatsAt: -Infinity,
      lastHeardAt: now,
      pendingPings: new Map(),
      lastRelayReportKey: '',
      healthyOnParent: false,
    };

    this._guests.set(peerId, slot);
    if (this._guests.size === 1) {
      this.startHostPingLoop();
    }
    conn.peerConnection?.addEventListener?.('iceconnectionstatechange', () => {
      const ice = conn.peerConnection?.iceConnectionState;
      if ((ice === 'failed' || ice === 'closed') && this._guests.get(peerId) === slot) {
        closeSafe(conn);
        this.removeGuest(peerId, true);
      }
    });
    sendSafe(conn, makeHostHello(this._peer!.id, this._maxGuests));

    if (this._state === 'connecting') this.setState('connected');
    this.emitSystem('joined', peerId, label);
    this.broadcastToGuests(makeCtrlPeerEvent('peer-joined', peerId, label), peerId);

    // Kick off bounded 1s upload probe; admission and immediate video placement do not block on it.
    const probeId = generateSecret().slice(0, 16);
    slot.probe = new HostProbeSession(
      probeId,
      (upKbps) => {
        if (this._destroyed || this._guests.get(peerId) !== slot) return;
        slot.probe = null;
        slot.metrics.probeUpKbps = upKbps;
        this.recomputeTopology();
      },
      () => this.nowMs(),
      PROBE_TIMEOUT_MS,
    );
    sendSafe(conn, makeProbeStart(probeId, PROBE_MAX_BYTES, PROBE_DURATION_MS));

    // Place in binary tree right away (starts streaming immediately if video is live).
    this.recomputeTopology();
    this.emitPlayback(conn);

    // If Host voice is already active, bring the new guest into the mix-minus star.
    if (this._voiceActive && this._mixer) {
      this.startHostVoiceCall(slot);
    }
  }

  private removeGuest(peerId: string, notify: boolean, skipRecompute = false): void {
    const slot = this._guests.get(peerId);
    if (!slot) return;
    this._guests.delete(peerId);

    slot.probe?.cancel();
    slot.probe = null;

    const voice = slot.voiceCall;
    slot.voiceCall = null;
    closeSafe(voice);
    this._mixer?.removeGuest(peerId);

    const video = this._hostVideoCalls.get(peerId);
    if (video) {
      this._hostVideoCalls.delete(peerId);
      closeSafe(video);
    }

    if (!notify) {
      // Slot replacement (same peerId reconnecting): close stale socket and keep room media/voice alive.
      closeSafe(slot.conn);
      this.recomputeRemoteMuted();
      return;
    }

    this.recomputeRemoteMuted();

    if (!this._destroyed) {
      this.emitSystem('left', peerId, slot.label);
      this.broadcastToGuests(makeCtrlPeerEvent('peer-left', peerId, slot.label));
    }

    if (this._guests.size === 0) {
      this.stopHostPingLoop();
      if (!skipRecompute) this.recomputeTopology();
      this.closeHostActiveCalls();
      if (this._video?.element) {
        this._playing = false;
        this._video.element.pause();
      }
      if (!this._destroyed) {
        this.setState('connecting');
      }
      return;
    }

    // Other guests remain live: immediately reparent any orphans without pausing playback.
    if (!skipRecompute) this.recomputeTopology();
    this.updateMediaState();
  }

  private startHostPingLoop(): void {
    if (this._pingTimer !== undefined) clearInterval(this._pingTimer);
    this._pingTimer = setInterval(() => {
      if (this._destroyed || this._role !== 'host') return;
      const seq = ++this._pingSeq;
      const now = this.nowMs();
      const timedOut: GuestSlot[] = [];
      for (const slot of this._guests.values()) {
        if (now - slot.lastHeardAt >= PEER_LIVENESS_TIMEOUT_MS) {
          timedOut.push(slot);
          continue;
        }
        slot.pendingPings.set(seq, now);
        if (slot.pendingPings.size > 8) {
          const oldest = slot.pendingPings.keys().next().value;
          if (oldest !== undefined) slot.pendingPings.delete(oldest);
        }
        sendSafe(slot.conn, makePing(seq, now));
      }
      for (const slot of timedOut) {
        if (this._guests.get(slot.peerId) !== slot) continue;
        closeSafe(slot.conn);
        this.removeGuest(slot.peerId, true);
      }
    }, PING_INTERVAL_MS);
  }

  private stopHostPingLoop(): void {
    if (this._pingTimer !== undefined) {
      clearInterval(this._pingTimer);
      this._pingTimer = undefined;
    }
  }

  private recomputeTopology(forceBroadcast = false): void {
    if (this._destroyed || this._role !== 'host' || !this._planner || !this._peer) return;
    const hostId = this._peer.id;
    const videoLive = Boolean(this._video && this._playing);
    const metricsList = [...this._guests.values()].map((s) => ({ ...s.metrics }));
    const plan = planTopology(this._planner, metricsList, this.nowMs());

    // Strict fan-out <= 2: reject guests that cannot connect to any Tier-1 relay once Host slots are full.
    if (plan.unplaceable.length > 0) {
      for (const peerId of plan.unplaceable) {
        const slot = this._guests.get(peerId);
        if (!slot) continue;
        sendSafe(slot.conn, makeCtrlKicked('relay-unavailable'));
        const connToClose = slot.conn;
        this.removeGuest(peerId, true, true);
        setTimeout(() => closeSafe(connToClose), HELLO_ERROR_CLOSE_MS);
      }
    }

    if (!plan.changed && plan.unplaceable.length === 0 && !forceBroadcast) {
      // Still ensure direct host video calls exist if playing was just started.
      if (videoLive) this.syncHostDirectVideoCalls(plan.childrenByNode[hostId] ?? []);
      return;
    }

    const epoch = plan.changed ? plan.nextState.epoch : plan.nextState.epoch + 1;
    this._planner = plan.changed ? plan.nextState : { ...plan.nextState, epoch };
    for (const movedId of plan.movedPeers) {
      const movedSlot = this._guests.get(movedId);
      if (movedSlot) movedSlot.healthyOnParent = false;
    }

    // Mint fresh per-edge 128-bit relay tokens for this epoch.
    this._edgeTokens.clear();
    for (const [childId, parentId] of Object.entries(plan.parents)) {
      this._edgeTokens.set(blockKey(parentId, childId), { epoch, token: generateSecret() });
    }

    this.setTopologySnapshot({
      epoch,
      parents: { ...plan.parents },
      guestCount: this._guests.size,
    });

    // Deliver topology to Tier-2 leaves FIRST, then Tier-1 relays, so children hold the new
    // (epoch, parentId, token) before their Tier-1 parent dials them.
    const tier2Ids: string[] = [];
    const tier1Ids: string[] = [];
    for (const [peerId, parentId] of Object.entries(plan.parents)) {
      if (parentId === hostId) tier1Ids.push(peerId);
      else tier2Ids.push(peerId);
    }

    for (const peerId of [...tier2Ids, ...tier1Ids]) {
      const slot = this._guests.get(peerId);
      if (!slot) continue;
      const parentId = plan.parents[peerId];
      const parentEdge = this._edgeTokens.get(blockKey(parentId, peerId));
      if (!parentEdge) continue;
      const childIds = plan.childrenByNode[peerId] ?? [];
      const children: TopologyChild[] = childIds.map((cid) => ({
        peerId: cid,
        token: this._edgeTokens.get(blockKey(peerId, cid))!.token,
      }));
      sendSafe(slot.conn, makeTopology(epoch, parentId, parentEdge.token, children, videoLive));
    }

    this.syncHostDirectVideoCalls(plan.childrenByNode[hostId] ?? []);
  }

  private syncHostDirectVideoCalls(directChildren: readonly string[]): void {
    if (!this._peer || this._role !== 'host') return;
    const hostId = this._peer.id;
    const desired = new Set(directChildren);

    // Close Host->Guest calls for guests that moved to Tier-2 (with make-before-break grace) or left (immediately).
    for (const [peerId, call] of [...this._hostVideoCalls.entries()]) {
      if (!desired.has(peerId)) {
        this._hostVideoCalls.delete(peerId);
        if (this._guests.has(peerId)) {
          setTimeout(() => closeSafe(call), MAKE_BEFORE_BREAK_CLOSE_MS);
        } else {
          closeSafe(call);
        }
      }
    }

    if (!this._video || !this._playing || !this._planner) return;

    // Dial new direct children (strictly <= 2); keep already-active Host->Tier-1 calls alive (zero flicker).
    const epoch = this._planner.epoch;
    for (const peerId of directChildren) {
      if (this._hostVideoCalls.has(peerId)) continue;
      const edge = this._edgeTokens.get(blockKey(hostId, peerId));
      if (!edge) continue;
      const call = this._peer.call(peerId, this._video.captureStream(), {
        metadata: { type: 'video', epoch, token: edge.token },
      });
      this._hostVideoCalls.set(peerId, call);
      call.on('close', () => {
        if (this._hostVideoCalls.get(peerId) === call) {
          this._hostVideoCalls.delete(peerId);
        }
      });
      this.setState('live');
      this.applyBitrateToCall(call);
      call.peerConnection?.addEventListener?.('signalingstatechange', () => {
        if (call.peerConnection?.signalingState === 'stable') this.applyBitrateToCall(call);
      });
    }
  }

  private broadcastToGuests(msg: unknown, excludePeerId?: string): void {
    for (const [peerId, slot] of this._guests.entries()) {
      if (peerId === excludePeerId) continue;
      sendSafe(slot.conn, msg);
    }
  }

  private recomputeRemoteMuted(): void {
    let allMuted = this._guests.size > 0;
    for (const slot of this._guests.values()) {
      if (!slot.muted) {
        allMuted = false;
        break;
      }
    }
    this.setRemoteMuted(allMuted);
  }

  /** Append to `_messages` while capping history at `MAX_MESSAGES`. */
  private appendMessage(message: Message): void {
    const next = [...this._messages, message];
    this._messages = next.length > MAX_MESSAGES ? next.slice(next.length - MAX_MESSAGES) : next;
  }

  /** Host side: send current playback state to one guest or all connected guests. */
  private emitPlayback(target?: DataConnectionInstance): void {
    if (this._role !== 'host' || !this._video) return;
    const msg = makeCtrlPlayback(
      this._playing,
      this.currentTime,
      this.duration,
      this._playbackRate,
    );
    if (target) sendSafe(target, msg);
    else this.broadcastToGuests(msg);
  }

  // ── Host data message dispatch ───────────────────────────────────────────

  private handleHostDataMessage(slot: GuestSlot, raw: unknown): void {
    slot.lastHeardAt = this.nowMs();
    if (isProbeChunk(raw)) {
      slot.probe?.recordChunk(raw.probeId, raw.payload.length);
      return;
    }
    if (isProbeDone(raw)) {
      slot.probe?.complete(raw.probeId);
      return;
    }
    if (isPong(raw)) {
      const sentAt = slot.pendingPings.get(raw.seq);
      if (sentAt !== undefined) {
        slot.pendingPings.delete(raw.seq);
        slot.metrics.rttMs = Math.max(0, this.nowMs() - sentAt);
      }
      return;
    }
    if (isPing(raw)) {
      sendSafe(slot.conn, makePong(raw.seq, raw.ts));
      return;
    }
    if (isStats(raw)) {
      const now = this.nowMs();
      // Per-peer rate limit protects Host event loop from stats spam (C8).
      if (now - slot.lastStatsAt < STATS_MIN_INTERVAL_MS) return;
      slot.lastStatsAt = now;
      if (raw.rttMs > 0) slot.metrics.rttMs = raw.rttMs;
      slot.metrics.lossPct = raw.lossPct;
      slot.metrics.rxKbps = raw.rxKbps;
      if (raw.upKbps > 0) slot.metrics.upKbps = raw.upKbps;
      slot.metrics.frozenMs = this._playing ? raw.frozenMs : 0;
      const isStalled =
        this._playing && (raw.frozenMs >= STALL_FROZEN_MS || raw.lossPct >= STALL_LOSS_PCT);
      slot.metrics.stalled = isStalled;
      if (this._playing && !isStalled) slot.healthyOnParent = true;
      this.recomputeTopology();
      return;
    }
    if (isRelayStatus(raw)) {
      if (!this._planner || raw.epoch !== this._planner.epoch) return;
      const dedupKey = `${raw.epoch}:${raw.role}:${raw.peerId}:${raw.state}`;
      if (slot.lastRelayReportKey === dedupKey) return;
      slot.lastRelayReportKey = dedupKey;

      if (raw.state === 'failed' || raw.state === 'stalled') {
        const parentId = raw.role === 'child' ? raw.peerId : slot.peerId;
        const childId = raw.role === 'child' ? slot.peerId : raw.peerId;
        const hostId = this._peer?.id;
        const isCurrentEdge =
          Object.prototype.hasOwnProperty.call(this._planner.parents, childId) &&
          this._planner.parents[childId] === parentId;
        if (parentId !== hostId && isCurrentEdge) {
          if (raw.state === 'failed') {
            this._planner = markPairBlocked(this._planner, parentId, childId, this.nowMs());
            this.recomputeTopology();
          } else if (
            raw.state === 'stalled' &&
            this._playing &&
            raw.role === 'child' &&
            slot.healthyOnParent
          ) {
            slot.healthyOnParent = false;
            const parentSlot = this._guests.get(parentId);
            if (parentSlot) {
              parentSlot.metrics.stalled = true;
              this.recomputeTopology();
            }
          }
        }
      }
      return;
    }
    if (isCtrlMicMuted(raw)) {
      slot.muted = raw.value;
      this.recomputeRemoteMuted();
      // Relay mute state with authoritative peerId to other guests.
      this.broadcastToGuests(makeCtrlMicMuted(raw.value, slot.peerId), slot.peerId);
      return;
    }

    const chat = chatWireToStore(raw);
    if (chat) {
      // Authoritative sender attribution + Host-sequenced broadcast to ALL guests (canonical total order).
      chat.from = 'guest';
      chat.fromPeerId = slot.peerId;
      chat.senderLabel = slot.label;
      chat.text = truncateChatText(chat.text);
      this.appendMessage(chat);
      this.emitter.emit('chat', chat);
      this.broadcastToGuests(chatStoreToWire(chat));
    }
  }

  // ── Guest data message dispatch & relay execution ────────────────────────

  private handleGuestDataMessage(raw: unknown): void {
    if (isPing(raw)) {
      sendSafe(this._conn, makePong(raw.seq, raw.ts));
      return;
    }
    if (isProbeStart(raw)) {
      this._cancelProbe?.();
      if (this._conn) {
        this._cancelProbe = runUploadProbe(this._conn, {
          probeId: raw.probeId,
          maxBytes: raw.maxBytes,
          durationMs: raw.durationMs,
          now: () => this.nowMs(),
        });
      }
      return;
    }
    if (isTopology(raw)) {
      this.handleGuestTopology(raw);
      return;
    }
    if (isCtrlMicMuted(raw)) {
      if (raw.peerId === undefined || raw.peerId === this._guestInvite?.id) {
        this.setRemoteMuted(raw.value);
      }
      return;
    }
    if (isCtrlVideoStopped(raw)) {
      if (!this._destroyed) {
        this.clearGuestVideoPipeline();
        this.updateMediaState();
        this.emitter.emit('stream', { kind: 'video', stream: null });
      }
      return;
    }
    if (isCtrlPlayback(raw)) {
      if (!this._destroyed) {
        this.emitter.emit('playback', {
          playing: raw.playing,
          currentTimeMs: raw.currentTimeMs,
          durationMs: raw.durationMs ?? Number.NaN,
          playbackRate: raw.playbackRate,
        });
      }
      return;
    }
    if (isCtrlPeerEvent(raw)) {
      this.emitSystem(raw.op === 'peer-joined' ? 'joined' : 'left', raw.peerId, raw.label);
      return;
    }
    if (isCtrlKicked(raw)) {
      this.handleGuestKicked(raw.reason);
      return;
    }

    const chat = chatWireToStore(raw);
    if (chat) {
      chat.text = truncateChatText(chat.text);
      this.appendMessage(chat);
      this.emitter.emit('chat', chat);
    }
  }

  private handleGuestKicked(reason: 'relay-unavailable'): void {
    if (this._destroyed) return;
    this.stopGuestTimers();
    this._cancelProbe?.();
    this._cancelProbe = null;
    const hadVideo = this._activeVideoCall !== null;
    this.clearGuestVideoPipeline();
    const voice = this._voiceCall;
    this._voiceCall = null;
    closeSafe(voice);
    // Detach _conn before closing so the close handler does not start reconnectLoop().
    const conn = this._conn;
    this._conn = null;
    closeSafe(conn);
    if (hadVideo) this.emitter.emit('stream', { kind: 'video', stream: null });
    this.emitter.emit(
      'error',
      errorInfo(
        reason,
        'Could not connect to a peer relay (strict NAT). Try again when a direct slot opens.',
      ),
    );
    this.setState('failed');
    this._peer?.destroy();
    this._peer = null;
  }

  private handleGuestTopology(msg: TopologyMessage): void {
    // Monotonic epoch fencing: strictly ignore duplicate or older topology orders.
    if (msg.epoch <= this._currentEpoch) return;

    const prevParentId = this._expectedParentId;
    this._currentEpoch = msg.epoch;
    this._expectedParentId = msg.parentId;
    this._expectedParentToken = msg.parentToken;
    this._desiredChildren = msg.children;

    const myId = this._peer?.id;
    const parents: Record<string, string> = {};
    if (myId) parents[myId] = msg.parentId;
    for (const c of msg.children) {
      if (myId) parents[c.peerId] = myId;
    }
    this.setTopologySnapshot({ epoch: msg.epoch, parents, guestCount: 1 });

    // Reconcile any early incoming calls stashed while waiting for this topology frame.
    let matchedStashed: StashedCall | null = null;
    for (const [key, entry] of [...this._stashedCalls.entries()]) {
      if (entry.epoch < this._currentEpoch) {
        clearTimeout(entry.timer);
        this._stashedCalls.delete(key);
        entry.call.close();
      } else if (entry.epoch === this._currentEpoch) {
        clearTimeout(entry.timer);
        this._stashedCalls.delete(key);
        if (
          !matchedStashed &&
          entry.call.peer === this._expectedParentId &&
          entry.token === this._expectedParentToken
        ) {
          matchedStashed = entry;
        } else {
          entry.call.close();
        }
      }
    }

    if (matchedStashed) {
      this.acceptAuthorizedVideoCall(matchedStashed.call, matchedStashed.epoch);
    } else {
      // Cancel any stale pending call from a now-outdated parent/epoch.
      if (this._pendingVideoCall && this._pendingVideoCall.peer !== this._expectedParentId) {
        const stale = this._pendingVideoCall;
        this._pendingVideoCall = null;
        stale.close();
      }

      const hostId = this._guestInvite?.id;
      const parentChanged = prevParentId !== null && prevParentId !== this._expectedParentId;
      const expectingRelay = this._expectedParentId !== hostId;

      if (this._activeVideoCall && this._activeVideoCall.peer === this._expectedParentId) {
        // Same parent already streaming: keep it uninterrupted (zero flicker) and reset freeze clock on resume.
        this.clearPendingAttachTimer();
        if (msg.videoLive) this._lastFrameAt = this.nowMs();
      } else if (msg.videoLive && (expectingRelay || (parentChanged && this._activeVideoCall !== null))) {
        // Make-before-break: keep old _activeVideoCall playing while awaiting new parent within 2.5s.
        this.armPendingAttachTimer(this._currentEpoch, this._expectedParentId);
      } else {
        this.clearPendingAttachTimer();
      }
    }

    this.syncGuestChildRelays();
  }

  private armPendingAttachTimer(epoch: number, parentId: string): void {
    if (this._pendingAttachTimer !== undefined && this._pendingAttachParentId === parentId) {
      // Same parent still pending: update epoch without resetting the attach deadline (prevents livelock).
      this._pendingAttachEpoch = epoch;
      return;
    }
    this.clearPendingAttachTimer();
    this._pendingAttachParentId = parentId;
    this._pendingAttachEpoch = epoch;
    this._pendingAttachTimer = setTimeout(() => {
      const reportedEpoch = this._pendingAttachEpoch;
      const reportedParent = this._pendingAttachParentId;
      this._pendingAttachTimer = undefined;
      this._pendingAttachParentId = null;
      if (
        this._destroyed ||
        !reportedParent ||
        reportedParent !== this._expectedParentId ||
        reportedEpoch !== this._currentEpoch
      ) {
        return;
      }
      if (this._activeVideoCall?.peer === reportedParent) return;
      sendSafe(
        this._conn,
        makeRelayStatus(reportedEpoch, 'child', reportedParent, 'failed', 'attach-timeout'),
      );
    }, RELAY_ATTACH_TIMEOUT_MS);
  }

  private clearPendingAttachTimer(): void {
    if (this._pendingAttachTimer !== undefined) {
      clearTimeout(this._pendingAttachTimer);
      this._pendingAttachTimer = undefined;
    }
    this._pendingAttachParentId = null;
    this._pendingAttachEpoch = 0;
  }

  private syncGuestChildRelays(): void {
    if (this._destroyed || this._role !== 'guest' || !this._peer) return;
    const desiredMap = new Map(this._desiredChildren.map((c) => [c.peerId, c.token]));

    // Close removed child relays after a brief grace window so child's make-before-break swap lands cleanly.
    for (const [childId, entry] of [...this._childVideoCalls.entries()]) {
      if (!desiredMap.has(childId)) {
        this._childVideoCalls.delete(childId);
        setTimeout(() => closeSafe(entry.call), MAKE_BEFORE_BREAK_CLOSE_MS);
      }
    }

    const stream = this._receivedVideoStream;
    if (!stream) return;

    // Dial new children (or redial if the upstream MediaStream changed); keep unchanged healthy child relays alive.
    const epoch = this._currentEpoch;
    for (const [childId, token] of desiredMap.entries()) {
      const existing = this._childVideoCalls.get(childId);
      if (existing && existing.stream === stream) {
        existing.epoch = epoch;
        continue;
      }
      if (existing) {
        this._childVideoCalls.delete(childId);
        setTimeout(() => closeSafe(existing.call), MAKE_BEFORE_BREAK_CLOSE_MS);
      }
      const call = this._peer.call(childId, stream, {
        metadata: { type: 'video', epoch, token },
      });
      const entry = { call, epoch, stream };
      this._childVideoCalls.set(childId, entry);
      this.applyBitrateToCall(call);
      call.peerConnection?.addEventListener?.('signalingstatechange', () => {
        if (call.peerConnection?.signalingState === 'stable') this.applyBitrateToCall(call);
      });
      call.on('close', () => {
        const cur = this._childVideoCalls.get(childId);
        if (cur?.call === call) {
          this._childVideoCalls.delete(childId);
          if (!this._destroyed && this._desiredChildren.some((c) => c.peerId === childId)) {
            sendSafe(
              this._conn,
              makeRelayStatus(this._currentEpoch, 'parent', childId, 'failed', 'child-closed'),
            );
          }
        }
      });
      call.on('error', () => {
        const cur = this._childVideoCalls.get(childId);
        if (cur?.call === call) {
          this._childVideoCalls.delete(childId);
          if (!this._destroyed && this._desiredChildren.some((c) => c.peerId === childId)) {
            sendSafe(
              this._conn,
              makeRelayStatus(this._currentEpoch, 'parent', childId, 'failed', 'call-error'),
            );
          }
        }
      });
    }
  }

  private startGuestStatsLoop(): void {
    if (this._statsTimer !== undefined) clearInterval(this._statsTimer);
    this._lastStatsPollAt = this.nowMs();
    this._statsTimer = setInterval(() => {
      void this.collectAndSendGuestStats();
    }, STATS_INTERVAL_MS);
  }

  private async collectAndSendGuestStats(): Promise<void> {
    if (this._destroyed || this._role !== 'guest' || !this._conn || this._conn.open === false) {
      return;
    }
    const now = this.nowMs();
    const dtSec = Math.max(0.1, (now - this._lastStatsPollAt) / 1000);
    this._lastStatsPollAt = now;

    const rxPc = this._activeVideoCall?.peerConnection;
    const rxPromise =
      rxPc && typeof rxPc.getStats === 'function'
        ? Promise.resolve(rxPc.getStats()).catch(() => null)
        : Promise.resolve(null);
    const childPromises = [...this._childVideoCalls.values()].map(({ call }) => {
      const pc = call.peerConnection;
      return pc && typeof pc.getStats === 'function'
        ? Promise.resolve(pc.getStats()).catch(() => null)
        : Promise.resolve(null);
    });
    const [rxReport, ...childReports] = await Promise.all([rxPromise, ...childPromises]);
    if (this._destroyed || !this._conn) return;

    let rttMs = 0;
    let lossPct = 0;
    let rxKbps = 0;
    let upKbps = 0;
    let frozenMs = 0;

    if (rxReport) {
      let packetsLost = 0;
      let packetsReceived = 0;
      let bytesReceived = 0;
      let framesDecoded = this._lastFramesDecoded;
      rxReport.forEach((stat: Record<string, unknown>) => {
        if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
          if (typeof stat.packetsLost === 'number') packetsLost += Math.max(0, stat.packetsLost);
          if (typeof stat.packetsReceived === 'number') packetsReceived += stat.packetsReceived;
          if (typeof stat.bytesReceived === 'number') bytesReceived += stat.bytesReceived;
          if (typeof stat.framesDecoded === 'number') framesDecoded = stat.framesDecoded;
        }
        if (stat.type === 'candidate-pair' && stat.state === 'succeeded') {
          if (typeof stat.currentRoundTripTime === 'number') {
            rttMs = Math.round(stat.currentRoundTripTime * 1000);
          }
        }
      });
      // Compute packet loss over this polling interval (not cumulative connection lifetime).
      const countersReset =
        packetsLost < this._lastPacketsLost || packetsReceived < this._lastPacketsReceived;
      const dLost = countersReset ? packetsLost : packetsLost - this._lastPacketsLost;
      const dRecv = countersReset ? packetsReceived : packetsReceived - this._lastPacketsReceived;
      this._lastPacketsLost = packetsLost;
      this._lastPacketsReceived = packetsReceived;
      const totalDeltaPkts = dLost + dRecv;
      if (totalDeltaPkts > 0) lossPct = Math.min(100, (dLost / totalDeltaPkts) * 100);

      if (bytesReceived >= this._lastRxBytes) {
        rxKbps = Math.round(((bytesReceived - this._lastRxBytes) * 8) / (dtSec * 1000));
      }
      this._lastRxBytes = bytesReceived;
      if (framesDecoded === this._lastFramesDecoded && this._activeVideoCall) {
        frozenMs = Math.max(0, now - this._lastFrameAt);
      } else {
        this._lastFrameAt = now;
        this._lastFramesDecoded = framesDecoded;
      }
    }

    // Measure outgoing relay upload across active child calls if relaying.
    let txBytes = 0;
    let availOutBps = 0;
    for (const report of childReports) {
      if (!report) continue;
      report.forEach((stat: Record<string, unknown>) => {
        if (stat.type === 'outbound-rtp' && stat.kind === 'video' && typeof stat.bytesSent === 'number') {
          txBytes += stat.bytesSent;
        }
        if (
          stat.type === 'candidate-pair' &&
          stat.state === 'succeeded' &&
          typeof stat.availableOutgoingBitrate === 'number'
        ) {
          availOutBps = Math.max(availOutBps, stat.availableOutgoingBitrate);
        }
      });
    }
    if (availOutBps > 0) {
      upKbps = Math.round(availOutBps / 1000);
    } else if (txBytes > this._lastTxBytes) {
      upKbps = Math.round(((txBytes - this._lastTxBytes) * 8) / (dtSec * 1000));
    }
    this._lastTxBytes = txBytes;

    sendSafe(
      this._conn,
      makeStats({
        epoch: this._currentEpoch,
        rttMs,
        lossPct,
        rxKbps,
        upKbps,
        frozenMs,
      }),
    );

    if (
      this._activeVideoCall !== null &&
      (frozenMs >= STALL_FROZEN_MS || lossPct >= STALL_LOSS_PCT) &&
      this._expectedParentId &&
      this._expectedParentId !== this._guestInvite?.id
    ) {
      sendSafe(
        this._conn,
        makeRelayStatus(this._currentEpoch, 'child', this._expectedParentId, 'stalled', 'media-stall'),
      );
    }
  }

  // ── Incoming media calls ─────────────────────────────────────────────────

  private handleIncomingCall(call: MediaConnectionInstance): void {
    if (this._role !== 'guest' || (this._state !== 'connected' && this._state !== 'live')) {
      call.close();
      return;
    }
    const metaType = (call.metadata as { type?: unknown } | undefined)?.type;
    if (metaType === 'voice') {
      // Voice is always Star from the authenticated Host only.
      if (call.peer !== this._guestInvite?.id) {
        call.close();
        return;
      }
      this.handleIncomingVoice(call);
    } else if (metaType === 'video') {
      this.handleIncomingVideo(call);
    } else {
      call.close();
    }
  }

  private handleIncomingVoice(call: MediaConnectionInstance): void {
    if (this._voiceCall) {
      call.close();
      return;
    }
    this._voiceCall = call;
    call.on('stream', (remote) => {
      this.emitter.emit('stream', { kind: 'voice', stream: remote });
      this.setState('live');
    });
    call.on('close', () => {
      if (this._voiceCall === call) {
        this._voiceCall = null;
        this.updateMediaState();
      }
    });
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

  private handleIncomingVideo(call: MediaConnectionInstance): void {
    const meta = parseVideoCallMeta(call);
    if (!meta) {
      call.close();
      return;
    }
    // Reject stale epoch calls immediately.
    if (meta.epoch < this._currentEpoch) {
      call.close();
      return;
    }
    // Media call beat the DataChannel topology frame: stash briefly until topology arrives.
    if (meta.epoch > this._currentEpoch) {
      if (this._stashedCalls.size >= MAX_STASHED_CALLS) {
        call.close();
        return;
      }
      const key = `${call.peer}:${meta.epoch}:${generateSecret().slice(0, 8)}`;
      const timer = setTimeout(() => {
        const entry = this._stashedCalls.get(key);
        if (!entry) return;
        this._stashedCalls.delete(key);
        entry.call.close();
      }, EARLY_CALL_STASH_MS);
      this._stashedCalls.set(key, { call, epoch: meta.epoch, token: meta.token, timer });
      call.on('close', () => {
        const entry = this._stashedCalls.get(key);
        if (entry) {
          clearTimeout(entry.timer);
          this._stashedCalls.delete(key);
        }
      });
      return;
    }

    // Exact match required: expected parent AND Host-minted per-edge relayToken.
    if (call.peer !== this._expectedParentId || meta.token !== this._expectedParentToken) {
      call.close();
      return;
    }

    this.acceptAuthorizedVideoCall(call, meta.epoch);
  }

  private acceptAuthorizedVideoCall(call: MediaConnectionInstance, epoch: number): void {
    if (this._pendingVideoCall && this._pendingVideoCall !== call) {
      const prevPending = this._pendingVideoCall;
      this._pendingVideoCall = null;
      prevPending.close();
    }
    this._pendingVideoCall = call;

    call.on('stream', (remote) => {
      if (
        this._destroyed ||
        epoch < this._currentEpoch ||
        (this._pendingVideoCall !== call && this._activeVideoCall !== call)
      ) {
        call.close();
        return;
      }
      this.clearPendingAttachTimer();
      // Make-before-break: swap active call only once the new stream is live.
      const previous = this._activeVideoCall;
      this._activeVideoCall = call;
      if (this._pendingVideoCall === call) this._pendingVideoCall = null;
      if (previous && previous !== call) closeSafe(previous);

      this._receivedVideoStream = remote;
      this._lastFramesDecoded = 0;
      this._lastRxBytes = 0;
      this._lastPacketsLost = 0;
      this._lastPacketsReceived = 0;
      this._lastFrameAt = this.nowMs();
      this.emitter.emit('stream', { kind: 'video', stream: remote });
      this.setState('live');
      sendSafe(this._conn, makeRelayStatus(this._currentEpoch, 'child', call.peer, 'ready'));
      this.syncGuestChildRelays();
    });

    call.on('close', () => {
      const wasActive = this._activeVideoCall === call;
      const wasPending = this._pendingVideoCall === call;
      if (wasPending) this._pendingVideoCall = null;
      if (wasActive) {
        this._activeVideoCall = null;
        this._receivedVideoStream = null;
        // Only tear down outbound child relays if our CURRENT expected parent died (not an old parent closing mid-swap).
        if (call.peer === this._expectedParentId) {
          this.closeGuestChildRelays();
        }
        if (!this._destroyed) {
          this.updateMediaState();
          this.emitter.emit('stream', { kind: 'video', stream: null });
        }
      }
      if (
        !this._destroyed &&
        (wasActive || wasPending) &&
        call.peer === this._expectedParentId &&
        call.peer !== this._guestInvite?.id &&
        epoch === this._currentEpoch
      ) {
        sendSafe(this._conn, makeRelayStatus(this._currentEpoch, 'child', call.peer, 'failed', 'parent-closed'));
      }
    });

    call.on('error', () => {
      if (this._pendingVideoCall === call) this._pendingVideoCall = null;
      if (
        !this._destroyed &&
        call.peer === this._expectedParentId &&
        call.peer !== this._guestInvite?.id &&
        epoch === this._currentEpoch
      ) {
        sendSafe(this._conn, makeRelayStatus(this._currentEpoch, 'child', call.peer, 'failed', 'call-error'));
      }
    });

    call.peerConnection?.addEventListener?.('iceconnectionstatechange', () => {
      const ice = call.peerConnection?.iceConnectionState;
      if (
        (ice === 'failed' || ice === 'closed') &&
        !this._destroyed &&
        (this._activeVideoCall === call || this._pendingVideoCall === call) &&
        call.peer === this._expectedParentId &&
        call.peer !== this._guestInvite?.id &&
        epoch === this._currentEpoch
      ) {
        sendSafe(this._conn, makeRelayStatus(this._currentEpoch, 'child', call.peer, 'failed', 'ice-failed'));
      }
    });

    call.answer(emptyStream());
  }

  private closeGuestChildRelays(): void {
    for (const { call } of this._childVideoCalls.values()) closeSafe(call);
    this._childVideoCalls.clear();
  }

  private clearStashedCalls(): void {
    for (const entry of this._stashedCalls.values()) {
      clearTimeout(entry.timer);
      closeSafe(entry.call);
    }
    this._stashedCalls.clear();
  }

  private clearGuestVideoPipeline(): void {
    this.clearPendingAttachTimer();
    this.clearStashedCalls();
    const pending = this._pendingVideoCall;
    this._pendingVideoCall = null;
    closeSafe(pending);
    const active = this._activeVideoCall;
    this._activeVideoCall = null;
    closeSafe(active);
    this._receivedVideoStream = null;
    this._lastFramesDecoded = 0;
    this._lastRxBytes = 0;
    this._lastPacketsLost = 0;
    this._lastPacketsReceived = 0;
    this._lastFrameAt = 0;
    this.closeGuestChildRelays();
  }

  // ── Media & voice helpers ────────────────────────────────────────────────

  private setRemoteMuted(next: boolean): void {
    if (this._remoteMuted === next) return;
    this._remoteMuted = next;
    this.emitter.emit('remoteMuted', next);
  }

  private emitSystem(event: SystemMessage['event'], peerId?: string, senderLabel?: string): void {
    const message: SystemMessage = {
      id: crypto.randomUUID(),
      kind: 'system',
      event,
      ts: this.nowMs(),
    };
    if (peerId !== undefined) message.peerId = peerId;
    if (senderLabel !== undefined) message.senderLabel = senderLabel;
    this.appendMessage(message);
    this.emitter.emit('system', message);
  }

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

  private async acquireMic(): Promise<MediaStream> {
    try {
      return await this.ensureMic();
    } catch {
      throw errorInfo('media-error', 'Microphone access denied');
    }
  }

  private startHostVoiceCall(slot: GuestSlot): void {
    if (!this._peer || !this._mixer || slot.voiceCall) return;
    const outbound = this._mixer.addGuest(slot.peerId);
    const call = this._peer.call(slot.peerId, outbound, { metadata: { type: 'voice' } });
    slot.voiceCall = call;
    call.on('stream', (remote) => {
      if (this._destroyed || slot.voiceCall !== call) return;
      this._mixer?.setGuestStream(slot.peerId, remote);
      if (!this._hostVoiceOutputEmitted && this._mixer) {
        this._hostVoiceOutputEmitted = true;
        this.emitter.emit('stream', { kind: 'voice', stream: this._mixer.getHostOutputStream() });
      }
      this.setState('live');
    });
    call.on('close', () => {
      if (slot.voiceCall === call) {
        slot.voiceCall = null;
        this._mixer?.setGuestStream(slot.peerId, null);
        this.updateMediaState();
      }
    });
  }

  private applyBitrateToCall(call: MediaConnectionInstance): void {
    const pc = call.peerConnection;
    if (!pc) return;
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (!sender) return;
    const maxBitrate = QUALITY_BITRATE_MBPS[this._quality] * 1_000_000;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = maxBitrate;
      (params as { degradationPreference?: string }).degradationPreference = this._video?.element
        ? 'maintain-framerate'
        : 'maintain-resolution';
      Promise.resolve(sender.setParameters(params)).catch(() => {});
    } catch {
      // feature-detect: Firefox limits setParameters; ignore.
    }
  }

  private applyBitrateAll(): void {
    for (const call of this._hostVideoCalls.values()) {
      this.applyBitrateToCall(call);
    }
  }

  private closeHostVideoCalls(notifyGuests = false): void {
    const hadCalls = this._hostVideoCalls.size > 0;
    for (const call of this._hostVideoCalls.values()) closeSafe(call);
    this._hostVideoCalls.clear();
    if (notifyGuests && (hadCalls || this._guests.size > 0) && this._role === 'host') {
      this.broadcastToGuests(makeCtrlVideoStopped());
    }
  }

  private closeHostActiveCalls(): void {
    for (const slot of this._guests.values()) {
      closeSafe(slot.voiceCall);
      slot.voiceCall = null;
    }
    this.closeHostVideoCalls(false);
    this._mixer?.destroy();
    this._mixer = null;
    this._voiceActive = false;
    this._hostVoiceOutputEmitted = false;
    this._lastStats = null;
  }

  private clearVideo(): void {
    this._loadSeq++;
    const hadVideo = this._video !== null || this._hostVideoCalls.size > 0;
    this.closeHostVideoCalls(true);
    this._video?.destroy?.();
    this._video = null;
    this._playing = false;
    this.updateMediaState();
    if (hadVideo) this.emitter.emit('stream', { kind: 'video', stream: null });
  }

  private updateMediaState(): void {
    if (this._state === 'failed' || this._state === 'ended') return;
    if (this._role === 'host') {
      const anyVoice = [...this._guests.values()].some((s) => s.voiceCall !== null);
      if (anyVoice || this._hostVideoCalls.size > 0) this.setState('live');
      else if (this._guests.size > 0) this.setState('connected');
      else this.setState('connecting');
      return;
    }
    if (this._voiceCall || this._activeVideoCall) this.setState('live');
    else if (this._role === 'guest' && this._state === 'live') this.setState('connected');
  }

  // ── Guest disconnect / reconnect ─────────────────────────────────────────

  private guestDisconnected(): void {
    if (this._role !== 'guest') return;
    if (this._state !== 'connected' && this._state !== 'live') return;
    this.setState('reconnecting');
    this.stopGuestTimers();
    this._cancelProbe?.();
    this._cancelProbe = null;
    const hadVideo = this._activeVideoCall !== null;
    this.clearGuestVideoPipeline();
    const voice = this._voiceCall;
    this._voiceCall = null;
    closeSafe(voice);
    this.setRemoteMuted(false);
    this._lastStats = null;
    if (hadVideo && !this._destroyed) {
      this.emitter.emit('stream', { kind: 'video', stream: null });
    }
    // Reset epoch so a fresh connection with the Host accepts new topology epochs cleanly.
    this._currentEpoch = 0;
    this._expectedParentId = null;
    this._expectedParentToken = null;
    this._desiredChildren = [];

    if (this._inFlight) return;
    const promise = this.track(() => this.reconnectLoop());
    promise.catch(() => {}); // background loop: avoid unhandled rejection if destroy() interrupts
    this._inFlight = promise;
  }

  private async reconnectLoop(): Promise<void> {
    const parsed = this._guestInvite;
    if (!parsed) return;
    for (let attempt = 0; attempt < JOIN_ATTEMPTS; attempt++) {
      if (this._destroyed || !this._peer) return;
      try {
        await this.guestAttempt(parsed);
        if (this._destroyed) return;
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
    this.emitSystem('left');
    this.setState('ended');
    this._peer?.destroy();
    this._peer = null;
  }

  private stopGuestTimers(): void {
    if (this._statsTimer !== undefined) {
      clearInterval(this._statsTimer);
      this._statsTimer = undefined;
    }
    this.clearPendingAttachTimer();
  }

  private failInitial(info: ErrorInfo): void {
    if (info.recoverable) {
      this.setState('idle');
      return;
    }
    this.setState('failed');
    this._peer?.destroy();
    this._peer = null;
    this._conn = null;
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._rejectInFlight?.(invalidState('destroyed'));
    this._rejectInFlight = null;
    this._inFlight = null;

    this.stopHostPingLoop();
    this.stopGuestTimers();
    this._cancelProbe?.();
    this._cancelProbe = null;

    for (const slot of this._guests.values()) {
      slot.probe?.cancel();
      closeSafe(slot.voiceCall);
      closeSafe(slot.conn);
    }
    this._guests.clear();
    this.closeHostVideoCalls(false);
    this._mixer?.destroy();
    this._mixer = null;
    this._voiceActive = false;

    this.clearGuestVideoPipeline();
    closeSafe(this._voiceCall);
    this._voiceCall = null;
    closeSafe(this._conn);
    this._conn = null;
    this._pendingConns.forEach((c) => closeSafe(c));
    this._pendingConns.clear();
    this._peer?.destroy();
    this._peer = null;

    this._video?.destroy?.();
    this._video = null;
    this._micStream?.getTracks().forEach((track) => track.stop());
    this._micStream = null;
    this._lastStats = null;

    if (this._role === 'host') {
      clearHostRecord();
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

  async loadVideo(source: File | MediaStream | null): Promise<void> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (source === null) {
      this.clearVideo();
      return;
    }
    const seq = ++this._loadSeq;
    const isLive = isMediaStream(source);
    const hadVideo = this._video !== null || this._hostVideoCalls.size > 0;
    const hadVideoCalls = this._hostVideoCalls.size > 0;
    this.closeHostVideoCalls(!isLive);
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
        if (isLive && hadVideoCalls) {
          this.broadcastToGuests(makeCtrlVideoStopped());
        }
        this.updateMediaState();
        if (hadVideo) this.emitter.emit('stream', { kind: 'video', stream: null });
      }
      throw errorInfo(
        'media-error',
        isLive ? 'Stream has no active tracks' : 'Cannot play this file',
      );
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
    if (isLive) this.recomputeTopology(true);
  }

  async loadSubtitles(file: File): Promise<void> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (!this._video) return;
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

  private clearGuestStallFlags(): void {
    for (const slot of this._guests.values()) {
      slot.metrics.stalled = false;
      slot.metrics.frozenMs = 0;
    }
  }

  play(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (!this._video) return;
    this._playing = true;
    this.clearGuestStallFlags();
    if (this._video.element) Promise.resolve(this._video.element.play()).catch(() => {});
    this.recomputeTopology(true);
    this.emitPlayback();
  }

  pause(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (!this._video?.element) return;
    this._playing = false;
    this.clearGuestStallFlags();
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

  kick(peerId?: string): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (peerId !== undefined) {
      const slot = this._guests.get(peerId);
      if (!slot) return;
      const conn = slot.conn;
      this.removeGuest(peerId, true);
      closeSafe(conn);
      return;
    }
    const slots = [...this._guests.values()];
    for (let i = 0; i < slots.length; i++) {
      const conn = slots[i].conn;
      this.removeGuest(slots[i].peerId, true, i < slots.length - 1);
      closeSafe(conn);
    }
  }

  // ── voice (Host WebAudio mix-minus Star) ─────────────────────────────────

  async enableVoice(): Promise<void> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._state !== 'connected' && this._state !== 'live') {
      throw errorInfo('not-connected', 'Not connected yet');
    }

    if (this._role === 'host') {
      if (this._voiceActive) return;
      if (this._guests.size === 0) throw errorInfo('not-connected', 'No guest connected');
      const mic = await this.acquireMic();
      if (this._destroyed) throw invalidState('instance is no longer usable');
      if (this._voiceActive) return;
      if (this._guests.size === 0) throw errorInfo('not-connected', 'No guest connected');
      this._voiceActive = true;
      this._mixer = createVoiceMixer();
      this._mixer.setHostMic(mic);
      for (const slot of this._guests.values()) {
        this.startHostVoiceCall(slot);
      }
      return;
    }

    if (this._voiceCall) return;
    await this.acquireMic();
  }

  disableVoice(): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    this._voiceSeq++;
    if (this._role === 'host') {
      this._voiceActive = false;
      this._hostVoiceOutputEmitted = false;
      for (const slot of this._guests.values()) {
        const call = slot.voiceCall;
        slot.voiceCall = null;
        closeSafe(call);
      }
      this._mixer?.destroy();
      this._mixer = null;
    } else {
      const call = this._voiceCall;
      this._voiceCall = null;
      closeSafe(call);
    }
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
    if (this._role === 'host') {
      this.broadcastToGuests(makeCtrlMicMuted(muted, this._peer?.id));
    } else {
      sendSafe(this._conn, makeCtrlMicMuted(muted, this._peer?.id));
    }
  }

  setGuestVolume(peerId: string, volume: number): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    this._mixer?.setGuestGain(peerId, volume);
  }

  // ── chat ─────────────────────────────────────────────────────────────────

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
      fromPeerId: this._peer?.id,
      senderLabel: this._role === 'host' ? 'Host' : 'You',
      text: truncateChatText(text),
      ts: this.nowMs(),
    };
    if (this._role === 'host') {
      this.appendMessage(message);
      this.emitter.emit('chat', message);
      this.broadcastToGuests(chatStoreToWire(message));
    } else {
      // Guest sends to Host; Host sequences and broadcasts to all peers (including sender) for total order.
      sendSafe(this._conn, chatStoreToWire(message));
    }
  }

  // ── quality & diagnostics ────────────────────────────────────────────────

  setQuality(quality: Quality): void {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    if (this._role !== 'host') return;
    if (this._quality === quality) return;
    this._quality = quality;
    this.applyBitrateAll();
  }

  async getStats(peerId?: string): Promise<ConnectionStats | null> {
    if (this._destroyed || this._state === 'failed' || this._state === 'ended') {
      throw invalidState('instance is no longer usable');
    }
    let pc: RTCPeerConnection | undefined;
    if (this._role === 'host') {
      if (peerId !== undefined) {
        const slot = this._guests.get(peerId);
        if (!slot) return null;
        pc =
          this._hostVideoCalls.get(peerId)?.peerConnection ??
          slot.voiceCall?.peerConnection ??
          slot.conn.peerConnection;
      } else {
        const firstVideo = this._hostVideoCalls.values().next().value;
        let firstVoice: RTCPeerConnection | undefined;
        let firstConn: RTCPeerConnection | undefined;
        for (const slot of this._guests.values()) {
          firstVoice ??= slot.voiceCall?.peerConnection;
          firstConn ??= slot.conn.peerConnection;
        }
        pc = firstVideo?.peerConnection ?? firstVoice ?? firstConn;
      }
    } else {
      pc =
        this._activeVideoCall?.peerConnection ??
        this._voiceCall?.peerConnection ??
        (this._conn as { peerConnection?: RTCPeerConnection } | null)?.peerConnection;
    }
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

  on<K extends EventKey>(event: K, handler: Handler<K>): () => void {
    if (this._destroyed) return () => {};
    return this.emitter.on(event, handler);
  }
}

/**
 * Create an independent watch-party instance. Each call returns a fully
 * independent instance; multiple instances may coexist in one page.
 */
export function createWatchParty(options?: WatchPartyOptions): WatchParty {
  validateOptions(options);
  return new WatchPartyImpl(options ?? {});
}
