/**
 * Host-side media pipeline seam. Owns the offscreen <video> (and, in Phase 5,
 * the canvas burn-in + captureStream). index.ts drives it; tests mock it.
 */

export interface VideoHandle {
  readonly element: HTMLVideoElement;
  readonly durationMs: number;
  captureStream(): MediaStream;
}

/** An empty stream the guest answers a receive-only video call with. */
export function emptyStream(): MediaStream {
  return new MediaStream();
}

/** Load a local file into a hidden, unmuted <video> (so its audio is capturable). */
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
  return {
    element,
    durationMs: element.duration * 1000,
    captureStream: () => (element as unknown as { captureStream(): MediaStream }).captureStream(),
  };
}
