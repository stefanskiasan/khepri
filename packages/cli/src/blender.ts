/**
 * `khepri blender` and `khepri sequence` — bring 3D renders into a composition.
 *
 * Blender is an external program the user installs; Khepri never ships it and
 * never runs Python inside it. `khepri blender` only calls Blender's command
 * line (render a frame range to PNG files), then packs the frames into a
 * lossless clip (PNG in QuickTime, alpha kept) that `<Video>` plays frame-exact.
 *
 * `khepri sequence` packs any folder of PNG, JPEG, WebP, TIFF or OpenEXR frames
 * the same way. Frames are streamed to FFmpeg over stdin, so FFmpeg never
 * interprets a file name or pattern.
 *
 * Trust: Blender runs outside Khepri's sandbox with your user's rights. Python
 * auto-execution and network access are switched off on its command line, but
 * only render .blend files you trust.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

/** Decoder for each accepted frame format (image2pipe input codec). */
const CODECS: Record<string, string> = {
  '.png': 'png',
  '.jpg': 'mjpeg',
  '.jpeg': 'mjpeg',
  '.webp': 'webp',
  '.tif': 'tiff',
  '.tiff': 'tiff',
  '.exr': 'exr',
};

const ENGINES: Record<string, string> = {
  eevee: 'BLENDER_EEVEE',
  cycles: 'CYCLES',
  workbench: 'BLENDER_WORKBENCH',
};

const DEVICES = ['CPU', 'METAL', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI'];

export interface SequenceOptions {
  input: string;
  out: string;
  fps: string;
}

export interface BlenderOptions {
  blend: string;
  out: string;
  fps: string;
  frames?: [number, number];
  engine?: string;
  device?: string;
  blender?: string;
  force: boolean;
}

/** Frame rate as FFmpeg accepts it: an integer, a decimal or a fraction like 24000/1001, at most 240. */
export function parseFps(v: string | undefined): string {
  const s = (v ?? '').trim();
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?(?:\/(\d{1,6}))?$/.exec(s);
  if (!m) throw new Error(`--fps must be a number like 30, 29.97 or 24000/1001 (got "${v ?? ''}")`);
  const value = Number(m[2] ? `${m[1]}.${m[2]}` : m[1]) / (m[3] ? Number(m[3]) : 1);
  if (!(value > 0 && value <= 240)) throw new Error('--fps must be between 0 and 240');
  return s;
}

function flag(argv: string[], ...names: string[]): string | undefined {
  const i = argv.findIndex((a) => names.includes(a));
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('-')) throw new Error(`${argv[i]} needs a value`);
  return v;
}

function positional(argv: string[], withValue: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (withValue.includes(a)) i++;
    else if (!a.startsWith('-')) return a;
  }
  return undefined;
}

function defaultOut(input: string): string {
  const name = basename(input.replace(/[\\/]+$/, ''), extname(input)) || 'clip';
  return resolve(`${name}.mov`);
}

function checkOut(out: string): string {
  const abs = resolve(out);
  if (!/\.mov$/i.test(abs)) throw new Error('-o must end in .mov (lossless PNG frames in QuickTime, alpha kept)');
  return abs;
}

export function parseSequenceArgs(argv: string[]): SequenceOptions {
  const valued = ['-o', '--output', '--fps'];
  const input = positional(argv, valued);
  if (!input) throw new Error('usage: khepri sequence <folder> --fps N [-o clip.mov]');
  const fps = flag(argv, '--fps');
  if (fps === undefined) throw new Error('khepri sequence needs --fps (the frame rate the frames were made for)');
  return { input: resolve(input), out: checkOut(flag(argv, '-o', '--output') ?? defaultOut(input)), fps: parseFps(fps) };
}

