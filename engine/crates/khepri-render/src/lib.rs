//! Render orchestration: launch browser → serve bundle → seek on the virtual
//! clock → capture → encode. Also `verify`, which proves reproducibility.
//!
//! Page protocol (implemented by `@khepri-video/vanilla` and future adapters):
//! ```text
//! window.__khepri = {
//!   protocol: 1,
//!   ready: Promise<void>,
//!   meta: { id, fps: [num, den], durationInFrames, width, height },
//!   seek(frame: number): Promise<void>,   // resolves when the frame is drawn
//! }
//! ```
//! The engine injects `window.__khepriProps` and the virtual clock
//! (`clock.js`) before any page script runs.

mod blend;
pub mod color;
pub mod otio;
mod page;
pub mod segment;
pub mod serve;

pub use page::Meta;
use page::PageConfig;

use khepri_cdp::CdpError;
pub use khepri_encode::{Codec, Hdr};
use khepri_encode::{EncodeOptions, Encoder, Input};
use page::Engine;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc;
use std::time::{Duration, Instant};

#[derive(Debug)]
pub enum RenderError {
    Bundle(String),
    Browser(String),
    Cdp(CdpError),
    /// JavaScript error or determinism violation — fails the render loudly.
    Page(String),
    Encode(khepri_encode::EncodeError),
    Invalid(String),
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Bundle(m) => write!(f, "bundle error: {m}"),
            Self::Cdp(e) => write!(f, "{e}"),
            Self::Page(m) => {
                write!(f, "composition error: {m}")?;
                if m.contains("WebGL") || m.contains("webgl") {
                    write!(
                        f,
                        "\nhint: WebGL is off unless you ask for it: render with --gl cpu \
                         (SwiftShader, identical pixels on machines of the same CPU type) or --gl gpu (faster, \
                         pixels depend on the GPU)"
                    )?;
                }
                Ok(())
            }
            Self::Encode(e) => write!(f, "{e}"),
            Self::Browser(m) | Self::Invalid(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for RenderError {}

impl From<CdpError> for RenderError {
    fn from(e: CdpError) -> Self {
        Self::Cdp(e)
    }
}

impl From<khepri_encode::EncodeError> for RenderError {
    fn from(e: khepri_encode::EncodeError) -> Self {
        Self::Encode(e)
    }
}

/// Inputs shared by `render` and `verify`.
#[derive(Debug, Clone)]
pub struct Source {
    /// Directory containing `index.html` and the composition bundle.
    pub bundle: PathBuf,
    pub chrome: PathBuf,
    /// JSON props (validated by the page against the composition schema).
    pub props: Option<Value>,
    /// Seed for Math.random / crypto inside the page.
    pub seed: String,
    pub verbose: bool,
    /// Needed to decode video frames for the page.
    pub ffmpeg: Option<PathBuf>,
    /// Which of the composition's sizes to render (label like "9:16" or index).
    pub size: Option<String>,
    /// Render on a transparent background (alpha formats only).
    pub transparent: bool,
    /// WebGL in the page: off (default), SwiftShader on the CPU, or the GPU.
    pub gl: khepri_browser::Gl,
}

impl Source {
    fn page_config(&self) -> PageConfig {
        PageConfig {
            props: self.props.clone().unwrap_or(Value::Null),
            seed: self.seed.clone(),
            size: self.size.clone(),
            transparent: self.transparent,
        }
    }
}

/// What `render` writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputFormat {
    Video(Codec),
    /// A directory of lossless PNG frames (plus `audio.wav` if there is audio).
    PngSequence,
}

/// Temporal supersampling: `samples` sub-frames across the open shutter.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MotionBlur {
    pub samples: u32,
    /// Shutter angle in degrees (180 = film look, 360 = maximum blur).
    pub shutter: f64,
}

#[derive(Debug, Clone)]
pub struct RenderOptions {
    pub source: Source,
    pub output: PathBuf,
    pub ffmpeg: PathBuf,
    /// Restrict to a frame range (end exclusive).
    pub frames: Option<Range<u64>>,
    pub crf: u8,
    /// Number of pages rendering in parallel.
    pub concurrency: usize,
    /// Loudness normalization target (None: keep the mix as is).
    pub loudness: Option<khepri_audio::Target>,
    pub format: OutputFormat,
    pub motion_blur: Option<MotionBlur>,
    /// Write a video-only segment plus `<output>.json` (see [`segment`]).
    pub segment: bool,
    /// Content-addressed segment cache directory (segment mode only).
    pub cache: Option<PathBuf>,
    /// Also write an OpenTimelineIO timeline of the render here (see [`otio`]).
    pub otio: Option<PathBuf>,
    /// 3D LUT applied to every output frame (sRGB in, sRGB out).
    pub lut: Option<Arc<color::Lut>>,
    /// SDR-in-HDR delivery: BT.2020, 10-bit, PQ or HLG (see [`color`]).
    pub hdr: Option<Hdr>,
}

impl RenderOptions {
    /// LUT/HDR settings as recorded in cache keys and segment sidecars.
    #[must_use]
    pub fn color_id(&self) -> Value {
        json!({
            "lut": self.lut.as_ref().map(|l| l.digest_hex()),
            "hdr": self.hdr.map(Hdr::trc),
        })
    }
}

