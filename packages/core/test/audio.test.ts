import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audio, audioClips } from '../src/index.ts';

test('audio() normalizes, validates and merges identical clips', () => {
  audio({ src: './music.mp3', volume: 0.5 });
  audio({ src: './music.mp3', volume: 0.5 }); // e.g. registered again from render()
  audio({ src: './sfx.wav', start: 2, fadeOut: 0.25 });
  assert.equal(audioClips().length, 2);
  assert.deepEqual(audioClips()[0], { src: './music.mp3', start: 0, trimStart: 0, volume: 0.5, fadeIn: 0, fadeOut: 0 });
  assert.throws(() => audio({ src: './x.mp3', start: -1 }), RangeError);
  assert.throws(() => audio({ src: './x.mp3', volume: Number.NaN }), RangeError);
  assert.throws(() => audio({ src: '' }), TypeError);
});
