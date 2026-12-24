/**
 * Host WebAudio mix-minus seam for multi-guest star voice.
 *
 * Guest `i` receives `hostMic + all other guests j != i` (never themselves,
 * preventing echo). The Host receives `all guests` on `getHostOutputStream()`.
 * Isolated here like `voice.ts` and `peer.ts` so Node tests can mock it and
 * verify zero self-echo and zero leaked AudioNodes.
 */

export interface VoiceMixer {
  setHostMic(stream: MediaStream | null): void;
  /** Register a guest slot and return the mix-minus outbound MediaStream for that guest. */
  addGuest(peerId: string): MediaStream;
  /** Attach/replace a guest's incoming voice stream into everyone else's mix. */
  setGuestStream(peerId: string, stream: MediaStream | null): void;
  /** Adjust how loudly the Host hears a specific guest (0..2, default 1). */
  setGuestGain(peerId: string, gain: number): void;
  /** Tear down a guest's source + destination nodes cleanly. */
  removeGuest(peerId: string): void;
  /** Mixed stream of all guests for the Host's local <audio> element. */
  getHostOutputStream(): MediaStream;
  destroy(): void;
}

interface AudioNodeLike {
  connect(dest: AudioNodeLike): void;
  disconnect(dest?: AudioNodeLike): void;
}

interface GainNodeLike extends AudioNodeLike {
  readonly gain: { value: number };
}

interface AudioDestLike extends AudioNodeLike {
  readonly stream: MediaStream;
}

interface AudioContextLike {
  state?: string;
  resume?(): Promise<void>;
  close?(): Promise<void>;
  createMediaStreamSource(stream: MediaStream): AudioNodeLike;
  createMediaStreamDestination(): AudioDestLike;
  createGain?(): GainNodeLike;
}

/**
 * Pure mix-minus graph built on any `AudioContextLike` (real WebAudio in
 * browsers, lightweight fake context in tests).
 */