#[derive(Debug, Clone)]
pub struct RenderReport {
    pub meta: Meta,
    pub frames: u64,
    pub concurrency: usize,
    pub elapsed: Duration,
    pub blocked_requests: Vec<String>,
    pub audio: Option<AudioReport>,
    /// Served from the segment cache without rendering.
    pub cached: bool,
    /// The OpenTimelineIO file written, if requested.
    pub otio: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct AudioReport {
    pub clips: usize,
    /// Integrated loudness of the raw mix (LUFS), if measured.
    pub measured_lufs: Option<f64>,
    /// Target it was normalized to (LUFS), if any.
    pub target_lufs: Option<f64>,
    /// Where the audio went if not into the video (e.g. `audio.wav`), or
    /// why it was dropped.
    pub note: Option<String>,
}

/// A sensible default: half the cores, 1..=8.
#[must_use]
pub fn default_concurrency() -> usize {
    std::thread::available_parallelism()
        .map_or(2, |n| n.get() / 2)
        .clamp(1, 8)
}

fn bundle_root(bundle: &Path) -> Result<PathBuf, RenderError> {
    let root = bundle
        .canonicalize()
        .map_err(|e| RenderError::Bundle(format!("{}: {e}", bundle.display())))?;
    if !root.join("index.html").is_file() {
        return Err(RenderError::Bundle(format!(
            "{} has no index.html",
            root.display()
        )));
    }
    Ok(root)
}

fn check_range(range: &Range<u64>, meta: &Meta) -> Result<(), RenderError> {
    if range.start >= range.end || range.end > meta.duration_in_frames {
        return Err(RenderError::Invalid(format!(
            "frame range {}-{} is outside 0-{}",
            range.start,
            range.end.saturating_sub(1),
            meta.duration_in_frames.saturating_sub(1)
        )));
    }
    Ok(())
}

fn num(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite())
}

/// Turns page audio manifests into clips (deduplicated, sorted for a stable
/// mix order) and shifts them to the rendered window.
pub(crate) fn collect_clips(
    root: &Path,
    manifests: &[Value],
    offset: f64,
) -> Result<Vec<khepri_audio::Clip>, RenderError> {
    let mut unique: Vec<String> = manifests.iter().map(Value::to_string).collect();
    unique.sort();
    unique.dedup();
    let mut clips = Vec::new();
    for raw in unique {
        let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        let src = v["src"].as_str().unwrap_or_default();
        let serve::Resolved::File { path, .. } = serve::resolve(root, src) else {
            return Err(RenderError::Bundle(format!(
                "audio source {src} is not in the bundle"
            )));
        };
        let clip = khepri_audio::Clip {
            path,
            start: num(&v, "start").unwrap_or(0.0),
            trim_start: num(&v, "trimStart").unwrap_or(0.0).max(0.0),
            duration: num(&v, "duration").filter(|d| *d > 0.0),
            volume: num(&v, "volume").unwrap_or(1.0).max(0.0),
            fade_in: num(&v, "fadeIn").unwrap_or(0.0).max(0.0),
            fade_out: num(&v, "fadeOut").unwrap_or(0.0).max(0.0),
        };
        if let Some(c) = clip.shifted(offset) {
            clips.push(c);
        }
    }
    Ok(clips)
}

pub(crate) fn sibling(output: &Path, suffix: &str) -> PathBuf {
    let name = output
        .file_name()
        .map_or_else(|| "out".into(), |n| n.to_string_lossy().into_owned());
    // Unpredictable, so a symlink committed into a project can never be
    // waiting at a temp path (writers would follow it).
    output.with_file_name(format!(".{name}.{:016x}.{suffix}", unpredictable()))
}

/// 64 bits that differ per process and per call (std's randomly keyed hasher).
fn unpredictable() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    h.write_u32(std::process::id());
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    h.finish()
}

/// Creates a new, private (0700 on Unix) folder with an unpredictable name in
/// the system temp folder; fails instead of reusing an existing one, so on a
/// shared `/tmp` nobody else can prepare or read it.
///
/// # Errors
/// I/O failures.
pub fn private_temp_dir(prefix: &str) -> std::io::Result<PathBuf> {
    let dir = std::env::temp_dir().join(format!("{prefix}-{:016x}", unpredictable()));
    #[allow(unused_mut)] // only changed on Unix
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir)?;
    Ok(dir)
}

/// Writes `bytes` to `path` without ever following a symlink at `path`: a new
/// file (`create_new`, which refuses existing paths and links) is written next
/// to it and renamed over it, which replaces a link instead of writing through it.
pub(crate) fn write_replace(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let tmp = sibling(path, "tmp");
    let result = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut f| f.write_all(bytes))
        .and_then(|()| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// Copies `src` to `dest` the same way (never through a symlink at `dest`).
pub(crate) fn copy_replace(src: &Path, dest: &Path) -> std::io::Result<()> {
    let tmp = sibling(dest, "tmp");
    let result = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut out| std::io::copy(&mut std::fs::File::open(src)?, &mut out))
        .and_then(|_| std::fs::rename(&tmp, dest));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// What `produce` hands to the sink.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FrameKind {
    /// The PNG as captured.
    Png,
    /// 8-bit RGBA (after motion blur).
    Rgba8,
    /// 16-bit little-endian RGBA (after LUT / HDR processing).
    Rgba16,
}

