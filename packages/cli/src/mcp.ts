/**
 * `khepri mcp` — a Model Context Protocol server (JSON-RPC over stdio) so AI
 * agents (Claude Code, BrowserOS, Cursor, …) can inspect, render, verify and
 * look at Khepri compositions.
 *
 * Security: every path must stay inside the workspace root (the directory the
 * server was started in, or KHEPRI_MCP_ROOT). Rendering itself runs in the
 * engine's sandbox with the network blocked.
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { blender, parseBlenderArgs, parseFps, sequence, type BlenderOptions } from './blender.ts';
import { bundleAny } from './bundle.ts';
import { ensureFfmpeg, ready } from './engine.ts';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type Json = Record<string, unknown>;
interface ToolResult {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
}

export class McpError extends Error {}

/** Resolves a user path inside `root`, refusing anything outside. */
export function insideRoot(root: string, p: unknown, what: string): string {
  if (typeof p !== 'string' || p.trim() === '') throw new McpError(`${what} must be a non-empty path`);
  const abs = resolve(root, p);
  if (abs !== root && !abs.startsWith(root + sep)) throw new McpError(`${what} "${p}" is outside the workspace ${root}`);
  return abs;
}

/** Like `insideRoot` for an existing file, also refusing symlinks that lead out. */
export function realInsideRoot(root: string, p: unknown, what: string): string {
  const abs = insideRoot(root, p, what);
  let real: string;
  let realRoot: string;
  try {
    real = realpathSync(abs);
    realRoot = realpathSync(root);
  } catch {
    throw new McpError(`${what} "${String(p)}" does not exist`);
  }
  if (!real.startsWith(realRoot + sep)) throw new McpError(`${what} "${String(p)}" is outside the workspace ${root}`);
  return real;
}

/**
 * Like `insideRoot` for a path that will be written: the deepest folder that
 * already exists must still be inside the workspace after following
 * symlinks, and the path itself must not be a symlink.
 */
export function writableInsideRoot(root: string, p: unknown, what: string): string {
  const abs = insideRoot(root, p, what);
  if (lstatOk(abs) && lstatSync(abs).isSymbolicLink()) throw new McpError(`${what} "${String(p)}" is a symlink`);
  // Walk up to the deepest folder that exists (never above the workspace).
  let probe = abs;
  while (probe !== root && !existsSync(probe)) probe = dirname(probe);
  if (!existsSync(probe)) return abs; // nothing exists yet, so nothing can be a symlink
  const realRoot = realpathSync(root);
  const real = realpathSync(probe);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new McpError(`${what} "${String(p)}" is outside the workspace ${root} (via a symlink)`);
  return abs;
}

