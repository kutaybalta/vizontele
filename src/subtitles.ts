/**
 * Sidecar subtitle parsing (.srt / .vtt) into timed cues. Drawing/burn-in
 * lives in `player.ts`; parsing lands in Phase 5.
 */

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}
