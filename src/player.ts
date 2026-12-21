/**
 * Host-side media pipeline seam. Owns the offscreen <video> and the canvas
 * burn-in + captureStream (subtitles). index.ts drives it; tests mock it.
 */

import type { SubtitleCue } from './subtitles.js';

export interface VideoHandle {
  readonly element?: HTMLVideoElement;
  readonly durationMs: number;
  captureStream(): MediaStream;
  setSubtitles(cues: SubtitleCue[]): void;
  clearSubtitles(): void;
  setSubtitleOffset?(ms: number): void;
  destroy?(): void;
}

/** Duck-typed MediaStream check so unit tests in Node need no DOM global. */
export function isMediaStream(source: unknown): source is MediaStream {
  if (typeof MediaStream !== 'undefined' && source instanceof MediaStream) return true;
  return (
    typeof source === 'object' &&
    source !== null &&
    typeof (source as MediaStream).getTracks === 'function'
  );
}

/** Wrap a live MediaStream (e.g. from getDisplayMedia) as a VideoHandle. */
export function wrapMediaStream(stream: MediaStream, onEnded: () => void): VideoHandle {
  const liveTracks = stream.getTracks().filter((t) => t.readyState !== 'ended');
  if (liveTracks.length === 0) {
    throw new Error('empty-stream');
  }
  const primary = liveTracks.find((t) => t.kind === 'video') ?? liveTracks[0];
  let stopped = false;
  const handleEnded = () => {
    if (stopped) return;
    stopped = true;
    onEnded();
  };
  primary.addEventListener?.('ended', handleEnded, { once: true });

  return {
    durationMs: NaN,
    captureStream: () => stream,
    setSubtitles() {},
    clearSubtitles() {},
    setSubtitleOffset() {},
    destroy() {
      stopped = true;
      primary.removeEventListener?.('ended', handleEnded);
      stream.getTracks().forEach((track) => {
        track.stop();
      });
    },
  };
}

/** An empty stream the guest answers a receive-only video call with. */
export function emptyStream(): MediaStream {
  return new MediaStream();
}

/** Load a local file into a hidden, unmuted <video> with a canvas capture pipeline. */
export async function loadVideoFile(file: File): Promise<VideoHandle> {
  const url = URL.createObjectURL(file);
  const element = document.createElement('video');
  element.muted = false;
  element.playsInline = true;
  element.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      element.onloadedmetadata = () => resolve();
      element.onerror = () => reject(new Error('unplayable'));
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    URL.revokeObjectURL(url);
    throw new Error('2d context unavailable');
  }
  const capture = canvas as unknown as { captureStream(fps: number): MediaStream };
  const movie = capture.captureStream(30);
  const elementCapture = element as unknown as {
    captureStream?(): MediaStream;
    mozCaptureStream?(): MediaStream;
  };
  const elementStream = elementCapture.captureStream?.() ?? elementCapture.mozCaptureStream?.();
  const audioTrack = elementStream?.getAudioTracks()[0];
  elementStream?.getVideoTracks().forEach((track) => {
    track.stop();
  });
  if (audioTrack) movie.addTrack(audioTrack); // video + audio share the element clock

  interface PreparedCue {
    startMs: number;
    endMs: number;
    lines: string[];
  }
  let cues: PreparedCue[] = [];
  let cueIndex = 0;
  let offsetMs = 0;
  let lastTime = -1;
  let dirty = true;
  let rafId = 0;
  let stopped = false;

  element.onseeked = () => {
    dirty = true;
    cueIndex = 0;
  };

  const findCue = (t: number): PreparedCue | undefined => {
    if (cues.length === 0) return undefined;
    if (cueIndex > 0 && t < cues[cueIndex].startMs) cueIndex = 0;
    while (cueIndex < cues.length && cues[cueIndex].endMs < t) cueIndex++;
    const cue = cues[cueIndex];
    return cue && cue.startMs <= t ? cue : undefined;
  };

  const draw = () => {
    if (stopped) return;
    const w = element.videoWidth;
    const h = element.videoHeight;
    if (w && h && element.readyState >= 2) {
      const t = element.currentTime;
      if (dirty || t !== lastTime) {
        lastTime = t;
        dirty = false;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
          ctx.font = '24px sans-serif';
          ctx.textAlign = 'center';
          ctx.lineWidth = 3;
          ctx.strokeStyle = 'black';
          ctx.fillStyle = 'white';
        }
        ctx.drawImage(element, 0, 0, w, h);
        const cue = findCue(t * 1000 - offsetMs);
        if (cue) {
          const lineHeight = 30;
          const baseY = h - 40 - (cue.lines.length - 1) * lineHeight;
          for (let i = 0; i < cue.lines.length; i++) {
            const y = baseY + i * lineHeight;
            ctx.strokeText(cue.lines[i], w / 2, y);
            ctx.fillText(cue.lines[i], w / 2, y);
          }
        }
      }
    }
    rafId = requestAnimationFrame(draw);
  };
  rafId = requestAnimationFrame(draw);

  return {
    element,
    durationMs: element.duration * 1000,
    captureStream: () => movie,
    setSubtitles(next) {
      cues = next
        .map((c) => ({ startMs: c.startMs, endMs: c.endMs, lines: c.text.split('\n') }))
        .sort((a, b) => a.startMs - b.startMs);
      cueIndex = 0;
      dirty = true;
    },
    clearSubtitles() {
      cues = [];
      cueIndex = 0;
      dirty = true;
    },
    setSubtitleOffset(ms: number) {
      offsetMs = Number.isFinite(ms) ? ms : 0;
      cueIndex = 0;
      dirty = true;
    },
    destroy() {
      stopped = true;
      cancelAnimationFrame(rafId);
      element.pause();
      element.onloadedmetadata = null;
      element.onerror = null;
      element.onseeked = null;
      element.removeAttribute('src');
      element.load();
      canvas.width = 0;
      canvas.height = 0;
      movie.getTracks().forEach((track) => {
        track.stop();
      });
      URL.revokeObjectURL(url);
    },
  };
}
