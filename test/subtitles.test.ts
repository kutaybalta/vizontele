import { describe, expect, it } from 'vitest';

import { parseSubtitles, parseTimestamp } from '../src/subtitles.js';

function fakeFile(content: string, name: string): File {
  return { text: async () => content, name } as unknown as File;
}

describe('Phase 5 — subtitle parsing', () => {
  it('parses timestamps', () => {
    expect(parseTimestamp('00:00:01,000')).toBe(1000);
    expect(parseTimestamp('00:01:02,345')).toBe(62345);
    expect(parseTimestamp('01:00:00.000')).toBe(3600000);
    expect(parseTimestamp('garbage')).toBeNull();
  });

  it('parses an SRT file into cues', async () => {
    const srt = '1\n00:00:01,000 --> 00:00:04,000\nHello world\n\n2\n00:00:05,000 --> 00:00:08,000\nSecond line';
    const cues = await parseSubtitles(fakeFile(srt, 'subs.srt'));
    expect(cues).toEqual([
      { startMs: 1000, endMs: 4000, text: 'Hello world' },
      { startMs: 5000, endMs: 8000, text: 'Second line' },
    ]);
  });

  it('parses a VTT file into the same cue shape', async () => {
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello\n\n00:00:05.000 --> 00:00:08.000\nWorld';
    const cues = await parseSubtitles(fakeFile(vtt, 'subs.vtt'));
    expect(cues).toEqual([
      { startMs: 1000, endMs: 4000, text: 'Hello' },
      { startMs: 5000, endMs: 8000, text: 'World' },
    ]);
  });

  it('skips malformed lines instead of throwing', async () => {
    const srt = 'garbage block\n\n1\nnot a time line\njunk\n\n2\n00:00:01,000 --> 00:00:04,000\nOK';
    const cues = await parseSubtitles(fakeFile(srt, 'subs.srt'));
    expect(cues).toEqual([{ startMs: 1000, endMs: 4000, text: 'OK' }]);
  });

  it('parses WebVTT cue settings and 1-2 digit fractional seconds', async () => {
    expect(parseTimestamp('00:01.5')).toBe(1500);
    expect(parseTimestamp('00:01.25 align:start position:50%')).toBe(1250);
    const vtt = 'WEBVTT\n\n00:01.5 --> 00:03.25 align:start position:50%\nLine 1\nLine 2';
    const cues = await parseSubtitles(fakeFile(vtt, 'subs.vtt'));
    expect(cues).toEqual([{ startMs: 1500, endMs: 3250, text: 'Line 1\nLine 2' }]);
  });
});
