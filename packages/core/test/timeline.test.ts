import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markCaptions, markSequence, timelineMarkers } from '../src/index.ts';

test('markSequence() validates and merges identical declarations', () => {
  markSequence({ name: 'Intro', from: 0, durationInFrames: 60 });
  markSequence({ name: 'Intro', from: 0, durationInFrames: 60 }); // e.g. declared every frame
  markSequence({ name: 'Outro', from: 60, durationInFrames: 30 });
  assert.deepEqual(timelineMarkers().sequences, [
    { name: 'Intro', from: 0, durationInFrames: 60 },
    { name: 'Outro', from: 60, durationInFrames: 30 },
  ]);
  assert.throws(() => markSequence({ name: '', from: 0, durationInFrames: 1 }), TypeError);
  assert.throws(() => markSequence({ name: 'x', from: -1, durationInFrames: 1 }), RangeError);
  assert.throws(() => markSequence({ name: 'x', from: 0, durationInFrames: Infinity }), RangeError);
});

test('markCaptions() shifts captions onto the composition clock and cuts them off', () => {
  const captions = [
    { text: 'one', start: 0, end: 1 },
    { text: 'two', start: 1, end: 3 },
    { text: 'late', start: 5, end: 6 },
  ];
  markCaptions(captions, { offset: 2, end: 4.5 });
  markCaptions(captions, { offset: 2, end: 4.5 }); // same array again: ignored
  assert.deepEqual(timelineMarkers().captions, [
    { text: 'one', start: 2, end: 3 },
    { text: 'two', start: 3, end: 4.5 },
  ]);
  assert.throws(() => markCaptions(captions, { offset: Number.NaN }), RangeError);
});
