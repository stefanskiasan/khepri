import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FrameRate, Rational, TimeError } from '../src/index.ts';

const corpus = readFileSync(new URL('../../../spec/time-corpus.txt', import.meta.url), 'utf8');

test('matches the corpus shared with the Rust engine', () => {
  let cases = 0;
  for (const raw of corpus.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [fn, fd, frame, sn, sd, tn, td] = line.split(/\s+/).map(BigInt);
    const fps = new FrameRate(fn!, fd!);
    const t = fps.timeOf(frame!, new Rational(sn!, sd!));
    assert.ok(t.equals(new Rational(tn!, td!)), `timeOf: ${line} got ${t}`);
    assert.equal(fps.frameAt(t), frame, `frameAt: ${line}`);
    cases++;
  }
  assert.ok(cases >= 10);
});

test('reduces fractions and normalizes the sign', () => {
  assert.ok(new Rational(2, 4).equals(new Rational(1, 2)));
  assert.ok(new Rational(1, -2).equals(new Rational(-1, 2)));
  assert.throws(() => new Rational(1, 0), TimeError);
});

test('floors negative times toward -infinity', () => {
  assert.equal(new FrameRate(30).frameAt(new Rational(-1, 60)), -1n);
});

test('rejects non-positive frame rates', () => {
  assert.throws(() => new FrameRate(0), TimeError);
  assert.throws(() => new FrameRate(-30), TimeError);
});
