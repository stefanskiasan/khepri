//! Web Workers under the virtual clock, end to end in the pinned browser.
//! Skipped (with a note) when the browser is not installed
//! (`khepri browser install`).

use khepri_render::{OutputFormat, RenderError, RenderOptions, Source, VerifyOptions};
use std::path::{Path, PathBuf};

fn chrome() -> Option<PathBuf> {
    match khepri_browser::locate() {
        Ok(exe) => Some(exe.path),
        Err(e) => {
            eprintln!("skipping browser test: {e}");
            None
        }
    }
}

/// A minimal page speaking the engine protocol: 64x64, 30 fps.
fn page(frames: u32, setup: &str, render: &str) -> String {
    format!(
        "const S = {{}};
window.__khepri = {{
  protocol: 1,
  meta: {{ id: 't', fps: [30, 1], durationInFrames: {frames}, width: 64, height: 64 }},
  ready: (async () => {{ {setup} }})(),
  async seek(frame) {{ const t = frame * 1000 / 30; {render} }},
}};
const paint = (r, g, b) => {{
  const c = S.canvas || (S.canvas = Object.assign(document.body.appendChild(document.createElement('canvas')), {{ width: 64, height: 64 }}));
  const x = c.getContext('2d');
  x.fillStyle = `rgb(${{r}},${{g}},${{b}})`;
  x.fillRect(0, 0, 64, 64);
}};
const reply = (w) => new Promise((resolve) => w.addEventListener('message', (e) => resolve(e.data), {{ once: true }}));
"
    )
}

fn bundle(name: &str, files: &[(&str, &str)]) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("khepri-worker-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><html><body style=\"margin:0\"><script src=\"page.js\"></script></body></html>",
    )
    .unwrap();
    for (path, body) in files {
        std::fs::write(dir.join(path), body).unwrap();
    }
    dir
}

fn source(chrome: &Path, bundle: &Path) -> Source {
    Source {
        bundle: bundle.to_path_buf(),
        chrome: chrome.to_path_buf(),
        props: None,
        seed: "test".into(),
        verbose: false,
        ffmpeg: None,
        size: None,
        transparent: false,
        gl: khepri_browser::Gl::Off,
    }
}

fn render_pngs(
    chrome: &Path,
    bundle: &Path,
    concurrency: usize,
) -> Result<(PathBuf, khepri_render::RenderReport), RenderError> {
    let out = bundle.with_extension(format!("out{concurrency}"));
    let _ = std::fs::remove_dir_all(&out);
    let report = khepri_render::render(
        &RenderOptions {
            source: source(chrome, bundle),
            output: out.clone(),
            ffmpeg: PathBuf::from("ffmpeg-not-needed"),
            frames: None,
            crf: 18,
            concurrency,
            loudness: None,
            format: OutputFormat::PngSequence,
            motion_blur: None,
            segment: false,
            cache: None,
            otio: None,
            lut: None,
            hdr: None,
        },
        |_, _| {},
    )?;
    Ok((out, report))
}

fn verify(chrome: &Path, bundle: &Path) -> khepri_render::VerifyReport {
    khepri_render::verify(&VerifyOptions {
        source: source(chrome, bundle),
        frames: None,
        samples: 8,
        save_diffs: None,
    })
    .unwrap()
}

/// Top-left pixel of a rendered frame.
fn pixel(png_path: &Path) -> [u8; 3] {
    let decoder = png::Decoder::new(std::io::BufReader::new(
        std::fs::File::open(png_path).unwrap(),
    ));
    let mut reader = decoder.read_info().unwrap();
    let mut buf = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut buf).unwrap();
    let ch = info.color_type.samples();
    let p = &buf[..ch];
    [p[0], p[1], p[2]]
}

#[test]
fn worker_follows_film_time_and_loads_only_from_the_bundle() {
    let Some(chrome) = chrome() else { return };
    let worker = "importScripts('lib.js');
onmessage = (e) => {
  const frame = e.data;
  fetch('data.txt')
    .then((r) => r.text())
    .then((text) =>
      fetch('https://example.com/leak').then(() => 'leaked', () => 'blocked').then((ext) =>
        postMessage({ frame, now: Date.now(), perf: performance.now(), rand: Math.random(), lib: self.libValue, text, ext }),
      ),
    );
};";
    let setup = "S.w = new Worker('worker.js');";
    let render = "S.w.postMessage(frame);
const r = await reply(S.w);
if (Math.abs(r.perf - t) > 1e-6) throw new Error(`worker performance.now(): got ${r.perf}, want ${t}`);
const want = { now: 946684800000 + Math.floor(r.perf), lib: 7, text: 'DATA', ext: 'blocked', frame };
for (const k of Object.keys(want)) if (r[k] !== want[k]) throw new Error(`worker ${k}: got ${r[k]}, want ${want[k]}`);
paint(Math.floor(r.rand * 256), frame * 8, 0);";
    let dir = bundle(
        "clock",
        &[
            ("page.js", &page(12, setup, render)),
            ("worker.js", worker),
            ("lib.js", "self.libValue = 7;"),
            ("data.txt", "DATA"),
        ],
    );
    let (out, report) = render_pngs(&chrome, &dir, 2).unwrap();
    assert!(
        report
            .blocked_requests
            .iter()
            .any(|u| u.starts_with("https://example.com/leak")),
        "worker request was not blocked/recorded: {:?}",
        report.blocked_requests
    );
    assert_eq!(pixel(&out.join("frame-000005.png"))[1], 40);
    let v = verify(&chrome, &dir);
    assert!(v.mismatches.is_empty(), "{:?}", v.mismatches);
}

