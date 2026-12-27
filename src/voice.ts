/** Microphone acquisition seam for voice calls (mocked in unit tests). */

export async function getUserMic(): Promise<MediaStream> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone access requires a secure context (HTTPS) and mediaDevices support');
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
}