function lstatOk(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Where a composition bundled for MCP may import from: the workspace and ancestor node_modules. */
export function mcpImportRoots(root: string): string[] {
  const roots = [realpathSync(root)];
  for (let dir = dirname(root); dirname(dir) !== dir; dir = dirname(dir)) {
    const nm = join(dir, 'node_modules');
    if (existsSync(nm)) roots.push(realpathSync(nm));
  }
  return roots;
}

/** `--lut` / `--hdr` engine arguments, validated before anything runs. */
export function colorArgs(root: string, a: Json): string[] {
  const out: string[] = [];
  if (a.lut !== undefined) {
    if (typeof a.lut !== 'string' || !a.lut.toLowerCase().endsWith('.cube')) throw new McpError('lut must be a .cube file path');
    // The engine parses the LUT itself (size-limited, validated); the path is
    // passed as one argv entry and never reaches an FFmpeg filtergraph.
    out.push('--lut', realInsideRoot(root, a.lut, 'lut'));
  }
  if (a.hdr !== undefined) {
    if (a.hdr !== 'pq' && a.hdr !== 'hlg') throw new McpError('hdr must be "pq" or "hlg"');
    out.push('--hdr', a.hdr);
  }
  return out;
}

const common = {
  entry: { type: 'string', description: 'Composition entry (.ts, .tsx, .html) or bundle directory, relative to the workspace' },
  props: { type: 'object', description: 'Props (validated by the composition schema)' },
  size: { type: 'string', description: 'Composition size label (e.g. "9:16") or index' },
  gl: {
    type: 'string',
    enum: ['off', 'cpu', 'gpu'],
    description:
      'WebGL for 3D (Three.js, glTF). Off by default. cpu: SwiftShader, identical pixels on machines of the same CPU architecture (use this); gpu: faster, pixels depend on the GPU.',
  },
};

export const TOOLS = [
  {
    name: 'khepri_info',
    description: 'Composition metadata: id, fps, duration in frames, size, all offered sizes.',
    inputSchema: { type: 'object', properties: { entry: common.entry, gl: common.gl }, required: ['entry'] },
  },
  {
    name: 'khepri_frame',
    description: 'Render a single frame and return it as a PNG image — use this to look at your work.',
    inputSchema: {
      type: 'object',
      properties: { ...common, frame: { type: 'integer', minimum: 0, description: 'Frame index' } },
      required: ['entry', 'frame'],
    },
  },
  {
    name: 'khepri_check',
    description:
      'Layout lint on sampled frames: text outside the frame or clipped, tiny text, platform safe areas (9:16). Returns JSON issues.',
    inputSchema: { type: 'object', properties: { ...common, samples: { type: 'integer', minimum: 1, maximum: 200 } }, required: ['entry'] },
  },
  {
    name: 'khepri_verify',
    description: 'Prove determinism: renders sampled frames in two fresh browsers in opposite orders and compares pixels.',
    inputSchema: { type: 'object', properties: { ...common, samples: { type: 'integer', minimum: 2, maximum: 200 } }, required: ['entry'] },
  },
  {
    name: 'khepri_render',
    description: 'Render the composition to a file (mp4, mov/ProRes alpha, webm alpha, gif, or a directory ending in / for PNGs).',
    inputSchema: {
      type: 'object',
      properties: {
        ...common,
        output: { type: 'string', description: 'Output path inside the workspace' },
        transparent: { type: 'boolean' },
        motionBlur: { type: 'integer', minimum: 1, maximum: 64, description: 'Sub-frames per frame' },
        lut: { type: 'string', pattern: '\\.[cC][uU][bB][eE]$', description: '3D LUT (.cube, inside the workspace) applied to every frame' },
        hdr: {
          type: 'string',
          enum: ['pq', 'hlg'],
          description:
            'Deliver BT.2020 10-bit HDR (SDR content in an HDR container, reference white 203 cd/m²). Needs mp4, mov or webm output.',
        },
        frames: { type: 'string', pattern: '^\\d+-\\d+$', description: 'Inclusive frame range A-B' },
        otio: {
          type: 'boolean',
          description: 'Also write an OpenTimelineIO timeline (<output>.otio) for editors like DaVinci Resolve: video, audio clips, named sequences, captions',
        },
        otioOutput: { type: 'string', description: 'Path of the .otio file inside the workspace (implies otio)' },
      },
      required: ['entry', 'output'],
    },
  },
  {
    name: 'khepri_blender',
    description:
      "Render a Blender scene (.blend, inside the workspace) with the user's own Blender install into a lossless .mov clip " +
      '(alpha kept with Film › Transparent) for <Video src>. Build the scene with a Blender MCP server, then call this. ' +
      "fps must equal the scene's frame rate. Cached: unchanged scene + settings are not rendered again. " +
      'Blender runs outside the sandbox with Python auto-run and network off; only use scenes you trust.',
    inputSchema: {
      type: 'object',
      properties: {
        blend: { type: 'string', pattern: '\\.[bB][lL][eE][nN][dD]$', description: 'Scene file inside the workspace' },
        output: { type: 'string', pattern: '\\.[mM][oO][vV]$', description: 'Clip path (.mov) inside the workspace' },
        fps: { type: 'string', description: 'Frame rate of the scene, e.g. "30" or "24000/1001" (default 30)' },
        frames: { type: 'string', pattern: '^\\d+-\\d+$', description: 'Inclusive Blender frame range A-B (default: the scene range)' },
        engine: { type: 'string', enum: ['eevee', 'cycles', 'workbench'], description: "Render engine (default: the scene's). EEVEE needs a GPU." },
        device: { type: 'string', enum: ['CPU', 'METAL', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI'], description: 'Cycles device' },
        force: { type: 'boolean', description: 'Render even if the cached clip is up to date' },
      },
      required: ['blend', 'output'],
    },
  },
  {
    name: 'khepri_sequence',
    description: 'Pack a folder of numbered PNG/JPEG/WebP/TIFF/EXR frames (inside the workspace) into a lossless .mov clip for <Video src>.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Folder with the frames, inside the workspace' },
        output: { type: 'string', pattern: '\\.[mM][oO][vV]$', description: 'Clip path (.mov) inside the workspace' },
        fps: { type: 'string', description: 'Frame rate the frames were made for, e.g. "30"' },
      },
      required: ['folder', 'output', 'fps'],
    },
  },
] as const;

