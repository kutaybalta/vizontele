/**
 * Wire protocol (data channel). Internal: these types are NOT exported from
 * the package entry. `protocol.ts` is the only module allowed to map wire
 * (`type`) messages to store (`kind`) messages.
 */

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

export interface CtrlMessage {
  type: 'ctrl';
  op: 'mic-muted';
  value: boolean;
  ts: number;
}

export type WireMessage =
  | HelloMessage
  | HelloErrorMessage
  | ChatWireMessage
  | CtrlMessage;