export function parseBlenderArgs(argv: string[]): BlenderOptions {
  const valued = ['-o', '--output', '--fps', '--frames', '--engine', '--device', '--blender'];
  const blend = positional(argv, valued);
  if (!blend || !/\.blend$/i.test(blend)) {
    throw new Error('usage: khepri blender <scene.blend> [-o clip.mov] [--fps N] [--frames A-B] [--engine eevee|cycles|workbench] [--device CPU|METAL|…] [--force]');
  }
  const o: BlenderOptions = {
    blend: resolve(blend),
    out: checkOut(flag(argv, '-o', '--output') ?? defaultOut(blend)),
    fps: parseFps(flag(argv, '--fps') ?? '30'),
    force: argv.includes('--force'),
  };
  const frames = flag(argv, '--frames');
  if (frames !== undefined) {
    const m = /^(\d{1,7})-(\d{1,7})$/.exec(frames);
    if (!m || Number(m[1]) > Number(m[2])) throw new Error('--frames must be an inclusive range A-B with A <= B');
    o.frames = [Number(m[1]), Number(m[2])];
  }
  const engine = flag(argv, '--engine');
  if (engine !== undefined) {
    const e = ENGINES[engine.toLowerCase()];
    if (!e) throw new Error(`--engine must be one of ${Object.keys(ENGINES).join(', ')}`);
    o.engine = e;
  }
  const device = flag(argv, '--device');
  if (device !== undefined) {
    const d = device.toUpperCase();
    if (!DEVICES.includes(d)) throw new Error(`--device must be one of ${DEVICES.join(', ')}`);
    if (o.engine !== 'CYCLES') throw new Error('--device only applies to --engine cycles');
    o.device = d;
  }
  const bin = flag(argv, '--blender');
  if (bin !== undefined) o.blender = resolve(bin);
  return o;
}

/**
 * The frames of a folder, in playback order: regular files (no symlinks) of
 * one accepted format, sorted by the last number in their name.
 */
export function listFrames(dir: string): { files: string[]; codec: string; gaps: number } {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new Error(`${dir} does not exist`);
  }
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const byExt = new Map<string, { file: string; n: number }[]>();
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    const ext = extname(name).toLowerCase();
    if (!CODECS[ext]) continue;
    const file = join(dir, name);
    if (!lstatSync(file).isFile()) continue; // symlinks and folders are never followed
    const digits = /(\d+)(?!.*\d)/.exec(basename(name, extname(name)));
    if (!digits) continue;
    const list = byExt.get(ext) ?? [];
    list.push({ file, n: Number(digits[1]) });
    byExt.set(ext, list);
  }
  const codecs = new Set([...byExt.keys()].map((e) => CODECS[e]));
  if (codecs.size === 0) throw new Error(`no numbered frames (${Object.keys(CODECS).join(', ')}) in ${dir}`);
  if (codecs.size > 1) throw new Error(`${dir} mixes frame formats (${[...byExt.keys()].join(', ')}); keep one format per folder`);
  const frames = [...byExt.values()].flat().sort((a, b) => a.n - b.n || a.file.localeCompare(b.file));
  for (let i = 1; i < frames.length; i++) {
    if (frames[i]!.n === frames[i - 1]!.n) throw new Error(`two frames share number ${frames[i]!.n}: ${basename(frames[i - 1]!.file)}, ${basename(frames[i]!.file)}`);
  }
  const gaps = frames.length ? frames[frames.length - 1]!.n - frames[0]!.n + 1 - frames.length : 0;
  return { files: frames.map((f) => f.file), codec: [...codecs][0]!, gaps };
}

/** FFmpeg arguments that read concatenated frames from stdin and write a lossless .mov. */
export function packArgs(codec: string, fps: string, out: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'image2pipe',
    '-framerate',
    fps,
    '-c:v',
    codec,
    // OpenEXR holds linear light; show it the way Blender's "Standard" view does.
    ...(codec === 'exr' ? ['-apply_trc', 'iec61966_2_1'] : []),
    '-i',
    'pipe:0',
    '-map',
    '0:v:0',
    '-an',
    '-c:v',
    'png',
    '-pix_fmt',
    'rgba',
    '-f',
    'mov',
    '-n',
    out,
  ];
}