/** Validated `khepri blender` options for the MCP tool (never a caller-chosen Blender binary). */
export function blenderToolOptions(root: string, a: Json): BlenderOptions {
  const blend = realInsideRoot(root, a.blend, 'blend');
  const output = writableInsideRoot(root, a.output, 'output');
  const argv = ['scene.blend', '-o', 'clip.mov'];
  for (const [k, flag] of [['fps', '--fps'], ['frames', '--frames'], ['engine', '--engine'], ['device', '--device']] as const) {
    if (a[k] === undefined) continue;
    if (typeof a[k] !== 'string') throw new McpError(`${k} must be a string`);
    argv.push(flag, a[k]);
  }
  if (a.force === true) argv.push('--force');
  return { ...parseBlenderArgsChecked(argv), blend, out: output };
}

function parseBlenderArgsChecked(argv: string[]): BlenderOptions {
  try {
    return parseBlenderArgs(argv);
  } catch (e) {
    throw new McpError((e as Error).message);
  }
}

async function runEngine(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const engine = await ready();
  return new Promise((ok, fail) => {
    const child = spawn(engine, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', fail);
    child.on('close', (code) => ok({ code: code ?? 1, stdout, stderr: stderr.replace(/\r[^\n]*/g, '').trim() }));
  });
}

async function withBundle<T>(root: string, entry: unknown, fn: (dir: string) => Promise<T>): Promise<T> {
  const abs = realInsideRoot(root, entry, 'entry');
  const dir = mkdtempSync(join(tmpdir(), 'khepri-mcp-'));
  try {
    // Imports may not leave the workspace either (checked after symlinks) —
    // except into node_modules folders above it, where npm workspaces hoist
    // dependencies when the server runs in a monorepo package.
    await bundleAny(abs, dir, false, mcpImportRoots(root));
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function commonArgs(a: Json): string[] {
  const out: string[] = [];
  if (a.gl !== undefined) {
    if (a.gl !== 'off' && a.gl !== 'cpu' && a.gl !== 'gpu') throw new McpError('gl must be "off", "cpu" or "gpu"');
    out.push('--gl', a.gl);
  }
  if (a.props !== undefined) out.push('--props', JSON.stringify(a.props));
  if (typeof a.size === 'string' || typeof a.size === 'number') out.push('--size', String(a.size));
  return out;
}

/**
 * The engine's --otio flag for khepri_render: next to the output by default,
 * or an explicit .otio path that must stay inside the workspace (its media
 * folder, <file>.otio.media/, is created next to it).
 */
export function otioArg(root: string, a: Json): string | undefined {
  if (a.otioOutput !== undefined) {
    const path = writableInsideRoot(root, a.otioOutput, 'otioOutput');
    if (!/\.otio$/i.test(path)) throw new McpError('otioOutput must end in .otio');
    return `--otio=${path}`;
  }
  return a.otio === true ? '--otio' : undefined;
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

export async function callTool(root: string, name: string, a: Json): Promise<ToolResult> {
  switch (name) {
    case 'khepri_info':
      return withBundle(root, a.entry, async (dir) => {
        const r = await runEngine(['info', dir, ...commonArgs({ gl: a.gl })]);
        return r.code === 0 ? text(r.stdout) : text(r.stderr, true);
      });
    case 'khepri_frame': {
      const frame = Number(a.frame);
      if (!Number.isInteger(frame) || frame < 0) throw new McpError('frame must be a non-negative integer');
      return withBundle(root, a.entry, async (dir) => {
        const out = join(dir, '__frames') + sep;
        const r = await runEngine(['render', dir, '-o', out, '--format', 'png', '--frames', `${frame}-${frame}`, '-j', '1', ...commonArgs(a)]);
        if (r.code !== 0) return text(r.stderr, true);
        const png = readdirSync(out).find((f) => f.endsWith('.png'));
        if (!png) return text('no frame was produced', true);
        return {
          content: [
            { type: 'image', data: readFileSync(join(out, png)).toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: `frame ${frame} of ${relative(root, insideRoot(root, a.entry, 'entry'))}` },
          ],
        };
      });
    }
    case 'khepri_check':
      return withBundle(root, a.entry, async (dir) => {
        const r = await runEngine(['check', dir, '--json', '--samples', String(a.samples ?? 24), ...commonArgs(a)]);
        return r.stdout ? text(r.stdout, false) : text(r.stderr, true);
      });
    case 'khepri_verify':
      return withBundle(root, a.entry, async (dir) => {
        const r = await runEngine(['verify', dir, '--samples', String(a.samples ?? 24), ...commonArgs(a)]);
        return text(r.stderr, r.code !== 0);
      });
    case 'khepri_render': {
      const output = writableInsideRoot(root, a.output, 'output') + (String(a.output).endsWith('/') ? sep : '');
      const otio = otioArg(root, a);
      const color = colorArgs(root, a);
      return withBundle(root, a.entry, async (dir) => {
        const args = ['render', dir, '-o', output, ...commonArgs(a), ...color];
        if (a.transparent === true) args.push('--transparent');
        if (a.motionBlur !== undefined) args.push('--motion-blur', String(a.motionBlur));
        if (typeof a.frames === 'string') args.push('--frames', a.frames);
        if (otio) args.push(otio);
        const r = await runEngine(args);
        return text(r.stderr, r.code !== 0);
      });
    }
    case 'khepri_blender':
    case 'khepri_sequence': {
      const lines: string[] = [];
      const log = (m: string) => lines.push(m);
      if (name === 'khepri_blender') {
        const o = blenderToolOptions(root, a);
        if (!/\.blend$/i.test(o.blend) || !/\.mov$/i.test(o.out)) throw new McpError('blend must be a .blend file and output a .mov path');
        await ensureFfmpeg(log);
        await blender(o, log);
      } else {
        const folder = realInsideRoot(root, a.folder, 'folder');
        const out = writableInsideRoot(root, a.output, 'output');
        if (!/\.mov$/i.test(out)) throw new McpError('output must end in .mov');
        let fps: string;
        try {
          fps = parseFps(typeof a.fps === 'string' ? a.fps : String(a.fps ?? ''));
        } catch (e) {
          throw new McpError((e as Error).message);
        }
        await ensureFfmpeg(log);
        await sequence({ input: folder, out, fps }, log);
      }
      return text(lines.join('\n'));
    }
    default:
      throw new McpError(`unknown tool "${name}"`);
  }
}

interface Request {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: Json;
}

export async function handle(root: string, req: Request, version: string): Promise<Json | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: req.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: req.id ?? null, error: { code, message } });
  const isNotification = req.id === undefined;
  try {
    switch (req.method) {
      case 'initialize': {
        const asked = String((req.params as { protocolVersion?: string } | undefined)?.protocolVersion ?? '');
        return reply({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'khepri', version },
          instructions:
            'Khepri renders deterministic videos from code. Use khepri_info to inspect, khepri_frame to look at frames, ' +
            'khepri_check for layout problems, khepri_verify to prove determinism, khepri_render to produce files. ' +
            '3D: build a scene with a Blender MCP server, turn it into a clip with khepri_blender, place it with <Video src>.',
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call': {
        const p = req.params as { name?: string; arguments?: Json } | undefined;
        if (!p?.name) return fail(-32602, 'missing tool name');
        try {
          return reply(await callTool(root, p.name, p.arguments ?? {}));
        } catch (e) {
          if (e instanceof McpError) return reply(text(e.message, true));
          const err = e as { errors?: { text: string }[]; message?: string };
          return reply(text(err.errors?.map((x) => x.text).join('\n') ?? err.message ?? String(e), true));
        }
      }
      default:
        return isNotification ? null : fail(-32601, `method not found: ${req.method}`);
    }
  } catch (e) {
    return isNotification ? null : fail(-32603, (e as Error).message);
  }
}

export async function serveMcp(version: string): Promise<void> {
  const root = resolve(process.env.KHEPRI_MCP_ROOT ?? process.cwd());
  const rl = createInterface({ input: process.stdin });
  const pending: Promise<void>[] = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req: Request;
    try {
      req = JSON.parse(line) as Request;
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      continue;
    }
    pending.push(
      handle(root, req, version).then((res) => {
        if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
      }),
    );
  }
  await Promise.all(pending);
}
