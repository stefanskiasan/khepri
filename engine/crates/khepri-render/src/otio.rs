//! OpenTimelineIO export: describes a finished render as an editable
//! timeline (`.otio`, OTIO's native JSON) for DaVinci Resolve, Premiere (via
//! adapters) and the OTIO tools.
//!
//! Layout of the timeline's stack (first track = bottom):
//! - `Video`: one clip referencing the rendered file (or PNG sequence);
//!   caption markers sit on this clip.
//! - `Audio 1..n`: one clip per audio clip the composition used (source file,
//!   in-point, offset, duration; volume and fades as `metadata.khepri`).
//!   Overlapping clips go to separate tracks.
//! - Stack markers: the composition's named sequences.
//!
//! Every time is an integer frame count at the composition's frame rate, so
//! there is no float drift. Output is deterministic: sorted keys (serde_json's
//! ordered map), no timestamps, and only relative URLs (resolved against the
//! `.otio` file's folder). Audio sources are copied next to the `.otio` into
//! `<name>.otio.media/` because the bundle they come from is temporary.

// The JSON builders take owned values for readability; `json!` serializes
// them by reference, which this lint mistakes for an unneeded move.
#![allow(clippy::needless_pass_by_value)]

use crate::RenderError;
use serde_json::{Value, json};
use std::fmt::Write as _;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

/// What the timeline's video clip points at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoRef {
    /// A video file (relative URL).
    File(String),
    /// A PNG sequence: `<base>frame-000123.png`, numbered by composition frame.
    Pngs { base: String, start_frame: u64 },
}

/// One audio clip, on the rendered window's clock (seconds).
#[derive(Debug, Clone, PartialEq)]
pub struct AudioItem {
    pub name: String,
    /// Relative URL of the copied source file.
    pub url: String,
    pub start: f64,
    pub trim_start: f64,
    pub duration: Option<f64>,
    /// Length of the source file, if known.
    pub available: Option<f64>,
    pub volume: f64,
    pub fade_in: f64,
    pub fade_out: f64,
}

/// A named sequence, in absolute composition frames.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    pub name: String,
    pub from: u64,
    pub frames: u64,
}

/// A caption, in composition seconds.
#[derive(Debug, Clone, PartialEq)]
pub struct Cue {
    pub text: String,
    pub start: f64,
    pub end: f64,
}

/// Everything the timeline describes.
#[derive(Debug, Clone)]
pub struct Doc {
    pub id: String,
    /// Frame rate as numerator / denominator.
    pub fps: (i64, u64),
    pub width: u32,
    pub height: u32,
    /// Rendered frames (end exclusive), in composition frames.
    pub range: std::ops::Range<u64>,
    pub video_name: String,
    pub video: VideoRef,
    pub audio: Vec<AudioItem>,
    pub sequences: Vec<Section>,
    pub captions: Vec<Cue>,
}

struct Clock {
    rate: f64,
    num: f64,
    den: f64,
}

#[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation)]
impl Clock {
    fn new((num, den): (i64, u64)) -> Self {
        let (num, den) = (num as f64, den as f64);
        Self {
            rate: num / den,
            num,
            den,
        }
    }

    /// Seconds → nearest frame (exact for times declared on frame boundaries).
    fn frame(&self, seconds: f64) -> i64 {
        (seconds * self.num / self.den).round() as i64
    }

    fn time(&self, frames: i64) -> Value {
        json!({ "OTIO_SCHEMA": "RationalTime.1", "rate": self.rate, "value": frames as f64 })
    }

    fn range(&self, start: i64, duration: i64) -> Value {
        json!({
            "OTIO_SCHEMA": "TimeRange.1",
            "start_time": self.time(start),
            "duration": self.time(duration),
        })
    }
}

fn marker(clock: &Clock, name: &str, start: i64, frames: i64, color: &str, meta: Value) -> Value {
    json!({
        "OTIO_SCHEMA": "Marker.2",
        "name": name,
        "metadata": { "khepri": meta },
        "color": color,
        "marked_range": clock.range(start, frames),
    })
}

fn gap(clock: &Clock, frames: i64) -> Value {
    json!({
        "OTIO_SCHEMA": "Gap.1",
        "name": "",
        "metadata": {},
        "source_range": clock.range(0, frames),
        "effects": [],
        "markers": [],
        "enabled": true,
    })
}