impl FrameKind {
    fn of(opts: &RenderOptions) -> Self {
        if opts.lut.is_some() || opts.hdr.is_some() {
            Self::Rgba16
        } else if opts.motion_blur.is_some() {
            Self::Rgba8
        } else {
            Self::Png
        }
    }
}

/// Where finished frames go.
enum Sink {
    Video(Encoder),
    Pngs { dir: PathBuf, kind: FrameKind },
}

impl Sink {
    fn push(&mut self, frame: &[u8], index: u64, size: (u32, u32)) -> Result<(), RenderError> {
        match self {
            Self::Video(enc) => Ok(enc.push_frame(frame)?),
            Self::Pngs { dir, kind } => {
                let png = match kind {
                    FrameKind::Png => frame.to_vec(),
                    FrameKind::Rgba8 => blend::encode_png(&blend::Rgba {
                        width: size.0,
                        height: size.1,
                        data: frame.to_vec(),
                    })
                    .map_err(RenderError::Browser)?,
                    FrameKind::Rgba16 => {
                        blend::encode_png16(size.0, size.1, frame).map_err(RenderError::Browser)?
                    }
                };
                write_replace(&dir.join(format!("frame-{index:06}.png")), &png)
                    .map_err(|e| RenderError::Browser(format!("cannot write frame: {e}")))
            }
        }
    }
}

/// One output frame: a PNG, or (with motion blur) raw RGBA averaged from
/// sub-frames spread evenly across the open shutter, then (with a LUT or
/// HDR) color-processed to 16-bit RGBA.
fn produce(
    page: &page::Page,
    frame: u64,
    blur: Option<MotionBlur>,
    color: Option<&color::ColorPipeline>,
) -> Result<Vec<u8>, RenderError> {
    let img = match blur {
        None => {
            let png = page.capture(frame, 0.0)?;
            if color.is_none() {
                return Ok(png);
            }
            blend::decode_png(&png).map_err(RenderError::Browser)?
        }
        Some(b) => {
            let mut acc: Option<blend::Accumulator> = None;
            for k in 0..b.samples {
                let sub = (f64::from(k) + 0.5) / f64::from(b.samples) * (b.shutter / 360.0);
                let img =
                    blend::decode_png(&page.capture(frame, sub)?).map_err(RenderError::Browser)?;
                let a = acc.get_or_insert_with(|| blend::Accumulator::new(img.width, img.height));
                a.add(&img).map_err(RenderError::Browser)?;
            }
            let Some(a) = acc else {
                return Ok(Vec::new());
            };
            a.finish()
        }
    };
    Ok(match color {
        Some(c) => c.apply(&img),
        None => img.data,
    })
}

/// Captures `range` with all pages (round-robin) and feeds the sink in
/// order. Bounded channels keep memory flat; dropping the receivers on an
/// early return unblocks the workers.
fn capture_frames(
    pages: &[page::Page],
    range: &Range<u64>,
    blur: Option<MotionBlur>,
    color: Option<&color::ColorPipeline>,
    sink: &mut Sink,
    progress: &mut impl FnMut(u64, u64),
) -> Result<(), RenderError> {
    let n = pages.len();
    let total = range.end - range.start;
    let size = pages
        .first()
        .map_or((0, 0), |p| (p.meta().width, p.meta().height));
    std::thread::scope(|s| {
        let mut receivers = Vec::with_capacity(n);
        for (w, page) in pages.iter().enumerate() {
            let (tx, rx) = mpsc::sync_channel::<Result<Vec<u8>, RenderError>>(2);
            receivers.push(rx);
            let frames = range.clone().skip(w).step_by(n);
            s.spawn(move || {
                for frame in frames {
                    let shot = produce(page, frame, blur, color);
                    let failed = shot.is_err();
                    if tx.send(shot).is_err() || failed {
                        break;
                    }
                }
            });
        }
        let mut collect = move |sink: &mut Sink| -> Result<(), RenderError> {
            for i in 0..total {
                let rx = &receivers[usize::try_from(i).unwrap_or(0) % n];
                let frame = rx
                    .recv()
                    .map_err(|_| RenderError::Browser("a render worker stopped".into()))??;
                sink.push(&frame, range.start + i, size)?;
                progress(i + 1, total);
            }
            Ok(())
        };
        collect(sink)
    })
}

fn finish_audio(
    opts: &RenderOptions,
    clips: &[khepri_audio::Clip],
    seconds: f64,
    video_tmp: &Path,
    audio_tmp: &Path,
) -> Result<Option<AudioReport>, RenderError> {
    finish_audio_into(
        &opts.ffmpeg,
        opts.loudness,
        opts.format,
        clips,
        seconds,
        video_tmp,
        audio_tmp,
        &opts.output,
    )
}

