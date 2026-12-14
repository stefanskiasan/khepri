/**
 * `khepri cloud render` — distributed rendering on Kubernetes.
 *
 * The composition is bundled locally, split into N contiguous frame ranges,
 * and each range is rendered by its own short-lived, hardened pod running the
 * Khepri worker image (cloud/Dockerfile). The coordinator talks to the
 * cluster only through `kubectl` with the user's own credentials (no stored
 * secrets, no extra storage): it streams the bundle into each pod
 * (`kubectl exec … tar -x`), runs `khepri render --segment` there, copies the
 * segment back (`kubectl exec … cat`) and joins the segments locally with
 * `khepri concat`, which also mixes the audio once.
 *
 * Pods run as non-root with a read-only root filesystem, no capabilities, no
 * privilege escalation, no service-account token, a NetworkPolicy that denies
 * all traffic, and a seccomp profile (cloud/seccomp-khepri.json). Chrome's
 * own sandbox stays on. Everything coming back from a pod is size-limited
 * and validated before use.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

export const DEFAULT_IMAGE = 'ghcr.io/theaisecurityarchitect/khepri-worker';
const WORKER = '/opt/khepri/khepri';
const MAX_SEGMENT_BYTES = 8 * 1024 ** 3;
/** Everything all pods of one run may send back together. */
const MAX_RUN_BYTES = 32 * 1024 ** 3;
const MAX_SIDECAR_BYTES = 1024 ** 2;
/** Render options forwarded to every worker (each takes one value). */
const FORWARDED = ['--props', '--crf', '--size', '--seed', '--motion-blur', '--shutter', '--gl'];
/** Options for the local join step. */
const CONCAT_OPTIONS = ['--loudness'];

export interface CloudOptions {
  entry: string;
  output: string;
  chunks: number;
  namespace: string;
  context?: string;
  image: string;
  /** `localhost/<file>` (profile installed on the nodes) or `unconfined` (explicit opt-in). */
  seccomp: string;
  /** `localhost/<profile>` for nodes that restrict unprivileged user namespaces (Ubuntu 23.10+). */
  apparmor?: string;
  timeoutSeconds: number;
  cpu: string;
  memory: string;
  /** Scratch space per pod (bundle + segment), e.g. 4Gi. */
  disk: string;
  frames?: [number, number];
  forwarded: string[];
  concat: string[];
  networkPolicy: boolean;
  kubectl: string;
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const IMAGE = /^[a-z0-9][a-z0-9._\-/:@]{0,254}$/;
const CONTEXT = /^[A-Za-z0-9][A-Za-z0-9._@:/-]{0,252}$/;
const QUANTITY = /^[0-9]+(\.[0-9]+)?(m|Ki|Mi|Gi|Ti)?$/;
const SECCOMP = /^(unconfined|localhost\/[A-Za-z0-9._-]{1,100}\.json)$/;
const APPARMOR = /^localhost\/[A-Za-z0-9._-]{1,100}$/;

export function parseCloudArgs(args: string[]): CloudOptions {
  const o: CloudOptions = {
    entry: '',
    output: 'out.mp4',
    chunks: 4,
    namespace: 'default',
    image: '',
    seccomp: 'localhost/khepri.json',
    timeoutSeconds: 1800,
    cpu: '2',
    memory: '4Gi',
    disk: '4Gi',
    forwarded: [],
    concat: [],
    networkPolicy: true,
    kubectl: process.env.KHEPRI_KUBECTL ?? 'kubectl',
  };
  const value = (i: number, name: string): string => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-o' || a === '--output') o.output = value(i++, a);
    else if (a === '--chunks' || a === '-n') o.chunks = Number(value(i++, a));
    else if (a === '--namespace') o.namespace = value(i++, a);
    else if (a === '--context') o.context = value(i++, a);
    else if (a === '--image') o.image = value(i++, a);
    else if (a === '--seccomp') o.seccomp = value(i++, a);
    else if (a === '--apparmor') o.apparmor = value(i++, a);
    else if (a === '--timeout') o.timeoutSeconds = Number(value(i++, a));
    else if (a === '--cpu') o.cpu = value(i++, a);
    else if (a === '--memory') o.memory = value(i++, a);
    else if (a === '--disk') o.disk = value(i++, a);
    else if (a === '--no-network-policy') o.networkPolicy = false;
    else if (a === '--frames') {
      const m = /^(\d+)-(\d+)$/.exec(value(i++, a));
      if (!m || Number(m[2]) < Number(m[1])) throw new Error('--frames expects A-B');
      o.frames = [Number(m[1]), Number(m[2])];
    } else if (FORWARDED.includes(a)) o.forwarded.push(a, value(i++, a));
    else if (CONCAT_OPTIONS.includes(a)) o.concat.push(a, value(i++, a));
    else if (a.startsWith('-')) throw new Error(`unknown option ${a} for khepri cloud render`);
    else if (!o.entry) o.entry = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!o.entry) throw new Error('usage: khepri cloud render <entry> --image <ref> [--chunks N] [-o out.mp4]');
  if (!o.image) throw new Error('--image is required (the Khepri worker image your cluster can pull; build it with cloud/build-image.sh)');
  validate(o);
  return o;
}

