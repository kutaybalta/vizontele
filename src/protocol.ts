/**
 * Wire protocol v2 (data channel). Internal: these types are NOT exported from
 * the package entry. `protocol.ts` is the only module allowed to map wire
 * (`type`) messages to store (`kind`) messages.
 */

import type { ChatMessage } from './types.js';

export const PROTOCOL_VERSION = 2;

export interface GuestHelloMessage {
  type: 'hello';
  role: 'guest';
  secret: string;
  version: number;
  canRelay?: boolean;
}

export interface HostHelloMessage {
  type: 'hello';
  role: 'host';
  version: number;
  peerId?: string;
  maxGuests?: number;
}

export type HelloMessage = GuestHelloMessage | HostHelloMessage;

export interface HelloErrorMessage {
  type: 'hello-error';
  reason: 'auth-failed' | 'version-mismatch' | 'room-full';
}

export interface ProbeStartMessage {
  type: 'probe-start';
  probeId: string;
  maxBytes: number;
  durationMs: number;
}

export interface ProbeChunkMessage {
  type: 'probe-chunk';
  probeId: string;
  seq: number;
  payload: string;
}

export interface ProbeDoneMessage {
  type: 'probe-done';
  probeId: string;
  totalBytes: number;
  elapsedMs: number;
}

export interface PingMessage {
  type: 'ping';
  seq: number;
  ts: number;
}

export interface PongMessage {
  type: 'pong';
  seq: number;
  ts: number;
}

export interface StatsMessage {
  type: 'stats';
  epoch: number;
  rttMs: number;
  lossPct: number;
  rxKbps: number;
  upKbps: number;
  frozenMs: number;
}

export interface TopologyChild {
  peerId: string;
  token: string;
}

export interface TopologyMessage {
  type: 'topology';
  epoch: number;
  parentId: string;
  parentToken: string;
  children: TopologyChild[];
  videoLive: boolean;
}

export interface RelayStatusMessage {
  type: 'relay-status';
  epoch: number;
  role: 'parent' | 'child';
  peerId: string;
  state: 'ready' | 'failed' | 'stalled';
  reason?: string;
}

export interface ChatWireMessage {
  type: 'chat';
  id: string;
  from: 'host' | 'guest';
  fromPeerId?: string;
  senderLabel?: string;
  text: string;
  ts: number;
}

export type CtrlMessage =
  | { type: 'ctrl'; op: 'mic-muted'; value: boolean; peerId?: string; ts: number }
  | { type: 'ctrl'; op: 'video-stopped'; ts: number }
  | {
      type: 'ctrl';
      op: 'playback';
      playing: boolean;
      currentTimeMs: number;
      durationMs: number | null;
      playbackRate: number;
      ts: number;
    }
  | { type: 'ctrl'; op: 'peer-joined'; peerId: string; label: string; ts: number }
  | { type: 'ctrl'; op: 'peer-left'; peerId: string; label: string; ts: number }
  | { type: 'ctrl'; op: 'kicked'; reason: 'relay-unavailable'; ts: number };

export type WireMessage =
  | HelloMessage
  | HelloErrorMessage
  | ProbeStartMessage
  | ProbeChunkMessage
  | ProbeDoneMessage
  | PingMessage
  | PongMessage
  | StatsMessage
  | TopologyMessage
  | RelayStatusMessage
  | ChatWireMessage
  | CtrlMessage;

function isFiniteNonNeg(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

function isPositiveSafeInt(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

// ── Handshake constructors + guards ─────────────────────────────────────────

export function makeGuestHello(secret: string, canRelay = true): GuestHelloMessage {
  return { type: 'hello', role: 'guest', secret, version: PROTOCOL_VERSION, canRelay };
}

export function makeHostHello(peerId: string, maxGuests: number): HostHelloMessage {
  return { type: 'hello', role: 'host', version: PROTOCOL_VERSION, peerId, maxGuests };
}

export function makeHelloError(reason: HelloErrorMessage['reason']): HelloErrorMessage {
  return { type: 'hello-error', reason };
}

export function isGuestHello(msg: unknown): msg is GuestHelloMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'hello' &&
    m.role === 'guest' &&
    typeof m.secret === 'string' &&
    Number.isInteger(m.version) &&
    (m.canRelay === undefined || typeof m.canRelay === 'boolean')
  );
}

export function isHostHello(msg: unknown): msg is HostHelloMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'hello' &&
    m.role === 'host' &&
    Number.isInteger(m.version) &&
    (m.peerId === undefined || typeof m.peerId === 'string') &&
    (m.maxGuests === undefined || typeof m.maxGuests === 'number')
  );
}

export function isHelloError(msg: unknown): msg is HelloErrorMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'hello-error' &&
    (m.reason === 'auth-failed' || m.reason === 'version-mismatch' || m.reason === 'room-full')
  );
}

// ── Probe constructors + guards ─────────────────────────────────────────────