fn clip(name: &str, source_range: Value, media: Value, markers: Vec<Value>, meta: Value) -> Value {
    json!({
        "OTIO_SCHEMA": "Clip.2",
        "name": name,
        "metadata": meta,
        "source_range": source_range,
        "effects": [],
        "markers": markers,
        "enabled": true,
        "media_references": { "DEFAULT_MEDIA": media },
        "active_media_reference_key": "DEFAULT_MEDIA",
    })
}

fn track(name: &str, kind: &str, children: Vec<Value>) -> Value {
    json!({
        "OTIO_SCHEMA": "Track.1",
        "name": name,
        "kind": kind,
        "metadata": {},
        "source_range": null,
        "effects": [],
        "markers": [],
        "enabled": true,
        "children": children,
    })
}

fn external(url: &str, available: Option<Value>) -> Value {
    json!({
        "OTIO_SCHEMA": "ExternalReference.1",
        "name": "",
        "metadata": {},
        "target_url": url,
        "available_range": available,
        "available_image_bounds": null,
    })
}

/// An audio clip placed on the timeline (frames of the rendered window).
struct Placed<'a> {
    item: &'a AudioItem,
    start: i64,
    trim: i64,
    frames: i64,
}

/// Places audio clips on as few tracks as possible without overlaps.
#[allow(clippy::cast_precision_loss)]
fn audio_tracks<'a>(clock: &Clock, items: &'a [AudioItem], total: i64) -> Vec<Vec<Placed<'a>>> {
    let total_s = total as f64 * clock.den / clock.num;
    let mut placed: Vec<Placed<'a>> = items
        .iter()
        .filter_map(|item| {
            let start = clock.frame(item.start).max(0);
            let mut len = (total_s - item.start).max(0.0);
            if let Some(d) = item.duration {
                len = len.min(d);
            }
            if let Some(a) = item.available {
                len = len.min((a - item.trim_start).max(0.0));
            }
            let end = clock.frame(item.start + len).min(total);
            (end > start).then(|| Placed {
                item,
                start,
                trim: clock.frame(item.trim_start).max(0),
                frames: end - start,
            })
        })
        .collect();
    placed.sort_by(|a, b| {
        (a.start, a.trim, &a.item.url, a.frames).cmp(&(b.start, b.trim, &b.item.url, b.frames))
    });
    let mut tracks: Vec<Vec<Placed<'a>>> = Vec::new();
    for p in placed {
        let free = tracks.iter().position(|t| {
            t.last()
                .is_none_or(|last| last.start + last.frames <= p.start)
        });
        match free {
            Some(i) => tracks[i].push(p),
            None => tracks.push(vec![p]),
        }
    }
    tracks
}

