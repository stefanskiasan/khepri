//! Frame-exact video sources with batched decoding.
//!
//! On open, `ffprobe` lists every packet timestamp (no decoding), giving the
//! exact presentation time of each frame. A request for time `t` maps to the
//! last frame with pts <= t — exactly what a `<video>` element shows, also for
//! variable frame rate. Frames are decoded in batches by one FFmpeg run and
//! cached, so sequential rendering costs one process per batch, not per frame.

use crate::EncodeError;
use crate::media::{Frame, safe_input};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

const BATCH: usize = 48;
const CACHE_FRAMES: usize = 480;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Finds ffprobe: `KHEPRI_FFPROBE`, next to `ffmpeg`, then `PATH`.
#[must_use]
pub fn find_ffprobe(ffmpeg: &Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("KHEPRI_FFPROBE") {
        return Some(PathBuf::from(p));
    }
    let exe = if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    };
    let sibling = ffmpeg.with_file_name(exe);
    if sibling.is_file() {
        return Some(sibling);
    }
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|d| d.join(exe))
            .find(|p| p.is_file())
    })
}

/// Splits concatenated PNG files (as written by `image2pipe`).
#[must_use]
pub fn split_pngs(mut data: &[u8]) -> Vec<Vec<u8>> {
    const SIG: &[u8] = b"\x89PNG\r\n\x1a\n";
    let mut out = Vec::new();
    while data.len() >= SIG.len() && data.starts_with(SIG) {
        let mut pos = SIG.len();
        let mut complete = false;
        while pos + 12 <= data.len() {
            let len = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]])
                as usize;
            let kind = &data[pos + 4..pos + 8];
            pos += 12 + len;
            if kind == b"IEND" {
                complete = pos <= data.len();
                break;
            }
        }
        if !complete {
            break;
        }
        out.push(data[..pos].to_vec());
        data = &data[pos..];
    }
    out
}

/// Index of the frame shown at `t`: the last one with pts <= t.
#[must_use]
pub fn frame_index(pts: &[f64], t: f64) -> Option<usize> {
    let n = pts.partition_point(|p| *p <= t + 1e-6);
    n.checked_sub(1)
}

pub struct VideoSource {
    ffmpeg: PathBuf,
    path: PathBuf,
    /// Sorted presentation times (seconds).
    pts: Vec<f64>,
    /// Time after which the video has ended.
    end: f64,
    frames: Mutex<HashMap<usize, Arc<Vec<u8>>>>,
    decoding: Mutex<()>,
}

