/**
 * Bounded DataChannel upload probe (guest -> host on join).
 *
 * Caps both total bytes (512 KB) and duration (1000 ms) so probing never
 * saturates a connection, and applies a 1500 ms host-side timeout so a slow
 * or silent guest never stalls admission.
 */

import type { DataConnectionInstance } from './peer.js';
import { makeProbeChunk, makeProbeDone } from './protocol.js';

export const PROBE_DURATION_MS = 1000;
export const PROBE_TIMEOUT_MS = 1500;
export const PROBE_MAX_BYTES = 512 * 1024;
export const PROBE_CHUNK_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 128 * 1024;

const CHUNK_PAYLOAD = 'x'.repeat(PROBE_CHUNK_BYTES);

export interface ProbeSenderOptions {
  probeId: string;
  maxBytes: number;
  durationMs: number;
  now?: () => number;
}

/** Guest side: send bounded probe chunks respecting DataChannel bufferedAmount. */
export function runUploadProbe(
  conn: DataConnectionInstance,
  options: ProbeSenderOptions,
): () => void {
  const now = options.now ?? (() => Date.now());
  const maxBytes = Math.min(options.maxBytes, PROBE_MAX_BYTES);
  const durationMs = Math.min(options.durationMs, PROBE_DURATION_MS);
  const startedAt = now();
  let sentBytes = 0;
  let seq = 0;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (conn.open !== false) {
      try {
        conn.send(makeProbeDone(options.probeId, sentBytes, Math.max(1, now() - startedAt)));
      } catch {
        // connection closed mid-probe
      }
    }
  };

  const pump = () => {
    if (cancelled || conn.open === false) return;
    const elapsed = now() - startedAt;
    if (elapsed >= durationMs || sentBytes >= maxBytes) {
      finish();
      return;
    }

    const dc = (conn as unknown as { dataChannel?: { bufferedAmount?: number } }).dataChannel;
    const buffered = dc?.bufferedAmount ?? 0;
    if (buffered <= MAX_BUFFERED_BYTES) {
      const remaining = maxBytes - sentBytes;
      const chunkLen = Math.min(PROBE_CHUNK_BYTES, remaining);
      const payload = chunkLen === PROBE_CHUNK_BYTES ? CHUNK_PAYLOAD : CHUNK_PAYLOAD.slice(0, chunkLen);
      try {
        conn.send(makeProbeChunk(options.probeId, seq++, payload));
        sentBytes += chunkLen;
      } catch {
        cancelled = true;
        return;
      }
    }

    if (sentBytes >= maxBytes || now() - startedAt >= durationMs) {
      finish();
    } else {
      timer = setTimeout(pump, 10);
    }
  };

  timer = setTimeout(pump, 0);

  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Host side: bounded accumulator for one guest's upload probe with hard timeout. */
export class HostProbeSession {
  readonly probeId: string;
  private readonly startedAt: number;
  private readonly now: () => number;
  private receivedBytes = 0;
  private settled = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onComplete: (upKbps: number, timedOut: boolean) => void;

  constructor(
    probeId: string,
    onComplete: (upKbps: number, timedOut: boolean) => void,
    now: () => number = () => Date.now(),
    timeoutMs = PROBE_TIMEOUT_MS,
  ) {
    this.probeId = probeId;
    this.now = now;
    this.startedAt = now();
    this.onComplete = onComplete;
    this.timer = setTimeout(() => this.settle(true), timeoutMs);
  }

  /** Record one incoming probe chunk; ignores unknown IDs or bytes past PROBE_MAX_BYTES. */
  recordChunk(probeId: string, payloadBytes: number): boolean {
    if (this.settled || probeId !== this.probeId) return false;
    if (this.receivedBytes >= PROBE_MAX_BYTES) return false;
    const accepted = Math.min(Math.max(0, payloadBytes), PROBE_MAX_BYTES - this.receivedBytes);
    this.receivedBytes += accepted;
    return true;
  }

  complete(probeId: string): void {
    if (this.settled || probeId !== this.probeId) return;
    this.settle(false);
  }

  cancel(): void {
    this.settled = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private settle(timedOut: boolean): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const elapsedMs = Math.max(1, this.now() - this.startedAt);
    // kbps = (bytes * 8 bits) / elapsedMs (since 1000 ms/s / 1000 bits/kb cancels out)
    const upKbps = timedOut && this.receivedBytes === 0 ? 0 : Math.round((this.receivedBytes * 8) / elapsedMs);
    this.onComplete(upKbps, timedOut);
  }
}