/** A fresh, unpredictable name next to `path` (never an existing file or symlink). */
function sibling(path: string, suffix: string): string {
  return join(dirname(path), `.${basename(path)}.${randomBytes(8).toString('hex')}.${suffix}`);
}

function ffmpegBin(): string {
  return process.env.KHEPRI_FFMPEG ?? 'ffmpeg';
}

function drained(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((done) => {
    const finish = () => {
      stream.off('drain', finish);
      stream.off('close', finish);
      done();
    };
    stream.on('drain', finish);
    stream.on('close', finish);
  });
}

/** Streams `files` into FFmpeg and atomically replaces `out` with the clip. */
export async function pack(files: string[], codec: string, fps: string, out: string, ffmpeg = ffmpegBin()): Promise<void> {
  if (!existsSync(dirname(out))) throw new Error(`folder ${dirname(out)} does not exist`);
  if (existsSync(out) && lstatSync(out).isSymbolicLink()) throw new Error(`${out} is a symlink; refusing to write through it`);
  const tmp = sibling(out, 'mov');
  const child = spawn(ffmpeg, packArgs(codec, fps, tmp), { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  const closed = new Promise<number>((ok, fail) => {
    child.on('error', fail);
    child.on('close', (code) => ok(code ?? 1));
  });
  // A write after FFmpeg exits fails with EPIPE; the exit code explains why.
  child.stdin.on('error', () => {});
  try {
    for (const f of files) {
      if (child.exitCode !== null) break;
      const ok = child.stdin.write(readFileSync(f));
      if (!ok) await drained(child.stdin);
    }
    child.stdin.end();
    const code = await closed;
    if (code !== 0) throw new Error(`FFmpeg could not pack the frames: ${stderr.trim() || `exit ${code}`}`);
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function sequence(o: SequenceOptions, log: (m: string) => void = (m) => console.error(m)): Promise<number> {
  const { files, codec, gaps } = listFrames(o.input);
  if (gaps > 0) log(`⚠ ${gaps} frame number(s) are missing; the clip plays the existing frames back to back`);
  await pack(files, codec, o.fps, o.out);
  log(`✓ ${files.length} frames @ ${o.fps} fps → ${o.out}`);
  return 0;
}

/** Blender: --blender, $KHEPRI_BLENDER, `blender` on PATH, then the usual install folders. */
export function findBlender(explicit?: string, env = process.env, platform = process.platform): string | undefined {
  if (explicit) return explicit;
  if (env.KHEPRI_BLENDER) return env.KHEPRI_BLENDER;
  const exe = platform === 'win32' ? 'blender.exe' : 'blender';
  for (const dir of (env.PATH ?? '').split(platform === 'win32' ? ';' : ':')) {
    if (dir && existsSync(join(dir, exe))) return join(dir, exe);
  }
  if (platform === 'darwin') {
    const app = '/Applications/Blender.app/Contents/MacOS/Blender';
    if (existsSync(app)) return app;
  }
  if (platform === 'win32') {
    const base = join(env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation');
    if (existsSync(base)) {
      const versions = readdirSync(base)
        .filter((d) => /^Blender \d/.test(d))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const v of versions) {
        const p = join(base, v, exe);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

/**
 * Blender's command line for one render: background, no Python auto-run, no
 * network, PNG frames into `framesDir`. Order matters: Blender applies
 * options left to right, so the file comes before the render settings.
 */
export function blenderArgs(o: BlenderOptions, framesDir: string): string[] {
  const args = ['-b', '-Y', '--offline-mode', o.blend];
  if (o.engine) args.push('-E', o.engine);
  args.push('-o', join(framesDir, 'frame_######'), '-F', 'PNG', '-x', '1');
  if (o.frames) args.push('-s', String(o.frames[0]), '-e', String(o.frames[1]));
  args.push('-a');
  if (o.device) args.push('--', '--cycles-device', o.device);
  return args;
}

/** What decides whether a render can be reused. */
export function cacheKey(o: BlenderOptions, blendBytes: Uint8Array, blenderVersion: string): string {
  const h = createHash('sha256');
  h.update(blendBytes);
  h.update(JSON.stringify({ v: 1, fps: o.fps, frames: o.frames ?? null, engine: o.engine ?? null, device: o.device ?? null, blenderVersion }));
  return h.digest('hex');
}

export const sidecarPath = (out: string): string => join(dirname(out), `.${basename(out)}.khepri-blender.json`);

function readSidecar(out: string): string | undefined {
  const p = sidecarPath(out);
  try {
    if (!lstatSync(p).isFile() || statSync(p).size > 4096) return undefined;
    return (JSON.parse(readFileSync(p, 'utf8')) as { key?: unknown }).key as string | undefined;
  } catch {
    return undefined;
  }
}

function writeSidecar(out: string, key: string): void {
  const p = sidecarPath(out);
  const tmp = sibling(p, 'tmp');
  const fd = openSync(tmp, 'wx', 0o644);
  try {
    writeSync(fd, `${JSON.stringify({ key })}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, p);
}

export async function blender(o: BlenderOptions, log: (m: string) => void = (m) => console.error(m)): Promise<number> {
  const st = existsSync(o.blend) ? lstatSync(o.blend) : undefined;
  if (!st?.isFile()) throw new Error(`${o.blend} is not a .blend file`);
  const bin = findBlender(o.blender);
  if (!bin) {
    throw new Error('Blender was not found. Install it from https://www.blender.org/download/ or point --blender / KHEPRI_BLENDER at the program.');
  }
  const ver = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (ver.error || ver.status !== 0) throw new Error(`could not run Blender at ${bin}: ${ver.error?.message ?? ver.stderr}`);
  const version = (ver.stdout.split('\n')[0] ?? '').trim();
  const key = cacheKey(o, readFileSync(o.blend), version);
  if (!o.force && existsSync(o.out) && readSidecar(o.out) === key) {
    log(`✓ ${basename(o.out)} is up to date (scene and settings unchanged; --force renders again)`);
    return 0;
  }
  const frames = mkdtempSync(join(tmpdir(), 'khepri-blender-'));
  try {
    log(`𓆣 ${version}: rendering ${basename(o.blend)}${o.frames ? ` frames ${o.frames[0]}-${o.frames[1]}` : ''} …`);
    const tail: string[] = [];
    const code = await new Promise<number>((ok, fail) => {
      const child = spawn(bin, blenderArgs(o, frames), { stdio: ['ignore', 'pipe', 'pipe'] });
      const onData = (c: Buffer) => {
        for (const line of c.toString().split(/\r?\n/)) {
          if (!line.trim()) continue;
          tail.push(line);
          if (tail.length > 40) tail.shift();
          const at = /\bRendering frame (\d+)|^Fra:\s*(\d+)/.exec(line.trim());
          if (at) process.stderr.write(`\r  frame ${at[1] ?? at[2]}   `);
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', fail);
      child.on('close', (c) => ok(c ?? 1));
    });
    process.stderr.write('\n');
    const rendered = readdirSync(frames).filter((f) => f.endsWith('.png'));
    if (code !== 0 || rendered.length === 0) {
      throw new Error(`Blender did not render any frames (exit ${code}):\n${tail.join('\n')}`);
    }
    const { files } = listFrames(frames);
    await pack(files, 'png', o.fps, o.out);
    writeSidecar(o.out, key);
    log(`✓ ${files.length} frames @ ${o.fps} fps → ${o.out}`);
    log('  Use it with <Video src="…"> (alpha is kept when the scene renders with Film › Transparent).');
    log(`  The clip plays at ${o.fps} fps: this must match the scene's frame rate in Blender (Output › Frame Rate).`);
    return 0;
  } finally {
    rmSync(frames, { recursive: true, force: true });
  }
}