/// Mixes audio and puts it where the format allows: muxed into the video,
/// next to a PNG sequence as `audio.wav`, or dropped (GIF).
#[allow(clippy::too_many_arguments)]
pub(crate) fn finish_audio_into(
    ffmpeg: &Path,
    loudness: Option<khepri_audio::Target>,
    format: OutputFormat,
    clips: &[khepri_audio::Clip],
    seconds: f64,
    video_tmp: &Path,
    audio_tmp: &Path,
    output: &Path,
) -> Result<Option<AudioReport>, RenderError> {
    let place_video = || -> Result<(), RenderError> {
        if let OutputFormat::Video(_) = format {
            // Same directory, so rename always works; it replaces a symlink at
            // `output` instead of writing through it.
            std::fs::rename(video_tmp, output)
                .map_err(|e| RenderError::Browser(format!("cannot write output: {e}")))?;
        }
        Ok(())
    };
    // Silent sources (a video without an audio stream) have nothing to mix.
    let audible: Vec<khepri_audio::Clip>;
    let clips = match khepri_encode::video::find_ffprobe(ffmpeg) {
        Some(ffprobe) if !clips.is_empty() => {
            let mut keep = Vec::with_capacity(clips.len());
            for c in clips {
                if khepri_audio::has_audio(&ffprobe, &c.path)? {
                    keep.push(c.clone());
                }
            }
            audible = keep;
            &audible[..]
        }
        _ => clips,
    };
    if clips.is_empty() {
        place_video()?;
        return Ok(None);
    }
    if format == OutputFormat::Video(Codec::Gif) {
        place_video()?;
        return Ok(Some(AudioReport {
            clips: clips.len(),
            measured_lufs: None,
            target_lufs: None,
            note: Some("GIF has no audio track; audio was not rendered".into()),
        }));
    }
    khepri_audio::mix(ffmpeg, clips, seconds, audio_tmp)?;
    let measured = match loudness {
        Some(t) => khepri_audio::measure(ffmpeg, audio_tmp, t)?,
        None => None,
    };
    let filter = measured
        .zip(loudness)
        .map(|(m, t)| khepri_audio::normalize_filter(&m, t));
    let note = match format {
        OutputFormat::Video(codec) => {
            // FFmpeg would write through a symlink at `output`: mux next to it, then rename.
            let muxed = sibling(output, &format!("mux.{}", codec.extension()));
            let r = khepri_encode::media::mux_audio(
                ffmpeg,
                video_tmp,
                audio_tmp,
                filter.as_deref(),
                seconds,
                codec,
                &muxed,
            )
            .map_err(RenderError::from)
            .and_then(|()| {
                std::fs::rename(&muxed, output)
                    .map_err(|e| RenderError::Browser(format!("cannot write output: {e}")))
            });
            if r.is_err() {
                let _ = std::fs::remove_file(&muxed);
            }
            r?;
            None
        }
        OutputFormat::PngSequence => {
            let wav = output.join("audio.wav");
            let tmp = sibling(&wav, "tmp.wav");
            let r = khepri_audio::write_wav(ffmpeg, audio_tmp, filter.as_deref(), seconds, &tmp)
                .map_err(RenderError::from)
                .and_then(|()| {
                    std::fs::rename(&tmp, &wav)
                        .map_err(|e| RenderError::Browser(format!("cannot write audio.wav: {e}")))
                });
            if r.is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
            r?;
            Some(format!("audio written to {}", wav.display()))
        }
    };
    Ok(Some(AudioReport {
        clips: clips.len(),
        measured_lufs: measured.map(|m| m.integrated),
        target_lufs: filter.and(loudness).map(|t| t.lufs),
        note,
    }))
}

fn validate_format(opts: &RenderOptions) -> Result<(), RenderError> {
    if opts.source.transparent {
        if let OutputFormat::Video(codec) = opts.format {
            if !codec.supports_alpha() {
                return Err(RenderError::Invalid(
                    "--transparent needs a format with alpha: --format prores, webm, gif or png"
                        .into(),
                ));
            }
        }
    }
    if opts.segment
        && matches!(
            opts.format,
            OutputFormat::PngSequence | OutputFormat::Video(Codec::Gif)
        )
    {
        return Err(RenderError::Invalid(
            "segments must be mp4, prores or webm (they are joined by stream copy)".into(),
        ));
    }
    if opts.otio.is_some() && opts.segment {
        return Err(RenderError::Invalid(
            "--otio describes a finished render; it cannot be combined with --segment / --chunks"
                .into(),
        ));
    }
    if let Some(otio) = &opts.otio {
        if otio == &opts.output {
            return Err(RenderError::Invalid(
                "--otio must not be the video output itself".into(),
            ));
        }
    }
    if opts.cache.is_some() && !opts.segment {
        return Err(RenderError::Invalid(
            "--cache works with --segment / --chunks".into(),
        ));
    }
    if let Some(b) = opts.motion_blur {
        let valid = (1..=64).contains(&b.samples) && b.shutter > 0.0 && b.shutter <= 360.0;
        if !valid {
            return Err(RenderError::Invalid(
                "motion blur needs 1-64 samples and a shutter angle in (0, 360]".into(),
            ));
        }
    }
    if opts.hdr.is_some() {
        match opts.format {
            OutputFormat::Video(Codec::Vp9) if opts.source.transparent => {
                return Err(RenderError::Invalid(
                    "--hdr with --transparent needs --format prores (VP9 has no 10-bit alpha)"
                        .into(),
                ));
            }
            OutputFormat::Video(c) if c.supports_hdr() => {}
            _ => {
                return Err(RenderError::Invalid(
                    "--hdr needs a 10-bit video format: --format prores (.mov), webm (VP9 profile 2) \
                     or mp4 (H.264 High 10)"
                        .into(),
                ));
            }
        }
    }
    Ok(())
}

