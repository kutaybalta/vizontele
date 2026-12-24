/**
 * Minimal typed event emitter. Phase 1 wires the finite-state machine on top
 * of this; the public `WatchParty.on()` delegates here.
 */

import type {
  ChatMessage,
  ErrorInfo,
  PlaybackState,
  State,
  StreamInfo,
  SystemMessage,
  TopologySnapshot,
} from './types.js';

export interface EventMap {
  state: State;
  stream: StreamInfo;
  chat: ChatMessage;
  system: SystemMessage;
  error: ErrorInfo;
  remoteMuted: boolean;
  playback: PlaybackState;
  topology: TopologySnapshot;
}

export type EventKey = keyof EventMap;
export type Handler<K extends EventKey> = (payload: EventMap[K]) => void;

export class Emitter {
  private readonly listeners = new Map<EventKey, Set<Handler<EventKey>>>();

  on<K extends EventKey>(event: K, handler: Handler<K>): () => void {
    if (typeof handler !== 'function') {
      throw new TypeError('event handler must be a function');
    }
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as Handler<EventKey>);
    return () => this.off(event, handler);
  }

  off<K extends EventKey>(event: K, handler: Handler<K>): void {
    this.listeners.get(event)?.delete(handler as Handler<EventKey>);
  }

  emit<K extends EventKey>(event: K, payload: EventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) (listener as Handler<K>)(payload);
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
