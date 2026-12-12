//! Chunked rendering protocol (cloud-agnostic).
//!
//! 1. Any worker renders a frame range with `--segment`: a video-only file
//!    plus `<file>.json` (fps, range, size, declared audio).
//! 2. `concat` joins contiguous segments without re-encoding and mixes the
//!    audio once over the whole duration.
//!
//! Segments are content-addressed: the cache key covers every bundle byte,
//! the props and all options, so a cached segment is only reused when the
//! output would be identical.

use crate::{RenderError, RenderOptions, finish_audio_into};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

pub const SIDECAR_VERSION: u64 = 1;

/// Sidecar path for a segment file.
#[must_use]
pub fn sidecar(segment: &Path) -> PathBuf {
    let mut s = segment.as_os_str().to_owned();
    s.push(".json");
    PathBuf::from(s)
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

fn hash_dir(h: &mut Sha256, root: &Path, dir: &Path) -> std::io::Result<()> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for e in entries {
        let path = e.path();
        let ft = e.file_type()?;
        if ft.is_dir() {
            hash_dir(h, root, &path)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            let data = std::fs::read(&path)?;
            h.update((rel.len() as u64).to_le_bytes());
            h.update(rel.as_bytes());
            h.update((data.len() as u64).to_le_bytes());
            h.update(&data);
        }
    }
    Ok(())
}

/// Content address of a segment render.
///
/// # Errors
/// Unreadable bundle files.
pub fn cache_key(
    opts: &RenderOptions,
    range: &std::ops::Range<u64>,
) -> Result<String, RenderError> {
    let root = opts
        .source
        .bundle
        .canonicalize()
        .map_err(|e| RenderError::Bundle(e.to_string()))?;
    let mut h = Sha256::new();
    h.update(b"khepri-segment-v1\0");
    h.update(env!("CARGO_PKG_VERSION").as_bytes());
    h.update(khepri_browser::CHROME_VERSION.as_bytes());
    hash_dir(&mut h, &root, &root).map_err(|e| RenderError::Bundle(e.to_string()))?;
    let src = &opts.source;
    let options = json!({
        "props": src.props, "seed": src.seed, "size": src.size, "transparent": src.transparent,
        "gl": src.gl.name(),
        "format": format!("{:?}", opts.format), "crf": opts.crf,
        "blur": opts.motion_blur.map(|b| [f64::from(b.samples), b.shutter]),
        "range": [range.start, range.end],
        "color": opts.color_id(),
    });
    h.update(options.to_string().as_bytes());
    Ok(hex(&h.finalize()))
}

/// Writes the sidecar describing a rendered segment.
pub(crate) fn write_sidecar(
    segment: &Path,
    meta: &crate::Meta,
    range: &std::ops::Range<u64>,
    clips: &[Value],
    color: &Value,
) -> Result<(), RenderError> {
    let r = meta.fps.as_rational();
    let doc = json!({
        "khepriSegment": SIDECAR_VERSION,
        "id": meta.id,
        "fps": [r.numer(), r.denom()],
        "start": range.start,
        "end": range.end,
        "width": meta.width,
        "height": meta.height,
        "audio": clips,
        "color": color,
    });
    crate::write_replace(
        &sidecar(segment),
        &serde_json::to_vec_pretty(&doc).unwrap_or_default(),
    )
    .map_err(|e| RenderError::Browser(format!("cannot write segment sidecar: {e}")))
}

#[derive(Debug, Clone)]
pub struct ConcatOptions {
    pub segments: Vec<PathBuf>,
    /// The bundle the segments were rendered from (to resolve audio files).
    pub bundle: PathBuf,
    pub output: PathBuf,
    pub ffmpeg: PathBuf,
    pub loudness: Option<khepri_audio::Target>,
}

#[derive(Debug)]
pub struct ConcatReport {
    pub frames: u64,
    pub segments: usize,
    pub audio: Option<crate::AudioReport>,
}

struct Seg {
    path: PathBuf,
    fps: (i64, i64),
    start: u64,
    end: u64,
    size: (u64, u64),
    audio: Vec<Value>,
    /// LUT/HDR settings (null in sidecars from older versions).
    color: Value,
}

fn read_seg(path: &Path) -> Result<Seg, RenderError> {
    let side = sidecar(path);
    let raw = std::fs::read(&side)
        .map_err(|e| RenderError::Invalid(format!("{}: {e}", side.display())))?;
    let v: Value = serde_json::from_slice(&raw)
        .map_err(|e| RenderError::Invalid(format!("{}: {e}", side.display())))?;
    if v["khepriSegment"].as_u64() != Some(SIDECAR_VERSION) {
        return Err(RenderError::Invalid(format!(
            "{} is not a Khepri segment sidecar",
            side.display()
        )));
    }
    let n = |k: &str| {
        v[k].as_u64()
            .ok_or_else(|| RenderError::Invalid(format!("{}: missing {k}", side.display())))
    };
    // Sidecars may come from other machines: refuse nonsense before any math.
    let (start, end) = (n("start")?, n("end")?);
    let (width, height) = (n("width")?, n("height")?);
    let fps = (
        v["fps"][0].as_i64().unwrap_or(0),
        v["fps"][1].as_i64().unwrap_or(0),
    );
    if end <= start
        || fps.0 <= 0
        || fps.1 <= 0
        || !(1..=16_384).contains(&width)
        || !(1..=16_384).contains(&height)
    {
        return Err(RenderError::Invalid(format!(
            "{}: invalid frame range, frame rate or size",
            side.display()
        )));
    }
    Ok(Seg {
        path: path.to_path_buf(),
        fps,
        start,
        end,
        size: (width, height),
        audio: v["audio"].as_array().cloned().unwrap_or_default(),
        color: v["color"].clone(),
    })
}

