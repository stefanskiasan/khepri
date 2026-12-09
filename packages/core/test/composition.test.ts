import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompositionError, defineComposition, resolveProps, resolveSize, type StandardSchemaV1 } from '../src/index.ts';

/** Tiny hand-written Standard Schema so the test needs no dependency. */
const titleSchema: StandardSchemaV1<{ title: string }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (v) =>
      typeof v === 'object' && v !== null && typeof (v as { title?: unknown }).title === 'string'
        ? { value: v as { title: string } }
        : { issues: [{ message: 'expected a string', path: ['title'] }] },
  },
};

const base = {
  id: 'hello-khepri',
  schema: titleSchema,
  defaultProps: { title: 'Hallo' },
  fps: 30,
  durationInFrames: 90,
  size: { width: 1920, height: 1080 },
};

test('defines a frozen composition', async () => {
  const c = defineComposition(base);
  assert.equal(c.fps.rate.toString(), '30');
  assert.ok(Object.isFrozen(c));
  assert.deepEqual(await resolveProps(c), { title: 'Hallo' });
});

test('supports responsive multi-format sizes', () => {
  const c = defineComposition({ ...base, size: ['16:9', '9:16', { width: 1080, height: 1080 }] });
  assert.equal(c.sizes.length, 3);
});

test('reports invalid props with their path', async () => {
  const c = defineComposition(base);
  await assert.rejects(resolveProps(c, { title: 3 }), /title: expected a string/);
});

test('rejects bad ids, durations and odd sizes', () => {
  assert.throws(() => defineComposition({ ...base, id: 'Bad Id' }), CompositionError);
  assert.throws(() => defineComposition({ ...base, durationInFrames: 0 }), CompositionError);
  assert.throws(() => defineComposition({ ...base, size: { width: 1921, height: 1080 } }), CompositionError);
});

test('resolves aspect presets to even pixel sizes', () => {
  assert.deepEqual(resolveSize('16:9'), { width: 1920, height: 1080 });
  assert.deepEqual(resolveSize('9:16'), { width: 1080, height: 1920 });
  assert.deepEqual(resolveSize('4:5'), { width: 1080, height: 1350 });
  assert.deepEqual(resolveSize('21:9'), { width: 2520, height: 1080 });
  assert.deepEqual(resolveSize('16:9', 720), { width: 1280, height: 720 });
});
