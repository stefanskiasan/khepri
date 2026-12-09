/**
 * Composition definition. A composition is a pure function of
 * (props, time) -> pixels; adapters (React, HTML, vanilla, ...) implement
 * `render` for their world. Props are validated with any Standard Schema
 * library (Zod, Valibot, ArkType, ...) — see https://standardschema.dev.
 */

import { FrameRate } from './time.ts';

/** Minimal Standard Schema v1 interface (vendored type, no runtime dep). */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) =>
      | StandardSchemaV1.Result<Output>
      | Promise<StandardSchemaV1.Result<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output };
  };
}

export declare namespace StandardSchemaV1 {
  type Result<Output> =
    | { readonly value: Output; readonly issues?: undefined }
    | { readonly issues: ReadonlyArray<Issue> };
  interface Issue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
  }
  type InferOutput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['output'];
}

/** Named aspect ratios, or explicit pixel sizes. */
export type AspectPreset = '16:9' | '9:16' | '1:1' | '4:5' | '4:3' | '21:9';
export interface Size {
  readonly width: number;
  readonly height: number;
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
  readonly size: Size | readonly (Size | AspectPreset)[];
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
  const sizes = Array.isArray(config.size) ? config.size : [config.size as Size];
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
