/**
 * Readiness holds. Anything asynchronous a frame depends on (an image decode,
 * a font, data) takes a hold; the engine only captures once every hold is
 * released. A hold that is never released fails the render with its label —
 * never a silently half-loaded frame.
 *
 * Timeouts run on the browser's real clock (Khepri's virtual clock would
 * never advance while we wait).
 */

interface NativeTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

function timers(): NativeTimers {
  const g = globalThis as { __khepriClock?: { native: NativeTimers } };
  return g.__khepriClock?.native ?? { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id as number) };
}

export class HoldTimeoutError extends Error {
  override name = 'HoldTimeoutError';
}

const pending = new Map<number, { label: string; timer: unknown }>();
let nextId = 1;
let failure: Error | null = null;
let waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];

function flush(): void {
  if (!failure && pending.size > 0) return;
  const ws = waiters;
  waiters = [];
  for (const w of ws) (failure ? w.reject(failure) : w.resolve());
}

export interface HoldOptions {
  /** Fail the render if not released within this time (default 30 s). */
  timeoutMs?: number;
}

/** Takes a hold; call the returned function to release it (idempotent). */
export function hold(label: string, { timeoutMs = 30_000 }: HoldOptions = {}): () => void {
  const id = nextId++;
  const t = timers();
  const timer = t.setTimeout(() => {
    if (!pending.has(id)) return;
    const open = [...pending.values()].map((p) => `"${p.label}"`).join(', ');
    failure = new HoldTimeoutError(`hold "${label}" was not released within ${timeoutMs} ms (open holds: ${open})`);
    flush();
  }, timeoutMs);
  pending.set(id, { label, timer });
  return () => {
    const p = pending.get(id);
    if (!p) return;
    t.clearTimeout(p.timer);
    pending.delete(id);
    flush();
  };
}

/** Runs `work` under a hold. */
export async function withHold<T>(label: string, work: Promise<T> | (() => Promise<T>), options?: HoldOptions): Promise<T> {
  const release = hold(label, options);
  try {
    return await (typeof work === 'function' ? work() : work);
  } catch (e) {
    // A failed load must fail the frame, even if nobody awaits this promise.
    failure ??= e instanceof Error ? e : new Error(String(e));
    throw e;
  } finally {
    release();
  }
}

/** Resolves when no holds are open; rejects if one timed out. */
export function holdsSettled(): Promise<void> {
  if (failure) return Promise.reject(failure);
  if (pending.size === 0) return Promise.resolve();
  return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
}

/** @internal Test helper: forget all holds and failures. */
export function __resetHolds(): void {
  pending.clear();
  failure = null;
  waiters = [];
}

/** Labels of currently open holds (for diagnostics). */
export function openHolds(): string[] {
  return [...pending.values()].map((p) => p.label);
}