/// Builds the OTIO document (a `Timeline.1`).
#[must_use]
#[allow(
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::too_many_lines
)]
pub fn build(doc: &Doc) -> Value {
    let clock = Clock::new(doc.fps);
    let total = doc.range.end.saturating_sub(doc.range.start) as i64;
    let first = doc.range.start as i64;
    let offset_s = first as f64 * clock.den / clock.num;

    // Captions → markers on the video clip (clip time == timeline time).
    let mut cues: Vec<(i64, i64, &Cue)> = doc
        .captions
        .iter()
        .filter_map(|c| {
            let start = clock.frame(c.start - offset_s).max(0);
            let end = clock.frame(c.end - offset_s).min(total);
            (start < total && end > 0).then_some((start, (end - start).max(1), c))
        })
        .collect();
    cues.sort_by(|a, b| (a.0, a.1, &a.2.text).cmp(&(b.0, b.1, &b.2.text)));
    let caption_markers = cues
        .iter()
        .map(|(start, frames, c)| {
            marker(
                &clock,
                &c.text,
                *start,
                *frames,
                "YELLOW",
                json!({ "type": "caption", "start": c.start, "end": c.end }),
            )
        })
        .collect();

    let video_media = match &doc.video {
        VideoRef::File(url) => external(url, Some(clock.range(0, total))),
        VideoRef::Pngs { base, start_frame } => json!({
            "OTIO_SCHEMA": "ImageSequenceReference.1",
            "name": "",
            "metadata": {},
            "target_url_base": base,
            "name_prefix": "frame-",
            "name_suffix": ".png",
            "start_frame": start_frame,
            "frame_step": 1,
            "rate": clock.rate,
            "frame_zero_padding": 6,
            "missing_frame_policy": "error",
            "available_range": clock.range(0, total),
            "available_image_bounds": null,
        }),
    };
    let video_clip = clip(
        &doc.video_name,
        clock.range(0, total),
        video_media,
        caption_markers,
        json!({}),
    );
    let mut tracks = vec![track("Video", "Video", vec![video_clip])];

    for (i, placed) in audio_tracks(&clock, &doc.audio, total).iter().enumerate() {
        let mut children = Vec::new();
        let mut cursor = 0;
        for p in placed {
            if p.start > cursor {
                children.push(gap(&clock, p.start - cursor));
            }
            let a = p.item;
            let available = a
                .available
                .map(|s| clock.range(0, clock.frame(s).max(p.trim + p.frames)));
            children.push(clip(
                &a.name,
                clock.range(p.trim, p.frames),
                external(&a.url, available),
                Vec::new(),
                json!({ "khepri": {
                    "volume": a.volume, "fadeIn": a.fade_in, "fadeOut": a.fade_out,
                    "start": a.start, "trimStart": a.trim_start, "duration": a.duration,
                }}),
            ));
            cursor = p.start + p.frames;
        }
        // Pad to the full length: editors expect equally long tracks.
        if total > cursor {
            children.push(gap(&clock, total - cursor));
        }
        tracks.push(track(&format!("Audio {}", i + 1), "Audio", children));
    }

    // Named sequences → stack (timeline) markers, clipped to the window.
    let mut sections: Vec<(i64, i64, &str)> = doc
        .sequences
        .iter()
        .filter_map(|s| {
            // Page-supplied numbers: saturate instead of wrapping.
            let from = i64::try_from(s.from).unwrap_or(i64::MAX);
            let to = i64::try_from(s.from.saturating_add(s.frames)).unwrap_or(i64::MAX);
            let start = from.saturating_sub(first).max(0);
            let end = to.saturating_sub(first).min(total);
            (end > start).then_some((start, end - start, s.name.as_str()))
        })
        .collect();
    sections.sort_unstable();
    sections.dedup();
    let section_markers: Vec<Value> = sections
        .iter()
        .map(|(start, frames, name)| {
            marker(
                &clock,
                name,
                *start,
                *frames,
                "BLUE",
                json!({ "type": "sequence" }),
            )
        })
        .collect();

    json!({
        "OTIO_SCHEMA": "Timeline.1",
        "name": doc.id,
        "metadata": { "khepri": {
            "composition": doc.id,
            "fps": [doc.fps.0, doc.fps.1],
            "width": doc.width,
            "height": doc.height,
            "frames": [doc.range.start, doc.range.end],
        }},
        "global_start_time": null,
        "tracks": {
            "OTIO_SCHEMA": "Stack.1",
            "name": "tracks",
            "metadata": {},
            "source_range": null,
            "effects": [],
            "markers": section_markers,
            "enabled": true,
            "children": tracks,
        },
    })
}

/// Reads the page's `timeline` manifests (one per page) into sequences and
/// captions, ignoring malformed entries.
#[must_use]
pub fn parse_markers(manifests: &[Value]) -> (Vec<Section>, Vec<Cue>) {
    let mut sequences = Vec::new();
    let mut captions = Vec::new();
    for m in manifests {
        for s in m["sequences"].as_array().into_iter().flatten() {
            if let (Some(name), Some(from), Some(frames)) = (
                s["name"].as_str(),
                s["from"].as_u64(),
                s["durationInFrames"].as_u64(),
            ) {
                sequences.push(Section {
                    name: name.to_owned(),
                    from,
                    frames,
                });
            }
        }
        for c in m["captions"].as_array().into_iter().flatten() {
            let num = |k: &str| c[k].as_f64().filter(|x| x.is_finite());
            if let (Some(text), Some(start), Some(end)) =
                (c["text"].as_str(), num("start"), num("end"))
            {
                captions.push(Cue {
                    text: text.to_owned(),
                    start,
                    end,
                });
            }
        }
    }
    sequences.sort_by(|a, b| (a.from, a.frames, &a.name).cmp(&(b.from, b.frames, &b.name)));
    sequences.dedup();
    captions.sort_by(|a, b| {
        a.start
            .total_cmp(&b.start)
            .then(a.end.total_cmp(&b.end))
            .then_with(|| a.text.cmp(&b.text))
    });
    captions.dedup();
    (sequences, captions)
}