impl VideoSource {
    /// Probes the frame timestamps of the first video stream.
    ///
    /// # Errors
    /// Unreadable files or files without a video stream.
    pub fn open(ffmpeg: &Path, ffprobe: &Path, path: &Path) -> Result<Self, EncodeError> {
        let mut args: Vec<String> = vec!["-v".into(), "error".into()];
        args.extend(
            [
                "-select_streams",
                "v:0",
                "-show_entries",
                "packet=pts_time,duration_time",
                "-of",
                "csv=p=0",
            ]
            .map(String::from),
        );
        // ffprobe takes the input as the last argument; reuse the hardening.
        let input = safe_input(path);
        args.extend(input[..input.len() - 2].iter().cloned());
        args.push(input[input.len() - 1].clone());
        let out = Command::new(ffprobe)
            .args(&args)
            .stdin(Stdio::null())
            .output()?;
        if !out.status.success() {
            return Err(EncodeError::Failed {
                status: out.status.to_string(),
                stderr: String::from_utf8_lossy(&out.stderr).trim().to_owned(),
            });
        }
        let mut frames: Vec<(f64, f64)> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| {
                let mut it = l.split(',');
                let pts: f64 = it.next()?.trim().parse().ok()?;
                let dur: f64 = it.next().and_then(|d| d.trim().parse().ok()).unwrap_or(0.0);
                pts.is_finite().then_some((pts, dur))
            })
            .collect();
        if frames.is_empty() {
            return Err(EncodeError::Failed {
                status: "no frames".into(),
                stderr: format!("{} has no decodable video frames", path.display()),
            });
        }
        frames.sort_by(|a, b| a.0.total_cmp(&b.0));
        frames.dedup_by(|a, b| (a.0 - b.0).abs() < 1e-9);
        let (last_pts, last_dur) = frames[frames.len() - 1];
        let typical = if frames.len() > 1 {
            frames[1].0 - frames[0].0
        } else {
            1.0 / 30.0
        };
        let end = last_pts + if last_dur > 0.0 { last_dur } else { typical };
        Ok(Self {
            ffmpeg: ffmpeg.to_path_buf(),
            path: path.to_path_buf(),
            pts: frames.into_iter().map(|f| f.0).collect(),
            end,
            frames: Mutex::default(),
            decoding: Mutex::default(),
        })
    }

    #[must_use]
    pub fn frame_count(&self) -> usize {
        self.pts.len()
    }

    /// The frame shown at `seconds` (file time).
    ///
    /// # Errors
    /// Decoding failures.
    pub fn frame_at(&self, seconds: f64) -> Result<Frame, EncodeError> {
        if seconds >= self.end {
            return Ok(Frame::PastEnd);
        }
        let Some(k) = frame_index(&self.pts, seconds) else {
            // Before the first frame: show the first one (like <video>).
            return self.frame_at(self.pts[0]);
        };
        if let Some(f) = lock(&self.frames).get(&k).cloned() {
            return Ok(Frame::Png((*f).clone()));
        }
        let _guard = lock(&self.decoding);
        if let Some(f) = lock(&self.frames).get(&k).cloned() {
            return Ok(Frame::Png((*f).clone()));
        }
        let batch = self.decode_batch(k)?;
        let mut cache = lock(&self.frames);
        if cache.len() + batch.len() > CACHE_FRAMES {
            cache.retain(|i, _| *i + BATCH >= k && *i < k + 2 * BATCH);
        }
        let mut result = None;
        for (i, png) in batch.into_iter().enumerate() {
            if i == 0 {
                result = Some(png.clone());
            }
            cache.insert(k + i, Arc::new(png));
        }
        result.map(Frame::Png).ok_or_else(|| EncodeError::Failed {
            status: "empty batch".into(),
            stderr: format!("no frame decoded at {seconds}s"),
        })
    }

    fn decode_batch(&self, k: usize) -> Result<Vec<Vec<u8>>, EncodeError> {
        let n = BATCH.min(self.pts.len() - k);
        // Seek just before frame k so it is the first one decoded.
        let gap = if k > 0 {
            self.pts[k] - self.pts[k - 1]
        } else {
            1.0
        };
        let ss = (self.pts[k] - (gap / 2.0).min(0.0005)).max(0.0);
        let mut args: Vec<String> = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-nostdin".into(),
            "-ss".into(),
            format!("{ss:.6}"),
        ];
        args.extend(safe_input(&self.path));
        args.extend(
            [
                "-map",
                "0:v:0",
                "-an",
                "-sn",
                "-fps_mode",
                "passthrough",
                "-frames:v",
            ]
            .map(String::from)
            .into_iter()
            .chain([n.to_string()])
            .chain(
                [
                    "-f",
                    "image2pipe",
                    "-c:v",
                    "png",
                    "-compression_level",
                    "1",
                    "pipe:1",
                ]
                .map(String::from),
            ),
        );
        let out = Command::new(&self.ffmpeg)
            .args(&args)
            .stdin(Stdio::null())
            .output()?;
        if !out.status.success() {
            return Err(EncodeError::Failed {
                status: out.status.to_string(),
                stderr: String::from_utf8_lossy(&out.stderr).trim().to_owned(),
            });
        }
        let frames = split_pngs(&out.stdout);
        if frames.is_empty() {
            return Err(EncodeError::Failed {
                status: "no output".into(),
                stderr: format!(
                    "FFmpeg decoded nothing from {} at {ss}s",
                    self.path.display()
                ),
            });
        }
        Ok(frames)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_is_last_frame_at_or_before_t() {
        let pts = [0.0, 0.04, 0.08, 0.2]; // variable frame rate
        assert_eq!(frame_index(&pts, 0.0), Some(0));
        assert_eq!(frame_index(&pts, 0.039), Some(0));
        assert_eq!(frame_index(&pts, 0.04), Some(1));
        assert_eq!(frame_index(&pts, 0.039_999_9), Some(1)); // float noise
        assert_eq!(frame_index(&pts, 0.15), Some(2));
        assert_eq!(frame_index(&pts, 5.0), Some(3));
        assert_eq!(frame_index(&pts, -1.0), None);
    }

    fn png(tag: u8) -> Vec<u8> {
        let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
        for (kind, data) in [(&b"IHDR"[..], vec![tag; 13]), (&b"IEND"[..], vec![])] {
            v.extend((u32::try_from(data.len()).unwrap()).to_be_bytes());
            v.extend(kind);
            v.extend(&data);
            v.extend([0u8; 4]);
        }
        v
    }

    #[test]
    fn splits_concatenated_pngs() {
        let (a, b) = (png(1), png(2));
        let joined = [a.clone(), b.clone()].concat();
        assert_eq!(split_pngs(&joined), vec![a.clone(), b]);
        // A truncated trailing file is ignored, not mis-parsed.
        let truncated = [a.clone(), png(3)[..20].to_vec()].concat();
        assert_eq!(split_pngs(&truncated), vec![a]);
        assert_eq!(split_pngs(b"garbage"), Vec::<Vec<u8>>::new());
    }
}
