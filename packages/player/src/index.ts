/**
 * <khepri-player> — embeds a Khepri bundle (built with `khepri bundle --player`)
 * and plays it in the browser with the engine's own clock, so the preview
 * matches the render frame for frame.
 *
 *   <script type="module" src="@khepri-video/player"></script>
 *   <khepri-player src="dist/index.html" controls></khepri-player>
 *
 * Attributes: src, props (JSON), controls, autoplay, loop, muted.
 * Events: ready (detail: meta), frame (detail: frame), khepri-error (detail: message).
 */

interface Meta {
  id: string;
  fps: [number, number];
  durationInFrames: number;
  width: number;
  height: number;
}

interface AudioClip {
  src: string;
  start: number;
  trimStart: number;
  duration?: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
}

interface Reply {
  khepri: 1;
  id?: number;
  type: 'hello' | 'meta' | 'done' | 'error';
  meta?: Meta;
  frame?: number;
  audio?: AudioClip[];
  message?: string;
}

const STYLE = `
:host { display: block; position: relative; background: #000; color: #fff; font: 13px/1.2 system-ui, sans-serif; overflow: hidden; }
.stage { position: absolute; inset: 0; overflow: hidden; }
iframe { position: absolute; left: 50%; top: 50%; border: 0; transform-origin: center; background: transparent; }
.bar { position: absolute; left: 0; right: 0; bottom: 0; display: flex; gap: 10px; align-items: center; padding: 8px 12px;
  background: linear-gradient(transparent, rgba(0,0,0,.75)); opacity: 0; transition: opacity .2s; }
:host(:hover) .bar, :host([paused]) .bar { opacity: 1; }
button { all: unset; cursor: pointer; width: 22px; text-align: center; font-size: 16px; }
input[type=range] { flex: 1; accent-color: #ffb000; }
.time { font-variant-numeric: tabular-nums; min-width: 92px; text-align: right; }
.error { position: absolute; inset: 0; padding: 16px; background: rgba(120,0,0,.92); white-space: pre-wrap; font: 12px/1.4 ui-monospace, monospace; overflow: auto; }
`;

export class KhepriPlayer extends HTMLElement {
  static observedAttributes = ['src', 'props', 'controls'];