#[test]
fn offscreen_canvas_and_parallel_pages_match() {
    let Some(chrome) = chrome() else { return };
    let worker = "onmessage = (e) => {
  if (e.data.canvas) { self.ctx = e.data.canvas.getContext('2d'); return; }
  const f = e.data.frame;
  self.ctx.fillStyle = `rgb(${f * 10}, ${Math.floor(Math.random() * 256)}, 200)`;
  self.ctx.fillRect(0, 0, 64, 64);
};";
    let setup = "const c = Object.assign(document.body.appendChild(document.createElement('canvas')), { width: 64, height: 64 });
const off = c.transferControlToOffscreen();
S.w = new Worker('worker.js');
S.w.postMessage({ canvas: off }, [off]);";
    // Fire and forget: the frame waits until the worker has drawn.
    let render = "S.w.postMessage({ frame });";
    let dir = bundle(
        "offscreen",
        &[("page.js", &page(16, setup, render)), ("worker.js", worker)],
    );
    let (one, _) = render_pngs(&chrome, &dir, 1).unwrap();
    let (four, _) = render_pngs(&chrome, &dir, 4).unwrap();
    for f in 0..16 {
        let name = format!("frame-{f:06}.png");
        let a = std::fs::read(one.join(&name)).unwrap();
        let b = std::fs::read(four.join(&name)).unwrap();
        assert!(a == b, "frame {f} differs between 1 and 4 pages");
        assert_eq!(pixel(&one.join(&name))[0], u8::try_from(f * 10).unwrap());
    }
    let v = verify(&chrome, &dir);
    assert!(v.mismatches.is_empty(), "{:?}", v.mismatches);
}

#[test]
fn messages_from_several_workers_arrive_in_a_fixed_order() {
    let Some(chrome) = chrome() else { return };
    // Worker 0 works longest, so it would naturally answer last.
    let worker = "onmessage = (e) => {
  let x = 0;
  for (let i = 0; i < (3 - e.data.id) * 4e6; i++) x += Math.sqrt(i);
  postMessage({ id: e.data.id, x: x > 0 });
};";
    let setup = "S.ws = [0, 1, 2].map(() => new Worker('worker.js'));
S.order = [];
S.ws.forEach((w) => (w.onmessage = (e) => { S.order.push(e.data.id); if (S.order.length === 3) S.done(); }));";
    let render = "S.order = [];
const done = new Promise((resolve) => (S.done = resolve));
S.ws.forEach((w, id) => w.postMessage({ id }));
await done;
if (S.order.join() !== '0,1,2') throw new Error('delivery order ' + S.order.join());
paint(frame * 10, 0, 0);";
    let dir = bundle(
        "order",
        &[("page.js", &page(4, setup, render)), ("worker.js", worker)],
    );
    render_pngs(&chrome, &dir, 1).unwrap();
}

#[test]
fn history_dependent_worker_state_is_caught_by_verify() {
    let Some(chrome) = chrome() else { return };
    // Counts messages instead of deriving from the frame: breaks the contract.
    let worker = "let n = 0; onmessage = () => postMessage(++n);";
    let setup = "S.w = new Worker('worker.js');";
    let render = "S.w.postMessage(frame); const n = await reply(S.w); paint(n * 20, 0, 0);";
    let dir = bundle(
        "history",
        &[("page.js", &page(8, setup, render)), ("worker.js", worker)],
    );
    let v = verify(&chrome, &dir);
    assert!(
        !v.mismatches.is_empty(),
        "verify should expose history-dependent workers"
    );
}

fn render_error(name: &str, files: &[(&str, &str)]) -> String {
    let chrome = chrome().expect("checked by caller");
    let dir = bundle(name, files);
    match render_pngs(&chrome, &dir, 1) {
        Ok(_) => panic!("{name}: render should fail"),
        Err(e) => e.to_string(),
    }
}

