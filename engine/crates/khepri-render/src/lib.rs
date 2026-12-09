//! Render orchestration: launch browser → serve bundle → seek on the virtual
//! clock → capture → encode. Also `verify`, which proves reproducibility.
//!
//! Page protocol (implemented by `@khepri/vanilla` and future adapters):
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

mod page;
pub mod serve;

pub use page::Meta;

use khepri_cdp::CdpError;
use khepri_encode::{Codec, EncodeOptions, Encoder};
use page::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;
use std::ops::Range;
use std::path::{Path, PathBuf};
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
            Self::Page(m) => write!(f, "composition error: {m}"),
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
}

#[derive(Debug, Clone)]
pub struct RenderReport {
    pub meta: Meta,
    pub frames: u64,
    pub concurrency: usize,
    pub elapsed: Duration,
    pub blocked_requests: Vec<String>,
    pub audio: Option<AudioReport>,
}

#[derive(Debug, Clone)]
pub struct AudioReport {
    pub clips: usize,
    /// Integrated loudness of the raw mix (LUFS), if measured.
    pub measured_lufs: Option<f64>,
    /// Target it was normalized to (LUFS), if any.
    pub target_lufs: Option<f64>,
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
fn collect_clips(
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

fn sibling(output: &Path, suffix: &str) -> PathBuf {
    let name = output
        .file_name()
        .map_or_else(|| "out".into(), |n| n.to_string_lossy().into_owned());
    output.with_file_name(format!(".{name}.{suffix}"))
}

/// Captures `range` with all pages (round-robin) and feeds the encoder in
/// order. Bounded channels keep memory flat; dropping the receivers on an
/// early return unblocks the workers.
fn capture_frames(
    pages: &[page::Page],
    range: &Range<u64>,
    encoder: &mut Encoder,
    progress: &mut impl FnMut(u64, u64),
) -> Result<(), RenderError> {
    let n = pages.len();
    let total = range.end - range.start;
    std::thread::scope(|s| {
        let mut receivers = Vec::with_capacity(n);
        for (w, page) in pages.iter().enumerate() {
            let (tx, rx) = mpsc::sync_channel::<Result<Vec<u8>, RenderError>>(2);
            receivers.push(rx);
            let frames = range.clone().skip(w).step_by(n);
            s.spawn(move || {
                for frame in frames {
                    let shot = page.capture(frame);
                    let failed = shot.is_err();
                    if tx.send(shot).is_err() || failed {
                        break;
                    }
                }
            });
        }
        let mut collect = move |encoder: &mut Encoder| -> Result<(), RenderError> {
            for i in 0..total {
                let rx = &receivers[usize::try_from(i).unwrap_or(0) % n];
                let png = rx
                    .recv()
                    .map_err(|_| RenderError::Browser("a render worker stopped".into()))??;
                encoder.push_png(&png)?;
                progress(i + 1, total);
            }
            Ok(())
        };
        collect(encoder)
    })
}

/// Mixes and muxes audio (or just moves the silent video into place).
fn finish_audio(
    opts: &RenderOptions,
    clips: &[khepri_audio::Clip],
    seconds: f64,
    video_tmp: &Path,
    audio_tmp: &Path,
) -> Result<Option<AudioReport>, RenderError> {
    if clips.is_empty() {
        std::fs::rename(video_tmp, &opts.output)
            .map_err(|e| RenderError::Browser(format!("cannot write output: {e}")))?;
        return Ok(None);
    }
    khepri_audio::mix(&opts.ffmpeg, clips, seconds, audio_tmp)?;
    let measured = match opts.loudness {
        Some(t) => khepri_audio::measure(&opts.ffmpeg, audio_tmp, t)?,
        None => None,
    };
    let filter = measured
        .zip(opts.loudness)
        .map(|(m, t)| khepri_audio::normalize_filter(&m, t));
    khepri_encode::media::mux_audio(
        &opts.ffmpeg,
        video_tmp,
        audio_tmp,
        filter.as_deref(),
        seconds,
        &opts.output,
    )?;
    Ok(Some(AudioReport {
        clips: clips.len(),
        measured_lufs: measured.map(|m| m.integrated),
        target_lufs: filter.and(opts.loudness).map(|t| t.lufs),
    }))
}

/// Renders to a video file. `progress` gets (done, total).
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
    let started = Instant::now();
    let src = &opts.source;
    let root = bundle_root(&src.bundle)?;
    let engine = Engine::start(
        &src.chrome,
        root.clone(),
        src.verbose,
        Some(opts.ffmpeg.clone()),
    )?;
    let props = src.props.clone().unwrap_or(Value::Null);
    let video_tmp = sibling(&opts.output, "video.mp4");
    let audio_tmp = sibling(&opts.output, "audio.wav");

    let result = (|| {
        let first = engine.open_page(&props, &src.seed)?;
        let meta = first.meta().clone();
        let range = opts.frames.clone().unwrap_or(0..meta.duration_in_frames);
        check_range(&range, &meta)?;
        let total = range.end - range.start;
        let n = usize::try_from(total)
            .unwrap_or(usize::MAX)
            .min(opts.concurrency.max(1));

        let mut pages = vec![first];
        for _ in 1..n {
            pages.push(engine.open_page(&props, &src.seed)?);
        }

        let mut encoder = Encoder::spawn(
            &opts.ffmpeg,
            &EncodeOptions {
                output: video_tmp.clone(),
                fps: meta.fps,
                codec: Codec::H264,
                crf: opts.crf,
            },
        )?;

        let outcome = capture_frames(&pages, &range, &mut encoder, &mut progress);
        match outcome {
            Ok(()) => encoder.finish()?,
            Err(RenderError::Encode(e)) => {
                // FFmpeg died: surface its own message if it has one.
                return Err(match encoder.finish() {
                    Err(enc) => enc.into(),
                    Ok(()) => e.into(),
                });
            }
            Err(e) => {
                encoder.abort();
                return Err(e);
            }
        }

        // Audio: every page saw some frames, so union what they declared.
        let mut manifests = Vec::new();
        for page in &pages {
            manifests.extend(page.audio_manifest()?);
        }
        let fps = meta.fps.as_rational().to_f64();
        #[allow(clippy::cast_precision_loss)]
        let (offset, seconds) = (range.start as f64 / fps, total as f64 / fps);
        let clips = collect_clips(&root, &manifests, offset)?;
        let audio = finish_audio(opts, &clips, seconds, &video_tmp, &audio_tmp)?;
        Ok((meta, total, n, audio))
    })();

    let blocked = engine.blocked();
    engine.close();
    let _ = std::fs::remove_file(&video_tmp);
    let _ = std::fs::remove_file(&audio_tmp);
    match result {
        Ok((meta, frames, concurrency, audio)) => Ok(RenderReport {
            meta,
            frames,
            concurrency,
            elapsed: started.elapsed(),
            blocked_requests: blocked,
            audio,
        }),
        Err(e) => {
            let _ = std::fs::remove_file(&opts.output);
            Err(e)
        }
    }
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
    let props = src.props.clone().unwrap_or(Value::Null);

    // Pass A: ascending, then repeat the first frame.
    let engine = Engine::start(&src.chrome, root.clone(), src.verbose, src.ffmpeg.clone())?;
    let pass_a = (|| {
        let page = engine.open_page(&props, &src.seed)?;
        let meta = page.meta().clone();
        let range = opts.frames.clone().unwrap_or(0..meta.duration_in_frames);
        check_range(&range, &meta)?;
        let frames = sample_frames(&range, opts.samples);
        let mut shots = Vec::with_capacity(frames.len());
        for &f in &frames {
            shots.push(page.capture(f)?);
        }
        let repeat = page.capture(frames[0])?;
        Ok::<_, RenderError>((meta, frames, shots, repeat))
    })();
    engine.close();
    let (meta, frames, shots_a, repeat) = pass_a?;

    // Pass B: a fresh browser, descending order.
    let engine = Engine::start(&src.chrome, root, src.verbose, src.ffmpeg.clone())?;
    let pass_b = (|| {
        let page = engine.open_page(&props, &src.seed)?;
        let mut shots = vec![Vec::new(); frames.len()];
        for (i, &f) in frames.iter().enumerate().rev() {
            shots[i] = page.capture(f)?;
        }
        Ok::<_, RenderError>(shots)
    })();
    engine.close();
    let shots_b = pass_b?;

    let mut mismatches = Vec::new();
    let mut save = |frame: u64, kind: &'static str, a: &[u8], b: &[u8]| {
        if let Some(dir) = &opts.save_diffs {
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::write(dir.join(format!("frame-{frame}-{kind}-a.png")), a);
            let _ = std::fs::write(dir.join(format!("frame-{frame}-{kind}-b.png")), b);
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
