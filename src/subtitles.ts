/**
 * Sidecar subtitle parsing (.srt / .vtt) into timed cues. Drawing/burn-in
 * lives in `player.ts`.
 */

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

/** Parse a sidecar subtitle file by extension (.srt default, .vtt supported). */
export async function parseSubtitles(file: File): Promise<SubtitleCue[]> {
  const text = await file.text();
  return file.name.toLowerCase().endsWith('.vtt') ? parseVtt(text) : parseSrt(text);
}

/** Parse an `HH:MM:SS,mmm` / `HH:MM:SS.mmm` / `MM:SS.mmm` timestamp to ms. */
export function parseTimestamp(value: string): number | null {
  const parts = value.trim().split(':');
  const last = parts[parts.length - 1];
  const [secText, msText] = last.split(/[.,]/);
  const seconds = parseInt(secText, 10);
  const ms = parseInt(msText, 10);
  if (Number.isNaN(seconds) || Number.isNaN(ms)) return null;

  let minutes = 0;
  let hours = 0;
  if (parts.length === 3) {
    hours = parseInt(parts[0], 10);
    minutes = parseInt(parts[1], 10);
  } else if (parts.length === 2) {
    minutes = parseInt(parts[0], 10);
  } else {
    return null;
  }
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

function parseSrt(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const timeIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeIndex === -1) continue;
    const [start, end] = lines[timeIndex].split('-->').map(parseTimestamp);
    if (start == null || end == null) continue;
    const cueText = lines.slice(timeIndex + 1).join('\n').trim();
    if (cueText) cues.push({ startMs: start, endMs: end, text: cueText });
  }
  return cues;
}

function parseVtt(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const lines = text.split(/\r?\n/);
  let i = 0;
  // Skip the WEBVTT header block (everything before the first blank line).
  while (i < lines.length && lines[i].trim() !== '') i++;

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('-->')) continue;
    const [start, end] = line.split('-->').map(parseTimestamp);
    if (start == null || end == null) continue;
    const textLines: string[] = [];
    i++;
    while (i < lines.length && lines[i].trim() !== '') {
      textLines.push(lines[i]);
      i++;
    }
    const cueText = textLines.join('\n').trim();
    if (cueText) cues.push({ startMs: start, endMs: end, text: cueText });
  }
  return cues;
}