#[test]
fn unsupported_worker_patterns_fail_loudly() {
    if chrome().is_none() {
        return;
    }
    let echo = "onmessage = (e) => postMessage(e.data);";
    let cases: [(&str, String, &str, &str); 7] = [
        (
            "shared",
            page(2, "new SharedWorker('worker.js');", ""),
            echo,
            "SharedWorker is not supported",
        ),
        (
            "late",
            page(2, "", "if (frame === 1) new Worker('worker.js');"),
            echo,
            "create Web Workers during setup",
        ),
        (
            "port",
            page(
                2,
                "S.w = new Worker('worker.js'); const c = new MessageChannel(); S.w.postMessage(c.port2, [c.port2]);",
                "",
            ),
            echo,
            "MessagePorts cannot be sent",
        ),
        (
            "nested",
            page(2, "S.w = new Worker('worker.js');", ""),
            "new Worker('other.js');",
            "nested workers are not supported",
        ),
        (
            "timer",
            page(2, "S.w = new Worker('worker.js');", ""),
            "setTimeout(() => {}, 1e6);",
            "still pending",
        ),
        (
            "missing",
            page(2, "S.w = new Worker('nope.js');", ""),
            echo,
            "failed to load",
        ),
        (
            "pingpong",
            page(
                2,
                "S.w = new Worker('worker.js'); S.w.onmessage = (e) => S.w.postMessage(e.data);",
                "if (frame === 1) S.w.postMessage('ping');",
            ),
            echo,
            "did not settle",
        ),
    ];
    for (name, page_js, worker, want) in cases {
        let err = render_error(name, &[("page.js", &page_js), ("worker.js", worker)]);
        eprintln!("{name}: {err}");
        assert!(err.contains(want), "{name}: expected '{want}' in: {err}");
    }
}

#[test]
fn webgl_is_off_by_default_and_deterministic_on_swiftshader() {
    let Some(chrome) = chrome() else { return };
    // Red when WebGL is unavailable; otherwise the frame number in green,
    // drawn by WebGL (clear + a shaded triangle).
    let setup = "const c = Object.assign(document.body.appendChild(document.createElement('canvas')), { width: 64, height: 64 });
S.gl = c.getContext('webgl2', { preserveDrawingBuffer: true, antialias: true });
if (!S.gl) S.canvas = c;
if (S.gl) {
  const g = S.gl;
  const sh = (type, src) => { const s = g.createShader(type); g.shaderSource(s, src); g.compileShader(s); return s; };
  const p = g.createProgram();
  g.attachShader(p, sh(g.VERTEX_SHADER, '#version 300 es\\nin vec2 a; out vec2 v; void main() { v = a; gl_Position = vec4(a * 0.5, 0, 1); }'));
  g.attachShader(p, sh(g.FRAGMENT_SHADER, '#version 300 es\\nprecision highp float; in vec2 v; uniform float t; out vec4 o; void main() { o = vec4(sin(v.x * 9.0 + t) * 0.5 + 0.5, v.y * 0.5 + 0.5, cos(t), 1); }'));
  g.linkProgram(p); g.useProgram(p);
  g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
  g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 0, 1]), g.STATIC_DRAW);
  g.enableVertexAttribArray(0); g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
  S.t = g.getUniformLocation(p, 't');
}";
    let render = "if (!S.gl) { paint(255, 0, 0); return; }
const g = S.gl;
g.clearColor(0, frame * 8 / 255, 1, 1); g.clear(g.COLOR_BUFFER_BIT);
g.uniform1f(S.t, t / 1000); g.drawArrays(g.TRIANGLES, 0, 3);";
    let dir = bundle("webgl", &[("page.js", &page(8, setup, render))]);

    let (off, _) = render_pngs(&chrome, &dir, 1).unwrap();
    assert_eq!(
        pixel(&off.join("frame-000003.png")),
        [255, 0, 0],
        "WebGL must be off by default"
    );

    let mut src = source(&chrome, &dir);
    src.gl = khepri_browser::Gl::Cpu;
    let out = dir.with_extension("gl");
    let _ = std::fs::remove_dir_all(&out);
    khepri_render::render(
        &RenderOptions {
            source: src.clone(),
            output: out.clone(),
            ffmpeg: PathBuf::from("ffmpeg-not-needed"),
            frames: None,
            crf: 18,
            concurrency: 2,
            loudness: None,
            format: OutputFormat::PngSequence,
            motion_blur: None,
            segment: false,
            cache: None,
            otio: None,
            lut: None,
            hdr: None,
        },
        |_, _| {},
    )
    .unwrap();
    assert_eq!(pixel(&out.join("frame-000003.png")), [0, 24, 255]);
    let v = khepri_render::verify(&VerifyOptions {
        source: src,
        frames: None,
        samples: 8,
        save_diffs: None,
    })
    .unwrap();
    assert!(v.mismatches.is_empty(), "{:?}", v.mismatches);
}
