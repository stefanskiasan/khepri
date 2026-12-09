import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Easing, interpolate, random, spring } from '../src/index.ts';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('interpolate maps, clamps and supports multiple segments', () => {
  close(interpolate(5, [0, 10], [0, 100]), 50);
  close(interpolate(-5, [0, 10], [0, 100]), 0);
  close(interpolate(15, [0, 10], [0, 100]), 100);
  close(interpolate(15, [0, 10], [0, 100], { clamp: false }), 150);
  close(interpolate(15, [0, 10, 20], [0, 100, 0]), 50);
  close(interpolate(5, [0, 10], [0, 100], { easing: Easing.inQuad }), 25);
});

test('interpolate validates its ranges', () => {
  assert.throws(() => interpolate(0, [0], [0]), RangeError);
  assert.throws(() => interpolate(0, [0, 0], [0, 1]), RangeError);
});

test('bezier matches linear for the identity curve and hits endpoints', () => {
  const lin = Easing.bezier(0, 0, 1, 1);
  close(lin(0.3), 0.3, 1e-4);
  const ease = Easing.bezier(0.25, 0.1, 0.25, 1);
  assert.equal(ease(0), 0);
  assert.equal(ease(1), 1);
  assert.ok(ease(0.5) > 0.5);
});

test('spring starts at from, settles at to, and is deterministic', () => {
  assert.equal(spring({ time: 0, from: 0, to: 1 }), 0);
  close(spring({ time: 5, from: 0, to: 1 }), 1, 1e-4);
  assert.equal(spring({ time: 0.3 }), spring({ time: 0.3 }));
  // Underdamped springs overshoot.
  const peak = Math.max(...Array.from({ length: 100 }, (_, i) => spring({ time: i / 50, damping: 8 })));
  assert.ok(peak > 1);
});

test('random is seeded, stable and in [0, 1)', () => {
  assert.equal(random('a'), random('a'));
  assert.notEqual(random('a'), random('b'));
  for (let i = 0; i < 1000; i++) {
    const r = random(i);
    assert.ok(r >= 0 && r < 1);
  }
});
