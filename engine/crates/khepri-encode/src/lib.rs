//! Encoding backends. M1: an FFmpeg subprocess fed with lossless PNG frames.
//!
//! Hardening: FFmpeg only gets the `pipe` and `file` protocols, reads frames
//! from stdin and writes exactly one output file. Colors are converted with
//! the BT.709 matrix (not FFmpeg's BT.601 default) and tagged accordingly.

pub mod media;
pub mod video;

use khepri_time::FrameRate;
use std::fmt;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread::JoinHandle;

#[derive(Debug)]
pub enum EncodeError {
    NotFound,
    Io(std::io::Error),
    Failed { status: String, stderr: String },
}

impl fmt::Display for EncodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound => f.write_str(
                "ffmpeg not found. Install it (macOS: `brew install ffmpeg`, Debian/Ubuntu: `apt install ffmpeg`) \
                 or set KHEPRI_FFMPEG to its path.",
            ),
            Self::Io(e) => write!(f, "encoder I/O error: {e}"),
            Self::Failed { status, stderr } => {
                write!(f, "ffmpeg failed ({status})")?;
                if !stderr.is_empty() {
                    write!(f, ":\n{stderr}")?;
                }
                Ok(())
            }
        }
    }
}

impl std::error::Error for EncodeError {}

impl From<std::io::Error> for EncodeError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Finds FFmpeg: `KHEPRI_FFMPEG`, then `PATH`.
#[must_use]
pub fn find_ffmpeg() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("KHEPRI_FFMPEG") {
        return Some(PathBuf::from(p));
    }
    let exe = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|dir| dir.join(exe))
            .find(|p| p.is_file())
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    /// H.264 in MP4, yuv420p, BT.709 — plays everywhere.
    H264,
}

#[derive(Debug, Clone)]
pub struct EncodeOptions {
    pub output: PathBuf,
    pub fps: FrameRate,
    pub codec: Codec,
    /// Constant rate factor (lower = better). 18 is visually lossless.
    pub crf: u8,
}

/// Builds FFmpeg arguments (separate for testability).
#[must_use]
pub fn ffmpeg_args(opts: &EncodeOptions) -> Vec<String> {
    let r = opts.fps.as_rational();
    let mut a: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-protocol_whitelist".into(),
        "pipe,file".into(),
        "-f".into(),
        "image2pipe".into(),
        "-framerate".into(),
        format!("{}/{}", r.numer(), r.denom()),
        "-c:v".into(),
        "png".into(),
        "-i".into(),
        "pipe:0".into(),
    ];
    match opts.codec {
        Codec::H264 => a.extend(
            [
                "-vf",
                "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,\
                 setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
            ]
            .map(String::from)
            .into_iter()
            .chain([opts.crf.to_string()])
            .chain(
                [
                    "-pix_fmt",
                    "yuv420p",
                    "-color_primaries",
                    "bt709",
                    "-color_trc",
                    "bt709",
                    "-colorspace",
                    "bt709",
                    "-color_range",
                    "tv",
                    "-movflags",
                    "+faststart",
                ]
                .map(String::from),
            ),
        ),
    }
    a.push("-y".into());
    // `file:` prefix: a path starting with `-` can never be read as an option.
    a.push(format!("file:{}", opts.output.display()));
    a
}

/// A running encoder process.
pub struct Encoder {
    child: Child,
    stdin: Option<ChildStdin>,
    stderr: Option<JoinHandle<String>>,
    frames: u64,
}

impl Encoder {
    /// Starts FFmpeg.
    ///
    /// # Errors
    /// Fails if the process cannot be spawned.
    pub fn spawn(ffmpeg: &Path, opts: &EncodeOptions) -> Result<Self, EncodeError> {
        let mut child = Command::new(ffmpeg)
            .args(ffmpeg_args(opts))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    EncodeError::NotFound
                } else {
                    EncodeError::Io(e)
                }
            })?;
        let stdin = child.stdin.take();
        let stderr = child.stderr.take().map(|s| {
            std::thread::spawn(move || {
                BufReader::new(s)
                    .lines()
                    .map_while(Result::ok)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        });
        Ok(Self {
            child,
            stdin,
            stderr,
            frames: 0,
        })
    }

    /// Appends one PNG-encoded frame.
    ///
    /// # Errors
    /// Fails if FFmpeg exited (call [`Encoder::finish`] for its message).
    pub fn push_png(&mut self, png: &[u8]) -> Result<(), EncodeError> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| EncodeError::Io(std::io::Error::other("encoder already finished")))?;
        stdin.write_all(png)?;
        self.frames += 1;
        Ok(())
    }

    #[must_use]
    pub fn frames(&self) -> u64 {
        self.frames
    }

    /// Flushes, waits for FFmpeg and reports its errors.
    ///
    /// # Errors
    /// Returns FFmpeg's stderr if it exited unsuccessfully.
    pub fn finish(mut self) -> Result<(), EncodeError> {
        drop(self.stdin.take());
        let status = self.child.wait()?;
        let stderr = self
            .stderr
            .take()
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        if status.success() {
            Ok(())
        } else {
            Err(EncodeError::Failed {
                status: status.to_string(),
                stderr,
            })
        }
    }

    /// Kills FFmpeg (used when rendering fails midway).
    pub fn abort(mut self) {
        drop(self.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_are_hardened_and_bt709() {
        let a = ffmpeg_args(&EncodeOptions {
            output: "out.mp4".into(),
            fps: FrameRate::ntsc_30(),
            codec: Codec::H264,
            crf: 18,
        });
        let s = a.join(" ");
        assert!(s.contains("-protocol_whitelist pipe,file"));
        assert!(s.contains("-framerate 30000/1001"));
        assert!(s.contains("out_color_matrix=bt709"));
        assert!(s.contains("setparams=color_primaries=bt709"));
        assert!(s.contains("-colorspace bt709"));
        assert!(s.ends_with("-y file:out.mp4"));
    }
}
