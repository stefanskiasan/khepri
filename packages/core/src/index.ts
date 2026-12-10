export { Rational, FrameRate, TimeError } from './time.ts';
export {
  defineComposition,
  resolveProps,
  resolveSize,
  sizeLabel,
  pickSize,
  CompositionError,
  type Composition,
  type CompositionConfig,
  type StandardSchemaV1,
  type AspectPreset,
  type Size,
} from './composition.ts';
export { interpolate, spring, random, Easing, type InterpolateOptions, type SpringConfig } from './animate.ts';
export { PAGE_PROTOCOL, type KhepriPage, type PageMeta } from './page.ts';
export { hold, withHold, holdsSettled, openHolds, HoldTimeoutError, type HoldOptions } from './hold.ts';
export { audio, audioClips, type AudioClip } from './audio.ts';
export {
  markSequence,
  markCaptions,
  timelineMarkers,
  type SequenceMarker,
  type CaptionMarker,
  type TimelineMarkers,
  type MarkCaptionsOptions,
} from './timeline.ts';
export {
  parseSubtitles,
  fromWhisperJson,
  estimateWords,
  paginate,
  captionAt,
  wordStates,
  toSrt,
  toVtt,
  CaptionParseError,
  type Caption,
  type Word,
  type WordState,
  type PageOptions,
} from './captions.ts';
export { fade, slide, wipe, zoom, iris, styleToCss, type Presentation, type TransitionStyle, type Direction } from './transitions.ts';
