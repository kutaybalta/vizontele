/**
 * Host-side media pipeline: file → offscreen <video> → canvas burn-in →
 * captureStream → video MediaConnection. Also owns the video-call lifecycle.
 * Behavioral logic lands in Phases 4–5.
 */
