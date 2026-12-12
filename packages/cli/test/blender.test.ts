import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blenderArgs, cacheKey, findBlender, listFrames, pack, packArgs, parseBlenderArgs, parseFps, parseSequenceArgs } from '../src/blender.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'khepri-blender-test-'));

test('frame rates: integers, decimals and NTSC fractions up to 240', () => {
  assert.equal(parseFps('30'), '30');
  assert.equal(parseFps('29.97'), '29.97');
  assert.equal(parseFps('24000/1001'), '24000/1001');
  for (const bad of ['', '0', '-1', '241', '30;rm', '1e3', '30/0', 'abc']) assert.throws(() => parseFps(bad), /--fps/, bad);
});

test('blender options map to Blender names and are validated', () => {
  const o = parseBlenderArgs(['scene.blend', '--engine', 'cycles', '--device', 'metal', '--frames', '1-48', '--fps', '24', '-o', 'out/clip.mov']);
  assert.equal(o.engine, 'CYCLES');
  assert.equal(o.device, 'METAL');
  assert.deepEqual(o.frames, [1, 48]);
  assert.equal(o.fps, '24');
  assert.match(o.out, /out[\\/]clip\.mov$/);
  assert.equal(parseBlenderArgs(['scene.blend']).fps, '30');
  assert.match(parseBlenderArgs(['a/Shot 1.blend']).out, /Shot 1\.mov$/);
  assert.throws(() => parseBlenderArgs(['scene.txt']), /usage/);
  assert.throws(() => parseBlenderArgs(['scene.blend', '--engine', 'unreal']), /--engine/);
  assert.throws(() => parseBlenderArgs(['scene.blend', '--device', 'CUDA']), /cycles/);
  assert.throws(() => parseBlenderArgs(['scene.blend', '--frames', '9-3']), /A <= B/);
  assert.throws(() => parseBlenderArgs(['scene.blend', '-o', 'clip.mp4']), /\.mov/);
  assert.throws(() => parseBlenderArgs(['scene.blend', '--fps']), /needs a value/);
});

test('sequence needs a folder and a frame rate', () => {
  const o = parseSequenceArgs(['renders/', '--fps', '25']);
  assert.match(o.out, /renders\.mov$/);
  assert.throws(() => parseSequenceArgs(['renders/']), /--fps/);
  assert.throws(() => parseSequenceArgs(['--fps', '25']), /usage/);
});

test("Blender's command line: no Python, no network, the file before the render settings", () => {
  const o = parseBlenderArgs(['/p/scene.blend', '--engine', 'cycles', '--device', 'CPU', '--frames', '5-9']);
  const args = blenderArgs(o, '/tmp/frames');
  assert.deepEqual(args.slice(0, 4), ['-b', '-Y', '--offline-mode', o.blend]);
  for (const python of ['-y', '--enable-autoexec', '-P', '--python', '--python-expr', '--python-text', '--online-mode']) {
    assert.ok(!args.includes(python), python);
  }
  const file = args.indexOf(o.blend);
  for (const later of ['-E', '-o', '-F', '-s', '-e', '-a']) assert.ok(args.indexOf(later) > file, later);
  assert.ok(args.indexOf('-a') > args.indexOf('-e'), 'the range is set before rendering');
  assert.deepEqual(args.slice(-3), ['--', '--cycles-device', 'CPU']);
  assert.equal(args[args.indexOf('-F') + 1], 'PNG');
});

test('the render cache changes with the scene, the settings and Blender', () => {
  const o = parseBlenderArgs(['s.blend']);
  const a = cacheKey(o, new Uint8Array([1, 2]), 'Blender 5.3.0');
  assert.equal(a, cacheKey(o, new Uint8Array([1, 2]), 'Blender 5.3.0'));
  assert.notEqual(a, cacheKey(o, new Uint8Array([1, 3]), 'Blender 5.3.0'));
  assert.notEqual(a, cacheKey(o, new Uint8Array([1, 2]), 'Blender 5.4.0'));
  assert.notEqual(a, cacheKey({ ...o, fps: '24' }, new Uint8Array([1, 2]), 'Blender 5.3.0'));
  assert.notEqual(a, cacheKey({ ...o, frames: [1, 2] }, new Uint8Array([1, 2]), 'Blender 5.3.0'));
});