fn open_sink(
    opts: &RenderOptions,
    meta: &Meta,
    video_tmp: &Path,
    created_dir: &mut bool,
) -> Result<Sink, RenderError> {
    let (width, height) = (meta.width, meta.height);
    let kind = FrameKind::of(opts);
    Ok(match opts.format {
        OutputFormat::Video(codec) => Sink::Video(Encoder::spawn(
            &opts.ffmpeg,
            &EncodeOptions {
                output: video_tmp.to_path_buf(),
                fps: meta.fps,
                codec,
                crf: opts.crf,
                input: match kind {
                    FrameKind::Png => Input::Png,
                    FrameKind::Rgba8 => Input::Rgba { width, height },
                    FrameKind::Rgba16 => Input::Rgba64 { width, height },
                },
                hdr: opts.hdr,
            },
        )?),
        OutputFormat::PngSequence => {
            *created_dir = !opts.output.exists();
            std::fs::create_dir_all(&opts.output).map_err(|e| {
                RenderError::Browser(format!("cannot create {}: {e}", opts.output.display()))
            })?;
            Sink::Pngs {
                dir: opts.output.clone(),
                kind,
            }
        }
    })
}

/// Closes the sink after capturing; surfaces FFmpeg's own error if it died.
fn finish_sink(sink: Sink, outcome: Result<(), RenderError>) -> Result<(), RenderError> {
    let Sink::Video(encoder) = sink else {
        return outcome;
    };
    match outcome {
        Ok(()) => Ok(encoder.finish()?),
        Err(RenderError::Encode(e)) => Err(match encoder.finish() {
            Err(enc) => enc.into(),
            Ok(()) => e.into(),
        }),
        Err(e) => {
            encoder.abort();
            Err(e)
        }
    }
}

/// Where this render's segment would live in the cache, if caching.
fn cache_entry(opts: &RenderOptions) -> Result<Option<PathBuf>, RenderError> {
    let Some(dir) = &opts.cache else {
        return Ok(None);
    };
    let key = segment::cache_key(opts, &opts.frames.clone().unwrap_or(0..u64::MAX))?;
    let ext = match opts.format {
        OutputFormat::Video(c) => c.extension(),
        OutputFormat::PngSequence => "png",
    };
    Ok(Some(dir.join(format!("{key}.{ext}"))))
}

/// Serves a cached segment (file + sidecar) if present.
fn from_cache(
    entry: Option<&Path>,
    output: &Path,
    started: Instant,
) -> Result<Option<RenderReport>, RenderError> {
    // Only real files count as hits: a symlinked entry (e.g. committed into a
    // project's cache folder) could point anywhere.
    let real_file = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file());
    let Some(hit) = entry.filter(|p| real_file(p) && real_file(&segment::sidecar(p))) else {
        return Ok(None);
    };
    let io = |e: std::io::Error| RenderError::Browser(e.to_string());
    copy_replace(hit, output).map_err(io)?;
    copy_replace(&segment::sidecar(hit), &segment::sidecar(output)).map_err(io)?;
    let side: Value = serde_json::from_slice(&std::fs::read(segment::sidecar(hit)).map_err(io)?)
        .unwrap_or(Value::Null);
    let frames = side["end"]
        .as_u64()
        .unwrap_or(0)
        .saturating_sub(side["start"].as_u64().unwrap_or(0));
    let meta = page::parse_meta(&json!({
        "id": side["id"], "fps": side["fps"], "durationInFrames": side["end"], "width": side["width"], "height": side["height"],
    }))?;
    Ok(Some(RenderReport {
        meta,
        frames,
        concurrency: 0,
        elapsed: started.elapsed(),
        blocked_requests: vec![],
        audio: None,
        cached: true,
        otio: None,
    }))
}

/// Puts a finished segment in place (video only; audio is mixed once by
/// `concat` from the sidecars) and into the cache.
fn store_segment(
    video_tmp: &Path,
    output: &Path,
    meta: &Meta,
    range: &Range<u64>,
    manifests: &[Value],
    color: &Value,
    cache: Option<&Path>,
) -> Result<(), RenderError> {
    std::fs::rename(video_tmp, output)
        .map_err(|e| RenderError::Browser(format!("cannot write output: {e}")))?;
    segment::write_sidecar(output, meta, range, manifests, color)?;
    if let Some(entry) = cache {
        if let Some(dir) = entry.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = copy_replace(output, entry);
        let _ = copy_replace(&segment::sidecar(output), &segment::sidecar(entry));
    }
    Ok(())
}

/// Opens one page per worker (at most one per frame) and resolves the frame range.
fn open_pages(
    engine: &Engine,
    config: &page::PageConfig,
    opts: &RenderOptions,
) -> Result<(Vec<page::Page>, Meta, std::ops::Range<u64>), RenderError> {
    let first = engine.open_page(config)?;
    let meta = first.meta().clone();
    let range = opts.frames.clone().unwrap_or(0..meta.duration_in_frames);
    check_range(&range, &meta)?;
    let n = usize::try_from(range.end - range.start)
        .unwrap_or(usize::MAX)
        .min(opts.concurrency.max(1));
    let mut pages = vec![first];
    for _ in 1..n {
        pages.push(engine.open_page(config)?);
    }
    Ok((pages, meta, range))
}