export function makeProbeStart(
  probeId: string,
  maxBytes: number,
  durationMs: number,
): ProbeStartMessage {
  return { type: 'probe-start', probeId, maxBytes, durationMs };
}

export function makeProbeChunk(probeId: string, seq: number, payload: string): ProbeChunkMessage {
  return { type: 'probe-chunk', probeId, seq, payload };
}

export function makeProbeDone(
  probeId: string,
  totalBytes: number,
  elapsedMs: number,
): ProbeDoneMessage {
  return { type: 'probe-done', probeId, totalBytes, elapsedMs };
}

export function isProbeStart(msg: unknown): msg is ProbeStartMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'probe-start' &&
    typeof m.probeId === 'string' &&
    m.probeId.length > 0 &&
    isPositiveSafeInt(m.maxBytes) &&
    isPositiveSafeInt(m.durationMs)
  );
}

export function isProbeChunk(msg: unknown): msg is ProbeChunkMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'probe-chunk' &&
    typeof m.probeId === 'string' &&
    typeof m.seq === 'number' &&
    Number.isSafeInteger(m.seq) &&
    m.seq >= 0 &&
    typeof m.payload === 'string'
  );
}

export function isProbeDone(msg: unknown): msg is ProbeDoneMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'probe-done' &&
    typeof m.probeId === 'string' &&
    isFiniteNonNeg(m.totalBytes) &&
    isFiniteNonNeg(m.elapsedMs)
  );
}

// ── Heartbeat & stats constructors + guards ─────────────────────────────────

export function makePing(seq: number, ts: number): PingMessage {
  return { type: 'ping', seq, ts };
}

export function makePong(seq: number, ts: number): PongMessage {
  return { type: 'pong', seq, ts };
}

export function isPing(msg: unknown): msg is PingMessage {
  const m = msg as Record<string, unknown> | null;
  return !!m && m.type === 'ping' && isFiniteNonNeg(m.seq) && isFiniteNonNeg(m.ts);
}

export function isPong(msg: unknown): msg is PongMessage {
  const m = msg as Record<string, unknown> | null;
  return !!m && m.type === 'pong' && isFiniteNonNeg(m.seq) && isFiniteNonNeg(m.ts);
}

export function makeStats(stats: Omit<StatsMessage, 'type'>): StatsMessage {
  return { type: 'stats', ...stats };
}

export function isStats(msg: unknown): msg is StatsMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'stats' &&
    typeof m.epoch === 'number' &&
    Number.isSafeInteger(m.epoch) &&
    m.epoch >= 0 &&
    isFiniteNonNeg(m.rttMs) &&
    isFiniteNonNeg(m.lossPct) &&
    m.lossPct <= 100 &&
    isFiniteNonNeg(m.rxKbps) &&
    isFiniteNonNeg(m.upKbps) &&
    isFiniteNonNeg(m.frozenMs)
  );
}

// ── Topology & relay status constructors + guards ───────────────────────────

export function makeTopology(
  epoch: number,
  parentId: string,
  parentToken: string,
  children: TopologyChild[],
  videoLive: boolean,
): TopologyMessage {
  return { type: 'topology', epoch, parentId, parentToken, children, videoLive };
}

export function isTopology(msg: unknown): msg is TopologyMessage {
  const m = msg as Record<string, unknown> | null;
  if (
    !m ||
    m.type !== 'topology' ||
    !isPositiveSafeInt(m.epoch) ||
    typeof m.parentId !== 'string' ||
    m.parentId.length === 0 ||
    typeof m.parentToken !== 'string' ||
    m.parentToken.length === 0 ||
    typeof m.videoLive !== 'boolean' ||
    !Array.isArray(m.children) ||
    m.children.length > 2
  ) {
    return false;
  }
  return m.children.every((c) => {
    const child = c as Record<string, unknown> | null;
    return (
      !!child &&
      typeof child.peerId === 'string' &&
      child.peerId.length > 0 &&
      typeof child.token === 'string' &&
      child.token.length > 0
    );
  });
}

export function makeRelayStatus(
  epoch: number,
  role: 'parent' | 'child',
  peerId: string,
  state: 'ready' | 'failed' | 'stalled',
  reason?: string,
): RelayStatusMessage {
  return reason
    ? { type: 'relay-status', epoch, role, peerId, state, reason }
    : { type: 'relay-status', epoch, role, peerId, state };
}

export function isRelayStatus(msg: unknown): msg is RelayStatusMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'relay-status' &&
    isPositiveSafeInt(m.epoch) &&
    (m.role === 'parent' || m.role === 'child') &&
    typeof m.peerId === 'string' &&
    m.peerId.length > 0 &&
    (m.state === 'ready' || m.state === 'failed' || m.state === 'stalled') &&
    (m.reason === undefined || typeof m.reason === 'string')
  );
}

// ── Chat wire <-> store mapping ─────────────────────────────────────────────

