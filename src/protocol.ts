/**
 * Wire protocol (data channel). Internal: these types are NOT exported from
 * the package entry. `protocol.ts` is the only module allowed to map wire
 * (`type`) messages to store (`kind`) messages.
 */

import type { ChatMessage } from './types.js';

export const PROTOCOL_VERSION = 1;

export interface GuestHelloMessage {
  type: 'hello';
  role: 'guest';
  secret: string;
  version: number;
}

export interface HostHelloMessage {
  type: 'hello';
  role: 'host';
  version: number;
}

export type HelloMessage = GuestHelloMessage | HostHelloMessage;

export interface HelloErrorMessage {
  type: 'hello-error';
  reason: 'auth-failed' | 'version-mismatch' | 'room-full';
}

export interface ChatWireMessage {
  type: 'chat';
  id: string;
  from: 'host' | 'guest';
  text: string;
  ts: number;
}

export type CtrlMessage =
  | { type: 'ctrl'; op: 'mic-muted'; value: boolean; ts: number }
  | { type: 'ctrl'; op: 'video-stopped'; ts: number }
  | {
      type: 'ctrl';
      op: 'playback';
      playing: boolean;
      currentTimeMs: number;
      durationMs: number | null;
      playbackRate: number;
      ts: number;
    };

export type WireMessage =
  | HelloMessage
  | HelloErrorMessage
  | ChatWireMessage
  | CtrlMessage;

// ── Handshake constructors + guards ─────────────────────────────────────────
// Kept here so the entry never imports the wire types directly.

export function makeGuestHello(secret: string): GuestHelloMessage {
  return { type: 'hello', role: 'guest', secret, version: PROTOCOL_VERSION };
}

export function makeHostHello(): HostHelloMessage {
  return { type: 'hello', role: 'host', version: PROTOCOL_VERSION };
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
    Number.isInteger(m.version)
  );
}

export function isHostHello(msg: unknown): msg is HostHelloMessage {
  const m = msg as Record<string, unknown> | null;
  return !!m && m.type === 'hello' && m.role === 'host' && Number.isInteger(m.version);
}

export function isHelloError(msg: unknown): msg is HelloErrorMessage {
  const m = msg as Record<string, unknown> | null;
  return (
    !!m &&
    m.type === 'hello-error' &&
    (m.reason === 'auth-failed' || m.reason === 'version-mismatch' || m.reason === 'room-full')
  );
}

// ── Chat wire <-> store mapping ─────────────────────────────────────────────

/** Map a received wire `chat` message to a store `ChatMessage`, or null. */
export function chatWireToStore(msg: unknown): ChatMessage | null {
  const m = msg as Record<string, unknown> | null;
  if (
    m?.type !== 'chat' ||
    typeof m.id !== 'string' ||
    m.id.length === 0 ||
    (m.from !== 'host' && m.from !== 'guest') ||
    typeof m.text !== 'string' ||
    typeof m.ts !== 'number' ||
    !Number.isFinite(m.ts)
  ) {
    return null;
  }
  return { id: m.id, kind: 'chat', from: m.from, text: m.text, ts: m.ts };
}

/** Map a store `ChatMessage` to its wire `chat` form. */
export function chatStoreToWire(msg: ChatMessage): ChatWireMessage {
  return { type: 'chat', id: msg.id, from: msg.from, text: msg.text, ts: msg.ts };
}

/** Build a `ctrl` mic-muted wire message. */
export function makeCtrlMicMuted(value: boolean): Extract<CtrlMessage, { op: 'mic-muted' }> {
  return { type: 'ctrl', op: 'mic-muted', value, ts: Date.now() };
}

export function isCtrlMicMuted(msg: unknown): msg is Extract<CtrlMessage, { op: 'mic-muted' }> {
  const m = msg as Record<string, unknown> | null;
  return !!m && m.type === 'ctrl' && m.op === 'mic-muted' && typeof m.value === 'boolean';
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