/// Display name of a bundled file: esbuild's content hash is dropped
/// (`music-MN5RZ4H2.m4a` → `music.m4a`).
#[must_use]
pub fn display_name(file: &str) -> String {
    let (stem, ext) = file
        .rsplit_once('.')
        .map_or((file, None), |(s, e)| (s, Some(e)));
    let unhashed = stem.rsplit_once('-').and_then(|(base, hash)| {
        let is_hash = hash.len() == 8
            && hash
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
        (is_hash && !base.is_empty()).then_some(base)
    });
    match (unhashed.unwrap_or(stem), ext) {
        (s, Some(e)) => format!("{s}.{e}"),
        (s, None) => s.to_owned(),
    }
}

/// Percent-encodes a relative path as a URL path (`/` separators).
#[must_use]
pub fn url_path(rel: &Path) -> String {
    let mut out = String::new();
    for (i, c) in rel.components().enumerate() {
        if i > 0 {
            out.push('/');
        }
        let part = match c {
            Component::ParentDir => "..".into(),
            Component::Normal(s) => s.to_string_lossy().into_owned(),
            _ => continue,
        };
        for b in part.bytes() {
            if b.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=@".contains(&b) {
                out.push(char::from(b));
            } else {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
    out
}

/// `to` relative to the directory `from` (both canonical).
///
/// # Errors
/// Paths without a common root (e.g. different Windows drives).
pub fn relative(from: &Path, to: &Path) -> Result<PathBuf, RenderError> {
    let a: Vec<_> = from.components().collect();
    let b: Vec<_> = to.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    if common == 0 || !matches!(b.first(), Some(Component::RootDir | Component::Prefix(_))) {
        return Err(RenderError::Invalid(format!(
            "cannot express {} relative to {}",
            to.display(),
            from.display()
        )));
    }
    let mut out = PathBuf::new();
    for _ in common..a.len() {
        out.push("..");
    }
    for c in &b[common..] {
        out.push(c.as_os_str());
    }
    Ok(out)
}

/// Duration of a media file in seconds (ffprobe, hardened like every other
/// media input), or None if it cannot be determined.
#[must_use]
pub fn probe_seconds(ffprobe: &Path, path: &Path) -> Option<f64> {
    let mut args: Vec<String> = [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
    ]
    .map(String::from)
    .to_vec();
    let input = khepri_encode::media::safe_input(path);
    args.extend(input[..input.len() - 2].iter().cloned());
    args.push(input[input.len() - 1].clone());
    let out = Command::new(ffprobe)
        .args(&args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
}

fn io(what: &str, path: &Path) -> impl FnOnce(std::io::Error) -> RenderError {
    let msg = format!("{what} {}", path.display());
    move |e| RenderError::Invalid(format!("{msg}: {e}"))
}

/// Folder next to the `.otio` that holds copies of the audio sources.
#[must_use]
pub fn media_dir(otio: &Path) -> PathBuf {
    let name = otio.file_name().map_or_else(
        || "timeline.otio".into(),
        |n| n.to_string_lossy().into_owned(),
    );
    otio.with_file_name(format!("{name}.media"))
}

/// Copies `src` (a canonical file inside `root`) to the same relative path
/// under `media`. Never follows a symlink out of `media`: an existing link at
/// the destination is replaced, and link directories are refused.
///
/// # Errors
/// I/O failures, or a destination that would leave `media`.
pub fn copy_into(root: &Path, src: &Path, media: &Path) -> Result<PathBuf, RenderError> {
    let rel = src
        .strip_prefix(root)
        .map_err(|_| RenderError::Bundle(format!("{} is not in the bundle", src.display())))?;
    if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(RenderError::Bundle(format!(
            "bad media path {}",
            rel.display()
        )));
    }
    // Create the folders one level at a time and refuse anything that is not
    // a real directory (a symlinked folder could point anywhere).
    let mut dir = media.to_path_buf();
    let mut levels = vec![dir.clone()];
    if let Some(parent) = rel.parent() {
        for c in parent.components() {
            dir.push(c);
            levels.push(dir.clone());
        }
    }
    for level in &levels {
        match std::fs::symlink_metadata(level) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => {
                return Err(RenderError::Invalid(format!(
                    "{} exists and is not a folder (symlink?)",
                    level.display()
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(level).map_err(io("cannot create", level))?;
            }
            Err(e) => return Err(io("cannot open", level)(e)),
        }
    }
    let dest = media.join(rel);
    crate::copy_replace(src, &dest).map_err(io("cannot copy to", &dest))?;
    Ok(rel.to_path_buf())
}

/// Writes `doc` to `path` atomically, never through a symlink (neither at
/// `path` nor at the temp file: see [`crate::write_replace`]).
///
/// # Errors
/// I/O failures.
pub fn write(path: &Path, doc: &Value) -> Result<(), RenderError> {
    let mut text = serde_json::to_string_pretty(doc)
        .map_err(|e| RenderError::Invalid(format!("cannot serialize OTIO: {e}")))?;
    text.push('\n');
    crate::write_replace(path, text.as_bytes())
        .map_err(|e| RenderError::Invalid(format!("cannot write {}: {e}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc() -> Doc {
        Doc {
            id: "demo".into(),
            fps: (30, 1),
            width: 1280,
            height: 720,
            range: 0..180,
            video_name: "out.mp4".into(),
            video: VideoRef::File("out.mp4".into()),
            audio: vec![
                AudioItem {
                    name: "music.m4a".into(),
                    url: "out.otio.media/assets/music.m4a".into(),
                    start: 0.0,
                    trim_start: 0.0,
                    duration: None,
                    available: Some(10.0),
                    volume: 1.0,
                    fade_in: 1.0,
                    fade_out: 1.5,
                },
                AudioItem {
                    name: "clip.mp4".into(),
                    url: "out.otio.media/assets/clip.mp4".into(),
                    start: 1.5,
                    trim_start: 0.5,
                    duration: Some(2.0),
                    available: None,
                    volume: 0.8,
                    fade_in: 0.0,
                    fade_out: 0.0,
                },
            ],
            sequences: vec![
                Section {
                    name: "Clip".into(),
                    from: 45,
                    frames: 135,
                },
                Section {
                    name: "Title".into(),
                    from: 0,
                    frames: 66,
                },
            ],
            captions: vec![Cue {
                text: "Hello".into(),
                start: 0.5,
                end: 1.0,
            }],
        }
    }

    fn time(v: &Value) -> (f64, f64) {
        (v["value"].as_f64().unwrap(), v["rate"].as_f64().unwrap())
    }

    #[test]
    fn timeline_structure() {
        let t = build(&doc());
        assert_eq!(t["OTIO_SCHEMA"], "Timeline.1");
        let stack = &t["tracks"];
        assert_eq!(stack["OTIO_SCHEMA"], "Stack.1");
        let tracks = stack["children"].as_array().unwrap();
        assert_eq!(tracks.len(), 3, "video + two overlapping audio clips");
        let video = &tracks[0]["children"][0];
        assert_eq!(video["OTIO_SCHEMA"], "Clip.2");
        assert_eq!(video["active_media_reference_key"], "DEFAULT_MEDIA");
        assert_eq!(
            video["media_references"]["DEFAULT_MEDIA"]["target_url"],
            "out.mp4"
        );
        assert_eq!(time(&video["source_range"]["duration"]), (180.0, 30.0));
        assert_eq!(video["markers"][0]["name"], "Hello");
        assert_eq!(
            time(&video["markers"][0]["marked_range"]["start_time"]),
            (15.0, 30.0)
        );

        // Music: whole video (file is longer). Clip audio: gap, then 2 s from 0.5 s.
        let music = &tracks[1]["children"][0];
        assert_eq!(time(&music["source_range"]["duration"]), (180.0, 30.0));
        assert_eq!(music["metadata"]["khepri"]["fadeOut"], 1.5);
        let a2 = tracks[2]["children"].as_array().unwrap();
        assert_eq!(a2.len(), 3, "gap, clip, gap to the end");
        assert_eq!(time(&a2[2]["source_range"]["duration"]), (75.0, 30.0));
        assert_eq!(a2[0]["OTIO_SCHEMA"], "Gap.1");
        assert_eq!(time(&a2[0]["source_range"]["duration"]), (45.0, 30.0));
        assert_eq!(time(&a2[1]["source_range"]["start_time"]), (15.0, 30.0));
        assert_eq!(time(&a2[1]["source_range"]["duration"]), (60.0, 30.0));
        assert_eq!(a2[1]["metadata"]["khepri"]["volume"], 0.8);

        let markers = stack["markers"].as_array().unwrap();
        assert_eq!(markers.len(), 2);
        assert_eq!(markers[0]["name"], "Title");
        assert_eq!(markers[0]["OTIO_SCHEMA"], "Marker.2");
        assert_eq!(time(&markers[1]["marked_range"]["duration"]), (135.0, 30.0));
    }

    #[test]
    fn deterministic_and_relative() {
        let a = serde_json::to_string_pretty(&build(&doc())).unwrap();
        let mut d = doc();
        d.sequences.reverse();
        d.audio.reverse();
        let b = serde_json::to_string_pretty(&build(&d)).unwrap();
        assert_eq!(a, b, "declaration order must not matter");
        assert!(!a.contains("\"/"), "no absolute paths");
    }

    #[test]
    fn partial_render_shifts_and_clips() {
        let mut d = doc();
        d.range = 60..120;
        d.fps = (30_000, 1001);
        let t = build(&d);
        let rate = 30_000.0 / 1001.0;
        let markers = t["tracks"]["markers"].as_array().unwrap();
        // Title (0-66) is cut to 60-66 → 0..6; Clip (45-180) → 0..60.
        assert_eq!(markers.len(), 2);
        assert_eq!(time(&markers[0]["marked_range"]["duration"]), (6.0, rate));
        assert_eq!(time(&markers[1]["marked_range"]["duration"]), (60.0, rate));
        let video = &t["tracks"]["children"][0]["children"][0];
        assert_eq!(time(&video["source_range"]["duration"]), (60.0, rate));
        assert!(
            video["markers"].as_array().unwrap().is_empty(),
            "caption is before the window"
        );
    }

    #[test]
    fn png_sequences_use_image_sequence_reference() {
        let mut d = doc();
        d.video = VideoRef::Pngs {
            base: "frames/".into(),
            start_frame: 0,
        };
        let t = build(&d);
        let r = &t["tracks"]["children"][0]["children"][0]["media_references"]["DEFAULT_MEDIA"];
        assert_eq!(r["OTIO_SCHEMA"], "ImageSequenceReference.1");
        assert_eq!(r["frame_zero_padding"], 6);
    }

    #[test]
    fn markers_parse_and_dedupe() {
        let page = json!({
            "sequences": [{ "name": "B", "from": 10, "durationInFrames": 5 }, { "name": "A", "from": 0, "durationInFrames": 5 }, { "name": 3 }],
            "captions": [{ "text": "hi", "start": 0.5, "end": 1.0 }],
        });
        let (s, c) = parse_markers(&[page.clone(), page]);
        assert_eq!(
            s.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(),
            ["A", "B"]
        );
        assert_eq!(c.len(), 1);
    }

    #[test]
    fn display_names_drop_the_bundle_hash() {
        assert_eq!(display_name("music-MN5RZ4H2.m4a"), "music.m4a");
        assert_eq!(display_name("my-song.mp3"), "my-song.mp3");
        assert_eq!(display_name("README"), "README");
    }

    #[test]
    fn urls_and_relative_paths() {
        assert_eq!(url_path(Path::new("a b/c#d.mp3")), "a%20b/c%23d.mp3");
        let root = if cfg!(windows) { "C:\\x" } else { "/x" };
        let from = Path::new(root).join("otio");
        let to = Path::new(root).join("out").join("v.mp4");
        assert_eq!(url_path(&relative(&from, &to).unwrap()), "../out/v.mp4");
        assert!(relative(Path::new("rel"), Path::new("other")).is_err());
    }

    #[test]
    fn media_copies_stay_inside() {
        let base = std::env::temp_dir().join(format!("khepri-otio-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("bundle");
        std::fs::create_dir_all(root.join("assets")).unwrap();
        std::fs::write(root.join("assets/a.wav"), b"RIFF").unwrap();
        let root = root.canonicalize().unwrap();
        let media = media_dir(&base.join("out.otio"));
        assert!(media.ends_with("out.otio.media"));
        let rel = copy_into(&root, &root.join("assets/a.wav"), &media).unwrap();
        assert_eq!(rel, Path::new("assets/a.wav"));
        assert_eq!(std::fs::read(media.join("assets/a.wav")).unwrap(), b"RIFF");
        // A file outside the bundle is refused.
        assert!(copy_into(&root, &base.join("x.wav"), &media).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
