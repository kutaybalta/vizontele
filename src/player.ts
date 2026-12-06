/**
 * Host-side media pipeline seam. Owns the offscreen <video> and the canvas
 * burn-in + captureStream (subtitles). index.ts drives it; tests mock it.
 */

import type { SubtitleCue } from './subtitles.js';

export interface VideoHandle {
  readonly element: HTMLVideoElement;
  readonly durationMs: number;
  captureStream(): MediaStream;
  setSubtitles(cues: SubtitleCue[]): void;
  clearSubtitles(): void;
  destroy?(): void;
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
  const ctx = canvas.getContext('2d')!;
  const capture = canvas as unknown as { captureStream(fps: number): MediaStream };
  const movie = capture.captureStream(30);
  const elementCapture = element as unknown as {
    captureStream?(): MediaStream;
    mozCaptureStream?(): MediaStream;
  };
  const audioTrack = (elementCapture.captureStream?.() ?? elementCapture.mozCaptureStream?.())?.getAudioTracks()[0];
  if (audioTrack) movie.addTrack(audioTrack); // video + audio share the element clock

  let cues: SubtitleCue[] = [];
  let rafId = 0;
  let stopped = false;
  const draw = () => {
    if (stopped) return;
    const w = element.videoWidth;
    const h = element.videoHeight;
    if (w && h) {
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(element, 0, 0, w, h);
      const cue = activeCue(cues, element.currentTime * 1000);
      if (cue) {
        ctx.font = '24px sans-serif';
        ctx.textAlign = 'center';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'black';
        ctx.fillStyle = 'white';
        const y = h - 40;
        ctx.strokeText(cue.text, w / 2, y);
        ctx.fillText(cue.text, w / 2, y);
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
      cues = next;
    },
    clearSubtitles() {
      cues = [];
    },
    destroy() {
      stopped = true;
      cancelAnimationFrame(rafId);
      element.pause();
      movie.getTracks().forEach((track) => track.stop());
      URL.revokeObjectURL(url);
    },
  };
}

function activeCue(cues: SubtitleCue[], t: number): SubtitleCue | undefined {
  return cues.find((cue) => cue.startMs <= t && t <= cue.endMs);
}