/// Renders a composition. `progress` gets (done, total).
///
/// Frames are assigned round-robin to `concurrency` pages and re-ordered
/// through bounded channels, so memory stays flat for long videos. Audio
/// declared by the composition is mixed offline afterwards and normalized.
///
/// # Errors
/// Any browser, page, or encoder failure aborts the render; partial output is
/// deleted.
pub fn render(
    opts: &RenderOptions,
    mut progress: impl FnMut(u64, u64),
) -> Result<RenderReport, RenderError> {
    validate_format(opts)?;
    let started = Instant::now();
    let cache_entry = cache_entry(opts)?;
    if let Some(hit) = from_cache(cache_entry.as_deref(), &opts.output, started)? {
        return Ok(hit);
    }
    let src = &opts.source;
    let root = bundle_root(&src.bundle)?;
    let engine = Engine::start(
        &src.chrome,
        root.clone(),
        src.verbose,
        Some(opts.ffmpeg.clone()),
        src.gl,
    )?;
    let config = src.page_config();
    let ext = match opts.format {
        OutputFormat::Video(c) => c.extension(),
        OutputFormat::PngSequence => "none",
    };
    let video_tmp = sibling(&opts.output, &format!("video.{ext}"));
    let audio_tmp = sibling(&opts.output, "audio.wav");
    let mut created_dir = false;

    let result = (|| {
        let (pages, meta, range) = open_pages(&engine, &config, opts)?;
        let total = range.end - range.start;
        let n = pages.len();

        let mut sink = open_sink(opts, &meta, &video_tmp, &mut created_dir)?;

        let color = color::ColorPipeline::new(opts.lut.clone(), opts.hdr);
        let outcome = capture_frames(
            &pages,
            &range,
            opts.motion_blur,
            color.as_ref(),
            &mut sink,
            &mut progress,
        );
        finish_sink(sink, outcome)?;

        // Audio: every page saw some frames, so union what they declared.
        let mut manifests = Vec::new();
        for page in &pages {
            manifests.extend(page.audio_manifest()?);
        }
        let fps = meta.fps.as_rational().to_f64();
        #[allow(clippy::cast_precision_loss)]
        let (offset, seconds) = (range.start as f64 / fps, total as f64 / fps);
        if opts.segment {
            store_segment(
                &video_tmp,
                &opts.output,
                &meta,
                &range,
                &manifests,
                &opts.color_id(),
                cache_entry.as_deref(),
            )?;
            return Ok((meta, total, n, None, None));
        }
        let clips = collect_clips(&root, &manifests, offset)?;
        let audio = finish_audio(opts, &clips, seconds, &video_tmp, &audio_tmp)?;
        let timeline = match opts.otio {
            Some(_) => Some(Timeline::collect(&pages, range, clips)?),
            None => None,
        };
        Ok((meta, total, n, audio, timeline))
    })();

    let blocked = engine.blocked();
    engine.close();
    let _ = std::fs::remove_file(&video_tmp);
    let _ = std::fs::remove_file(&audio_tmp);
    match result {
        Ok((meta, frames, concurrency, audio, timeline)) => {
            // Written after the render succeeded: a failure here reports an
            // error but keeps the finished video.
            let otio = match (&opts.otio, timeline) {
                (Some(path), Some(t)) => Some(write_otio(opts, path, &root, &meta, t)?),
                _ => None,
            };
            Ok(RenderReport {
                meta,
                frames,
                concurrency,
                elapsed: started.elapsed(),
                blocked_requests: blocked,
                audio,
                cached: false,
                otio,
            })
        }
        Err(e) => {
            match opts.format {
                OutputFormat::Video(_) => {
                    let _ = std::fs::remove_file(&opts.output);
                }
                OutputFormat::PngSequence if created_dir => {
                    let _ = std::fs::remove_dir_all(&opts.output);
                }
                OutputFormat::PngSequence => {}
            }
            Err(e)
        }
    }
}

/// What a render saw, for the OTIO export.
struct Timeline {
    range: Range<u64>,
    /// Audio clips, already shifted to the rendered window.
    clips: Vec<khepri_audio::Clip>,
    /// `window.__khepri.timeline` of every page.
    markers: Vec<Value>,
}

impl Timeline {
    fn collect(
        pages: &[page::Page],
        range: Range<u64>,
        clips: Vec<khepri_audio::Clip>,
    ) -> Result<Self, RenderError> {
        let markers = pages
            .iter()
            .map(page::Page::timeline_manifest)
            .collect::<Result<_, _>>()?;
        Ok(Self {
            range,
            clips,
            markers,
        })
    }
}