export function createVoiceMixer(ctxOverride?: AudioContextLike): VoiceMixer {
  const AudioCtxCtor =
    typeof window !== 'undefined'
      ? (window.AudioContext ||
          (window as unknown as { webkitAudioContext?: new () => AudioContextLike }).webkitAudioContext)
      : undefined;

  const ctx: AudioContextLike | null = ctxOverride ?? (AudioCtxCtor ? new AudioCtxCtor() : null);
  if (ctx?.state === 'suspended') {
    Promise.resolve(ctx.resume?.()).catch(() => {});
  }

  let hostMicStream: MediaStream | null = null;
  let hostMicSource: AudioNodeLike | null = null;
  const hostDest: AudioDestLike | null = ctx ? ctx.createMediaStreamDestination() : null;
  const fallbackStream = (): MediaStream =>
    typeof MediaStream !== 'undefined'
      ? new MediaStream()
      : ({ getTracks: () => [], getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream);
  const fallbackHostStream = fallbackStream();

  const guestDests = new Map<string, AudioDestLike | null>();
  const guestSources = new Map<string, AudioNodeLike>();
  const guestHostGains = new Map<string, GainNodeLike>();
  const guestGainValues = new Map<string, number>();
  const guestFallbackStreams = new Map<string, MediaStream>();
  const guestAudioSinks = new Map<string, HTMLAudioElement>();
  let destroyed = false;

  function clearAudioSink(peerId: string): void {
    const sink = guestAudioSinks.get(peerId);
    if (!sink) return;
    guestAudioSinks.delete(peerId);
    try {
      sink.pause?.();
      sink.srcObject = null;
    } catch {
      // ignore detached element
    }
  }

  function connectSafe(src: AudioNodeLike | null, dest: AudioNodeLike | null): void {
    if (!src || !dest) return;
    try {
      src.connect(dest);
    } catch {
      // ignore closed context
    }
  }

  function disconnectSafe(src: AudioNodeLike | null, dest?: AudioNodeLike | null): void {
    if (!src) return;
    try {
      if (dest) src.disconnect(dest);
      else src.disconnect();
    } catch {
      // already disconnected
    }
  }

  return {
    setHostMic(stream: MediaStream | null): void {
      if (destroyed) return;
      if (hostMicSource) {
        disconnectSafe(hostMicSource);
        hostMicSource = null;
      }
      hostMicStream = stream;
      if (!stream || !ctx) return;
      hostMicSource = ctx.createMediaStreamSource(stream);
      for (const dest of guestDests.values()) {
        connectSafe(hostMicSource, dest);
      }
    },

    addGuest(peerId: string): MediaStream {
      if (destroyed) return fallbackStream();
      const existing = guestDests.get(peerId);
      if (existing) return existing.stream;
      const existingFallback = guestFallbackStreams.get(peerId);
      if (existingFallback) return existingFallback;

      if (!ctx) {
        const s = hostMicStream ?? fallbackStream();
        guestFallbackStreams.set(peerId, s);
        guestDests.set(peerId, null);
        return s;
      }

      const dest = ctx.createMediaStreamDestination();
      guestDests.set(peerId, dest);
      connectSafe(hostMicSource, dest);
      // Connect every OTHER guest's existing incoming source -> this guest's destination.
      for (const [otherId, otherSrc] of guestSources.entries()) {
        if (otherId !== peerId) connectSafe(otherSrc, dest);
      }
      return dest.stream;
    },

    setGuestStream(peerId: string, stream: MediaStream | null): void {
      if (destroyed) return;
      const prev = guestSources.get(peerId);
      if (prev) {
        disconnectSafe(prev);
        guestSources.delete(peerId);
      }
      const prevGain = guestHostGains.get(peerId);
      if (prevGain) {
        disconnectSafe(prevGain);
        guestHostGains.delete(peerId);
      }
      clearAudioSink(peerId);
      if (!stream || !ctx) return;
      // Chromium outputs silence for WebRTC MediaStreams in WebAudio unless also bound to a muted <audio> sink (crbug 933677).
      if (typeof Audio !== 'undefined') {
        try {
          const sink = new Audio();
          sink.muted = true;
          sink.srcObject = stream;
          Promise.resolve(sink.play?.()).catch(() => {});
          guestAudioSinks.set(peerId, sink);
        } catch {
          // ignore non-DOM Audio shim
        }
      }
      const src = ctx.createMediaStreamSource(stream);
      guestSources.set(peerId, src);
      if (typeof ctx.createGain === 'function' && hostDest) {
        const gainNode = ctx.createGain();
        gainNode.gain.value = guestGainValues.get(peerId) ?? 1;
        guestHostGains.set(peerId, gainNode);
        connectSafe(src, gainNode);
        connectSafe(gainNode, hostDest);
      } else {
        connectSafe(src, hostDest);
      }
      for (const [otherId, dest] of guestDests.entries()) {
        if (otherId !== peerId) connectSafe(src, dest);
      }
    },

    setGuestGain(peerId: string, gain: number): void {
      if (destroyed) return;
      const clamped = Number.isFinite(gain) ? Math.max(0, Math.min(2, gain)) : 1;
      guestGainValues.set(peerId, clamped);
      const node = guestHostGains.get(peerId);
      if (node) node.gain.value = clamped;
    },

    removeGuest(peerId: string): void {
      const src = guestSources.get(peerId);
      if (src) {
        disconnectSafe(src);
        guestSources.delete(peerId);
      }
      const gainNode = guestHostGains.get(peerId);
      if (gainNode) {
        disconnectSafe(gainNode);
        guestHostGains.delete(peerId);
      }
      guestGainValues.delete(peerId);
      clearAudioSink(peerId);
      const dest = guestDests.get(peerId);
      if (dest) {
        // Disconnect hostMic and all other guests from this guest's destination.
        disconnectSafe(hostMicSource, dest);
        for (const otherSrc of guestSources.values()) {
          disconnectSafe(otherSrc, dest);
        }
      }
      guestDests.delete(peerId);
      guestFallbackStreams.delete(peerId);
    },

    getHostOutputStream(): MediaStream {
      return hostDest ? hostDest.stream : fallbackHostStream;
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      disconnectSafe(hostMicSource);
      hostMicSource = null;
      hostMicStream = null;
      for (const src of guestSources.values()) disconnectSafe(src);
      for (const gainNode of guestHostGains.values()) disconnectSafe(gainNode);
      for (const peerId of [...guestAudioSinks.keys()]) clearAudioSink(peerId);
      guestSources.clear();
      guestHostGains.clear();
      guestGainValues.clear();
      guestDests.clear();
      guestFallbackStreams.clear();
      Promise.resolve(ctx?.close?.()).catch(() => {});
    },
  };
}