export function chatWireToStore(msg: unknown): ChatMessage | null {
  const m = msg as Record<string, unknown> | null;
  if (
    !m ||
    m.type !== 'chat' ||
    typeof m.id !== 'string' ||
    m.id.length === 0 ||
    (m.from !== 'host' && m.from !== 'guest') ||
    typeof m.text !== 'string' ||
    typeof m.ts !== 'number' ||
    !Number.isFinite(m.ts) ||
    (m.fromPeerId !== undefined && typeof m.fromPeerId !== 'string') ||
    (m.senderLabel !== undefined && typeof m.senderLabel !== 'string')
  ) {
    return null;
  }
  const result: ChatMessage = { id: m.id, kind: 'chat', from: m.from, text: m.text, ts: m.ts };
  if (m.fromPeerId !== undefined) result.fromPeerId = m.fromPeerId;
  if (m.senderLabel !== undefined) result.senderLabel = m.senderLabel;
  return result;
}

export function chatStoreToWire(msg: ChatMessage): ChatWireMessage {
  const wire: ChatWireMessage = {
    type: 'chat',
    id: msg.id,
    from: msg.from,
    text: msg.text,
    ts: msg.ts,
  };
  if (msg.fromPeerId !== undefined) wire.fromPeerId = msg.fromPeerId;
  if (msg.senderLabel !== undefined) wire.senderLabel = msg.senderLabel;
  return wire;
}

// ── Ctrl constructors + guards ──────────────────────────────────────────────

export function makeCtrlMicMuted(
  value: boolean,
  peerId?: string,
): Extract<CtrlMessage, { op: 'mic-muted' }> {
  return peerId
    ? { type: 'ctrl', op: 'mic-muted', value, peerId, ts: Date.now() }
    : { type: 'ctrl', op: 'mic-muted', value, ts: Date.now() };
}

export function isCtrlMicMuted(msg: unknown): msg is Extract<CtrlMessage, { op: 'mic-muted' }> {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'ctrl' &&
    m.op === 'mic-muted' &&
    typeof m.value === 'boolean' &&
    (m.peerId === undefined || typeof m.peerId === 'string')
  );
}

/** Build a `ctrl` video-stopped wire message (PeerJS call.close() does not notify the remote peer). */
export function makeCtrlVideoStopped(): Extract<CtrlMessage, { op: 'video-stopped' }> {
  return { type: 'ctrl', op: 'video-stopped', ts: Date.now() };
}

export function isCtrlVideoStopped(
  msg: unknown,
): msg is Extract<CtrlMessage, { op: 'video-stopped' }> {
  const m = msg as Record<string, unknown> | null;
  return !!m && m.type === 'ctrl' && m.op === 'video-stopped';
}

/** Build a `ctrl` playback sync wire message. */
export function makeCtrlPlayback(
  playing: boolean,
  currentTimeMs: number,
  durationMs: number,
  playbackRate: number,
): Extract<CtrlMessage, { op: 'playback' }> {
  return {
    type: 'ctrl',
    op: 'playback',
    playing,
    currentTimeMs,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    playbackRate,
    ts: Date.now(),
  };
}

export function isCtrlPlayback(
  msg: unknown,
): msg is Extract<CtrlMessage, { op: 'playback' }> {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'ctrl' &&
    m.op === 'playback' &&
    typeof m.playing === 'boolean' &&
    typeof m.currentTimeMs === 'number' &&
    Number.isFinite(m.currentTimeMs) &&
    m.currentTimeMs >= 0 &&
    (m.durationMs === null ||
      (typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs >= 0)) &&
    typeof m.playbackRate === 'number' &&
    Number.isFinite(m.playbackRate) &&
    m.playbackRate >= 0.25 &&
    m.playbackRate <= 4
  );
}

export function makeCtrlPeerEvent(
  op: 'peer-joined' | 'peer-left',
  peerId: string,
  label: string,
): Extract<CtrlMessage, { op: 'peer-joined' | 'peer-left' }> {
  return { type: 'ctrl', op, peerId, label, ts: Date.now() };
}

export function isCtrlPeerEvent(
  msg: unknown,
): msg is Extract<CtrlMessage, { op: 'peer-joined' | 'peer-left' }> {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'ctrl' &&
    (m.op === 'peer-joined' || m.op === 'peer-left') &&
    typeof m.peerId === 'string' &&
    typeof m.label === 'string'
  );
}

export function makeCtrlKicked(
  reason: 'relay-unavailable',
): Extract<CtrlMessage, { op: 'kicked' }> {
  return { type: 'ctrl', op: 'kicked', reason, ts: Date.now() };
}

export function isCtrlKicked(
  msg: unknown,
): msg is Extract<CtrlMessage, { op: 'kicked' }> {
  const m = msg as Record<string, unknown> | null;
  return !!m && m.type === 'ctrl' && m.op === 'kicked' && m.reason === 'relay-unavailable';
}
