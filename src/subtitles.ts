/**
 * Sidecar subtitle parsing (.srt / .vtt) into timed cues. Drawing/burn-in
 * lives in `player.ts`.
 */

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

const EOL_RE = /\r\n?/g;
const BLOCK_SEP_RE = /\n{2,}/;
const TIMESTAMP_RE = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})(?=\s|$)/;
const VTT_NOTE_RE = /^NOTE(?:\s|$)/;
const SUBTITLE_TAG_RE = /<\/?[a-zA-Z][^<>]*>/g;

function cleanCueText(raw: string): string {
  return raw.replace(SUBTITLE_TAG_RE, '').trim();
}

/** Parse a sidecar subtitle file by extension (.srt default, .vtt supported). */
export async function parseSubtitles(file: File): Promise<SubtitleCue[]> {
  const text = (await file.text()).replace(EOL_RE, '\n');
  return file.name.toLowerCase().endsWith('.vtt') ? parseVtt(text) : parseSrt(text);
}

/** Parse an `HH:MM:SS,mmm` / `HH:MM:SS.mmm` / `MM:SS.mmm` timestamp (ignoring trailing VTT settings) to ms. */
export function parseTimestamp(value: string): number | null {
  const match = TIMESTAMP_RE.exec(value.trim());
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (seconds >= 60 || (match[1] !== undefined && minutes >= 60)) return null;
  const ms = Number(match[4].padEnd(3, '0'));
  const total = ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
  return Number.isFinite(total) ? total : null;
}

function parseSrt(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const block of text.split(BLOCK_SEP_RE)) {
    const lines = block.split('\n');
    const timeIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeIndex === -1) continue;
    const timeLine = lines[timeIndex];
    const arrow = timeLine.indexOf('-->');
    const start = parseTimestamp(timeLine.slice(0, arrow));
    const end = parseTimestamp(timeLine.slice(arrow + 3));
    if (start == null || end == null || end < start) continue;
    const cueText = cleanCueText(lines.slice(timeIndex + 1).join('\n'));
    if (cueText) cues.push({ startMs: start, endMs: end, text: cueText });
  }
  return cues;
}

function parseVtt(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const lines = text.split('\n');
  let i = 0;
  // Skip the WEBVTT header block (everything before the first blank line).
  while (i < lines.length && lines[i].trim() !== '') i++;

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (VTT_NOTE_RE.test(line.trim())) {
      while (i < lines.length && lines[i].trim() !== '') i++;
      continue;
    }
    const arrow = line.indexOf('-->');
    if (arrow === -1) continue;
    const start = parseTimestamp(line.slice(0, arrow));
    const end = parseTimestamp(line.slice(arrow + 3));
    if (start == null || end == null || end < start) continue;
    const textLines: string[] = [];
    i++;
    while (i < lines.length && lines[i].trim() !== '') {
      textLines.push(lines[i]);
      i++;
    }
    const cueText = cleanCueText(textLines.join('\n'));
    if (cueText) cues.push({ startMs: start, endMs: end, text: cueText });
  }
  return cues;
}