export function validate(o: CloudOptions): void {
  if (!Number.isInteger(o.chunks) || o.chunks < 1 || o.chunks > 256) throw new Error('--chunks must be an integer between 1 and 256');
  if (!DNS_LABEL.test(o.namespace)) throw new Error(`invalid namespace "${o.namespace}"`);
  if (o.context !== undefined && !CONTEXT.test(o.context)) throw new Error(`invalid context "${o.context}"`);
  if (!IMAGE.test(o.image)) throw new Error(`invalid image reference "${o.image}"`);
  if (!SECCOMP.test(o.seccomp)) throw new Error('--seccomp must be localhost/<profile>.json or unconfined');
  if (o.apparmor !== undefined && !APPARMOR.test(o.apparmor)) throw new Error('--apparmor must be localhost/<profile> (e.g. localhost/khepri-worker)');
  if (!Number.isInteger(o.timeoutSeconds) || o.timeoutSeconds < 60 || o.timeoutSeconds > 86_400) throw new Error('--timeout must be 60–86400 seconds');
  if (![o.cpu, o.memory, o.disk].every((q) => QUANTITY.test(q))) throw new Error('--cpu/--memory/--disk must be Kubernetes quantities (e.g. 2, 500m, 4Gi)');
  if (!['.mp4', '.mov', '.webm'].includes(extname(o.output).toLowerCase())) throw new Error('cloud rendering writes .mp4, .mov or .webm');
}

const LABEL = 'khepri.video/run';

/** The pod and NetworkPolicy manifests for one run (pure; unit-tested). */
export function manifests(o: CloudOptions, run: string): object {
  const labels = { 'app.kubernetes.io/name': 'khepri-worker', 'app.kubernetes.io/managed-by': 'khepri-cloud', [LABEL]: run };
  const seccompProfile =
    o.seccomp === 'unconfined' ? { type: 'Unconfined' } : { type: 'Localhost', localhostProfile: o.seccomp.slice('localhost/'.length) };
  const pods = Array.from({ length: o.chunks }, (_, k) => ({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: podName(run, k), labels },
    spec: {
      restartPolicy: 'Never',
      activeDeadlineSeconds: o.timeoutSeconds,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 10001,
        runAsGroup: 10001,
        fsGroup: 10001,
        seccompProfile,
        ...(o.apparmor ? { appArmorProfile: { type: 'Localhost', localhostProfile: o.apparmor.slice('localhost/'.length) } } : {}),
      },
      containers: [
        {
          name: 'render',
          image: o.image,
          imagePullPolicy: 'IfNotPresent',
          command: ['sleep', String(o.timeoutSeconds)],
          securityContext: {
            privileged: false,
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            runAsNonRoot: true,
            capabilities: { drop: ['ALL'] },
          },
          resources: {
            requests: { cpu: o.cpu, memory: o.memory, 'ephemeral-storage': o.disk },
            limits: { memory: o.memory, 'ephemeral-storage': o.disk },
          },
          volumeMounts: [
            { name: 'tmp', mountPath: '/tmp' },
            { name: 'shm', mountPath: '/dev/shm' },
          ],
        },
      ],
      volumes: [
        { name: 'tmp', emptyDir: { sizeLimit: o.disk } },
        { name: 'shm', emptyDir: { medium: 'Memory', sizeLimit: '1Gi' } },
      ],
    },
  }));
  const items: object[] = [...pods];
  if (o.networkPolicy) {
    items.push({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: `khepri-${run}`, labels },
      // No ingress or egress rules: all traffic is denied (kubectl exec goes through the kubelet).
      spec: { podSelector: { matchLabels: { [LABEL]: run } }, policyTypes: ['Ingress', 'Egress'] },
    });
  }
  return { apiVersion: 'v1', kind: 'List', items };
}

export const podName = (run: string, k: number): string => `khepri-${run}-${k}`;

/** Splits [a, b) into n contiguous ranges, exactly like the engine's --chunks. */
export function split(a: number, b: number, n: number): [number, number][] {
  const total = b - a;
  const count = Math.max(1, Math.min(n, total));
  return Array.from({ length: count }, (_, k) => [a + Math.floor((total * k) / count), a + Math.floor((total * (k + 1)) / count)]);
}

