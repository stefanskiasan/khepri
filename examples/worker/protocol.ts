/** Messages between the page and the fractal worker. */
export interface FractalRequest {
  id: number;
  seconds: number;
  width: number;
  height: number;
}

export interface FractalReply {
  id: number;
  pixels: ArrayBuffer;
  /** Escape iterations summed over the image — shown as a caption. */
  checksum: number;
  /** The worker's own clock, to show it follows film time. */
  workerNow: number;
}

/** Messages to the orbits worker (it draws into a transferred canvas). */
export interface OrbitsInit {
  canvas: OffscreenCanvas;
  bodies: number;
}