/// Writes the `.otio` for a finished render and copies the audio sources it
/// references into `<otio>.media/` (only paths at or below the `.otio`'s
/// folder are written).
fn write_otio(
    opts: &RenderOptions,
    path: &Path,
    root: &Path,
    meta: &Meta,
    t: Timeline,
) -> Result<PathBuf, RenderError> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)
        .map_err(|e| RenderError::Invalid(format!("cannot create {}: {e}", parent.display())))?;
    let dir = parent
        .canonicalize()
        .map_err(|e| RenderError::Invalid(format!("{}: {e}", parent.display())))?;
    let output = opts
        .output
        .canonicalize()
        .map_err(|e| RenderError::Invalid(format!("{}: {e}", opts.output.display())))?;
    let video_url = otio::url_path(&otio::relative(&dir, &output)?);
    let video = match opts.format {
        OutputFormat::Video(_) => otio::VideoRef::File(video_url),
        OutputFormat::PngSequence => otio::VideoRef::Pngs {
            base: format!("{video_url}/"),
            start_frame: t.range.start,
        },
    };
    let file_name = |p: &Path| {
        p.file_name()
            .map_or_else(String::new, |n| n.to_string_lossy().into_owned())
    };
    let media = otio::media_dir(&dir.join(file_name(path)));
    let ffprobe = khepri_encode::video::find_ffprobe(&opts.ffmpeg);
    let mut audio = Vec::new();
    for c in &t.clips {
        let rel = otio::copy_into(root, &c.path, &media)?;
        audio.push(otio::AudioItem {
            name: otio::display_name(&file_name(&c.path)),
            url: otio::url_path(&Path::new(&file_name(&media)).join(rel)),
            start: c.start,
            trim_start: c.trim_start,
            duration: c.duration,
            available: ffprobe
                .as_deref()
                .and_then(|p| otio::probe_seconds(p, &c.path)),
            volume: c.volume,
            fade_in: c.fade_in,
            fade_out: c.fade_out,
        });
    }
    let (sequences, captions) = otio::parse_markers(&t.markers);
    let r = meta.fps.as_rational();
    let doc = otio::build(&otio::Doc {
        id: meta.id.clone(),
        fps: (r.numer(), r.denom()),
        width: meta.width,
        height: meta.height,
        range: t.range,
        video_name: file_name(&output),
        video,
        audio,
        sequences,
        captions,
    });
    otio::write(path, &doc)?;
    Ok(path.to_path_buf())
}

#[derive(Debug, Clone)]
pub struct CheckIssue {
    pub kind: String,
    pub severity: String,
    pub selector: String,
    pub text: String,
    /// Frames where the issue was seen (sampled).
    pub frames: Vec<u64>,
    /// Extra details from the first occurrence (rect, sizes, clipping parent).
    pub detail: Value,
}

#[derive(Debug, Clone)]
pub struct CheckReport {
    pub meta: Meta,
    pub checked: Vec<u64>,
    pub issues: Vec<CheckIssue>,
}

/// Draws sampled frames and measures layout problems: text outside the
/// frame or clipped, tiny text, platform safe areas (9:16).
///
/// # Errors
/// Browser or page failures.
pub fn check(
    src: &Source,
    frames: Option<Range<u64>>,
    samples: usize,
    min_font_px: f64,
) -> Result<CheckReport, RenderError> {
    let root = bundle_root(&src.bundle)?;
    let engine = Engine::start(&src.chrome, root, src.verbose, src.ffmpeg.clone(), src.gl)?;
    let result = (|| {
        let page = engine.open_page(&src.page_config())?;
        let meta = page.meta().clone();
        let range = frames.unwrap_or(0..meta.duration_in_frames);
        check_range(&range, &meta)?;
        let checked = sample_frames(&range, samples);
        let options = json!({ "minFontPx": min_font_px });
        let mut issues: Vec<CheckIssue> = Vec::new();
        for &f in &checked {
            for v in page.check_frame(f, &options)? {
                let s = |k: &str| v[k].as_str().unwrap_or_default().to_owned();
                let (kind, selector, text) = (s("kind"), s("selector"), s("text"));
                if let Some(i) = issues
                    .iter_mut()
                    .find(|i| i.kind == kind && i.selector == selector && i.text == text)
                {
                    i.frames.push(f);
                } else {
                    issues.push(CheckIssue {
                        severity: s("severity"),
                        kind,
                        selector,
                        text,
                        frames: vec![f],
                        detail: v,
                    });
                }
            }
        }
        Ok(CheckReport {
            meta,
            checked,
            issues,
        })
    })();
    engine.close();
    result
}

/// Loads the composition once and returns its metadata (incl. all sizes).
///
/// # Errors
/// Browser or page failures.
pub fn probe(src: &Source) -> Result<Meta, RenderError> {
    let root = bundle_root(&src.bundle)?;
    let engine = Engine::start(&src.chrome, root, src.verbose, src.ffmpeg.clone(), src.gl)?;
    let meta = engine
        .open_page(&src.page_config())
        .map(|p| p.meta().clone());
    engine.close();
    meta
}

