/**
 * Bidirectional voice. The host is the only initiator; the guest arms and
 * answers. At most one active voice call. The call lifecycle lives in
 * `index.ts`; this module owns only the mic-acquisition seam, which tests mock.
 */

export async function getUserMic(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
}
