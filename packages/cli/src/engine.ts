/**
 * Finds or installs the Rust engine, the pinned browser and FFmpeg, so that
 * `npx khepri render` works on a fresh machine without Rust.
 *
 * Order: $KHEPRI_ENGINE → a development build in this repository → the cache
 * → a download from this version's GitHub release. Downloads are verified
 * against SHA-256 hashes shipped inside this package (engine-checksums.json),
 * so the integrity of the engine is tied to the package you installed.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import PINNED_FFMPEG from './ffmpeg.json' with { type: 'json' };

const HERE = dirname(fileURLToPath(import.meta.url));
const EXE = process.platform === 'win32' ? 'khepri.exe' : 'khepri';
export const REPO = 'theaisecurityarchitect/khepri';

/** This package's version (src/ and dist/ both sit next to package.json). */
export const VERSION: string = (JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8')) as { version: string }).version;

/** Rust target triple for this machine, or undefined when no prebuilt engine exists. */
export function engineTarget(platform = process.platform, arch = process.arch): string | undefined {
  const table: Record<string, string> = {
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
    'win32-x64': 'x86_64-pc-windows-msvc',
    // Windows on ARM runs the x64 builds under Windows 11's x64 emulation:
    // Chrome for Testing publishes no ARM64 Windows build of the browser.
    'win32-arm64': 'x86_64-pc-windows-msvc',
  };
  return table[`${platform}-${arch}`];
}

export function cacheDir(): string {
  if (process.env.KHEPRI_CACHE_DIR) return process.env.KHEPRI_CACHE_DIR;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'khepri');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'khepri', 'cache');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'khepri');
}

function devBuild(): string | undefined {
  for (const profile of ['release', 'debug']) {
    const candidate = resolve(HERE, '../../../engine/target', profile, EXE);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function checksums(): Record<string, string> | undefined {
  const file = join(HERE, 'engine-checksums.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : undefined;
}

export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Path of an installed engine, without downloading. */
export function findEngine(): string | undefined {
  if (process.env.KHEPRI_ENGINE) return process.env.KHEPRI_ENGINE;
  const dev = devBuild();
  if (dev) return dev;
  const cached = join(cacheDir(), 'engine', VERSION, EXE);
  return existsSync(cached) ? cached : undefined;
}

/** Returns the engine, downloading and verifying it on first use. */
export async function ensureEngine(log: (m: string) => void = (m) => console.error(m)): Promise<string> {
  const found = findEngine();
  if (found) return found;
  const target = engineTarget();
  if (!target) {
    throw new Error(
      `no prebuilt Khepri engine for ${process.platform}-${process.arch} yet. ` +
        `Build it from source (cargo build --release) and set KHEPRI_ENGINE.`,
    );
  }
  const sums = checksums();
  const expected = sums?.[target];
  if (!expected) throw new Error(`this @khepri-video/cli build carries no engine checksum for ${target}; set KHEPRI_ENGINE`);

  const url = `https://github.com/${REPO}/releases/download/v${VERSION}/khepri-engine-${target}.gz`;
  log(`𓆣 downloading the Khepri engine ${VERSION} (${target}) …`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`engine download failed: HTTP ${res.status} for ${url}`);
  const binary = gunzipSync(new Uint8Array(await res.arrayBuffer()));
  const actual = sha256(binary);
  if (actual !== expected) throw new Error(`engine checksum mismatch for ${target}: expected ${expected}, got ${actual} — refusing to run it`);

  const dest = join(cacheDir(), 'engine', VERSION, EXE);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, binary, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, dest);
  log(`  ✓ verified (sha256 ${actual.slice(0, 12)}…) → ${dest}`);
  return dest;
}

/** Makes sure the pinned, hash-verified browser is installed (the engine verifies it). */
export function ensureBrowser(engine: string): void {
  if (process.env.KHEPRI_CHROME) return;
  const probe = spawnSync(engine, ['browser', 'path'], { stdio: 'ignore' });
  if (probe.status === 0) return;
  console.error('𓆣 first run: installing the pinned, hash-verified headless browser …');
  // stdout → stderr: this also runs inside the MCP server, where stdout is the protocol.
  const r = spawnSync(engine, ['browser', 'install'], { stdio: ['ignore', 2, 2] });
  if (r.status !== 0) throw new Error('browser install failed (see above)');
}

interface PinnedFfmpeg {
  /** GitHub release tag that holds the binaries, e.g. "ffmpeg-9.1-khepri1". */
  release: string | null;
  checksums: Record<string, { ffmpeg: string; ffprobe: string }>;
}

async function download(url: string, expected: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const binary = gunzipSync(new Uint8Array(await res.arrayBuffer()));
  const actual = sha256(binary);
  if (actual !== expected) throw new Error(`checksum mismatch for ${url}: expected ${expected}, got ${actual} — refusing to run it`);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, binary, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, dest);
}

const works = (bin: string) => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0;

/**
 * FFmpeg + ffprobe: $KHEPRI_FFMPEG/$KHEPRI_FFPROBE, else Khepri's pinned static
 * build (downloaded once, verified by SHA-256), else the system's. The choice
 * is exported via the environment, so the engine (a child process) uses it.
 */
export async function ensureFfmpeg(log: (m: string) => void = (m) => console.error(m)): Promise<void> {
  if (process.env.KHEPRI_FFMPEG) return;
  const pinned = PINNED_FFMPEG as PinnedFfmpeg;
  const target = engineTarget();
  const sums = target ? pinned.checksums[target] : undefined;
  if (pinned.release && target && sums && process.env.KHEPRI_SYSTEM_FFMPEG !== '1') {
    const dir = join(cacheDir(), 'ffmpeg', pinned.release);
    const exe = process.platform === 'win32' ? '.exe' : '';
    const ffmpeg = join(dir, `ffmpeg${exe}`);
    const ffprobe = join(dir, `ffprobe${exe}`);
    if (!existsSync(ffmpeg) || !existsSync(ffprobe)) {
      log(`𓆣 first run: downloading FFmpeg (${pinned.release}, ${target}, GPL — see the release for sources) …`);
      const base = `https://github.com/${REPO}/releases/download/${pinned.release}`;
      await download(`${base}/ffmpeg-${target}.gz`, sums.ffmpeg, ffmpeg);
      await download(`${base}/ffprobe-${target}.gz`, sums.ffprobe, ffprobe);
      log('  ✓ verified');
    }
    process.env.KHEPRI_FFMPEG = ffmpeg;
    process.env.KHEPRI_FFPROBE = ffprobe;
    return;
  }
  if (works('ffmpeg')) return;
  const hint =
    process.platform === 'darwin'
      ? 'brew install ffmpeg'
      : process.platform === 'win32'
        ? 'winget install ffmpeg'
        : "sudo apt install ffmpeg   (or your distribution's package)";
  throw new Error(`FFmpeg was not found. Install it with:\n    ${hint}\n  or point KHEPRI_FFMPEG at an ffmpeg binary.`);
}

/** Everything the engine needs: itself, the browser and FFmpeg (encoding, video decoding). */
export async function ready(): Promise<string> {
  const engine = await ensureEngine();
  ensureBrowser(engine);
  await ensureFfmpeg();
  return engine;
}