test('frames are ordered by number; symlinks, hidden and unnumbered files are ignored', () => {
  const dir = tmp();
  try {
    for (const n of [10, 9, 1, 2]) writeFileSync(join(dir, `shot_${n}.png`), '');
    writeFileSync(join(dir, '.shot_3.png'), '');
    writeFileSync(join(dir, 'cover.png'), '');
    writeFileSync(join(dir, 'notes.txt'), '');
    const outside = join(tmp(), 'secret_5.png');
    writeFileSync(outside, '');
    symlinkSync(outside, join(dir, 'shot_5.png'));
    const r = listFrames(dir);
    assert.deepEqual(r.files.map((f) => f.split(/[\\/]/).pop()), ['shot_1.png', 'shot_2.png', 'shot_9.png', 'shot_10.png']);
    assert.equal(r.codec, 'png');
    assert.equal(r.gaps, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one format per folder, unique numbers, frames required', () => {
  const dir = tmp();
  try {
    assert.throws(() => listFrames(dir), /no numbered frames/);
    writeFileSync(join(dir, 'a_1.png'), '');
    writeFileSync(join(dir, 'a_2.exr'), '');
    assert.throws(() => listFrames(dir), /mixes frame formats/);
    rmSync(join(dir, 'a_2.exr'));
    writeFileSync(join(dir, 'b_1.png'), '');
    assert.throws(() => listFrames(dir), /share number 1/);
    rmSync(join(dir, 'b_1.png'));
    writeFileSync(join(dir, 'a_2.jpg'), '');
    writeFileSync(join(dir, 'a_3.jpeg'), '');
    assert.throws(() => listFrames(dir), /mixes/);
    assert.throws(() => listFrames(join(dir, 'missing')), /does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const jpg = tmp();
  try {
    writeFileSync(join(jpg, 'x_1.jpg'), '');
    writeFileSync(join(jpg, 'x_2.jpeg'), '');
    assert.equal(listFrames(jpg).codec, 'mjpeg');
  } finally {
    rmSync(jpg, { recursive: true, force: true });
  }
});

test('FFmpeg only ever reads stdin and never overwrites', () => {
  const args = packArgs('png', '24', '/o/.x.mov');
  assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
  assert.equal(args.filter((a) => a === '-i').length, 1);
  assert.ok(args.includes('-n') && !args.includes('-y'));
  assert.equal(args[args.indexOf('-f') + 1], 'image2pipe');
  assert.ok(!packArgs('png', '24', 'o').includes('-apply_trc'));
  assert.ok(packArgs('exr', '24', 'o').includes('-apply_trc'));
});

test('Blender is found via the flag, the environment or PATH', () => {
  assert.equal(findBlender('/x/blender', {}), '/x/blender');
  assert.equal(findBlender(undefined, { KHEPRI_BLENDER: '/y/blender' }), '/y/blender');
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'blender'), '');
    assert.equal(findBlender(undefined, { PATH: dir }, 'linux'), join(dir, 'blender'));
    assert.equal(findBlender(undefined, { PATH: '/nonexistent' }, 'linux'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ffmpeg = process.env.KHEPRI_FFMPEG ?? 'ffmpeg';
const ffprobe = process.env.KHEPRI_FFPROBE ?? 'ffprobe';
const haveFfmpeg = spawnSync(ffmpeg, ['-version']).status === 0 && spawnSync(ffprobe, ['-version']).status === 0;

test('frames are packed into a lossless clip with alpha', { skip: !haveFfmpeg && 'needs ffmpeg and ffprobe' }, async () => {
  const dir = tmp();
  try {
    const frames = join(dir, 'frames');
    mkdirSync(frames);
    const gen = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=0.3,format=rgba', join(frames, 'f_%03d.png')]);
    assert.equal(gen.status, 0, String(gen.stderr));
    const { files, codec } = listFrames(frames);
    assert.equal(files.length, 3);
    const out = join(dir, 'clip.mov');
    await pack(files, codec, '10', out, ffmpeg);
    const probe = spawnSync(ffprobe, ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,pix_fmt,nb_read_frames,r_frame_rate', '-of', 'json', out], { encoding: 'utf8' });
    const s = (JSON.parse(probe.stdout) as { streams: Record<string, string>[] }).streams[0]!;
    assert.deepEqual([s.codec_name, s.pix_fmt, s.nb_read_frames, s.r_frame_rate], ['png', 'rgba', '3', '10/1']);
    assert.deepEqual(readdirSync(dir).sort(), ['clip.mov', 'frames'], 'no temporary files are left behind');

    // A symlink at the output is never written through.
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep');
    const link = join(dir, 'link.mov');
    symlinkSync(victim, link);
    await assert.rejects(pack(files, codec, '10', link, ffmpeg), /symlink/);
    assert.ok(existsSync(victim));

    // Garbage frames fail cleanly and leave nothing behind.
    const bad = join(dir, 'bad');
    mkdirSync(bad);
    writeFileSync(join(bad, 'f_1.png'), 'not a png');
    await assert.rejects(pack(listFrames(bad).files, 'png', '10', join(dir, 'bad.mov'), ffmpeg), /FFmpeg/);
    assert.ok(!existsSync(join(dir, 'bad.mov')));
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