/// Reads and validates segments: sorted, contiguous, same fps and size.
fn read_segments(paths: &[PathBuf]) -> Result<Vec<Seg>, RenderError> {
    let mut segs = paths
        .iter()
        .map(|p| read_seg(p))
        .collect::<Result<Vec<_>, _>>()?;
    segs.sort_by_key(|s| s.start);
    if segs.is_empty() {
        return Err(RenderError::Invalid("no segments given".into()));
    }
    for pair in segs.windows(2) {
        if pair[1].start != pair[0].end {
            return Err(RenderError::Invalid(format!(
                "segments are not contiguous: {} ends at frame {}, {} starts at {}",
                pair[0].path.display(),
                pair[0].end,
                pair[1].path.display(),
                pair[1].start
            )));
        }
        if pair[1].fps != pair[0].fps || pair[1].size != pair[0].size {
            return Err(RenderError::Invalid(
                "segments differ in frame rate or size".into(),
            ));
        }
        if pair[1].color != pair[0].color {
            return Err(RenderError::Invalid(
                "segments differ in --lut or --hdr".into(),
            ));
        }
    }
    Ok(segs)
}

/// Joins segments (stream copy) and mixes the audio once.
///
/// # Errors
/// Missing/mismatched/non-contiguous segments, FFmpeg failures.
pub fn concat(opts: &ConcatOptions) -> Result<ConcatReport, RenderError> {
    let segs = read_segments(&opts.segments)?;
    let first = &segs[0];
    let (start, end) = (first.start, segs[segs.len() - 1].end);
    #[allow(clippy::cast_precision_loss)]
    let fps = first.fps.0 as f64 / first.fps.1 as f64;
    let ext = opts
        .output
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp4");
    let codec = khepri_encode::Codec::parse(ext).unwrap_or(khepri_encode::Codec::H264);

    // The list is generated by us, so the concat demuxer is safe here; files
    // are referenced by absolute, escaped paths.
    let work = crate::sibling(&opts.output, "concat");
    std::fs::create_dir_all(&work).map_err(|e| RenderError::Browser(e.to_string()))?;
    let list = work.join("list.ffconcat");
    let mut body = String::from("ffconcat version 1.0\n");
    for s in &segs {
        // absolute(), not canonicalize(): no \\?\ prefix on Windows.
        let abs = std::path::absolute(&s.path)
            .map_err(|e| RenderError::Invalid(format!("{}: {e}", s.path.display())))?;
        let mut abs = abs.display().to_string();
        if cfg!(windows) {
            abs = abs.replace('\\', "/");
        }
        let _ = writeln!(body, "file '{}'", abs.replace('\'', "'\\''"));
    }
    std::fs::write(&list, body).map_err(|e| RenderError::Browser(e.to_string()))?;
    let video_tmp = work.join(format!("video.{ext}"));
    let audio_tmp = work.join("audio.wav");
    let out = std::process::Command::new(&opts.ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            "file",
            // Segments may come from other machines (cloud workers): only the
            // concat list itself and the container formats Khepri writes.
            "-format_whitelist",
            "concat,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
        ])
        .arg(&list)
        .args(["-c", "copy", "-y"])
        .arg(format!("file:{}", video_tmp.display()))
        .output()
        .map_err(|e| RenderError::Browser(e.to_string()))?;
    let result = if out.status.success() {
        let root = opts
            .bundle
            .canonicalize()
            .map_err(|e| RenderError::Bundle(e.to_string()))?;
        let manifests: Vec<Value> = segs.iter().flat_map(|s| s.audio.clone()).collect();
        #[allow(clippy::cast_precision_loss)]
        let (offset, seconds) = (start as f64 / fps, (end - start) as f64 / fps);
        crate::collect_clips(&root, &manifests, offset).and_then(|clips| {
            finish_audio_into(
                &opts.ffmpeg,
                opts.loudness,
                crate::OutputFormat::Video(codec),
                &clips,
                seconds,
                &video_tmp,
                &audio_tmp,
                &opts.output,
            )
        })
    } else {
        Err(RenderError::Encode(khepri_encode::EncodeError::Failed {
            status: out.status.to_string(),
            stderr: String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        }))
    };
    let _ = std::fs::remove_dir_all(&work);
    Ok(ConcatReport {
        frames: end - start,
        segments: segs.len(),
        audio: result?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostile_sidecars_are_refused() {
        let dir = std::env::temp_dir().join(format!("khepri-sidecar-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let seg = dir.join("s.mp4");
        std::fs::write(&seg, b"").unwrap();
        let base = json!({"khepriSegment": SIDECAR_VERSION, "fps": [30, 1], "start": 0, "end": 10, "width": 64, "height": 64});
        let bad = [
            ("end", json!(0)),
            ("end", json!(-1)),
            ("fps", json!([0, 1])),
            ("fps", json!([30, -1])),
            ("width", json!(0)),
            ("height", json!(100_000)),
        ];
        for (k, v) in bad {
            let mut doc = base.clone();
            doc[k] = v.clone();
            std::fs::write(sidecar(&seg), doc.to_string()).unwrap();
            assert!(read_seg(&seg).is_err(), "{k}={v} accepted");
        }
        std::fs::write(sidecar(&seg), base.to_string()).unwrap();
        assert!(read_seg(&seg).is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn sidecar_path_appends_json() {
        assert_eq!(
            sidecar(Path::new("/a/b/seg-1.mp4")),
            PathBuf::from("/a/b/seg-1.mp4.json")
        );
    }
}