  #iframe: HTMLIFrameElement;
  #stage: HTMLDivElement;
  #bar: HTMLDivElement;
  #range: HTMLInputElement;
  #time: HTMLSpanElement;
  #playBtn: HTMLButtonElement;
  #errorBox: HTMLDivElement;
  #meta: Meta | null = null;
  #audioClips: AudioClip[] = [];
  #frame = 0;
  #nextId = 1;
  #pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  #playing = false;
  #playStart = 0;
  #playFrom = 0;
  #seeking = false;
  #wanted: number | null = null;
  #raf = 0;
  #audioCtx: AudioContext | null = null;
  #buffers = new Map<string, AudioBuffer>();
  #sources: AudioBufferSourceNode[] = [];
  #resize = new ResizeObserver(() => this.#fit());

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style>
      <div class="stage"><iframe title="Khepri composition" sandbox="allow-scripts allow-same-origin"></iframe></div>
      <div class="bar" part="controls"><button class="play" aria-label="Play">▶</button>
        <input type="range" min="0" value="0" step="1" aria-label="Frame"><span class="time">0 / 0</span></div>`;
    this.#stage = root.querySelector('.stage')!;
    this.#iframe = root.querySelector('iframe')!;
    this.#bar = root.querySelector('.bar')!;
    this.#range = root.querySelector('input')!;
    this.#time = root.querySelector('.time')!;
    this.#playBtn = root.querySelector('.play')!;
    this.#errorBox = document.createElement('div');
    this.#errorBox.className = 'error';
    this.#playBtn.addEventListener('click', () => (this.#playing ? this.pause() : this.play()));
    this.#range.addEventListener('input', () => {
      this.pause();
      void this.seek(Number(this.#range.value));
    });
  }

  connectedCallback() {
    addEventListener('message', this.#onMessage);
    this.#resize.observe(this);
    this.#bar.hidden = !this.hasAttribute('controls');
    this.toggleAttribute('paused', true);
    this.#load();
  }

  disconnectedCallback() {
    removeEventListener('message', this.#onMessage);
    this.#resize.disconnect();
    this.pause();
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null) {
    if (!this.isConnected || old === value) return;
    if (name === 'controls') this.#bar.hidden = value === null;
    else this.#load();
  }

  get meta(): Meta | null {
    return this.#meta;
  }
  get currentFrame(): number {
    return this.#frame;
  }
  get durationInFrames(): number {
    return this.#meta?.durationInFrames ?? 0;
  }
  get playing(): boolean {
    return this.#playing;
  }

  #load() {
    const src = this.getAttribute('src');
    if (!src) return;
    this.pause();
    this.#meta = null;
    this.#errorBox.remove();
    for (const p of this.#pending.values()) p.reject(new Error('player reloaded'));
    this.#pending.clear();
    const url = new URL(src, location.href);
    const props = this.getAttribute('props');
    if (props) url.searchParams.set('props', props);
    this.#iframe.src = url.href;
  }

  #fit() {
    if (!this.#meta) return;
    const { width, height } = this.#meta;
    const s = Math.min(this.clientWidth / width, this.clientHeight / height) || 1;
    Object.assign(this.#iframe.style, {
      width: `${width}px`,
      height: `${height}px`,
      transform: `translate(-50%, -50%) scale(${s})`,
    });
  }

  #request(msg: object): Promise<Reply> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#iframe.contentWindow?.postMessage({ khepri: 1, id, ...msg }, '*');
    });
  }

  #onMessage = (event: MessageEvent): void => {
    if (event.source !== this.#iframe.contentWindow) return; // only our iframe
    const r = event.data as Reply;
    if (!r || r.khepri !== 1) return;
    if (r.type === 'hello') {
      void this.#init();
      return;
    }
    if (r.type === 'error') this.#showError(r.message ?? 'unknown error');
    const p = r.id !== undefined ? this.#pending.get(r.id) : undefined;
    if (!p) return;
    this.#pending.delete(r.id!);
    if (r.type === 'error') p.reject(new Error(r.message));
    else p.resolve(r);
  };

  async #init() {
    try {
      const r = await this.#request({ type: 'init' });
      this.#meta = r.meta!;
      this.#audioClips = r.audio ?? [];
      this.#range.max = String(this.#meta.durationInFrames - 1);
      this.#fit();
      await this.seek(0);
      this.dispatchEvent(new CustomEvent('ready', { detail: this.#meta }));
      if (this.hasAttribute('autoplay')) void this.play();
    } catch (e) {
      this.#showError(e instanceof Error ? e.message : String(e));
    }
  }

  #showError(message: string) {
    this.pause();
    this.#errorBox.textContent = `Khepri composition error:\n\n${message}`;
    this.shadowRoot!.append(this.#errorBox);
    this.dispatchEvent(new CustomEvent('khepri-error', { detail: message }));
  }

  /** Shows `frame`. Rapid calls coalesce to the latest frame. */
  async seek(frame: number): Promise<void> {
    if (!this.#meta) return;
    this.#wanted = Math.max(0, Math.min(this.#meta.durationInFrames - 1, Math.round(frame)));
    if (this.#seeking) return;
    this.#seeking = true;
    try {
      while (this.#wanted !== null) {
        const f = this.#wanted;
        this.#wanted = null;
        const r = await this.#request({ type: 'seek', frame: f });
        this.#frame = r.frame ?? f;
        if (r.audio) this.#audioClips = r.audio;
        this.#range.value = String(this.#frame);
        this.#time.textContent = `${this.#frame} / ${this.#meta.durationInFrames - 1}`;
        this.dispatchEvent(new CustomEvent('frame', { detail: this.#frame }));
      }
    } finally {
      this.#seeking = false;
    }
  }

  async play(): Promise<void> {
    if (!this.#meta || this.#playing) return;
    if (this.#frame >= this.#meta.durationInFrames - 1) await this.seek(0);
    this.#playing = true;
    this.toggleAttribute('paused', false);
    this.#playBtn.textContent = '❚❚';
    this.#playStart = performance.now();
    this.#playFrom = this.#frame;
    void this.#startAudio(this.#frame);
    const [num, den] = this.#meta.fps;
    const tick = () => {
      if (!this.#playing || !this.#meta) return;
      const elapsed = (performance.now() - this.#playStart) / 1000;
      let target = this.#playFrom + Math.floor((elapsed * num) / den);
      if (target >= this.#meta.durationInFrames) {
        if (this.hasAttribute('loop')) {
          this.#playStart = performance.now();
          this.#playFrom = 0;
          target = 0;
          this.#stopAudio();
          void this.#startAudio(0);
        } else {
          void this.seek(this.#meta.durationInFrames - 1);
          this.pause();
          return;
        }
      }
      if (!this.#seeking) void this.seek(target); // drop frames rather than lag
      this.#raf = requestAnimationFrame(tick);
    };
    this.#raf = requestAnimationFrame(tick);
  }

  pause(): void {
    this.#playing = false;
    cancelAnimationFrame(this.#raf);
    this.#stopAudio();
    this.toggleAttribute('paused', true);
    this.#playBtn.textContent = '▶';
  }

  async #startAudio(fromFrame: number) {
    if (this.hasAttribute('muted') || !this.#meta || this.#audioClips.length === 0) return;
    this.#audioCtx ??= new AudioContext();
    const ctx = this.#audioCtx;
    if (ctx.state === 'suspended') await ctx.resume();
    const [num, den] = this.#meta.fps;
    const from = (fromFrame * den) / num;
    const total = (this.#meta.durationInFrames * den) / num;
    const t0 = ctx.currentTime + 0.05;
    for (const c of this.#audioClips) {
      let buf = this.#buffers.get(c.src);
      if (!buf) {
        try {
          buf = await ctx.decodeAudioData(await (await fetch(c.src)).arrayBuffer());
          this.#buffers.set(c.src, buf);
        } catch {
          continue; // audio is best-effort in preview; the render mixes exactly
        }
      }
      if (!this.#playing) return;
      const len = Math.min(c.duration ?? Infinity, buf.duration - c.trimStart, total - c.start);
      const end = c.start + len;
      if (end <= from || len <= 0) continue;
      const skip = Math.max(0, from - c.start);
      const gain = ctx.createGain();
      const at = (s: number) => t0 + s - from;
      gain.gain.setValueAtTime(c.volume, t0);
      if (c.fadeIn > 0 && skip < c.fadeIn) {
        gain.gain.setValueAtTime((c.volume * skip) / c.fadeIn, at(Math.max(from, c.start)));
        gain.gain.linearRampToValueAtTime(c.volume, at(c.start + c.fadeIn));
      }
      if (c.fadeOut > 0) {
        gain.gain.setValueAtTime(c.volume, at(Math.max(from, end - c.fadeOut)));
        gain.gain.linearRampToValueAtTime(0, at(end));
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain).connect(ctx.destination);
      src.start(at(Math.max(from, c.start)), c.trimStart + skip, len - skip);
      this.#sources.push(src);
    }
  }

  #stopAudio() {
    for (const s of this.#sources) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.#sources = [];
  }
}

if (!customElements.get('khepri-player')) customElements.define('khepri-player', KhepriPlayer);

declare global {
  interface HTMLElementTagNameMap {
    'khepri-player': KhepriPlayer;
  }
}
