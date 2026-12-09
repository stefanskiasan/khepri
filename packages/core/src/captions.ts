/**
 * Captions as data: parse SRT / WebVTT / whisper.cpp JSON, page long
 * transcripts into readable captions, and query what is visible at a time.
 * Pure functions — rendering is up to the composition (or <Captions>).
 */

export interface Word {
  readonly text: string;
  /** Seconds. */
  readonly start: number;
  readonly end: number;
  readonly confidence?: number;
}

export interface Caption {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** Word timings, if known (whisper, or estimated with `estimateWords`). */
  readonly words?: readonly Word[];
}

export class CaptionParseError extends Error {
  override name = 'CaptionParseError';
}

function parseTimestamp(raw: string, line: number): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(raw.trim());
  if (!m) throw new CaptionParseError(`line ${line}: bad timestamp "${raw}"`);
  const [, h = '0', min, s, frac] = m;
  return Number(h) * 3600 + Number(min) * 60 + Number(s) + Number(frac!.padEnd(3, '0')) / 1000;
}

/** Parses SubRip (.srt) or WebVTT (.vtt). Cue settings and styling are ignored. */
export function parseSubtitles(text: string): Caption[] {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const out: Caption[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const arrow = line.indexOf('-->');
    if (arrow < 0) {
      i++;
      continue;
    }
    const start = parseTimestamp(line.slice(0, arrow), i + 1);
    const end = parseTimestamp(line.slice(arrow + 3).trim().split(/\s+/)[0]!, i + 1);
    if (end < start) throw new CaptionParseError(`line ${i + 1}: cue ends before it starts`);
    const body: string[] = [];
    i++;
    while (i < lines.length && lines[i]!.trim() !== '') body.push(lines[i++]!);
    const textOnly = body.join('\n').replace(/<[^>]+>/g, '').trim();
    if (textOnly) out.push({ text: textOnly, start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

interface WhisperSegment {
  offsets?: { from: number; to: number };
  text?: string;
  tokens?: { text: string; offsets?: { from: number; to: number }; p?: number }[];
}

/**
 * Converts whisper.cpp JSON (`whisper-cli -oj`, optionally `--max-len 1` /
 * `-ojf`) into captions with word timings (offsets are milliseconds).
 */
export function fromWhisperJson(json: unknown): Caption[] {
  const segments = (json as { transcription?: WhisperSegment[] })?.transcription;
  if (!Array.isArray(segments)) throw new CaptionParseError('not whisper.cpp JSON: missing "transcription" array');
  const out: Caption[] = [];
  for (const seg of segments) {
    if (!seg.offsets || typeof seg.text !== 'string') continue;
    const words: Word[] = [];
    for (const t of seg.tokens ?? []) {
      if (!t.offsets || /^\[.*\]$/.test(t.text.trim()) || t.text.trim() === '') continue; // [_BEG_] etc.
      const w = { text: t.text.trim(), start: t.offsets.from / 1000, end: t.offsets.to / 1000, ...(t.p !== undefined ? { confidence: t.p } : {}) };
      // whisper splits words into sub-tokens: a token without a leading
      // space (or a punctuation mark) continues the previous word.
      const isPunct = /^[.,!?;:'"…]+$/.test(w.text);
      const continues = words.length > 0 && (isPunct || !/^\s/.test(t.text));
      if (continues) {
        const prev = words.pop()!;
        words.push({ ...prev, text: prev.text + w.text, end: Math.max(prev.end, w.end) });
      } else {
        words.push(w);
      }
    }
    const text = seg.text.trim();
    if (!text) continue;
    out.push({ text, start: seg.offsets.from / 1000, end: seg.offsets.to / 1000, ...(words.length ? { words } : {}) });
  }
  return out;
}

/** Estimates word timings by distributing a caption's duration by word length. */
export function estimateWords(caption: Caption): Caption {
  if (caption.words?.length) return caption;
  const parts = caption.text.split(/\s+/).filter(Boolean);
  const weight = parts.reduce((n, w) => n + w.length + 1, 0) || 1;
  let t = caption.start;
  const span = caption.end - caption.start;
  const words = parts.map((text) => {
    const d = (span * (text.length + 1)) / weight;
    const w = { text, start: t, end: t + d };
    t += d;
    return w;
  });
  return { ...caption, words };
}

export interface PageOptions {
  /** Max characters per caption page (default 32 — about one line). */
  maxChars?: number;
  /** Max seconds per page (default 3). */
  maxDuration?: number;
  /** Start a new page after a pause longer than this (default 0.6 s). */
  maxGap?: number;
}

/** Splits word-timed captions into short pages — the "TikTok style". */
export function paginate(captions: readonly Caption[], { maxChars = 32, maxDuration = 3, maxGap = 0.6 }: PageOptions = {}): Caption[] {
  const words = captions.flatMap((c) => estimateWords(c).words ?? []);
  const pages: Caption[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    pages.push({ text: cur.map((w) => w.text).join(' '), start: cur[0]!.start, end: cur[cur.length - 1]!.end, words: cur });
    cur = [];
  };
  for (const w of words) {
    if (cur.length) {
      const first = cur[0]!;
      const last = cur[cur.length - 1]!;
      const chars = cur.reduce((n, x) => n + x.text.length + 1, 0) + w.text.length;
      if (chars > maxChars || w.end - first.start > maxDuration || w.start - last.end > maxGap || /[.!?]$/.test(last.text)) flush();
    }
    cur.push(w);
  }
  flush();
  return pages;
}

/** The caption visible at `seconds` (start inclusive, end exclusive). */
export function captionAt(captions: readonly Caption[], seconds: number): Caption | undefined {
  let lo = 0;
  let hi = captions.length - 1;
  let found: Caption | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = captions[mid]!;
    if (c.start <= seconds) {
      if (seconds < c.end) found = c;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found ?? captions.find((c) => c.start <= seconds && seconds < c.end);
}

export interface WordState {
  readonly text: string;
  readonly state: 'past' | 'active' | 'future';
  /** 0..1 progress through the word (1 once spoken). */
  readonly progress: number;
}

/** Per-word state of a caption at `seconds`, for karaoke-style highlighting. */
export function wordStates(caption: Caption, seconds: number): WordState[] {
  return (estimateWords(caption).words ?? []).map((w) => {
    const progress = Math.min(1, Math.max(0, (seconds - w.start) / Math.max(1e-6, w.end - w.start)));
    return { text: w.text, progress, state: seconds >= w.end ? 'past' : seconds >= w.start ? 'active' : 'future' };
  });
}

function stamp(t: number, sep: ',' | '.'): string {
  const ms = Math.round(t * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${pad(ms % 1000, 3)}`;
}

export function toSrt(captions: readonly Caption[]): string {
  return captions.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`).join('\n');
}

export function toVtt(captions: readonly Caption[]): string {
  return `WEBVTT\n\n${captions.map((c) => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}\n`).join('\n')}`;
}