#[derive(Debug, Clone)]
pub struct VerifyOptions {
    pub source: Source,
    /// Restrict to a frame range (end exclusive).
    pub frames: Option<Range<u64>>,
    /// How many frames to check, evenly spread (always includes first/last).
    pub samples: usize,
    /// Write mismatching frame pairs here for inspection.
    pub save_diffs: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct Mismatch {
    pub frame: u64,
    /// Which comparison failed: `repeat` (same page, later) or `order`
    /// (fresh browser, opposite order).
    pub kind: &'static str,
}

#[derive(Debug, Clone)]
pub struct VerifyReport {
    pub meta: Meta,
    pub checked: Vec<u64>,
    pub mismatches: Vec<Mismatch>,
    pub elapsed: Duration,
}

/// Picks `n` frames evenly from `range`, always including both ends.
#[must_use]
pub fn sample_frames(range: &Range<u64>, n: usize) -> Vec<u64> {
    let len = range.end.saturating_sub(range.start);
    let n = u64::try_from(n.max(2)).unwrap_or(u64::MAX);
    if len <= n {
        return range.clone().collect();
    }
    let mut out: Vec<u64> = (0..n)
        .map(|i| range.start + i * (len - 1) / (n - 1))
        .collect();
    out.dedup();
    out
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// Proves that frames are a pure function of time: renders sampled frames in
/// two fresh browsers in opposite orders, plus a repeat of the first frame at
/// the end of the first pass, and compares pixel hashes.
///
/// # Errors
/// Browser or page failures (mismatches are reported, not errors).
pub fn verify(opts: &VerifyOptions) -> Result<VerifyReport, RenderError> {
    let started = Instant::now();
    let src = &opts.source;
    let root = bundle_root(&src.bundle)?;

    // Pass A: ascending, then repeat the first frame.
    let engine = Engine::start(
        &src.chrome,
        root.clone(),
        src.verbose,
        src.ffmpeg.clone(),
        src.gl,
    )?;
    let pass_a = (|| {
        let page = engine.open_page(&src.page_config())?;
        let meta = page.meta().clone();
        let range = opts.frames.clone().unwrap_or(0..meta.duration_in_frames);
        check_range(&range, &meta)?;
        let frames = sample_frames(&range, opts.samples);
        let mut shots = Vec::with_capacity(frames.len());
        for &f in &frames {
            shots.push(page.capture(f, 0.0)?);
        }
        let repeat = page.capture(frames[0], 0.0)?;
        Ok::<_, RenderError>((meta, frames, shots, repeat))
    })();
    engine.close();
    let (meta, frames, shots_a, repeat) = pass_a?;

    // Pass B: a fresh browser, descending order.
    let engine = Engine::start(&src.chrome, root, src.verbose, src.ffmpeg.clone(), src.gl)?;
    let pass_b = (|| {
        let page = engine.open_page(&src.page_config())?;
        let mut shots = vec![Vec::new(); frames.len()];
        for (i, &f) in frames.iter().enumerate().rev() {
            shots[i] = page.capture(f, 0.0)?;
        }
        Ok::<_, RenderError>(shots)
    })();
    engine.close();
    let shots_b = pass_b?;

    let mut mismatches = Vec::new();
    let mut save = |frame: u64, kind: &'static str, a: &[u8], b: &[u8]| {
        if let Some(dir) = &opts.save_diffs {
            let _ = std::fs::create_dir_all(dir);
            let _ = write_replace(&dir.join(format!("frame-{frame}-{kind}-a.png")), a);
            let _ = write_replace(&dir.join(format!("frame-{frame}-{kind}-b.png")), b);
        }
        mismatches.push(Mismatch { frame, kind });
    };
    if sha256(&repeat) != sha256(&shots_a[0]) {
        save(frames[0], "repeat", &shots_a[0], &repeat);
    }
    for (i, &f) in frames.iter().enumerate() {
        if sha256(&shots_a[i]) != sha256(&shots_b[i]) {
            save(f, "order", &shots_a[i], &shots_b[i]);
        }
    }

    Ok(VerifyReport {
        meta,
        checked: frames,
        mismatches,
        elapsed: started.elapsed(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn writes_never_follow_a_planted_symlink() {
        let dir = std::env::temp_dir().join(format!("khepri-symlink-{}", unpredictable()));
        std::fs::create_dir_all(&dir).unwrap();
        let victim = dir.join("victim.txt");
        std::fs::write(&victim, "keep me").unwrap();
        // A project could commit `out/video.otio -> ~/.bashrc`.
        let out = dir.join("video.otio");
        std::os::unix::fs::symlink(&victim, &out).unwrap();
        write_replace(&out, b"new").unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep me");
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "new");
        assert!(!std::fs::symlink_metadata(&out).unwrap().is_symlink());
        // Same for copies (cache, OTIO media).
        let src = dir.join("src.bin");
        std::fs::write(&src, "data").unwrap();
        let copy = dir.join("copy.bin");
        std::os::unix::fs::symlink(&victim, &copy).unwrap();
        copy_replace(&src, &copy).unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep me");
        // Temp names are unpredictable.
        assert_ne!(sibling(&out, "tmp"), sibling(&out, "tmp"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn samples_include_ends_and_are_sorted() {
        assert_eq!(sample_frames(&(0..150), 4), vec![0, 49, 99, 149]);
        assert_eq!(sample_frames(&(10..13), 24), vec![10, 11, 12]);
        let s = sample_frames(&(0..1000), 24);
        assert_eq!((s.len(), s[0], *s.last().unwrap()), (24, 0, 999));
        assert!(s.windows(2).all(|w| w[0] < w[1]));
    }

    #[test]
    fn default_concurrency_is_bounded() {
        let n = default_concurrency();
        assert!((1..=8).contains(&n));
    }
}
