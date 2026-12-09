import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captionAt, estimateWords, fromWhisperJson, paginate, parseSubtitles, toSrt, toVtt, wordStates } from '../src/index.ts';
import { fade, iris, slide, styleToCss, wipe, zoom } from '../src/index.ts';

const SRT = `1
00:00:01,000 --> 00:00:02,500
Hello <b>world</b>

2
00:00:03,000 --> 00:00:04,000 align:start
Second line
`;

test('parses SRT and VTT (tags and cue settings stripped)', () => {
  const srt = parseSubtitles(SRT);
  assert.deepEqual(srt, [
    { text: 'Hello world', start: 1, end: 2.5 },
    { text: 'Second line', start: 3, end: 4 },
  ]);
  const vtt = parseSubtitles('WEBVTT\n\n00:01.500 --> 00:02.000\nshort form\n');
  assert.deepEqual(vtt, [{ text: 'short form', start: 1.5, end: 2 }]);
  assert.throws(() => parseSubtitles('00:00:02,000 --> 00:00:01,000\nx'), /ends before it starts/);
});

test('round-trips through SRT and VTT', () => {
  const caps = parseSubtitles(SRT);
  assert.deepEqual(parseSubtitles(toSrt(caps)), caps);
  assert.deepEqual(parseSubtitles(toVtt(caps)), caps);
  assert.match(toVtt(caps), /^WEBVTT\n\n00:00:01\.000 --> 00:00:02\.500/);
});

test('converts whisper.cpp JSON with sub-word tokens into words', () => {
  const json = {
    transcription: [
      {
        offsets: { from: 0, to: 1500 },
        text: ' Hello Khepri.',
        tokens: [
          { text: '[_BEG_]', offsets: { from: 0, to: 0 } },
          { text: ' Hello', offsets: { from: 0, to: 500 }, p: 0.98 },
          { text: ' Khe', offsets: { from: 600, to: 900 } },
          { text: 'pri', offsets: { from: 900, to: 1200 } },
          { text: '.', offsets: { from: 1200, to: 1300 } },
        ],
      },
    ],
  };
  const [c] = fromWhisperJson(json);
  assert.equal(c!.text, 'Hello Khepri.');
  assert.deepEqual(c!.words!.map((w) => [w.text, w.start, w.end]), [
    ['Hello', 0, 0.5],
    ['Khepri.', 0.6, 1.3],
  ]);
  assert.throws(() => fromWhisperJson({}), /transcription/);
});

test('estimates words, paginates and queries captions', () => {
  const long = { text: 'one two three four five six seven eight nine ten eleven twelve', start: 0, end: 6 };
  const w = estimateWords(long).words!;
  assert.equal(w.length, 12);
  assert.equal(w[0]!.start, 0);
  assert.ok(Math.abs(w[11]!.end - 6) < 1e-9);
  const pages = paginate([long], { maxChars: 20 });
  assert.ok(pages.length >= 3);
  assert.ok(pages.every((p) => p.text.length <= 20));
  assert.equal(captionAt(pages, 0)!.words![0]!.text, 'one');
  assert.equal(captionAt(pages, 99), undefined);
  const states = wordStates(pages[0]!, w[1]!.start + 0.01);
  assert.deepEqual(states.slice(0, 3).map((s) => s.state), ['past', 'active', 'future']);
});

test('transitions: endpoints show exactly one scene', () => {
  for (const p of [fade(), slide('left'), slide('up'), zoom()]) {
    assert.ok((p(0).entering.opacity ?? 1) === 0 || /100%|1\.1/.test(p(0).entering.transform ?? ''));
    const end = p(1);
    assert.ok(end.entering.opacity === undefined || end.entering.opacity === 1);
  }
  assert.equal(wipe('left')(0).entering.clipPath, 'inset(0 0 0 100%)');
  assert.equal(wipe('left')(1).entering.clipPath, 'inset(0 0 0 0%)');
  assert.equal(iris()(1).entering.clipPath, 'circle(71% at 50% 50%)');
  assert.equal(styleToCss({ opacity: 0.5, transform: 'scale(2)' }), 'opacity: 0.5; transform: scale(2)');
  assert.equal(fade()(2).entering.opacity, 1, 'progress is clamped');
});