interface Kubectl {
  base: string[];
  bin: string;
}

function run(k: Kubectl, args: string[], opts: { input?: string; timeoutMs?: number } = {}): string {
  const r = spawnSync(k.bin, [...k.base, ...args], { input: opts.input, encoding: 'utf8', timeout: opts.timeoutMs, maxBuffer: 16 * 1024 ** 2 });
  if (r.error) throw new Error(`kubectl failed to start: ${r.error.message} (is kubectl installed? KHEPRI_KUBECTL overrides the path)`);
  if (r.status !== 0) throw new Error(`kubectl ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** Pod output is untrusted: strip terminal control sequences before printing it. */
export const clean = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

/** Shared byte budget for one run. */
interface Budget {
  left: number;
}

/** Runs kubectl with stdin from `feed` (a child's stdout) and/or stdout into a file (size-limited). */
function stream(k: Kubectl, args: string[], io: { feed?: NodeJS.ReadableStream; out?: string; limit?: number; budget?: Budget }): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(k.bin, [...k.base, ...args], { stdio: [io.feed ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let bytes = 0;
    child.stderr?.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-8000);
    });
    if (io.feed && child.stdin) io.feed.pipe(child.stdin);
    const file = io.out ? createWriteStream(io.out) : undefined;
    let over = false;
    child.stdout?.on('data', (c: Buffer) => {
      if (over) return;
      bytes += c.length;
      if (io.budget) io.budget.left -= c.length;
      if ((io.limit && bytes > io.limit) || (io.budget && io.budget.left < 0)) {
        over = true;
        child.kill();
        file?.destroy();
        fail(new Error(`output of kubectl ${args.slice(0, 3).join(' ')} exceeds its size limit`));
        return;
      }
      file?.write(c);
    });
    child.on('error', fail);
    child.on('close', (code) => {
      if (over) return;
      const finish = () =>
        code === 0 ? done(stderr) : fail(new Error(`kubectl ${args.slice(0, 3).join(' ')} … exited ${code}: ${clean(stderr.trim().split('\n').slice(-6).join('\n'))}`));
      if (file) file.end(finish);
      else finish();
    });
  });
}

export async function cloudRender(o: CloudOptions, engine: string, bundle: (entry: string, dir: string) => Promise<void>): Promise<number> {
  const k: Kubectl = { bin: o.kubectl, base: [...(o.context ? ['--context', o.context] : []), '--namespace', o.namespace] };
  if (!/@sha256:[0-9a-f]{64}$/.test(o.image)) console.error(`⚠ the image is not pinned by digest (…@sha256:…); pin it so every pod runs the exact same worker`);
  if (o.seccomp === 'unconfined') console.error('⚠ --seccomp unconfined: pods run without a seccomp filter (Chrome’s sandbox stays on). Prefer installing cloud/seccomp-khepri.json on the nodes.');

  const work = mkdtempSync(join(tmpdir(), 'khepri-cloud-'));
  const dir = join(work, 'bundle');
  const runId = randomBytes(5).toString('hex');
  let created = false;
  const deleteArgs = [...k.base, 'delete', 'pod,networkpolicy', '-l', `${LABEL}=${runId}`, '--ignore-not-found', '--wait=false'];
  const cleanup = () => {
    if (!created) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (spawnSync(k.bin, deleteArgs, { stdio: 'ignore', timeout: 60_000 }).status === 0) {
        created = false;
        return;
      }
    }
    // Pods also end by themselves at their deadline; say how to remove them now.
    console.error(`⚠ could not delete the worker pods of run ${runId}. Remove them with:\n    kubectl ${deleteArgs.join(' ')}`);
    created = false;
  };
  const onSignal = () => {
    cleanup();
    rmSync(work, { recursive: true, force: true });
    process.exit(130);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const sig of signals) process.once(sig, onSignal);
  try {
    await bundle(resolve(o.entry), dir);
    const info = spawnSync(engine, ['info', dir, ...forwardedFor('info', o.forwarded)], { encoding: 'utf8' });
    if (info.status !== 0) throw new Error(`could not read the composition: ${info.stderr}`);
    const meta = JSON.parse(info.stdout) as { durationInFrames: number; fps: [number, number]; width: number; height: number };
    const [a, b] = o.frames ? [o.frames[0], o.frames[1] + 1] : [0, meta.durationInFrames];
    if (b > meta.durationInFrames) throw new Error(`--frames ends after the composition (${meta.durationInFrames} frames)`);
    const ranges = split(a, b, o.chunks);
    const opts = { ...o, chunks: ranges.length };

    console.error(`𓆣 cloud render ${runId}: ${b - a} frames as ${ranges.length} pods in namespace ${o.namespace}`);
    created = true;
    run(k, ['apply', '-f', '-'], { input: JSON.stringify(manifests(opts, runId)) });
    const waitSeconds = Math.min(o.timeoutSeconds, 600);
    try {
      run(k, ['wait', '--for=condition=Ready', 'pod', '-l', `${LABEL}=${runId}`, `--timeout=${waitSeconds}s`], { timeoutMs: (waitSeconds + 30) * 1000 });
    } catch (e) {
      // Say why (unschedulable, image pull, seccomp profile missing on the node …).
      const events = spawnSync(k.bin, [...k.base, 'get', 'events', '--field-selector', 'type=Warning', '--sort-by=.lastTimestamp', '-o', 'custom-columns=OBJECT:.involvedObject.name,REASON:.reason,MESSAGE:.message'], {
        encoding: 'utf8',
      });
      const lines = (events.stdout ?? '').split('\n').filter((l) => l.includes(runId));
      throw new Error(`worker pods did not become ready: ${(e as Error).message}${lines.length ? `\n${lines.slice(-8).join('\n')}` : ''}`);
    }

    const ext = extname(o.output).toLowerCase();
    const budget: Budget = { left: MAX_RUN_BYTES };
    const segments = await Promise.all(
      ranges.map(async ([s, e], i) => {
        const pod = podName(runId, i);
        const exec = ['exec', '-i', pod, '-c', 'render', '--'];
        const tar = spawn('tar', ['-c', '-f', '-', '-C', dir, '.'], { stdio: ['ignore', 'pipe', 'inherit'] });
        await stream(k, ['exec', pod, '-c', 'render', '--', 'mkdir', '/tmp/b', '/tmp/out'], {});
        await stream(k, [...exec, 'tar', '-x', '-f', '-', '-C', '/tmp/b', '--no-same-owner', '--no-same-permissions'], { feed: tar.stdout });
        const remote = `/tmp/out/segment${ext}`;
        await stream(k, ['exec', pod, '-c', 'render', '--', WORKER, 'render', '/tmp/b', '--segment', '--frames', `${s}-${e - 1}`, '-o', remote, ...o.forwarded], {});
        const local = join(work, `segment-${String(i).padStart(4, '0')}${ext}`);
        await stream(k, ['exec', pod, '-c', 'render', '--', 'cat', remote], { out: local, limit: MAX_SEGMENT_BYTES, budget });
        await stream(k, ['exec', pod, '-c', 'render', '--', 'cat', `${remote}.json`], { out: `${local}.json`, limit: MAX_SIDECAR_BYTES, budget });
        checkSidecar(readFileSync(`${local}.json`, 'utf8'), { start: s, end: e, fps: meta.fps, width: meta.width, height: meta.height }, i);
        console.error(`  ✓ segment ${i}: frames ${s}–${e - 1}`);
        return local;
      }),
    );
    cleanup();

    const r = spawnSync(engine, ['concat', ...segments, '-o', resolve(o.output), '--bundle', dir, ...o.concat], { stdio: 'inherit' });
    return r.status ?? 1;
  } finally {
    cleanup();
    for (const sig of signals) process.off(sig, onSignal);
    rmSync(work, { recursive: true, force: true });
  }
}

/** A pod's sidecar must describe exactly the range and format it was asked for. */
export function checkSidecar(
  text: string,
  want: { start: number; end: number; fps: [number, number]; width: number; height: number },
  index: number,
): void {
  let v: { khepriSegment?: unknown; start?: unknown; end?: unknown; fps?: unknown; width?: unknown; height?: unknown };
  try {
    v = JSON.parse(text) as typeof v;
  } catch {
    throw new Error(`segment ${index}: the worker returned an invalid sidecar`);
  }
  const fps = Array.isArray(v.fps) ? v.fps : [];
  const ok =
    v.khepriSegment === 1 &&
    v.start === want.start &&
    v.end === want.end &&
    fps[0] === want.fps[0] &&
    fps[1] === want.fps[1] &&
    v.width === want.width &&
    v.height === want.height;
  if (!ok) throw new Error(`segment ${index}: the worker returned a segment that does not match frames ${want.start}–${want.end - 1} at ${want.width}x${want.height}`);
}

/** `info` only understands --props and --size. */
function forwardedFor(cmd: 'info', args: string[]): string[] {
  const keep = cmd === 'info' ? ['--props', '--size'] : [];
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 2) if (keep.includes(args[i]!)) out.push(args[i]!, args[i + 1]!);
  return out;
}
