/**
 * Composition definition. A composition is a pure function of
 * (props, time) -> pixels; adapters (React, HTML, vanilla, ...) implement
 * `render` for their world. Props are validated with any Standard Schema
 * library (Zod, Valibot, ArkType, ...) — see https://standardschema.dev.
 */

import { FrameRate } from './time.ts';

/**
 * Standard Schema v1 (https://standardschema.dev), declared here so Khepri has
 * no runtime dependency. Matches the published spec exactly, so Zod, Valibot,
 * ArkType, … schemas are accepted as-is.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>;
}

export declare namespace StandardSchemaV1 {
  interface Props<Input = unknown, Output = Input> {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>;
    readonly types?: Types<Input, Output> | undefined;
  }
  type Result<Output> = SuccessResult<Output> | FailureResult;
  interface SuccessResult<Output> {
    readonly value: Output;
    readonly issues?: undefined;
  }
  interface FailureResult {
    readonly issues: ReadonlyArray<Issue>;
  }
  interface Issue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined;
  }
  interface PathSegment {
    readonly key: PropertyKey;
  }
  interface Types<Input = unknown, Output = Input> {
    readonly input: Input;
    readonly output: Output;
  }
  type InferInput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['input'];
  type InferOutput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['output'];
}

/** Named aspect ratios, or explicit pixel sizes. */
export type AspectPreset = '16:9' | '9:16' | '1:1' | '4:5' | '4:3' | '21:9';
export interface Size {
  readonly width: number;
  readonly height: number;
}

const PRESET_RATIOS: Record<AspectPreset, readonly [number, number]> = {
  '16:9': [16, 9],
  '9:16': [9, 16],
  '1:1': [1, 1],
  '4:5': [4, 5],
  '4:3': [4, 3],
  '21:9': [21, 9],
};

/**
 * Resolves a preset to pixels: the short side is `shortSide` (default 1080),
 * the long side follows the ratio, rounded to an even number (encoders need it).
 */
export function resolveSize(size: Size | AspectPreset, shortSide = 1080): Size {
  if (typeof size === 'object') return size;
  const [w, h] = PRESET_RATIOS[size];
  const even = (n: number) => Math.round(n / 2) * 2;
  return w >= h
    ? { width: even((shortSide * w) / h), height: shortSide }
    : { width: shortSide, height: even((shortSide * h) / w) };
}

/** A stable label for a size: the preset itself, or "WIDTHxHEIGHT". */
export function sizeLabel(size: Size | AspectPreset): string {
  return typeof size === 'string' ? size : `${size.width}x${size.height}`;
}

/**
 * Picks the size to render: an explicit index, or the engine's `--size`
 * request (a label like "9:16" / "1080x1920", or an index), else the first.
 */
export function pickSize(sizes: readonly (Size | AspectPreset)[], request?: string | number): number {
  if (request === undefined || request === null || request === '') return 0;
  const asIndex = typeof request === 'number' ? request : /^\d+$/.test(request) ? Number(request) : NaN;
  if (Number.isInteger(asIndex)) {
    if (asIndex >= 0 && asIndex < sizes.length) return asIndex;
  } else {
    const i = sizes.findIndex((s) => sizeLabel(s) === request || sizeLabel(resolveSize(s)) === request);
    if (i >= 0) return i;
  }
  throw new CompositionError(`size "${request}" is not offered; available: ${sizes.map(sizeLabel).join(', ')}`);
}

export interface CompositionConfig<S extends StandardSchemaV1> {
  /** Stable id: lowercase letters, digits and dashes. */
  readonly id: string;
  readonly schema: S;
  readonly defaultProps: StandardSchemaV1.InferOutput<S>;
  readonly fps: FrameRate | number;
  /** Duration in frames. */
  readonly durationInFrames: number;
  /** One size, or several for responsive multi-format compositions. */
  readonly size: Size | AspectPreset | readonly (Size | AspectPreset)[];
}

export interface Composition<S extends StandardSchemaV1> {
  readonly id: string;
  readonly schema: S;
  readonly defaultProps: StandardSchemaV1.InferOutput<S>;
  readonly fps: FrameRate;
  readonly durationInFrames: number;
  readonly sizes: readonly (Size | AspectPreset)[];
}

export class CompositionError extends Error {
  override name = 'CompositionError';
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function defineComposition<S extends StandardSchemaV1>(
  config: CompositionConfig<S>,
): Composition<S> {
  if (!ID.test(config.id)) {
    throw new CompositionError(`invalid composition id "${config.id}" (use lowercase-dashed)`);
  }
  if (!Number.isSafeInteger(config.durationInFrames) || config.durationInFrames <= 0) {
    throw new CompositionError(`durationInFrames must be a positive integer`);
  }
  const fps = typeof config.fps === 'number' ? new FrameRate(config.fps) : config.fps;
  const sizes: readonly (Size | AspectPreset)[] = Array.isArray(config.size)
    ? config.size
    : [config.size as Size | AspectPreset];
  if (sizes.length === 0) throw new CompositionError('at least one size is required');
  for (const s of sizes) {
    if (typeof s === 'object' && (!(s.width > 0) || !(s.height > 0) || s.width % 2 || s.height % 2)) {
      throw new CompositionError(`size ${s.width}x${s.height} must be positive and even`);
    }
  }
  return Object.freeze({
    id: config.id,
    schema: config.schema,
    defaultProps: config.defaultProps,
    fps,
    durationInFrames: config.durationInFrames,
    sizes: Object.freeze([...sizes]),
  });
}

/** Validates props; throws a readable error listing every issue. */
export async function resolveProps<S extends StandardSchemaV1>(
  comp: Composition<S>,
  props: unknown = comp.defaultProps,
): Promise<StandardSchemaV1.InferOutput<S>> {
  const result = await comp.schema['~standard'].validate(props);
  if (result.issues) {
    const lines = result.issues.map((i) => {
      const path = (i.path ?? [])
        .map((p) => String(typeof p === 'object' ? p.key : p))
        .join('.');
      return `  - ${path || '(root)'}: ${i.message}`;
    });
    throw new CompositionError(`invalid props for "${comp.id}":\n${lines.join('\n')}`);
  }
  return result.value;
}
